package main

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"testing"
	"time"
)

func TestVersionOutput(t *testing.T) {
	var out bytes.Buffer
	if err := writeVersion(&out, nil); err != nil {
		t.Fatal(err)
	}
	if got := out.String(); got != "Mainworks 3.1.26-dev\n" {
		t.Fatalf("unexpected plain output %q", got)
	}

	out.Reset()
	if err := writeVersion(&out, []string{"--json"}); err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	if err := json.Unmarshal(out.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"version":  "3.1.26-dev",
		"revision": buildRevision(debug.ReadBuildInfo()),
		"go":       runtime.Version(),
		"os":       runtime.GOOS,
		"arch":     runtime.GOARCH,
	}
	if at, source := installUpdate(os.Args[0], exe); source == "unknown" {
		want["updated_source"] = "unknown"
	} else {
		want["updated_source"] = source
		want["updated"] = at.UTC().Format(time.RFC3339)
	}
	if !maps.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestInstallUpdate(t *testing.T) {
	const rev = "0123456789abcdef0123456789abcdef01234567"
	dir := t.TempDir()
	built := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	write := func(path string) {
		if err := os.WriteFile(path, []byte("mw"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, built, built); err != nil {
			t.Fatal(err)
		}
	}
	bin, other := filepath.Join(dir, rev), filepath.Join(dir, "other")
	named := filepath.Join(t.TempDir(), "mw-3.1.0")
	write(bin)
	write(other)
	write(named)
	current, stale, absolute, alias := filepath.Join(dir, "current"), filepath.Join(dir, "stale"), filepath.Join(t.TempDir(), "current"), filepath.Join(dir, "mw")
	unnamed := filepath.Join(filepath.Dir(named), "current")
	for link, target := range map[string]string{current: rev, stale: "other", absolute: bin, alias: rev, unnamed: "mw-3.1.0"} {
		if err := os.Symlink(target, link); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
	}
	link, err := os.Lstat(current)
	if err != nil || link.ModTime().Equal(built) {
		t.Fatal("activation time must differ from the binary date", err)
	}
	for _, c := range []struct {
		name, argv0, exe, source string
		at                       time.Time
	}{
		{"activated release", current, bin, "activated", link.ModTime()},
		{"direct binary", bin, bin, "binary", built},
		{"link to another binary", stale, bin, "binary", built},
		{"current link to another binary", current, named, "binary", built},
		{"absolute current link", absolute, bin, "binary", built},
		{"relative alias not named current", alias, bin, "binary", built},
		{"current link to a non-revision name", unnamed, named, "binary", built},
		{"found on PATH", "mw", bin, "binary", built},
		{"missing link", filepath.Join(dir, "gone"), bin, "binary", built},
		{"executable unavailable", current, "", "unknown", time.Time{}},
		{"executable missing", current, filepath.Join(dir, "missing"), "unknown", time.Time{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			at, source := installUpdate(c.argv0, c.exe)
			if source != c.source || !at.Equal(c.at) {
				t.Fatalf("got %s %v, want %s %v", source, at, c.source, c.at)
			}
		})
	}
}

func TestVersionInfo(t *testing.T) {
	at := time.Date(2026, 12, 17, 9, 30, 0, 0, time.FixedZone("CET", 3600))
	info := versionInfo(at, "activated")
	if info["version"] != "3.1.26-dev" || info["updated"] != "2026-12-17T08:30:00Z" || info["updated_source"] != "activated" || info["revision"] == "" {
		t.Fatal(info)
	}
	if info = versionInfo(at, "unknown"); info["updated"] != "" || info["updated_source"] != "unknown" {
		t.Fatal(info)
	}
	if info = versionInfo(time.Time{}, "binary"); info["updated"] != "" || info["updated_source"] != "unknown" {
		t.Fatal(info)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "private-binary")
	if err := os.WriteFile(bin, []byte("mw"), 0o700); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := writeVersionInfo(&out, []string{"--json"}, versionInfo(installUpdate(bin, bin))); err != nil {
		t.Fatal(err)
	}
	if body := out.String(); strings.Contains(body, dir) || strings.Contains(body, "private-binary") || !strings.Contains(body, `"updated_source":"binary"`) || !strings.Contains(body, `"revision":`) {
		t.Fatal(body)
	}
	out.Reset()
	if err := writeVersionInfo(&out, nil, versionInfo(time.Time{}, "unknown")); err != nil || out.String() != "Mainworks 3.1.26-dev\n" {
		t.Fatal(err, out.String())
	}
}

func TestBuildRevision(t *testing.T) {
	const revision = "0123456789abcdef0123456789abcdef01234567"
	for _, tc := range []struct {
		name string
		info *debug.BuildInfo
		want string
	}{
		{"known", &debug.BuildInfo{Settings: []debug.BuildSetting{
			{Key: "vcs", Value: "git"},
			{Key: "vcs.revision", Value: revision},
		}}, revision},
		{"missing", &debug.BuildInfo{}, "unknown"},
		{"empty", &debug.BuildInfo{Settings: []debug.BuildSetting{
			{Key: "vcs.revision"},
		}}, "unknown"},
		{"unavailable", nil, "unknown"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := buildRevision(tc.info, tc.info != nil); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
