package main

import (
	"encoding/json"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// gdRecord logs what a model-backed fixture adapter received and checks
// that the missing guide is named in the manifest and never shared.
const gdRecord = `printf '%s %s %s\n' @ROLE@ "$MW_GUIDANCE_REVISION" "$(head -n1 "$MW_GUIDANCE_DIR/AGENTS.md")" >> @LOG@/guidance
grep -q 'Invoices stay private' "$MW_GUIDANCE_DIR/docs/product.md"
grep -q '"docs/design.md"' "$MW_GUIDANCE_MANIFEST"
test ! -e "$MW_GUIDANCE_DIR/docs/design.md"
`

// gdAdapter builds a fixture adapter. An empty role records nothing first.
func gdAdapter(role, body string) string {
	if role != "" {
		body = strings.ReplaceAll(gdRecord, "@ROLE@", role) + body
	}
	return "#!/bin/sh\nset -eu\n" + body
}

func gdSummary(rev string) string {
	return "Guidance · revision " + rev + " · included AGENTS.md, docs/product.md · omitted docs/design.md (missing)"
}

// TestGuidanceDelivery drives the real mw CLI on a disposable Git main and
// PostgreSQL. Fixture planner, Builder, Code Reviewer, Validator, visual QA
// agent and interactive QA wrapper adapters consume the guidance. The first
// change edits AGENTS.md: its own review and QA still read the approved guide,
// and the next goal reads the merged one.
func TestGuidanceDelivery(t *testing.T) {
	db := pgtest.URL(t)
	dir := t.TempDir()
	goTool, err := exec.LookPath("go")
	if err != nil {
		goTool = filepath.Join(runtime.GOROOT(), "bin", "go")
	}
	bin := filepath.Join(dir, "mw")
	if out, err := exec.Command(goTool, "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build mw: %v\n%s", err, out)
	}
	home := filepath.Join(dir, "home")
	repo := filepath.Join(dir, "repo.git")
	log := filepath.Join(dir, "log")
	adapters := filepath.Join(dir, "adapters")
	seed := filepath.Join(dir, "seed")
	for _, d := range []string{home, log, adapters, seed} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	pic, err := os.Create(filepath.Join(adapters, "screen.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err = png.Encode(pic, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	pic.Close()
	cli := leadCLI{bin: bin, db: db, home: home}
	lmGit(t, seed, "init", "-q", "-b", "main")
	lmWrite(t, filepath.Join(seed, "AGENTS.md"), "Guide v1\nFollow the product guide.\n", 0600)
	lmWrite(t, filepath.Join(seed, "docs", "product.md"), "Invoices stay private to their owner.\n", 0600)
	lmGit(t, seed, "add", ".")
	lmGit(t, seed, "-c", "user.name=Seed", "-c", "user.email=seed@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "Approved guidance")
	lmGit(t, dir, "clone", "-q", "--bare", seed, repo)
	base := lmGit(t, repo, "rev-parse", "refs/heads/main")

	deploy := gdAdapter("", `test -z "${MW_GUIDANCE_DIR-}"
git rev-parse HEAD > "$MW_OBSERVED_REVISION"
`)
	scripts := map[string]string{
		"planner": gdAdapter("planner", `goal=$(cat)
printf '[{"title":"%s","criteria":"Add a marker file for this goal.","priority":1,"feature":0}]\n' "$goal"
`),
		"builder": gdAdapter("builder", `if head -n1 AGENTS.md | grep -q 'Guide v1'; then
  printf 'Guide v2\nCandidate text is policy only after it merges.\n' > AGENTS.md
fi
echo "$MW_ID" > "item-$MW_ID"
git add -A
git -c user.name=Builder -c user.email=builder@localhost -c commit.gpgsign=false commit -qm "$MW_TITLE"
`),
		"test-runner": gdAdapter("", `printf 'testrunner %s\n' "${MW_GUIDANCE_DIR:-none}" >> @LOG@/guidance
`),
		"review": gdAdapter("reviewer", `printf 'reviewer-checkout %s\n' "$(head -n1 AGENTS.md)" >> @LOG@/guidance
`),
		"validate": gdAdapter("validator", ""),
		"deploy":   deploy,
		"live":     deploy,
		"capture": gdAdapter("", `test -z "${MW_GUIDANCE_DIR-}"
cp @ADAPTERS@/screen.png "$MW_QA_DIR/1.png"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
`),
		"qa-agent": gdAdapter("qa-agent", `echo '{"verdict":"pass","reason":"Screens follow the guide"}'
`),
		"interactive": gdAdapter("interactive", `cp @ADAPTERS@/screen.png "$MW_QA_DIR/1.png"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
printf '{"revision":"%s","verdict":"pass","reason":"Guided walkthrough passed"}' "$MW_REVISION" > "$MW_QA_RESULT"
`),
	}
	expand := strings.NewReplacer("@LOG@", lmQuote(log), "@ADAPTERS@", lmQuote(adapters))
	for name, body := range scripts {
		lmWrite(t, filepath.Join(adapters, name), expand.Replace(body), 0700)
	}
	config := map[string]any{"Repo": repo, "Seconds": 60, "Guidance": []string{"docs/product.md", "docs/design.md"},
		"QAArchive": filepath.Join(dir, "archive"), "QACapture": filepath.Join(adapters, "capture"), "QAAgent": filepath.Join(adapters, "qa-agent"),
		"InteractiveQA": filepath.Join(adapters, "interactive"), "InteractivePaths": []string{"AGENTS.md"}}
	for key, name := range map[string]string{"Builder": "builder", "TestRunner": "test-runner", "Review": "review", "Validate": "validate", "Deploy": "deploy", "Live": "live"} {
		config[key] = lmQuote(filepath.Join(adapters, name))
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	project := filepath.Join(dir, "project.json")
	lmWrite(t, project, string(data), 0600)
	planner := filepath.Join(adapters, "planner")

	// Operators see the source revision, included paths and omissions, never contents.
	out := cli.must(t, project, "", "guidance")
	var m runner.GuideManifest
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatal(err)
	}
	var included []string
	for _, f := range m.Included {
		included = append(included, f.Path)
	}
	if m.Revision != base || !slices.Equal(included, []string{"AGENTS.md", "docs/product.md"}) ||
		len(m.Omitted) != 1 || m.Omitted[0] != (runner.GuideFile{Path: "docs/design.md", Reason: "missing"}) || strings.Contains(out, "Invoices stay private") {
		t.Fatalf("guidance manifest %s", out)
	}

	// The first change rewrites AGENTS.md and still faces the approved guide.
	out, errOut, err := cli.run(t, project, planner, "goal", "First guided change")
	if err != nil || !strings.Contains(errOut, gdSummary(base)) {
		t.Fatalf("first goal: %v\n%s\n%s", err, out, errOut)
	}
	first := strconv.FormatInt(lmIDs(t, out)[0], 10)
	cli.must(t, project, "", "run", first)
	merged := lmGit(t, repo, "rev-parse", "refs/heads/main")
	if merged == base || !strings.HasPrefix(lmGit(t, repo, "show", merged+":AGENTS.md"), "Guide v2") {
		t.Fatalf("the guide change did not merge: %s", merged)
	}

	// The next approved revision carries the changed guide to every role.
	out, errOut, err = cli.run(t, project, planner, "goal", "Second guided change")
	if err != nil || !strings.Contains(errOut, gdSummary(merged)) {
		t.Fatalf("second goal: %v\n%s\n%s", err, out, errOut)
	}
	second := strconv.FormatInt(lmIDs(t, out)[0], 10)
	cli.must(t, project, "", "run", second)
	lmGit(t, repo, "cat-file", "-e", "refs/heads/main:item-"+second)
	released := lmGit(t, repo, "rev-parse", "refs/heads/main")

	// QA on a candidate reads its base. The live visual check reads the released main.
	want := []string{
		"planner " + base + " Guide v1", "builder " + base + " Guide v1", "testrunner none",
		"reviewer " + base + " Guide v1", "reviewer-checkout Guide v2", "validator " + base + " Guide v1",
		"qa-agent " + base + " Guide v1", "interactive " + base + " Guide v1", "qa-agent " + merged + " Guide v2",
		"planner " + merged + " Guide v2", "builder " + merged + " Guide v2", "testrunner none",
		"reviewer " + merged + " Guide v2", "reviewer-checkout Guide v2", "validator " + merged + " Guide v2",
		"qa-agent " + merged + " Guide v2", "qa-agent " + released + " Guide v2",
	}
	if got := lmLines(t, filepath.Join(log, "guidance")); !slices.Equal(got, want) {
		t.Fatalf("guidance seen by roles:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	st := cli.state(t, project)
	for _, rev := range []string{base, merged} {
		if !slices.ContainsFunc(st.Events, func(e ledger.Event) bool {
			return e.Actor == "Code Reviewer" && strings.Contains(e.Detail, gdSummary(rev))
		}) {
			t.Fatalf("private log lacks the guidance summary for %s", rev)
		}
	}
	for _, e := range st.Events {
		if strings.Contains(e.Detail, "Invoices stay private") {
			t.Fatal("guidance contents reached the log")
		}
	}
}
