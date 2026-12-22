package main

import (
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
)

// The fast Go test image must reuse the trial's pinned base, compile with
// go build only and ship no source tree. These checks need no Docker.
func TestGoTestImageDefinition(t *testing.T) {
	read := func(path string) string {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	trial := read("../../../mainworks.trial.Dockerfile")
	image := read("../../docker/go-test.Dockerfile")
	ignore := read("../../docker/go-test.Dockerfile.dockerignore")
	pin := regexp.MustCompile(`(?m)^FROM (golang:\S+@sha256:[0-9a-f]{64})\b`).FindStringSubmatch(trial)
	if pin == nil {
		t.Fatal("mainworks.trial.Dockerfile lacks a pinned Go base")
	}
	stages := regexp.MustCompile(`(?m)^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$`).FindAllStringSubmatch(image, -1)
	if len(stages) != 3 {
		t.Fatalf("expected three stages, got %d", len(stages))
	}
	known := map[string]bool{pin[1]: true}
	for _, s := range stages {
		if !known[s[1]] {
			t.Errorf("stage base %s is neither the pinned Go image nor an earlier stage", s[1])
		}
		if s[2] != "" {
			known[s[2]] = true
		}
	}
	if stages[2][1] != pin[1] {
		t.Error("final stage must start from the pinned Go base")
	}
	for _, banned := range []string{"\nARG ", "\nVOLUME", "\nADD ", "go test", "type=secret", "type=ssh"} {
		if strings.Contains("\n"+image, banned) {
			t.Errorf("Dockerfile must not contain %q", strings.TrimSpace(banned))
		}
	}
	mods := strings.Index(image, "COPY v3/go.mod v3/go.sum ./")
	source := strings.Index(image, "COPY v3/ ./")
	build := strings.Index(image, "RUN go build ./...")
	if mods < 0 || source < mods || build < source {
		t.Error("expected module download keyed by go.mod and go.sum before source copy and go build")
	}
	if !strings.Contains(image, "WORKDIR /tmp/src/v3") {
		t.Error("compiler seed must be built at the candidate path /tmp/src/v3")
	}
	final := image[strings.LastIndex(image, "\nFROM "):]
	if strings.Contains(final, "COPY v3/ ") || strings.Contains(final, "/tmp/src") {
		t.Error("final stage must not contain a checkout")
	}
	for _, want := range []string{"USER 65534:65534", "GOPROXY=off", "/opt/mw-go/seed", "/opt/mw-go/mod", "/usr/local/bin/mw-go-test"} {
		if !strings.Contains(final, want) {
			t.Errorf("final stage lacks %q", want)
		}
	}
	// UID 65534 must read the dependency copies even when the trusted checkout
	// was created under a private umask such as 077.
	if !strings.Contains(final, "\nCOPY --chmod=0444 v3/go.mod v3/go.sum /opt/mw-go/\n") || strings.Count(final, "v3/go.mod") != 1 || strings.Count(final, "v3/go.sum") != 1 {
		t.Error("final stage must copy go.mod and go.sum exactly once with COPY --chmod=0444 to /opt/mw-go/")
	}
	if !strings.HasPrefix(ignore, "*\n") {
		t.Error("build context must start by excluding everything")
	}

	const script = "../../docker/mw-go-test"
	text := read(script)
	for _, want := range []string{
		"exec go test -count=1 -mod=readonly ./internal/dashboard ./internal/guide",
		"src=/tmp/src/v3", `cp -R "$seed" "$cache"`, "GOPROXY=off", "65534:65534", `cmp -s /opt/mw-go/go.sum "$src/go.sum"`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("mw-go-test lacks %q", want)
		}
	}
	if info, err := os.Stat(script); err != nil || info.Mode()&0o111 == 0 {
		t.Error("mw-go-test must be executable")
	}
	if out, err := exec.Command("/bin/sh", "-n", script).CombinedOutput(); err != nil {
		t.Fatalf("mw-go-test syntax: %v %s", err, out)
	}
	if os.Getuid() == 65534 {
		return
	}
	// Outside the image the command must refuse with a retryable status.
	err := exec.Command("/bin/sh", script).Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 75 {
		t.Fatalf("expected exit 75 outside the image, got %v", err)
	}
}
