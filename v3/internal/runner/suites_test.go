package runner

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// A real planner adapter: it reads the suite IDs as JSON data, runs each
// committed suite in the candidate checkout and counts the cases it printed.
const runRequiredSuites = `receipt=
for id in $(printf '%s' "$MW_REQUIRED_SUITES" | sed 's/[][",]/ /g'); do
  cases=$(sh "suites/$id" | grep -c '^ok' || true)
  receipt="$receipt${receipt:+,}{\"id\":\"$id\",\"status\":\"passed\",\"cases\":$cases}"
done
printf '{"revision":"%s","suites":[%s]}' "$MW_REVISION" "$receipt" > "$MW_SUITE_RESULTS"`

// The planner gap from OpenSDR #118: only the suite the patch edited runs.
const runEditedSuite = `cases=$(sh suites/unit | grep -c '^ok')
printf '{"revision":"%s","suites":[{"id":"unit","status":"passed","cases":%s},{"id":"journey","status":"skipped","cases":0}]}' "$MW_REVISION" "$cases" > "$MW_SUITE_RESULTS"`

func TestRequiredSuites(t *testing.T) {
	p, _ := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	tree := filepath.Join(t.TempDir(), "change")
	if err := gitops.Checkout(ctx, p.Repo, base, tree); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(tree, "suites"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"unit": "echo ok\necho ok\n", "checkout": "echo ok\n", "journey": "echo ok\necho ok\necho ok\n", "empty": "true\n"} {
		if err := os.WriteFile(filepath.Join(tree, "suites", name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", "git add suites && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm 'Edit the unit suite'")
	cmd.Dir = tree
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	head, err := gitops.Submit(ctx, p.Repo, tree, base)
	if err != nil {
		t.Fatal(err)
	}
	journey := map[string]TestFlow{
		"checkout-journey": {Suites: []string{"unit", "journey", "checkout"}, Paths: []string{"suites/"}},
		"admin":            {Suites: []string{"admin"}, Paths: []string{"admin/"}},
	}
	none := `test -z "${MW_REQUIRED_SUITES-}${MW_REQUIRED_FLOWS-}${MW_SUITE_RESULTS-}"`
	for _, test := range []struct {
		name                       string
		flows                      map[string]TestFlow
		script, wantError, outcome string
		detail                     []string
	}{
		{"no declarations", nil, none, "", "", nil},
		{"unrelated flow", map[string]TestFlow{"admin": journey["admin"]}, none, "", "", nil},
		{"only the edited suite", journey, runEditedSuite, "configuration fault", "retry", []string{"Flow checkout-journey NOT tested", "expected [checkout journey unit]", "executed [unit]", "omitted [checkout]", "skipped [journey]"}},
		{"all required siblings", journey, `test "$MW_REQUIRED_SUITES" = '["checkout","journey","unit"]'
test "$MW_REQUIRED_FLOWS" = '{"checkout-journey":["checkout","journey","unit"]}'
` + runRequiredSuites, "", "", []string{"Flow checkout-journey tested", "executed [checkout journey unit]"}},
		{"zero cases", map[string]TestFlow{"checkout-journey": {Suites: []string{"unit", "empty"}}}, runRequiredSuites, "configuration fault", "retry", []string{"zero-case [empty]", "executed [unit]"}},
		{"another revision", journey, strings.Replace(runRequiredSuites, `"$MW_REVISION"`, `"$MW_BASE"`, 1), "not candidate", "retry", nil},
		{"no results", journey, "true", "no suite results", "retry", []string{"expected [checkout journey unit] · executed []"}},
		{"builder defect", journey, "exit 1", "exit status 1", "failed", nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			project := p
			project.TestFlows, project.TestRunner = test.flows, test.script
			a := ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}
			r := ledger.Result{Outcome: "retry"}
			err := project.execute(ctx, a, &r)
			if test.wantError == "" {
				if err != nil || strings.Contains(r.Detail, "Flow admin") {
					t.Fatalf("err=%v detail=%s", err, r.Detail)
				}
			} else if err == nil || !strings.Contains(err.Error(), test.wantError) || r.Outcome != test.outcome {
				t.Fatalf("wanted %q and %s, got %v and %s: %s", test.wantError, test.outcome, err, r.Outcome, r.Detail)
			}
			for _, want := range test.detail {
				if !strings.Contains(r.Detail, want) || !strings.Contains(r.Detail, "candidate "+r.Candidate) {
					t.Fatalf("missing %q for candidate %s in %s", want, r.Candidate, r.Detail)
				}
			}
		})
	}
}

func TestTestFlowPolicy(t *testing.T) {
	p, _ := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	load := func(flows map[string]TestFlow) (string, error) {
		t.Helper()
		p.TestFlows = flows
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		_, key, err := Load(path)
		return key, err
	}
	plain, err := load(nil)
	if err != nil {
		t.Fatal(err)
	}
	declared, err := load(map[string]TestFlow{"checkout": {Suites: []string{"unit", "browser-tests/"}, Paths: []string{"web/", "src/server/routes.ts"}}})
	if err != nil || declared == plain {
		t.Fatalf("declared flows were not bound to project policy: %v", err)
	}
	for _, flows := range []map[string]TestFlow{
		{"checkout": {}},
		{"checkout": {Suites: []string{"unit", "unit"}}},
		{"checkout": {Suites: []string{"$(touch evaluated)"}}},
		{"checkout": {Suites: []string{"unit"}, Paths: []string{"../outside"}}},
		{"check out": {Suites: []string{"unit"}}},
	} {
		if _, err := load(flows); err == nil {
			t.Fatalf("accepted %+v", flows)
		}
	}
}

// The Test Runner may list the assertions each suite proved. The flow check
// records them per journey and suite for the exact candidate, and rejects
// invalid, repeated or skipped assertion receipts as a configuration fault.
func TestSuiteAssertionReceipts(t *testing.T) {
	plan := &flowPlan{candidate: "c1", flows: map[string][]string{"inbox-translate": {"inbox-translate.spec.ts"}, "admin": {"unit"}},
		suites: []string{"inbox-translate.spec.ts", "unit"}, results: filepath.Join(t.TempDir(), "suite-results.json")}
	check := func(body string) (ledger.Result, error) {
		t.Helper()
		if err := os.WriteFile(plan.results, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		var r ledger.Result
		err := plan.check(&r)
		return r, err
	}
	r, err := check(`{"revision":"c1","suites":[{"id":"inbox-translate.spec.ts","status":"passed","cases":3,"assertions":["toggle-visible","simulated-outage"]},{"id":"unit","status":"passed","cases":1}]}`)
	want := map[string]map[string]ledger.SuiteProof{
		"inbox-translate": {"inbox-translate.spec.ts": {Status: "passed", Cases: 3, Assertions: []string{"simulated-outage", "toggle-visible"}}},
		"admin":           {"unit": {Status: "passed", Cases: 1}},
	}
	if err != nil || !reflect.DeepEqual(r.Flows, want) {
		t.Fatalf("assertion receipts were not recorded: %v %+v", err, r.Flows)
	}
	for _, suite := range []string{
		`{"id":"inbox-translate.spec.ts","status":"passed","cases":3,"assertions":["simulated-outage","simulated-outage"]}`,
		`{"id":"inbox-translate.spec.ts","status":"passed","cases":3,"assertions":["$(touch evaluated)"]}`,
		`{"id":"inbox-translate.spec.ts","status":"skipped","cases":0,"assertions":["simulated-outage"]}`,
		`{"id":"inbox-translate.spec.ts","status":"passed","cases":0,"assertions":["simulated-outage"]}`,
	} {
		r, err := check(`{"revision":"c1","suites":[` + suite + `,{"id":"unit","status":"passed","cases":1}]}`)
		if err == nil || r.Flows != nil {
			t.Fatalf("recorded receipts for %s: %v %+v", suite, err, r.Flows)
		}
	}
}
