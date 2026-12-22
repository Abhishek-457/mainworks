package runner

// Interactive candidate validation tests. Every test name starts with
// TestInteractive. Run them with:
//   MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run TestInteractive -v

import (
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

const interactiveScript = `#!/bin/sh -e
d="$(dirname "$0")"
test -d "$MW_SCENARIO_TREE/.git"
test "$MW_ENVIRONMENT" = candidate
test "$MW_QA_MAX_STEPS" -ge 1
test "$MW_QA_RUN_MS" -ge 60000
test ! -f "$d/down" || exit 3
test -f "$d/noshot" || cp "$d/screen.png" "$MW_QA_DIR/1.png"
test ! -f "$d/many" || for i in 2 3 4 5 6 7 8 9 10 11 12; do cp "$d/screen.png" "$MW_QA_DIR/$i.png"; done
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
cat "$MW_TEST_EVIDENCE" > "$d/evidence-out"
sed "s/REV/$MW_REVISION/" "$d/answer" > "$MW_QA_RESULT"
`

// interactiveWrapper installs a fake operator wrapper and a private archive.
func interactiveWrapper(t *testing.T, p *Project) string {
	t.Helper()
	dir := t.TempDir()
	pic, err := os.Create(filepath.Join(dir, "screen.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err = png.Encode(pic, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	pic.Close()
	p.InteractiveQA = filepath.Join(dir, "wrapper")
	p.QAArchive = filepath.Join(dir, "archive")
	if err = os.WriteFile(p.InteractiveQA, []byte(interactiveScript), 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func setAnswer(t *testing.T, dir, body string, markers ...string) {
	t.Helper()
	for _, name := range []string{"down", "noshot", "many"} {
		os.Remove(filepath.Join(dir, name))
	}
	for _, name := range markers {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "answer"), []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestInteractivePaths(t *testing.T) {
	changed := []string{"web/old.js", "webby/x.js", "styles.css", "api/invoice.go", "styles.css.map"}
	got := uxPaths(changed, []string{"web/", "styles.css"})
	if !slices.Equal(got, []string{"web/old.js", "styles.css"}) {
		t.Fatal(got)
	}
}

func TestInteractivePolicy(t *testing.T) {
	p, key := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	load := func(q Project) (string, error) {
		b, err := json.Marshal(q)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
		_, next, err := Load(path)
		return next, err
	}
	if next, err := load(p); err != nil || next != key {
		t.Fatal("unconfigured policy changed", err)
	}
	archive := filepath.Join(t.TempDir(), "archive")
	for _, bad := range []Project{
		{InteractiveQA: "qa/interactive", QAArchive: archive},
		{InteractiveQA: "/opt/qa/interactive"},
		{InteractiveQA: filepath.Join(p.Repo, "hooks", "interactive"), QAArchive: archive},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractivePaths: []string{"../web"}},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractivePaths: []string{"/web"}},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractivePaths: []string{"."}},
		{QAArchive: archive, InteractivePaths: []string{"web/"}},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractiveSteps: 61},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractiveMinutes: 31},
		{InteractiveQA: "/opt/qa/interactive", QAArchive: archive, InteractiveSteps: -1},
		{QAArchive: archive, InteractiveSteps: 20},
	} {
		q := p
		q.InteractiveQA, q.QAArchive, q.InteractivePaths = bad.InteractiveQA, bad.QAArchive, bad.InteractivePaths
		q.InteractiveSteps, q.InteractiveMinutes = bad.InteractiveSteps, bad.InteractiveMinutes
		if _, err := load(q); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	q := p
	q.InteractiveQA, q.QAArchive, q.InteractivePaths = "/opt/qa/interactive", archive, []string{"web/", "src/ui.tsx"}
	if next, err := load(q); err != nil || next == key {
		t.Fatal("interactive policy missing from project key", err)
	}
	before, _ := load(q)
	limited := q
	limited.InteractiveSteps, limited.InteractiveMinutes = 20, 15
	// The limits stay out of the policy key like LeadQA: raising them never
	// changes a check, so a held item can be retried under the new budget.
	if next, err := load(limited); err != nil || next != before {
		t.Fatal("interactive limits changed the project key", err, next, before)
	}
	if steps, run := limited.InteractiveLimits(); steps != 20 || run != 15*time.Minute {
		t.Fatal("configured limits", steps, run)
	}
	if steps, run := q.InteractiveLimits(); steps != 8 || run != 10*time.Minute {
		t.Fatal("default limits", steps, run)
	}
}

func TestInteractiveScope(t *testing.T) {
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	// A candidate that only deletes a file.
	tree := filepath.Join(t.TempDir(), "tree")
	if err = gitops.Checkout(ctx, p.Repo, base, tree); err != nil {
		t.Fatal(err)
	}
	listed, err := exec.Command("git", "-C", tree, "ls-files").Output()
	if err != nil {
		t.Fatal(err)
	}
	removed := strings.SplitN(strings.TrimSpace(string(listed)), "\n", 2)[0]
	for _, args := range [][]string{{"rm", "-q", "--", removed}, {"-c", "user.email=test@localhost", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "commit", "-qm", "Remove a tracked file"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = tree
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s %v", out, err)
		}
	}
	head, err := gitops.Submit(ctx, p.Repo, tree, base)
	if err != nil {
		t.Fatal(err)
	}
	a := ledger.Assignment{Work: ledger.Work{ID: 3, Title: "[UX] Remove a tracked file", Stage: "validation", Base: base, Candidate: head}}
	check := func(prefixes []string, want bool, hits ...string) {
		t.Helper()
		p.InteractivePaths = prefixes
		got, required, err := p.interactiveScope(ctx, a)
		if err != nil || required != want || !slices.Equal(got, hits) {
			t.Fatalf("%v %v %v", got, required, err)
		}
	}
	// Without the wrapper nothing changes, even for marked work.
	check([]string{removed}, false)
	p.InteractiveQA = "/opt/qa/interactive"
	check([]string{"no-such-dir/"}, true)
	check(nil, true)
	a.Title = "Remove a tracked file"
	check([]string{"no-such-dir/"}, false)
	check([]string{removed}, true, removed)
	a.Stage = "released"
	check([]string{removed}, false)
}

func TestInteractiveQA(t *testing.T) {
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	dir := interactiveWrapper(t, &p)
	if err = os.MkdirAll(p.QAArchive, 0700); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Join(dir, "not-a-directory")
	if err = os.WriteFile(blocker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	pass := `{"revision":"REV","verdict":"pass","reason":"Download works"}`
	flows := map[string]map[string]ledger.SuiteProof{"checkout": {"unit": {Status: "passed", Cases: 2, Assertions: []string{"simulated-outage"}}}}
	missing := `{"status":"missing","work":9,"revision":"` + base + `"}`
	for _, tc := range []struct {
		name, answer, want string
		candidate, archive string
		markers            []string
		visual             bool
		match              string
		testFlows          map[string]map[string]ledger.SuiteProof
		evidence           string
		steps              int
	}{
		{name: "pass", answer: pass, evidence: missing},
		{name: "matched evidence", answer: pass, match: "matched", testFlows: flows,
			evidence: `{"status":"matched","work":9,"revision":"` + base + `","flows":{"checkout":{"unit":{"status":"passed","cases":2,"assertions":["simulated-outage"]}}}}`},
		{name: "stale evidence", answer: pass, match: "stale", testFlows: flows, evidence: `{"status":"stale","work":9,"revision":"` + base + `"}`},
		{name: "pass beside visual QA", answer: pass, visual: true, evidence: missing},
		{name: "fail", answer: `{"revision":"REV","verdict":"fail","reason":"Button clipped"}`, want: "failed", visual: true},
		{name: "blocked", answer: `{"revision":"REV","verdict":"blocked","reason":"Login failed"}`, want: "attention", visual: true},
		{name: "stale revision", answer: `{"revision":"0000000000000000000000000000000000000000","verdict":"pass","reason":"ok"}`, want: "attention"},
		{name: "no reason", answer: `{"revision":"REV","verdict":"pass","reason":" "}`, want: "attention"},
		{name: "unknown verdict", answer: `{"revision":"REV","verdict":"maybe","reason":"ok"}`, want: "attention"},
		{name: "no screenshots", answer: pass, want: "attention", markers: []string{"noshot"}},
		{name: "unavailable", answer: pass, want: "attention", markers: []string{"down"}},
		{name: "missing candidate", answer: pass, want: "attention", candidate: strings.Repeat("0", 40)},
		{name: "archive unavailable", answer: pass, want: "attention", archive: blocker},
		{name: "more than eight steps", answer: pass, markers: []string{"many"}, steps: 12},
		{name: "beyond the step limit", answer: pass, want: "attention", markers: []string{"many"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setAnswer(t, dir, tc.answer, tc.markers...)
			os.Remove(filepath.Join(dir, "evidence-out"))
			q := p
			q.InteractiveSteps = tc.steps
			if tc.archive != "" {
				q.QAArchive = tc.archive
			}
			a := ledger.Assignment{Work: ledger.Work{ID: 9, Epoch: 4, Title: "[UX] Download", Stage: "validation", Base: base, Candidate: base},
				TestMatch: tc.match, TestFlows: tc.testFlows}
			if tc.candidate != "" {
				a.Candidate = tc.candidate
			}
			r := ledger.Result{Outcome: "retry"}
			visual := &ledger.QARecord{Files: []string{"1.png"}, Verdict: "pass", Reason: "Looks right"}
			if tc.visual {
				shared, err := os.MkdirTemp(p.QAArchive, "work-9-")
				if err != nil {
					t.Fatal(err)
				}
				r.QA, r.QAPath = visual, filepath.Base(shared)
			}
			err := q.interactiveQA(ctx, a, &r, []string{"web/app.js"})
			got := r.Interactive
			// The runner wrote the bounded evidence for this work item and exact
			// candidate, and the wrapper received its path. Stale or missing proof
			// keeps its status and carries no receipts.
			recorded, readErr := os.ReadFile(filepath.Join(dir, "evidence-out"))
			wantEvidence := tc.evidence
			if wantEvidence == "" {
				wantEvidence = fmt.Sprintf(`{"status":"missing","work":9,"revision":%q}`, a.Candidate)
			}
			if tc.candidate != "" || slices.Contains(tc.markers, "down") {
				if readErr == nil {
					t.Fatal("a run that never started received evidence")
				}
			} else if readErr != nil || string(recorded) != wantEvidence {
				t.Fatalf("test evidence was not passed as written: %v %s want %s", readErr, recorded, wantEvidence)
			}
			if got == nil || strings.TrimSpace(got.Reason) == "" {
				t.Fatalf("attempt left no interactive record: %v %+v", err, r)
			}
			if tc.visual && (r.QA != visual || r.QA.Verdict != "pass" || r.QA.Reason != "Looks right" || len(r.QA.Files) != 1) {
				t.Fatalf("interactive QA changed the visual record: %+v", r.QA)
			}
			for _, name := range got.Files {
				if !strings.HasPrefix(name, "interactive-") {
					t.Fatal("media can collide with visual QA", name)
				}
				if _, err := os.Stat(filepath.Join(q.QAArchive, r.QAPath, name)); err != nil {
					t.Fatal(err)
				}
			}
			switch tc.want {
			case "":
				if err != nil || got.Verdict != "pass" || r.Outcome != "retry" || r.Attention != "" || !slices.Contains(got.Files, "interactive-1.png") {
					t.Fatalf("%v %+v %+v", err, r, got)
				}
				if tc.steps > 0 && !slices.Contains(got.Files, "interactive-12.png") {
					t.Fatal("a journey beyond eight steps lost its screenshots", got.Files)
				}
			case "failed":
				if err == nil || r.Outcome != "failed" || got.Verdict != "fail" || r.Attention != "" {
					t.Fatalf("a defect needs rework: %v %+v %+v", err, r, got)
				}
			default:
				if err == nil || r.Outcome != tc.want || got.Verdict != "blocked" || !strings.Contains(r.Attention, "mw qa-retry 9 4") {
					t.Fatalf("expected a hold for a person: %v %+v %+v", err, r, got)
				}
				if tc.name == "blocked" && !slices.Contains(got.Files, "interactive-1.png") {
					t.Fatal("blocked attempt lost its screenshots", got.Files)
				}
			}
		})
	}
}

func TestInteractiveAttention(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	dir := interactiveWrapper(t, &p)
	p.InteractivePaths = []string{"web/"}
	p.Builder = `mkdir -p web
printf '%s' "$MW_TITLE" > web/app.js
git add web/app.js
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`
	p.TestRunner, p.Review, p.Validate = "true", `test -n "$MW_SUBMISSION"`, "true"
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Invoice download button", "The download button saves the invoice", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	step := func(want string) {
		t.Helper()
		r, err := p.Step(ctx, s, w.ID)
		if err != nil || r.Outcome != want {
			t.Fatalf("%s: %+v %v", want, r, err)
		}
	}
	setAnswer(t, dir, `{"revision":"REV","verdict":"blocked","reason":"Sign-in page unavailable"}`)
	for _, outcome := range []string{"passed", "passed", "passed", "attention"} {
		step(outcome)
	}
	held, err := s.Preview(ctx, w.ID)
	if err != nil || held.Stage != "validation" || !strings.Contains(held.Attention, "mw qa-retry") {
		t.Fatalf("%v %+v", err, held)
	}
	if _, err = p.Step(ctx, s, w.ID); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("held work was claimed without a person", err)
	}
	work, err := s.FollowUp(ctx)
	if err != nil || !slices.ContainsFunc(work, func(f ledger.Work) bool { return f.ID == w.ID && f.Attention != "" }) {
		t.Fatal("mw attention cannot list the held item", err)
	}
	state, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var stop ledger.Event
	for _, e := range state.Events {
		if e.WorkID == w.ID && e.Action == "attention" {
			stop = e
		}
	}
	if stop.Interactive == nil || stop.Interactive.Verdict != "blocked" || stop.Interactive.Reason != "Sign-in page unavailable" || !slices.Contains(stop.Interactive.Files, "interactive-1.png") {
		t.Fatalf("attempt not recorded: %+v", stop)
	}
	stored, err := s.QAPath(ctx, stop.ID, "interactive-1.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(p.QAArchive, stored, "interactive-1.png")); err != nil {
		t.Fatal(err)
	}
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch-1, "Restarted the preview"); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("stale retry accepted", err)
	}
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch, "Restarted the preview"); err != nil {
		t.Fatal(err)
	}
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch, "Again"); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("repeated retry accepted", err)
	}
	setAnswer(t, dir, `{"revision":"REV","verdict":"pass","reason":"Download saves the invoice"}`)
	step("passed")
	got, err := s.Preview(ctx, w.ID)
	if err != nil || got.Stage != "approved" || got.Attention != "" || got.Candidate != held.Candidate {
		t.Fatalf("%v %+v", err, got)
	}
	// Both attempts keep their own evidence after the rerun.
	state, err = s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var passed ledger.Event
	for _, e := range state.Events {
		if e.WorkID == w.ID && e.Action == "passed" && e.Stage == "approved" {
			passed = e
		}
	}
	if passed.Interactive == nil || passed.Interactive.Verdict != "pass" || !slices.Contains(passed.Interactive.Files, "interactive-1.png") {
		t.Fatalf("passing attempt not recorded: %+v", passed)
	}
	for _, e := range []ledger.Event{stop, passed} {
		dir, err := s.QAPath(ctx, e.ID, "interactive-1.png")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = os.Stat(filepath.Join(p.QAArchive, dir, "interactive-1.png")); err != nil {
			t.Fatal("evidence was not retained", err)
		}
	}
	if again, _ := s.QAPath(ctx, passed.ID, "interactive-1.png"); again == stored {
		t.Fatal("the rerun overwrote the held attempt's evidence")
	}
}

// realPage is the fixture page the real-browser test serves for every path.
const realPage = `<!doctype html><title>Inbox</title><main><h1>Inbox</h1>
<button onclick="this.hidden=true;details.hidden=false">Open details</button>
<section id=details hidden><p>Translated</p><button>Close details</button></section></main>`

// TestInteractiveRealBrowser runs one validation attempt end to end: the
// Coordinator writes the Test Runner evidence, the shipped
// qa-interactive-wrapper.cjs checks it and starts a fixture preview, and the
// real qa-interactive.cjs drives Chromium with an offline scripted model. It
// needs node, Playwright and a Chromium, through CHROMIUM as in the offline
// browser harness or Playwright's own, and skips without them.
func TestInteractiveRealBrowser(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("needs node")
	}
	scripts, err := filepath.Abs(filepath.Join("..", "..", "scripts"))
	if err != nil {
		t.Fatal(err)
	}
	system := os.Getenv("CHROMIUM")
	browsers := os.Getenv("PLAYWRIGHT_BROWSERS_PATH")
	if browsers == "" {
		home, _ := os.UserHomeDir()
		browsers = filepath.Join(home, ".cache", "ms-playwright")
	}
	probe := exec.Command(node, "-e", `const { chromium } = require('playwright')
if (!process.env.CHROMIUM && !require('node:fs').existsSync(chromium.executablePath())) process.exit(3)`)
	probe.Dir = scripts
	probe.Env = append(os.Environ(), "PLAYWRIGHT_BROWSERS_PATH="+browsers)
	if probe.Run() != nil {
		t.Skip("needs Playwright and a Chromium: set CHROMIUM or install Playwright's Chromium")
	}
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	write := func(name, body string, mode os.FileMode) string {
		t.Helper()
		file := filepath.Join(dir, name)
		if err := os.WriteFile(file, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		return file
	}
	js := func(v any) string {
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	sh := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
	launcher := write("start-preview", "#!"+node+`
const http = require('node:http')
const page = `+js(realPage)+`
const server = http.createServer((req, res) => {
  if (req.url === '/api/version') return res.end(JSON.stringify({ revision: process.env.MW_REVISION }))
  res.setHeader('content-type', 'text/html')
  res.end(page)
})
server.listen(0, '127.0.0.1', () => process.stdout.write('http://127.0.0.1:' + server.address().port + '\n'))
`, 0700)

	defect := filepath.Join(dir, "defect")
	model := write("explore", "#!"+node+`
const fs = require('node:fs')
const brief = JSON.parse(fs.readFileSync(0, 'utf8'))
const find = label => brief.actions.findIndex(action => action.label === label)
const verdict = fs.existsSync(`+js(defect)+`) ? { action: 'fail', reason: 'The translation toggle is clipped' }
  : { action: 'pass', reason: 'Translation toggled on' }
process.stdout.write(JSON.stringify(find('Close details') >= 0 ? verdict : { action: 'click', target: find('Open details') }))
`, 0700)

	var chromium any
	if system != "" {
		chromium = system
	}
	driver := write("driver.cjs", `const real = `+js(filepath.Join(scripts, "qa-interactive.cjs"))+`, system = `+js(chromium)+`
const { chromium } = require('node:module').createRequire(real)('playwright')
if (system) {
  const launch = chromium.launch.bind(chromium)
  chromium.launch = async options => {
    if (options?.chromiumSandbox !== true) throw Error('Driver must request the Chromium sandbox')
    const browser = await launch({ ...options, executablePath: system, chromiumSandbox: false })
    const newContext = browser.newContext.bind(browser)
    browser.newContext = ({ recordVideo, ...rest } = {}) => newContext(rest)
    return browser
  }
}
require(real)
`, 0600)

	flow, suite := "inbox-translate", "inbox-translate.spec.ts"

	scenarios := write("scenarios.json", js(map[string]any{"version": 1, "fixtures": []string{"inbox"}, "default": "inbox",
		"scenarios": map[string]any{"inbox": map[string]any{"fixture": "inbox", "path": "/settings", "asserts": []map[string]string{
			{"flow": flow, "suite": suite, "assertion": "simulated-outage"}, {"flow": flow, "suite": suite, "assertion": "budget-denial"}}}}}), 0600)
	fixtures := filepath.Join(dir, "fixtures")
	if err = os.MkdirAll(filepath.Join(fixtures, "inbox"), 0700); err != nil {
		t.Fatal(err)
	}
	p.InteractiveQA = write("interactive", fmt.Sprintf("#!/bin/sh\nexport PLAYWRIGHT_BROWSERS_PATH=%s\nexec %s %s --launcher %s --model %s --scenarios %s --fixtures %s --driver %s\n",
		sh(browsers), sh(node), sh(filepath.Join(scripts, "qa-interactive-wrapper.cjs")), sh(launcher), sh(model), sh(scenarios), sh(fixtures), sh(driver)), 0700)
	p.QAArchive = filepath.Join(dir, "archive")
	proof := func(assertions ...string) map[string]map[string]ledger.SuiteProof {
		return map[string]map[string]ledger.SuiteProof{flow: {suite: {Status: "passed", Cases: 3, Assertions: assertions}}}
	}
	all := proof("budget-denial", "simulated-outage", "toggle-visible")
	for _, tc := range []struct {
		name, match, want string
		flows             map[string]map[string]ledger.SuiteProof
		defect            bool
	}{
		{name: "matched assertions", match: "matched", flows: all, want: "pass"},
		{name: "only an ordinary assertion", match: "matched", flows: proof("toggle-visible"), want: "inconclusive"},
		{name: "one of two fixture assertions", match: "matched", flows: proof("simulated-outage", "toggle-visible"), want: "inconclusive"},
		{name: "stale", match: "stale", want: "inconclusive"},
		{name: "missing", want: "inconclusive"},
		{name: "failing visible flow", match: "matched", flows: all, defect: true, want: "fail"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			os.Remove(defect)
			if tc.defect {
				write("defect", "", 0600)
			}
			a := ledger.Assignment{Work: ledger.Work{ID: 152, Epoch: 1, Title: "[UX] Translate the inbox", Criteria: "The toggle translates the inbox at 390 and 1280 px",
				Stage: "validation", Base: base, Candidate: base}, TestMatch: tc.match, TestFlows: tc.flows}
			r := ledger.Result{Outcome: "retry"}
			err := p.interactiveQA(ctx, a, &r, []string{"web/inbox.js"})
			got := r.Interactive
			if got == nil {
				t.Fatalf("no interactive record: %v %s", err, r.Detail)
			}
			switch tc.want {
			case "pass":
				// Without a video the wrapper blocks only after the driver passed.
				video := system != "" && got.Verdict == "blocked" && got.Reason == "A pass requires a video recording"
				if !video && (err != nil || got.Verdict != "pass") {
					t.Fatalf("matched proof did not pass: %v %+v\n%s", err, got, r.Detail)
				}
			case "inconclusive":
				if err == nil || r.Outcome != "attention" || got.Verdict != "blocked" || !strings.HasPrefix(got.Reason, "Automated proof is ") {
					t.Fatalf("unproven assertions were not held: %v %+v\n%s", err, got, r.Detail)
				}
				if tc.name == "one of two fixture assertions" && (!strings.Contains(got.Reason, "budget-denial") || strings.Contains(got.Reason, "simulated-outage")) {
					t.Fatalf("wrong unproven assertion: %s", got.Reason)
				}
			case "fail":
				if err == nil || r.Outcome != "failed" || got.Verdict != "fail" {
					t.Fatalf("a visible defect did not fail: %v %+v\n%s", err, got, r.Detail)
				}
			}
		})
	}
}
// TestInteractivePackagedUpgrade runs the released qa-interactive-wrapper.cjs through an
// operator wrapper from an earlier release, written as docs/qa.md shows and left unchanged.
// The engine passes the project's limits and archives a journey longer than eight steps.
func TestInteractivePackagedUpgrade(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("the packaged wrapper needs node")
	}
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	dir := interactiveWrapper(t, &p)
	packaged := filepath.Join(dir, "qa")
	if err = os.Mkdir(packaged, 0700); err != nil {
		t.Fatal(err)
	}
	install := func(name, body string) string {
		t.Helper()
		path := filepath.Join(packaged, name)
		if err := os.WriteFile(path, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	released, err := os.ReadFile(filepath.Join("..", "..", "scripts", "qa-interactive-wrapper.cjs"))
	if err != nil {
		t.Fatal(err)
	}
	wrapper := install("qa-interactive-wrapper.cjs", string(released))
	limits := filepath.Join(dir, "limits.json")
	// A fixture stands in for the driver beside the wrapper. It writes one screenshot per allowed step.
	install("qa-interactive.cjs", fmt.Sprintf(`const fs = require('node:fs'), path = require('node:path')
const { MW_QA_DIR, MW_QA_MAX_STEPS, MW_QA_RUN_MS, MW_OBSERVED_REVISION } = process.env
fs.writeFileSync(%q, JSON.stringify({ steps: MW_QA_MAX_STEPS, run: MW_QA_RUN_MS }))
for (let n = 1; n <= Number(MW_QA_MAX_STEPS); n++) fs.copyFileSync(%q, path.join(MW_QA_DIR, n + '.png'))
fs.writeFileSync(path.join(MW_QA_DIR, 'run.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]))
fetch(new URL(process.argv[2]).origin + '/api/version').then(response => response.json()).then(({ revision }) => {
  fs.writeFileSync(MW_OBSERVED_REVISION, revision)
  console.log(JSON.stringify({ verdict: 'pass', reason: 'Completed ' + MW_QA_MAX_STEPS + ' steps' }))
})
`, limits, filepath.Join(dir, "screen.png")))

	launcher := install("start-preview", "#!"+node+`
const server = require('node:http').createServer((req, res) => res.end(JSON.stringify({ revision: process.env.MW_REVISION })))
server.listen(0, '127.0.0.1', () => process.stdout.write('http://127.0.0.1:' + server.address().port + '\n'))
`)
	model := install("explore", "#!/bin/sh\nexit 75\n")
	// The operator wrapper from an earlier release, unchanged.
	p.InteractiveQA = filepath.Join(dir, "interactive")
	operator := fmt.Sprintf("#!/bin/sh\nexport PLAYWRIGHT_BROWSERS_PATH=%s\nexec %s %s --launcher %s --model %s --path /\n", filepath.Join(packaged, "browsers"), node, wrapper, launcher, model)
	if err = os.WriteFile(p.InteractiveQA, []byte(operator), 0700); err != nil {
		t.Fatal(err)
	}
	p.InteractiveSteps = 12
	a := ledger.Assignment{Work: ledger.Work{ID: 9, Epoch: 4, Title: "[UX] Profile form", Stage: "validation", Base: base, Candidate: base}}
	r := ledger.Result{Outcome: "retry"}
	if err = p.interactiveQA(ctx, a, &r, nil); err != nil || r.Interactive == nil || r.Interactive.Verdict != "pass" {
		t.Fatalf("%v %+v\n%s", err, r.Interactive, r.Detail)
	}
	for _, name := range []string{"interactive-1.png", "interactive-12.png", "interactive-run.webm"} {
		if !slices.Contains(r.Interactive.Files, name) {
			t.Fatal("missing archived", name, r.Interactive.Files)
		}
		if _, err := os.Stat(filepath.Join(p.QAArchive, r.QAPath, name)); err != nil {
			t.Fatal(err)
		}
	}
	var seen struct{ Steps, Run string }
	data, err := os.ReadFile(limits)
	if err != nil || json.Unmarshal(data, &seen) != nil || seen.Steps != "12" || seen.Run != "600000" {
		t.Fatal("the packaged wrapper did not pass the project's limits", seen, err)
	}
}

// TestInteractiveLimitRetry raises the run limits while an item is held at a
// blocked browser QA run and retries it, as docs/qa.md tells the operator. The
// limits stay out of the policy key, so the fresh command's Bind accepts the
// changed project and the rerun archives the longer journey.
func TestInteractiveLimitRetry(t *testing.T) {
	url := pgtest.URL(t)
	p, _ := fixture(t)
	ctx := t.Context()
	dir := interactiveWrapper(t, &p) // Sets the wrapper and archive paths.
	pristine := p                    // The configured project, before this test changes commands.
	// Both runs share one command configuration; only the step limit differs.
	configured := func(steps int) Project {
		q := pristine
		q.InteractivePaths = []string{"web/"}
		q.Builder = `mkdir -p web
printf '%s' "$MW_TITLE" > web/app.js
git add web/app.js
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`
		q.TestRunner, q.Review, q.Validate = "true", `test -n "$MW_SUBMISSION"`, "true"
		q.InteractiveSteps = steps
		return q
	}
	written := func(q Project) (Project, string) {
		t.Helper()
		b, err := json.Marshal(q)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "project.json")
		if err := os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
		loaded, next, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		return loaded, next
	}
	// The limits stay out of the policy key: only the check configuration counts.
	p, key := written(configured(0))
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Invoice download button", "The download button saves the invoice", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	// The first run stops at the default limit and holds the item.
	setAnswer(t, dir, `{"revision":"REV","verdict":"blocked","reason":"Step limit of 8 reached on the settings journey"}`)
	for _, want := range []string{"passed", "passed", "passed", "attention"} {
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != want {
			t.Fatalf("%s: %+v %v", want, r, err)
		}
	}
	held, err := s.Preview(ctx, w.ID)
	if err != nil || held.Stage != "validation" || !strings.Contains(held.Attention, "mw qa-retry") {
		t.Fatalf("%v %+v", err, held)
	}
	// A fresh mw qa-retry loads the raised project and binds it while the item is held.
	p2, key2 := written(configured(12))
	if key2 != key {
		t.Fatal("raising the run limits changed the policy key", key, key2)
	}
	s2, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if err = s2.Bind(ctx, p2.Repo); err != nil {
		t.Fatal("the raised limits could not be bound while work is held", err)
	}
	// The retry runs under the new limit and archives twelve screenshots.
	setAnswer(t, dir, `{"revision":"REV","verdict":"pass","reason":"Completed the settings journey"}`, "many")
	if err = s2.ResolveAttention(ctx, w.ID, held.Epoch, "Raised InteractiveSteps to 12"); err != nil {
		t.Fatal(err)
	}
	r, err := p2.Step(ctx, s2, w.ID)
	if err != nil || r.Outcome != "passed" {
		t.Fatalf("%+v\n%s\n%v", r, r.Detail, err)
	}
	if !slices.Contains(r.Interactive.Files, "interactive-12.png") {
		t.Fatal("the raised limit lost the long journey", r.Interactive.Files)
	}
}
