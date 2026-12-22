// Package pgtest gives tests a disposable PostgreSQL database. It uses
// MW_TEST_DATABASE_URL when set. Otherwise it starts a private cluster
// from a local PostgreSQL installation for the calling test.
package pgtest

import (
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

// URL returns a database for this test. Without PostgreSQL the test is
// skipped, or fails when MW_REQUIRE_DATABASE_TESTS=1.
func URL(t testing.TB) string {
	t.Helper()
	if u := os.Getenv("MW_TEST_DATABASE_URL"); u != "" {
		return u
	}
	unavailable := func(reason string) {
		t.Helper()
		if os.Getenv("MW_REQUIRE_DATABASE_TESTS") == "1" {
			t.Fatal(reason)
		}
		t.Skip(reason)
	}
	bin := binaries()
	if bin == "" {
		unavailable("set MW_TEST_DATABASE_URL or install PostgreSQL with initdb and pg_ctl")
	}
	if os.Geteuid() == 0 {
		unavailable("PostgreSQL refuses to run as root, set MW_TEST_DATABASE_URL")
	}
	// Keep the socket directory short. Unix socket paths are limited to about 100 bytes.
	dir, err := os.MkdirTemp("", "mwpg-")
	if err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(dir, "data")
	logFile := filepath.Join(dir, "log")
	run := func(name string, args ...string) error {
		out, err := exec.Command(filepath.Join(bin, name), args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s: %w\n%s", name, err, out)
		}
		return nil
	}
	err = run("initdb", "-D", data, "-A", "trust", "-U", "mw", "-E", "UTF8", "--no-locale", "--no-sync")
	if err == nil {
		options := "-c listen_addresses='' -k " + dir + " -c fsync=off -c max_connections=200"
		err = run("pg_ctl", "-D", data, "-l", logFile, "-w", "-t", "60", "-o", options, "start")
	}
	if err != nil {
		log, _ := os.ReadFile(logFile)
		os.RemoveAll(dir)
		t.Fatalf("%v\n%s", err, log)
	}
	t.Cleanup(func() {
		if err := run("pg_ctl", "-D", data, "-m", "immediate", "-w", "stop"); err != nil {
			t.Log(err)
		}
		os.RemoveAll(dir)
	})
	return "postgres://mw@/postgres?sslmode=disable&host=" + url.QueryEscape(dir)
}

// binaries finds a directory with initdb and pg_ctl.
func binaries() string {
	candidates := []string{os.Getenv("MW_TEST_POSTGRES_BIN")}
	if path, err := exec.LookPath("initdb"); err == nil {
		candidates = append(candidates, filepath.Dir(path))
	}
	for _, pattern := range []string{"/usr/lib/postgresql/*/bin", "/usr/pgsql-*/bin", "/usr/local/pgsql/bin", "/opt/postgres/bin"} {
		found, _ := filepath.Glob(pattern)
		slices.Reverse(found)
		candidates = append(candidates, found...)
	}
	for _, dir := range candidates {
		if dir != "" && executable(filepath.Join(dir, "initdb")) && executable(filepath.Join(dir, "pg_ctl")) {
			return dir
		}
	}
	return ""
}

func executable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0
}
