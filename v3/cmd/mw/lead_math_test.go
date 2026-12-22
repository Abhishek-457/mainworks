package main

import (
	"bytes"
	"encoding/json"
	"errors"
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
)

// The program under delivery. The fixture bug loses the sign of a product.
const lmGoodCalc = `import sys


def calc(op, a, b):
    a, b = int(a), int(b)
    return {"add": a + b, "sub": a - b, "mul": a * b}[op]


if __name__ == "__main__":
    print(calc(*sys.argv[1:4]))
`

var lmBadCalc = strings.Replace(lmGoodCalc, `"mul": a * b`, `"mul": abs(a * b)`, 1)

const (
	lmTitle    = "Signed integer calculator"
	lmCriteria = "calc.py prints add, sub or mul of two signed integers. Mixed signs must match exact integer arithmetic."
)

// Frozen tests on main. The Code Reviewer rejects any change outside calc.py.
const lmSeedTests = `from calc import calc

assert calc("add", "2", "3") == 5
assert calc("add", "-7", "4") == -3
assert calc("sub", "-2", "-9") == 7
assert calc("mul", "-2", "3") == -6
assert calc("mul", "-4", "-5") == 20
print("calc tests passed")
`

// A trusted oracle outside the repository. It runs the program as a separate
// process and compares each answer with exact integer arithmetic.
const lmOracle = `import random
import subprocess
import sys

program = sys.argv[1]
rng = random.Random(1729)
pairs = [(-3, 5), (4, -9), (-6, -2), (0, -1), (7, 0), (2**40, -(2**33))]
pairs += [(rng.randint(-10**6, 10**6), rng.randint(-10**6, 10**6)) for _ in range(6)]
assert any(a * b < 0 for a, b in pairs) and any(a < 0 and b < 0 for a, b in pairs)
exact = {"add": lambda a, b: a + b, "sub": lambda a, b: a - b, "mul": lambda a, b: a * b}
for a, b in pairs:
    for op, answer in exact.items():
        run = subprocess.run([sys.executable, "-B", program, op, str(a), str(b)], capture_output=True, text=True, timeout=20)
        if run.returncode != 0 or run.stdout.strip() != str(answer(a, b)):
            print(f"{op} {a} {b}: expected {answer(a, b)}, got {run.stdout.strip()!r} {run.stderr.strip()[-200:]!r}")
            sys.exit(1)
print(f"oracle matched {len(pairs) * len(exact)} signed cases")
`

// Deterministic offline adapters. Each records its role so the test can
// prove it actually ran. @NAME@ placeholders become quoted fixture paths.
const lmPlanner = `#!/bin/sh
set -eu
echo planner >> @LOG@/roles
cat > @LOG@/planner-goal
printf '%s' "$MW_REVISION" > @LOG@/planner-revision
test -f test_calc.py
cat <<'JSON'
@PLAN@
JSON
`

const lmTestRunner = `#!/bin/sh
set -u
python3 -B test_calc.py
status=$?
echo "testrunner $status" >> @LOG@/roles
exit $status
`

const lmReview = `#!/bin/sh
set -eu
test "$(git diff --name-only "$MW_BASE" HEAD)" = calc.py
git diff --check "$MW_BASE" HEAD
grep -Fq "$MW_REVISION" "$MW_TEST_REPORT"
echo reviewer >> @LOG@/roles
`

const lmValidate = `#!/bin/sh
set -eu
test -z "${MW_DATABASE_URL-}"
python3 -B @ORACLE@ "$PWD/calc.py"
echo validator >> @LOG@/roles
`

const lmDeploy = `#!/bin/sh
set -eu
d=@RELEASES@
mkdir -p "$d"
if ! test -d "$d/$MW_REVISION"; then
  stage=$(mktemp -d "$d/stage.XXXXXX")
  cp calc.py "$stage/calc.py"
  git rev-parse HEAD > "$stage/.revision"
  mv "$stage" "$d/$MW_REVISION"
fi
ln -sfn "$MW_REVISION" "$d/current.next"
mv -Tf "$d/current.next" "$d/current"
cat "$d/current/.revision" > "$MW_OBSERVED_REVISION"
echo deployer >> @LOG@/roles
`

const lmLive = `#!/bin/sh
set -eu
cd @RELEASES@/current
python3 -B @ORACLE@ "$PWD/calc.py"
cat .revision > "$MW_OBSERVED_REVISION"
echo live >> @LOG@/roles
`

const lmLead = `#!/bin/sh
set -eu
cat >> @LOG@/lead.jsonl
echo >> @LOG@/lead.jsonl
echo retry
`

// lmBuilder always submits the sign bug first. With repair it fixes the
// bug when the Coordinator supplies the rejected submission for rework.
func lmBuilder(repair bool) string {
	fixed := "false"
	if repair {
		fixed = `test -d "$HOME/previous"`
	}
	return `#!/bin/sh
set -eu
test -z "${MW_DATABASE_URL-}"
echo builder >> @LOG@/roles
printf '%s' "$MW_CRITERIA" > @LOG@/builder-criteria
if ` + fixed + `; then
cat > calc.py <<'PY'
` + lmGoodCalc + `PY
else
cat > calc.py <<'PY'
` + lmBadCalc + `PY
fi
git add calc.py
git -c user.name=Builder -c user.email=builder@localhost -c commit.gpgsign=false commit -qm "$MW_TITLE"
`
}

type lmFixture struct {
	root, repo, project, log, releases, oracle, planner, base string
}

func lmQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func lmGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func lmWrite(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func lmRead(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// lmLines returns the nonempty lines of a log, or none when it is absent.
func lmLines(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	if text := strings.TrimSpace(string(data)); text != "" {
		return strings.Split(text, "\n")
	}
	return nil
}

func lmRunOracle(oracle, program string) (string, error) {
	out, err := exec.Command("python3", "-B", oracle, program).CombinedOutput()
	return string(out), err
}

// newLMFixture creates a temporary Git main with frozen tests, the adapters
// and an operator-owned project file outside the repository.
func newLMFixture(t *testing.T, root string, repair, lead bool) lmFixture {
	t.Helper()
	f := lmFixture{root: root, repo: filepath.Join(root, "repo.git"), project: filepath.Join(root, "project.json"),
		log: filepath.Join(root, "log"), releases: filepath.Join(root, "releases")}
	adapters := filepath.Join(root, "adapters")
	seed := filepath.Join(root, "seed")
	for _, d := range []string{f.log, adapters, seed} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	lmGit(t, seed, "init", "-q", "-b", "main")
	lmWrite(t, filepath.Join(seed, "README"), "Signed calculator fixture\n", 0600)
	lmWrite(t, filepath.Join(seed, "test_calc.py"), lmSeedTests, 0600)
	lmGit(t, seed, "add", ".")
	lmGit(t, seed, "-c", "user.name=Seed", "-c", "user.email=seed@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "Frozen calculator tests")
	lmGit(t, root, "clone", "-q", "--bare", seed, f.repo)
	f.base = lmGit(t, f.repo, "rev-parse", "refs/heads/main")
	f.oracle = filepath.Join(adapters, "oracle.py")
	f.planner = filepath.Join(adapters, "planner")
	lmWrite(t, f.oracle, lmOracle, 0600)
	plan, err := json.Marshal([]map[string]any{{"title": lmTitle, "criteria": lmCriteria, "priority": 1, "feature": 0}})
	if err != nil {
		t.Fatal(err)
	}
	expand := strings.NewReplacer("@LOG@", lmQuote(f.log), "@RELEASES@", lmQuote(f.releases), "@ORACLE@", lmQuote(f.oracle), "@PLAN@", string(plan))
	scripts := map[string]string{"planner": lmPlanner, "builder": lmBuilder(repair), "test-runner": lmTestRunner,
		"review": lmReview, "validate": lmValidate, "deploy": lmDeploy, "live": lmLive}
	if lead {
		scripts["lead"] = lmLead
	}
	for name, body := range scripts {
		lmWrite(t, filepath.Join(adapters, name), expand.Replace(body), 0700)
	}
	config := map[string]any{"Repo": f.repo, "Seconds": 60}
	for key, name := range map[string]string{"Builder": "builder", "TestRunner": "test-runner", "Review": "review", "Validate": "validate", "Deploy": "deploy", "Live": "live"} {
		config[key] = lmQuote(filepath.Join(adapters, name))
	}
	if lead {
		config["LeadFollowUp"] = filepath.Join(adapters, "lead")
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	lmWrite(t, f.project, string(data), 0600)
	return f
}

// leadCLI runs the real mw binary with only the variables an operator sets.
type leadCLI struct{ bin, db, home string }

func (c leadCLI) run(t *testing.T, project, planner string, args ...string) (string, string, error) {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), c.bin, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + c.home, "MW_DATABASE_URL=" + c.db, "MW_PROJECT=" + project}
	if planner != "" {
		cmd.Env = append(cmd.Env, "MW_PLANNER="+planner)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func (c leadCLI) must(t *testing.T, project, planner string, args ...string) string {
	t.Helper()
	out, errOut, err := c.run(t, project, planner, args...)
	if err != nil {
		t.Fatalf("mw %s: %v\n%s\n%s", strings.Join(args, " "), err, out, errOut)
	}
	return out
}

func (c leadCLI) state(t *testing.T, project string) ledger.State {
	t.Helper()
	var st ledger.State
	if err := json.Unmarshal([]byte(c.must(t, project, "", "state")), &st); err != nil {
		t.Fatal(err)
	}
	return st
}

func (c leadCLI) work(t *testing.T, project string, id int64) (ledger.State, ledger.Work) {
	t.Helper()
	st := c.state(t, project)
	for _, w := range st.Work {
		if w.ID == id {
			return st, w
		}
	}
	t.Fatalf("work %d missing from %+v", id, st.Work)
	return st, ledger.Work{}
}

func lmCount(st ledger.State, actor, action string) int {
	n := 0
	for _, e := range st.Events {
		if e.Actor == actor && (action == "" || e.Action == action) {
			n++
		}
	}
	return n
}

func lmIDs(t *testing.T, out string) []int64 {
	t.Helper()
	var ids []int64
	if err := json.Unmarshal([]byte(out), &ids); err != nil || len(ids) != 1 {
		t.Fatalf("expected one planned item, got %q %v", out, err)
	}
	return ids
}

// TestLeadMathDelivery drives the real mw CLI through the Lead path on a
// temporary Git main and disposable PostgreSQL with deterministic offline
// adapters. No model, network or production data is used.
func TestLeadMathDelivery(t *testing.T) {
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
	if err = os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	cli := leadCLI{bin: bin, db: db, home: home}
	f := newLMFixture(t, filepath.Join(dir, "math"), true, false)

	// The oracle never imports the candidate. It rejects the sign bug and accepts the repair.
	if lmBadCalc == lmGoodCalc {
		t.Fatal("fixture bug missing")
	}
	for _, c := range []struct {
		name, code string
		ok         bool
	}{{"bad", lmBadCalc, false}, {"good", lmGoodCalc, true}} {
		program := filepath.Join(dir, "probe", c.name, "calc.py")
		lmWrite(t, program, c.code, 0600)
		out, err := lmRunOracle(f.oracle, program)
		var exit *exec.ExitError
		if c.ok && err != nil || !c.ok && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
			t.Fatalf("oracle on %s program: %v\n%s", c.name, err, out)
		}
	}

	// A fresh goal without a configured planner fails and creates no work.
	const goal = "Ship a calculator for signed integers"
	if out, errOut, err := cli.run(t, f.project, "", "goal", goal); err == nil || !strings.Contains(errOut, "MW_PLANNER") {
		t.Fatalf("goal without a planner: %v\n%s\n%s", err, out, errOut)
	}
	if st := cli.state(t, f.project); len(st.Work) != 0 || len(lmLines(t, filepath.Join(f.log, "roles"))) != 0 {
		t.Fatalf("work or roles without a planner: %+v", st.Work)
	}

	// With the planner configured, the goal becomes exactly one item, also on repeat.
	ids := lmIDs(t, cli.must(t, f.project, f.planner, "goal", goal))
	if again := lmIDs(t, cli.must(t, f.project, f.planner, "goal", goal)); !slices.Equal(ids, again) {
		t.Fatalf("repeated goal planned again: %v %v", ids, again)
	}
	if roles := lmLines(t, filepath.Join(f.log, "roles")); !slices.Equal(roles, []string{"planner"}) {
		t.Fatalf("planner calls: %v", roles)
	}
	if got := lmRead(t, filepath.Join(f.log, "planner-goal")); got != goal {
		t.Fatalf("planner goal %q", got)
	}
	if got := lmRead(t, filepath.Join(f.log, "planner-revision")); got != f.base {
		t.Fatalf("planner revision %q, main %s", got, f.base)
	}
	criteria := "Goal: " + goal + "\n" + lmCriteria
	st, w := cli.work(t, f.project, ids[0])
	if len(st.Work) != 1 || w.Goal != goal || w.Title != lmTitle || w.Criteria != criteria || w.Stage != "ready" {
		t.Fatalf("planned work %+v", st.Work)
	}
	id := strconv.FormatInt(ids[0], 10)

	// The first submission has wrong arithmetic. The Test Runner rejects it and main stays put.
	if out, errOut, err := cli.run(t, f.project, "", "run", id); err == nil || !strings.Contains(errOut, "stopped at failed") {
		t.Fatalf("wrong arithmetic was not rejected: %v\n%s\n%s", err, out, errOut)
	}
	st, w = cli.work(t, f.project, ids[0])
	if w.Stage != "rework" || w.Candidate != "" || !strings.Contains(w.Reason, "AssertionError") {
		t.Fatalf("rejected work %+v", w)
	}
	if got := lmGit(t, f.repo, "rev-parse", "refs/heads/main"); got != f.base {
		t.Fatal("wrong arithmetic moved main")
	}
	if lmCount(st, "Test Runner", "failed") != 1 || lmCount(st, "Code Reviewer", "") != 0 || lmCount(st, "Merge writer", "") != 0 {
		t.Fatalf("unexpected gates after the failure: %+v", st.Events)
	}
	if _, err := os.Stat(f.releases); !os.IsNotExist(err) {
		t.Fatal("deployed wrong arithmetic", err)
	}
	if got := lmRead(t, filepath.Join(f.log, "builder-criteria")); got != criteria {
		t.Fatalf("Builder criteria %q", got)
	}

	// The repair passes tests, a separate review, candidate validation, merge, deployment and the live check.
	cli.must(t, f.project, "", "run", id)
	st, w = cli.work(t, f.project, ids[0])
	head := lmGit(t, f.repo, "rev-parse", "refs/heads/main")
	live := strings.TrimSpace(lmRead(t, filepath.Join(f.releases, "current", ".revision")))
	if w.Stage != "live" || head == f.base || w.Candidate != head || live != head {
		t.Fatalf("live %s main %s work %+v", live, head, w)
	}
	if parent := lmGit(t, f.repo, "rev-parse", head+"^"); parent != f.base {
		t.Fatalf("main gained more than the repair: %s", parent)
	}
	if code := lmGit(t, f.repo, "show", head+":calc.py"); code != strings.TrimSpace(lmGoodCalc) {
		t.Fatalf("merged program:\n%s", code)
	}
	if tag := lmGit(t, f.repo, "rev-parse", "refs/tags/mw-"+id); tag != head {
		t.Fatalf("release tag %s", tag)
	}
	if out, err := lmRunOracle(f.oracle, filepath.Join(f.releases, "current", "calc.py")); err != nil {
		t.Fatalf("live program disagrees with the oracle: %v\n%s", err, out)
	}
	want := []string{"planner", "builder", "testrunner 1", "builder", "testrunner 0", "reviewer", "validator", "deployer", "live"}
	if roles := lmLines(t, filepath.Join(f.log, "roles")); !slices.Equal(roles, want) {
		t.Fatalf("roles %v, want %v", roles, want)
	}
	for _, e := range [][2]string{{"Lead", "created"}, {"Builder", "passed"}, {"Test Runner", "failed"}, {"Test Runner", "passed"},
		{"Code Reviewer", "passed"}, {"Merge writer", "passed"}, {"Deployer", "passed"}} {
		if lmCount(st, e[0], e[1]) == 0 {
			t.Fatalf("%s never %s", e[0], e[1])
		}
	}
	if lmCount(st, "Validator", "passed") != 2 || !slices.ContainsFunc(st.Events, func(e ledger.Event) bool {
		return e.Actor == "Validator" && e.Action == "passed" && e.Stage == "live" && e.Observed == head
	}) {
		t.Fatal("missing candidate validation or live observation of main")
	}

	// A separate fixture that never repairs parks after three failures. Real
	// supervision in mw drain asks the configured Lead once, and the extra
	// attempt still has to pass every gate.
	p := newLMFixture(t, filepath.Join(dir, "parked"), false, true)
	pid := lmIDs(t, cli.must(t, p.project, p.planner, "goal", "Ship a calculator that keeps its sign bug"))[0]
	cli.must(t, p.project, "", "drain")
	_, w = cli.work(t, p.project, pid)
	if w.Stage != "rework" || w.Failures != 3 || !w.Parked() || w.LeadReviewed || len(lmLines(t, filepath.Join(p.log, "lead.jsonl"))) != 0 {
		t.Fatalf("not parked before follow-up: %+v", w)
	}
	cli.must(t, p.project, "", "drain")
	calls := lmLines(t, filepath.Join(p.log, "lead.jsonl"))
	var seen ledger.Work
	if len(calls) != 1 || json.Unmarshal([]byte(calls[0]), &seen) != nil || seen.ID != pid || seen.Failures != 3 || seen.LeadReviewed {
		t.Fatalf("Lead follow-up input %v", calls)
	}
	cli.must(t, p.project, "", "drain")
	st, w = cli.work(t, p.project, pid)
	if !w.LeadReviewed || w.Failures != 3 || w.Stage != "rework" || len(lmLines(t, filepath.Join(p.log, "lead.jsonl"))) != 1 {
		t.Fatalf("Lead follow-up did not stay bounded: %+v", w)
	}
	if lmCount(st, "Lead", "retry-authorized") != 1 || lmCount(st, "Test Runner", "failed") != 4 || lmCount(st, "Code Reviewer", "") != 0 || lmCount(st, "Merge writer", "") != 0 {
		t.Fatalf("supervision bypassed a gate: %+v", st.Events)
	}
	parked := []string{"planner"}
	for range 4 {
		parked = append(parked, "builder", "testrunner 1")
	}
	if roles := lmLines(t, filepath.Join(p.log, "roles")); !slices.Equal(roles, parked) {
		t.Fatalf("parked roles %v", roles)
	}
	if got := lmGit(t, p.repo, "rev-parse", "refs/heads/main"); got != p.base {
		t.Fatal("parked work moved main")
	}
	if _, err := os.Stat(p.releases); !os.IsNotExist(err) {
		t.Fatal("parked work deployed", err)
	}
	var attention []ledger.Work
	if err := json.Unmarshal([]byte(cli.must(t, p.project, "", "attention")), &attention); err != nil ||
		!slices.ContainsFunc(attention, func(w ledger.Work) bool { return w.ID == pid }) {
		t.Fatalf("parked work missing from attention: %v", err)
	}
}
