package runner

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

func TestMappedInvoiceFileReceipt(t *testing.T) {
	p, _ := fixture(t)
	root := t.TempDir()
	base, err := gitops.Base(t.Context(), p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	tree := filepath.Join(root, "fixture")
	if err := gitops.Checkout(t.Context(), p.Repo, base, tree); err != nil {
		t.Fatal(err)
	}
	write := func(path, value string, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(path, []byte(value), mode); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(tree, "owner"), "Invoice 123\n", 0600)
	write(filepath.Join(tree, "other"), "", 0600)
	cmd := exec.CommandContext(t.Context(), "/bin/sh", "-ec",
		"git add owner other && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm 'Synthetic invoice responses'")
	cmd.Dir = tree
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	revision, err := gitops.Submit(t.Context(), p.Repo, tree, base)
	if err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(tree, "revision"), revision+"\n", 0600)
	p.Validate = "test -z \"${MW_EVIDENCE-}\""
	p.Live = fmt.Sprintf("cp %q \"$MW_OBSERVED_REVISION\"", filepath.Join(tree, "revision"))
	p.ScenarioProducer = filepath.Join(root, "operator-producer")
	write(p.ScenarioProducer, `#!/bin/sh -e
test "$MW_PROOFS" = '["invoice:access","unit:invoice"]'
case "$MW_ENVIRONMENT" in
candidate)
  fixture="$MW_SCENARIO_TREE"
  revision=$(git -C "$fixture" rev-parse HEAD);;
live)
  fixture="$(dirname "$0")/fixture"
  cp "$fixture/revision" "$MW_OBSERVED_REVISION"
  revision=$(cat "$MW_OBSERVED_REVISION");;
*) exit 75;;
esac
test "$(cat "$fixture/owner")" = 'Invoice 123'
test -f "$fixture/other"
bytes=$(wc -c < "$fixture/other")
test "$bytes" -eq 0
printf '{"revision":"%s","environment":"%s","passed":{"invoice:access":"other body bytes=%d","unit:invoice":"owner body=Invoice 123"}}\n' \
  "$revision" "$MW_ENVIRONMENT" "$bytes" > "$MW_EVIDENCE"
`, 0700)
	for _, phase := range []struct{ stage, environment string }{{"validation", "candidate"}, {"released", "live"}} {
		t.Run(phase.environment, func(t *testing.T) {
			// These names are the successful handoff asserted by TestCutoverPinnedScenario.
			a := ledger.Assignment{Work: ledger.Work{Stage: phase.stage, Candidate: revision, Proofs: []string{"invoice:access", "unit:invoice"}}}
			var r ledger.Result
			want := map[string]string{"invoice:access": "other body bytes=0", "unit:invoice": "owner body=Invoice 123"}
			if err := p.execute(t.Context(), a, &r); err != nil ||
				r.Evidence == nil || r.Evidence.Revision != revision || r.Evidence.Environment != phase.environment ||
				!maps.Equal(r.Evidence.Passed, want) {
				t.Fatalf("receipt=%+v err=%v detail=%s", r.Evidence, err, r.Detail)
			}
		})
	}
	write(filepath.Join(tree, "other"), "Invoice 123\n", 0600)
	a := ledger.Assignment{Work: ledger.Work{Stage: "released", Candidate: revision, Proofs: []string{"invoice:access", "unit:invoice"}}}
	var r ledger.Result
	if err := p.execute(t.Context(), a, &r); err == nil || !strings.Contains(err.Error(), "protected scenario producer: exit status 1") ||
		r.Outcome != "failed" || r.Evidence != nil {
		t.Fatalf("leaking fixture passed or failed outside the producer: %+v, %v", r, err)
	}
}

func TestProtectedScenarioCoverage(t *testing.T) {
	p, _ := fixture(t)
	revision, err := gitops.Base(t.Context(), p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	p.ScenarioProducer = filepath.Join(root, "producer")
	served := filepath.Join(root, "served")
	if err := os.WriteFile(served, []byte(revision+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	// The ordinary gates can edit their tree and fabricate a receipt there.
	// They must still pass, but that receipt cannot satisfy protected checks.
	gate := `test "$MW_PROOFS" = '["Alice","Bob"]'
test -z "${MW_EVIDENCE-}${MW_ENVIRONMENT-}"
rm README
printf '{"revision":"%s","environment":"candidate","passed":{"Alice":"fake","Bob":"fake"}}' "$MW_REVISION" > "$HOME/evidence.json"
cp "$HOME/evidence.json" ./evidence.json
`
	p.Validate = gate
	p.Live = gate + `printf '%s\n' "$MW_REVISION" > "$MW_OBSERVED_REVISION"`

	setup := fmt.Sprintf(`test "$PWD" = "$HOME"
test ! -e "$MW_EVIDENCE"
test "$MW_PROOFS" = '["Alice","Bob"]'
case "$MW_ENVIRONMENT" in
candidate)
  test -z "${MW_OBSERVED_REVISION-}"
  test -f "$MW_SCENARIO_TREE/README"
  test ! -e "$MW_SCENARIO_TREE/evidence.json"
  git -C "$MW_SCENARIO_TREE" rev-parse HEAD > "$HOME/revision";;
live)
  test -z "${MW_SCENARIO_TREE-}"
  cp %q "$MW_OBSERVED_REVISION"
  cp "$MW_OBSERVED_REVISION" "$HOME/revision";;
*) exit 75;;
esac
`, served)
	receipt := `printf '{"revision":"%s","environment":"%s","passed":{"Alice":"200","Bob":"403"}}' "$(cat "$HOME/revision")" "$MW_ENVIRONMENT" > "$MW_EVIDENCE"`

	for _, test := range []struct {
		name, stage, producer, wantError, outcome string
	}{
		{"candidate", "validation", receipt, "", "retry"},
		{"missing candidate coverage", "validation", strings.Replace(receipt, `,"Bob":"403"`, "", 1), `missing observation for "Bob"`, "retry"},
		{"wrong candidate revision", "validation", strings.Replace(receipt, `"$(cat "$HOME/revision")"`, "stale", 1), "required revision and environment", "retry"},
		{"forged receipt in ordinary gate", "validation", "true", "regular JSON receipt", "retry"},
		{"symlink receipt", "validation", strings.Replace(receipt, `"$MW_EVIDENCE"`, `"$HOME/elsewhere"`, 1) + "\nln -s elsewhere \"$MW_EVIDENCE\"", "regular JSON receipt", "retry"},
		{"live", "released", receipt, "", "retry"},
		{"missing live coverage", "released", strings.Replace(receipt, `,"Bob":"403"`, "", 1), `missing observation for "Bob"`, "retry"},
		{"candidate receipt replayed on live", "released", strings.Replace(receipt, `"$MW_ENVIRONMENT"`, "candidate", 1), "required revision and environment", "retry"},
		{"missing served revision", "released", receipt + "\nrm \"$MW_OBSERVED_REVISION\"", "did not observe deployed revision", "retry"},
		{"invalid served revision", "released", receipt + "\necho stale > \"$MW_OBSERVED_REVISION\"", "did not observe deployed revision", "retry"},
		{"wrong served revision", "released", receipt + "\necho 1111111111111111111111111111111111111111 > \"$MW_OBSERVED_REVISION\"", "did not observe deployed revision", "failed"},
		{"scenario assertion failure", "released", "exit 1", "producer: exit status 1", "failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := os.WriteFile(p.ScenarioProducer, []byte("#!/bin/sh -e\n"+setup+test.producer+"\n"), 0700); err != nil {
				t.Fatal(err)
			}
			a := ledger.Assignment{Work: ledger.Work{Stage: test.stage, Candidate: revision, Proofs: []string{"Alice", "Bob"}}}
			r := ledger.Result{Outcome: "retry"}
			err := p.execute(t.Context(), a, &r)
			if test.wantError == "" {
				if err != nil || r.Evidence == nil || r.Evidence.Passed["Bob"] != "403" {
					t.Fatalf("evidence=%+v err=%v detail=%s", r.Evidence, err, r.Detail)
				}
			} else if err == nil || !strings.Contains(err.Error(), test.wantError) {
				t.Fatalf("wanted %q, got %v (%s)", test.wantError, err, r.Detail)
			}
			if r.Outcome != test.outcome {
				t.Fatalf("outcome %s, wanted %s", r.Outcome, test.outcome)
			}
		})
	}
}

func TestScenarioProducerPolicy(t *testing.T) {
	p, legacy := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	keys := map[string]bool{legacy: true}
	for _, producer := range []string{"/trusted/scenarios-v1", "/trusted/scenarios-v2", "./candidate-producer"} {
		p.ScenarioProducer = producer
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		got, key, err := Load(path)
		if !filepath.IsAbs(producer) {
			if err == nil {
				t.Fatal("accepted a checkout-relative scenario producer")
			}
			continue
		}
		if err != nil || got.ScenarioProducer != producer || keys[key] {
			t.Fatalf("scenario producer was not bound to project policy: %+v %v", got, err)
		}
		keys[key] = true
	}
}

func TestProtectedScenarioRejectsCheckoutTransformation(t *testing.T) {
	p, _ := fixture(t)
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	tree := filepath.Join(root, "candidate")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(gitops.Checkout(ctx, p.Repo, base, tree))
	must(os.MkdirAll(filepath.Join(tree, "e2e", "cases"), 0700))
	must(os.WriteFile(filepath.Join(tree, "e2e", "cases", "invoice.json"), []byte("{\"id\":\"invoice\",\"steps\":[1]}\n"), 0600))
	cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", "git add . && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm scenario")
	cmd.Dir = tree
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	revision, err := gitops.Submit(ctx, p.Repo, tree, base)
	must(err)
	proof := gitops.CaseProof(ctx, p.Repo, revision, "e2e:invoice")
	if proof == "" {
		t.Fatal("expected a proof for the committed bytes")
	}
	p.ScenarioProducer = filepath.Join(root, "producer")
	must(os.WriteFile(p.ScenarioProducer, []byte(`#!/bin/sh -e
printf '{"revision":"%s","environment":"candidate","passed":{"%s":"checked"}}\n' "$MW_REVISION" '`+proof+`' > "$MW_EVIDENCE"
`), 0700))
	a := ledger.Assignment{Work: ledger.Work{Stage: "validation", Candidate: revision, Proofs: []string{proof}}}
	var r ledger.Result
	evidence, err := p.protectedEvidence(ctx, a, &r)
	if err != nil || evidence == nil {
		t.Fatalf("approved checkout failed: evidence=%+v err=%v", evidence, err)
	}
	must(os.WriteFile(filepath.Join(tree, ".gitattributes"), []byte("e2e/cases/invoice.json text eol=crlf\n"), 0600))
	cmd = exec.CommandContext(ctx, "/bin/sh", "-ec", "git add .gitattributes && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm attributes")
	cmd.Dir = tree
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	a.Candidate, err = gitops.Submit(ctx, p.Repo, tree, base)
	must(err)
	if gitops.CaseProof(ctx, p.Repo, a.Candidate, "e2e:invoice") != proof {
		t.Fatal("attributes unexpectedly changed the committed scenario")
	}
	r = ledger.Result{}
	evidence, err = p.protectedEvidence(ctx, a, &r)
	if err == nil || r.Outcome != "failed" || evidence != nil {
		t.Fatalf("producer accepted a checkout with different scenario bytes: evidence=%+v outcome=%q err=%v", evidence, r.Outcome, err)
	}
}
