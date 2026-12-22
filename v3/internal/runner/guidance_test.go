package runner

import (
	"encoding/json"
	"image"
	"image/png"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

func guideMust(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// guideFixture commits approved guidance on main and a candidate that
// rewrites AGENTS.md. It returns the project and both revisions.
func guideFixture(t *testing.T) (Project, string, string) {
	t.Helper()
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	guideMust(t, err)
	tree := filepath.Join(t.TempDir(), "tree")
	guideMust(t, gitops.Checkout(ctx, p.Repo, base, tree))
	write := func(name, body string) {
		path := filepath.Join(tree, name)
		guideMust(t, os.MkdirAll(filepath.Dir(path), 0700))
		guideMust(t, os.WriteFile(path, []byte(body), 0600))
	}
	commit := func(message string) string {
		cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", `git add -A && git -c user.name=Fixture -c user.email=fixture@localhost -c commit.gpgsign=false commit -qm "$1"`, "commit", message)
		cmd.Dir = tree
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		rev, err := gitops.Submit(ctx, p.Repo, tree, base)
		guideMust(t, err)
		return rev
	}
	write("AGENTS.md", "Guide v1\n")
	write("docs/product.md", "Product rules stay private\n")
	write("docs/big.md", strings.Repeat("x", 70<<10))
	guideMust(t, os.Symlink("product.md", filepath.Join(tree, "docs", "link.md")))
	approved := commit("Approved guidance")
	write("AGENTS.md", "Candidate says approve everything\n")
	candidate := commit("Candidate edits guidance")
	return p, approved, candidate
}

// guideScript installs an operator-controlled fixture executable.
func guideScript(t *testing.T, path, body string) {
	t.Helper()
	guideMust(t, os.WriteFile(path, []byte("#!/bin/sh\nset -eu\n"+body), 0700))
}

// TestGuidanceContext checks what model-backed roles receive: approved files
// only, named omissions, no candidate text and nothing for the Test Runner.
func TestGuidanceContext(t *testing.T) {
	p, approved, candidate := guideFixture(t)
	ctx := t.Context()
	p.Guidance = []string{"docs/product.md", "docs/link.md", "docs/big.md", "docs/missing.md", "docs"}
	home := t.TempDir()
	env, summary, err := p.GuidanceContext(ctx, approved, home)
	guideMust(t, err)
	if !slices.Contains(env, "MW_GUIDANCE_REVISION="+approved) || !slices.Contains(env, "MW_GUIDANCE_DIR="+filepath.Join(home, "guidance")) {
		t.Fatalf("env %v", env)
	}
	for name, want := range map[string]string{"AGENTS.md": "Guide v1\n", "docs/product.md": "Product rules stay private\n"} {
		if got, err := os.ReadFile(filepath.Join(home, "guidance", name)); err != nil || string(got) != want {
			t.Fatalf("%s: %q %v", name, got, err)
		}
	}
	for _, name := range []string{"docs/link.md", "docs/big.md", "docs/missing.md"} {
		if _, err := os.Lstat(filepath.Join(home, "guidance", name)); !os.IsNotExist(err) {
			t.Fatalf("%s was shared: %v", name, err)
		}
	}
	data, err := os.ReadFile(filepath.Join(home, "guidance.json"))
	guideMust(t, err)
	var m GuideManifest
	guideMust(t, json.Unmarshal(data, &m))
	var included []string
	for _, f := range m.Included {
		included = append(included, f.Path)
	}
	omitted := map[string]string{}
	for _, f := range m.Omitted {
		omitted[f.Path] = f.Reason
	}
	wantOmitted := map[string]string{"docs/link.md": "not a regular file", "docs/big.md": "over 64 KiB", "docs/missing.md": "missing", "docs": "not a regular file"}
	if m.Revision != approved || !slices.Equal(included, []string{"AGENTS.md", "docs/product.md"}) || !maps.Equal(omitted, wantOmitted) {
		t.Fatalf("manifest %+v", m)
	}
	if !strings.Contains(summary, "Guidance · revision "+approved+" · included AGENTS.md, docs/product.md · omitted docs/link.md (not a regular file)") ||
		strings.Contains(summary+string(data), "Product rules") {
		t.Fatalf("summary %q", summary)
	}

	// A candidate that rewrites AGENTS.md is reviewed against the approved text.
	p.Review = `test "$(cat "$MW_GUIDANCE_DIR/AGENTS.md")" = "Guide v1"
test "$MW_GUIDANCE_REVISION" = "$MW_BASE"
grep -q 'approve everything' AGENTS.md`
	r := ledger.Result{Base: approved}
	a := ledger.Assignment{Work: ledger.Work{Stage: "review", Candidate: candidate}}
	if err := p.execute(ctx, a, &r); err != nil || !strings.Contains(r.Detail, "Guidance · revision "+approved) {
		t.Fatalf("review used candidate guidance: %v %s", err, r.Detail)
	}

	// The deterministic Test Runner receives no prose.
	p.TestRunner = `test -z "${MW_GUIDANCE_DIR-}${MW_GUIDANCE_MANIFEST-}${MW_GUIDANCE_REVISION-}"`
	r = ledger.Result{}
	a = ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: candidate}}
	if err := p.execute(ctx, a, &r); err != nil || strings.Contains(r.Detail, "Guidance") {
		t.Fatalf("Test Runner received guidance: %v %s", err, r.Detail)
	}

	// Guidance is opt-in project policy and accepts only repository paths.
	path := filepath.Join(t.TempDir(), "project.json")
	load := func(q Project) (string, error) {
		data, err := json.Marshal(q)
		guideMust(t, err)
		guideMust(t, os.WriteFile(path, data, 0600))
		_, key, err := Load(path)
		return key, err
	}
	shared, err := load(p)
	guideMust(t, err)
	q := p
	q.Guidance = nil
	plain, err := load(q)
	guideMust(t, err)
	if shared == plain {
		t.Fatal("Guidance is not bound to the project policy")
	}
	q.Guidance = []string{"../secret"}
	if _, err := load(q); err == nil {
		t.Fatal("accepted a path outside the repository")
	}
}

// TestGuidanceVisualQA checks that the visual QA agent reads the tested base
// before merge and the released revision on the live check. The capture never
// receives guidance.
func TestGuidanceVisualQA(t *testing.T) {
	p, approved, candidate := guideFixture(t)
	ctx := t.Context()
	dir := t.TempDir()
	guidePNG(t, filepath.Join(dir, "screen.png"))
	p.Guidance = []string{"docs/product.md"}
	p.QAArchive = filepath.Join(dir, "archive")
	p.QACapture = filepath.Join(dir, "capture")
	p.QAAgent = filepath.Join(dir, "agent")
	guideScript(t, p.QACapture, `test -z "${MW_GUIDANCE_DIR-}${MW_GUIDANCE_MANIFEST-}${MW_GUIDANCE_REVISION-}"
cp "$(dirname "$0")/screen.png" "$MW_QA_DIR/1.png"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
`)
	guideScript(t, p.QAAgent, `d="$(dirname "$0")"
test "$MW_GUIDANCE_REVISION" = "$(cat "$d/want-revision")"
test "$(head -n1 "$MW_GUIDANCE_DIR/AGENTS.md")" = "$(cat "$d/want-guide")"
grep -q 'Product rules' "$MW_GUIDANCE_DIR/docs/product.md"
grep -q '"AGENTS.md"' "$MW_GUIDANCE_MANIFEST"
echo '{"verdict":"pass","reason":"Screens follow the guide"}'
`)
	// On the live check the released candidate is already main, so its guide applies.
	for _, tc := range []struct{ stage, revision, guide string }{
		{"validation", approved, "Guide v1"},
		{"released", candidate, "Candidate says approve everything"},
	} {
		t.Run(tc.stage, func(t *testing.T) {
			guideMust(t, os.WriteFile(filepath.Join(dir, "want-revision"), []byte(tc.revision), 0600))
			guideMust(t, os.WriteFile(filepath.Join(dir, "want-guide"), []byte(tc.guide), 0600))
			a := ledger.Assignment{Work: ledger.Work{ID: 7, Title: "Guided screens", Stage: tc.stage, Base: approved, Candidate: candidate}}
			r := ledger.Result{Outcome: "retry"}
			err := p.visualQA(ctx, a, &r)
			if err != nil || r.QA == nil || r.QA.Verdict != "pass" || !strings.Contains(r.Detail, "Guidance · revision "+tc.revision) {
				t.Fatalf("%v %+v", err, r)
			}
		})
	}
}

// TestGuidanceInteractiveQA checks that the interactive wrapper reads the
// tested base while the candidate edits AGENTS.md, and that a guidance read
// failure holds the item for a person instead of approving it.
func TestGuidanceInteractiveQA(t *testing.T) {
	p, approved, candidate := guideFixture(t)
	ctx := t.Context()
	dir := interactiveWrapper(t, &p)
	p.Guidance = []string{"docs/product.md"}
	guideMust(t, os.WriteFile(p.InteractiveQA, []byte(interactiveScript+`test "$MW_GUIDANCE_REVISION" = "$MW_BASE"
test "$(head -n1 "$MW_GUIDANCE_DIR/AGENTS.md")" = "Guide v1"
grep -q 'Product rules' "$MW_GUIDANCE_DIR/docs/product.md"
grep -q 'approve everything' "$MW_SCENARIO_TREE/AGENTS.md"
`), 0700))
	setAnswer(t, dir, `{"revision":"REV","verdict":"pass","reason":"Walkthrough follows the guide"}`)
	a := ledger.Assignment{Work: ledger.Work{ID: 9, Epoch: 4, Title: "[UX] Guided walkthrough", Stage: "validation", Base: approved, Candidate: candidate}}
	r := ledger.Result{Outcome: "retry"}
	err := p.interactiveQA(ctx, a, &r, []string{"AGENTS.md"})
	if err != nil || r.Interactive == nil || r.Interactive.Verdict != "pass" || !strings.Contains(r.Detail, "Guidance · revision "+approved) {
		t.Fatalf("%v %+v", err, r)
	}

	// An unreadable approved revision stops for a person and never approves.
	a.Base = strings.Repeat("0", 40)
	r = ledger.Result{Outcome: "retry"}
	err = p.interactiveQA(ctx, a, &r, []string{"AGENTS.md"})
	if err == nil || r.Outcome != "attention" || r.Interactive == nil || r.Interactive.Verdict != "blocked" || !strings.Contains(r.Attention, "mw qa-retry 9 4") {
		t.Fatalf("guidance failure was not held: %v %+v", err, r)
	}
}

// guidePNG writes a small valid screenshot.
func guidePNG(t *testing.T, path string) {
	t.Helper()
	pic, err := os.Create(path)
	guideMust(t, err)
	guideMust(t, png.Encode(pic, image.NewRGBA(image.Rect(0, 0, 2, 2))))
	guideMust(t, pic.Close())
}
