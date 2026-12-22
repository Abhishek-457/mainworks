package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"mainworks.local/v3/internal/pgtest"
)

// referenceSummary is the JSON contract of demo/reference/run.
type referenceSummary struct {
	RunID          string            `json:"run_id"`
	Status         string            `json:"status"`
	Passed         bool              `json:"passed"`
	Synthetic      bool              `json:"synthetic"`
	Agents         map[string]any    `json:"agents"`
	SpecVersion    string            `json:"spec_version"`
	EngineVersion  map[string]string `json:"engine_version"`
	EngineRevision string            `json:"engine_revision"`
	Revision       string            `json:"revision"`
	BoardRevision  string            `json:"board_revision"`
	DurationMS     int64             `json:"duration_ms"`
	Retries        int               `json:"retries"`
	Holds          int               `json:"holds"`
	Seeded         int               `json:"seeded"`
	Caught         int               `json:"caught"`
	Missed         int               `json:"missed"`
	Error          string            `json:"error"`
	LiveEvidence   struct {
		Release  string `json:"release"`
		Observed []struct {
			WorkID   int64  `json:"work_id"`
			Release  string `json:"release"`
			Observed string `json:"observed"`
		} `json:"observed"`
		Acceptance string `json:"acceptance"`
	} `json:"live_evidence"`
	Evidence struct {
		Workdir string            `json:"workdir"`
		Live    string            `json:"live"`
		Stages  map[string]string `json:"stages"`
		Tags    map[string]string `json:"tags"`
		Events  map[string]int    `json:"events"`
		QAFiles []string          `json:"qa_files"`
	} `json:"evidence"`
}

// referenceShot decodes an archived screenshot and counts its distinct colors.
func referenceShot(t *testing.T, file string) (width, colors int) {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	img, err := png.Decode(f)
	if err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	b := img.Bounds()
	seen := map[[4]uint32]bool{}
	for y := b.Min.Y; y < b.Max.Y; y += 2 {
		for x := b.Min.X; x < b.Max.X; x += 2 {
			r, g, bl, a := img.At(x, y).RGBA()
			seen[[4]uint32{r, g, bl, a}] = true
		}
	}
	return b.Dx(), len(seen)
}

// TestReferenceBenchmark runs demo/reference/run, the reproducible factory
// benchmark, with the real mw CLI, deterministic offline adapters, real
// Chromium screenshots and a disposable database. Blocked runs still report.
func TestReferenceBenchmark(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is required")
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "demo", "reference", "run"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "mw")
	goTool, err := exec.LookPath("go")
	if err != nil {
		goTool = filepath.Join(runtime.GOROOT(), "bin", "go")
	}
	if out, err := exec.Command(goTool, "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build mw: %v\n%s", err, out)
	}
	home := os.Getenv("HOME")
	if home == "" {
		home = dir
	}
	// Only the browser location is forwarded, never a Coordinator database or credential.
	base := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home}
	for _, name := range []string{"CHROMIUM", "PLAYWRIGHT_BROWSERS_PATH", "MW_REFERENCE_CHROMIUM", "MW_REFERENCE_PLAYWRIGHT"} {
		if value, ok := os.LookupEnv(name); ok {
			base = append(base, name+"="+value)
		}
	}
	run := func(name string, env ...string) (referenceSummary, int, string, string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), python, script, "--mw", bin, "--dir", filepath.Join(dir, name))
		cmd.Env = append(append([]string{}, base...), env...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		var s referenceSummary
		if err := json.Unmarshal(out, &s); err != nil {
			t.Fatalf("summary: %v\n%s\n%s", err, out, stderr.String())
		}
		return s, code, string(out), stderr.String()
	}

	// Without a dedicated database, or with the Coordinator's own under another spelling, the run
	// is blocked and still reports its run ID, spec version and engine version and revision.
	blocked := [][]string{
		{"MW_BENCH_RUN_ID=nightly-42"},
		{"MW_REFERENCE_DATABASE_URL=postgres://shared", "MW_DATABASE_URL=postgres://shared"},
		{"MW_REFERENCE_DATABASE_URL=postgresql://bob@127.0.0.1:5432/shared?sslmode=disable&application_name=bench", "MW_DATABASE_URL=postgres://alice@localhost/shared"},
		{"MW_REFERENCE_DATABASE_URL=host=/run/postgresql dbname=shared user=bob", "MW_DATABASE_URL=postgres://mw@/shared?host=%2Ftmp"},
	}
	for i, env := range blocked {
		s, code, _, _ := run("blocked"+strconv.Itoa(i), env...)
		if code != 2 || s.Status != "blocked" || s.Passed || s.RunID == "" || !s.Synthetic || s.Error == "" || s.Missed != 1 || s.Agents["builder"] != "scripted offline" {
			t.Fatalf("blocked run %d exited %d: %+v", i, code, s)
		}
		if s.SpecVersion != "1" || s.EngineVersion["version"] != version || s.EngineRevision == "" {
			t.Fatalf("blocked run %d lacks provenance: %+v", i, s)
		}
		if i == 0 && s.RunID != "nightly-42" {
			t.Fatalf("run ID %q", s.RunID)
		}
		if i > 0 && !strings.Contains(s.Error, "Coordinator database") {
			t.Fatalf("blocked run %d: %s", i, s.Error)
		}
	}

	db := pgtest.URL(t)
	s, code, out, stderr := run("full", "MW_REFERENCE_DATABASE_URL="+db, "MW_BENCH_RUN_ID=ci-reference")
	t.Logf("reference summary:\n%s", out)
	if s.Status == "blocked" && strings.HasPrefix(s.Error, "browser QA unavailable") && os.Getenv("MW_REQUIRE_BROWSER_TESTS") != "1" {
		t.Skip(s.Error + "; set MW_REQUIRE_BROWSER_TESTS=1 to fail instead")
	}
	if code != 0 || s.Status != "passed" || !s.Passed {
		t.Fatalf("reference run exited %d: %+v\n%s", code, s, stderr)
	}
	if s.Seeded != 1 || s.Caught != 1 || s.Missed != 0 || s.Retries < 1 || s.Holds != 0 {
		t.Fatalf("defect accounting %+v", s)
	}
	if s.RunID != "ci-reference" || len(s.Revision) != 40 || s.BoardRevision != s.Revision || s.EngineRevision == "" || s.Evidence.Live != s.Revision ||
		s.LiveEvidence.Release != s.Revision || s.SpecVersion != "1" || s.EngineVersion["version"] != version || s.DurationMS <= 0 {
		t.Fatalf("provenance %+v", s)
	}
	if len(s.Evidence.Stages) != 2 || s.Evidence.Events["Validator failed"] < 1 || s.Evidence.Events["Code Reviewer passed"] < 2 {
		t.Fatalf("evidence %+v", s.Evidence)
	}
	for id, stage := range s.Evidence.Stages {
		if stage != "live" || s.Evidence.Tags[id] == "" {
			t.Fatalf("item %s is %s with tag %q", id, stage, s.Evidence.Tags[id])
		}
	}
	// Every item's live check observed the revision released for it, and one observed main.
	if len(s.LiveEvidence.Observed) != len(s.Evidence.Stages) {
		t.Fatalf("live observations %+v", s.LiveEvidence.Observed)
	}
	latest := false
	for _, o := range s.LiveEvidence.Observed {
		if len(o.Observed) != 40 || o.Observed != o.Release || s.Evidence.Stages[strconv.FormatInt(o.WorkID, 10)] != "live" {
			t.Fatalf("live observation %+v", o)
		}
		latest = latest || o.Observed == s.Revision
	}
	if !latest {
		t.Fatalf("no live check observed main %s: %+v", s.Revision, s.LiveEvidence.Observed)
	}
	// The archived browser QA evidence must be rendered pages at desktop and phone widths, not solid fills.
	widths := map[int]bool{}
	for _, name := range s.Evidence.QAFiles {
		if !strings.HasSuffix(name, ".png") {
			continue
		}
		width, colors := referenceShot(t, filepath.Join(s.Evidence.Workdir, "qa-archive", name))
		if colors < 16 {
			t.Fatalf("%s has %d colors, not a rendered page", name, colors)
		}
		widths[width] = true
	}
	if !widths[1280] || !widths[390] {
		t.Fatalf("screenshot widths %v", widths)
	}
}
