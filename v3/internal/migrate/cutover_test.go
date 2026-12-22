package migrate

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/ledger"
)

func planJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCutoverPlan(t *testing.T) {
	repo, heads := testMirror(t)
	raw := []byte(`{"digest":"snapshot","rows":{"work_items":3,"worker_checks":1},"work":[
 {"id":"a","key":"GY-1","title":"Billing","stage":"review","ready":true,"head":"HEAD_HASH","criteria":[{"id":"AC1","text":"download","proofs":["a","b"]},{"id":"AC2","text":"preview","proofs":["a"]}],"policy":{"checks":["check"]}},
 {"id":"b","key":"GY-2","stage":"build","ready":true,"assigned":true,"hold":{"active":true},"dependencies":["GY-3"],"criteria":[{"proofs":["b"]}],"policy":{"checks":["check"]}},
 {"id":"c","key":"GY-3","stage":"done","criteria":[]}],
 "checks":[{"work_id":"b","outcome":"pending"}]}`)
	report, err := reconcile(context.Background(), bytes.Replace(raw, []byte("HEAD_HASH"), []byte(heads[1]), 1), "snapshot", repo)
	if err != nil {
		t.Fatal(err)
	}
	report.target = inventoryHash([]byte(repo))
	proposal := draft(report)
	other := report
	other.target = inventoryHash([]byte(t.TempDir()))
	if _, e := draft(other).audit(planJSON(t, proposal)); e == nil {
		t.Fatal("plan accepted by a second mirror with identical history")
	}
	if len(proposal.Items) != 2 || !slices.Equal(proposal.Items[0].Proofs, []string{"a", "b"}) {
		t.Fatal(proposal)
	}
	audit := func(valid bool) cutoverResult {
		t.Helper()
		v, err := draft(report).audit(planJSON(t, proposal))
		if (err == nil) != valid {
			t.Fatalf("valid=%v, got %v %v", valid, err, v)
		}
		result, _ := v.(cutoverResult)
		return result
	}
	if r := audit(true); r.Held != 2 || len(r.MissingProofs) != 0 || len(r.RehearsalProofs) != 0 {
		t.Fatal("draft must keep all work on hold")
	}
	proposal.Items[0].Action = "rehearse"
	if r := audit(false); !slices.Equal(r.Rejected["GY-1"], []string{"workspace_unreconciled", "unmapped_proof", "unmapped_check"}) ||
		len(r.MissingProofs) != 1 || !slices.Equal(r.MissingProofs["GY-1"], []string{"a", "b"}) {
		t.Fatal(r)
	}
	proposal.Items[0].Workspace = heads[1]
	proposal.AvailableChecks = []string{"check"}
	proposal.AvailableProofs = []string{"a", "B"}
	if r := audit(false); !slices.Equal(r.Rejected["GY-1"], []string{"unmapped_proof"}) ||
		len(r.MissingProofs) != 1 || !slices.Equal(r.MissingProofs["GY-1"], []string{"b"}) ||
		!reflect.DeepEqual(r.UndeclaredProofs, map[string][]string{"GY-1": {"b"}}) || len(r.RehearsalProofs) != 0 {
		t.Fatal(r)
	}
	proposal.AvailableProofs = []string{"a", "b"}
	if r := audit(true); r.Held != 1 || !slices.Equal(r.Rehearsable, []string{"GY-1"}) || len(r.MissingProofs) != 0 {
		t.Fatal(r)
	}
	t.Run("isolated intake", func(t *testing.T) {
		url := os.Getenv("MW_TEST_DATABASE_URL")
		if url == "" {
			t.Skip("requires disposable database")
		}
		ctx := t.Context()
		s, e := ledger.Open(ctx, url, repo)
		if e != nil {
			t.Fatal(e)
		}
		defer s.Close()
		plan := planJSON(t, proposal)
		checks := map[string]string{"check": "go test ./..."}
		if _, e = enqueue(ctx, s, report, "GY-1", plan, nil); e == nil {
			t.Fatal("missing check")
		}
		if _, e = enqueue(ctx, s, report, "GY-2", plan, checks); e == nil {
			t.Fatal("held item")
		}
		for i := range 2 {
			if i == 1 {
				report.Main = heads[2]
			}
			if _, e = enqueue(ctx, s, report, "GY-1", plan, checks); e != nil {
				t.Fatal(e)
			}
		}
		st, e := s.State(ctx)
		if e != nil || len(st.Work) != 1 {
			t.Fatal(st, e)
		}
		w := st.Work[0]
		report.Main = proposal.Main
		if w.RehearsalBase != proposal.Main || w.Head != heads[1] || w.Criteria != "AC1 · download\nAC2 · preview" || !slices.Equal(w.Proofs, []string{"a", "b"}) {
			t.Fatal(w)
		}
	})
	proposal.Items[1].Action = "rehearse"
	proposal.Items[1].Workspace = "clean"
	if r := audit(false); !slices.Equal(r.Rejected["GY-2"], []string{"assigned", "held", "pending_check", "dependency_needs_review"}) {
		t.Fatal(r)
	}
	proposal.Items[1].Action = "hold"
	proposal.Items[1].Blockers = nil
	audit(false)
	proposal = draft(report)
	proposal.Items[0].Proofs = nil
	audit(false)
	proposal = draft(report)
	proposal.Main = heads[2]
	audit(false)
	proposal = draft(report)
	proposal.Items[1] = proposal.Items[0]
	audit(false)

	report.Shallow = true
	w := report.Unfinished[0].source
	w.Ready = false
	w.Policy.DeploySmoke = true
	w.Policy.ReviewProvider = "provider"
	w.Criteria[0].Bootstrap = &struct{}{}
	expected := []string{"shallow_mirror", "not_released", "deploy_smoke_policy", "review_provider_policy", "bootstrap_contract"}
	if got := draft(report).Items[0].Blockers; !slices.Equal(got, expected) {
		t.Fatal(got)
	}
}

func TestCutoverAfterSourceReconciliation(t *testing.T) {
	repo, heads := testMirror(t)
	snapshot := func(digest, hold, outcome string) continuityReport {
		t.Helper()
		raw := `{"digest":"DIGEST","rows":{"work_items":1,"worker_checks":1},"work":[{
 "id":"a","key":"GY-1","title":"Billing","stage":"review","ready":true,"head":"HEAD_HASH",
 "hold":HOLD_STATE,"criteria":[{"id":"AC1","text":"download","proofs":["fresh-receipt"]}],
 "policy":{"checks":["build"]}}],"checks":[{"work_id":"a","outcome":"OUTCOME","head":"HEAD_HASH"}]}`
		raw = strings.NewReplacer("DIGEST", digest, "HOLD_STATE", hold, "OUTCOME", outcome, "HEAD_HASH", heads[1]).Replace(raw)
		report, err := reconcile(t.Context(), []byte(raw), digest, repo)
		if err != nil {
			t.Fatal(err)
		}
		report.target = inventoryHash([]byte(repo))
		return report
	}
	propose := func(report continuityReport, action string, proofs []string) []byte {
		plan := draft(report)
		plan.Items[0].Action = action
		plan.Items[0].Workspace = heads[1]
		plan.AvailableChecks = []string{"build"}
		plan.AvailableProofs = proofs
		return planJSON(t, plan)
	}
	before := snapshot("before", `{"active":true}`, "pending")
	proofs := []string{"fresh-receipt"}
	oldProposal := propose(before, "rehearse", proofs)
	result, err := draft(before).audit(oldProposal)
	if err == nil || !slices.Equal(result.(cutoverResult).Rejected["GY-1"], []string{"held", "pending_check"}) {
		t.Fatalf("held source item must stay blocked: %v, %v", result, err)
	}

	after := snapshot("after", "null", "pass")
	if _, err := draft(after).audit(oldProposal); err == nil {
		t.Fatal("the reconciled snapshot accepted a proposal from the previous snapshot")
	}
	if result, err := draft(after).audit(propose(after, "rehearse", nil)); err == nil || !slices.Equal(result.(cutoverResult).MissingProofs["GY-1"], proofs) {
		t.Fatalf("the source pass must leave the destination proof required: %v, %v", result, err)
	}
	result, err = draft(after).audit(propose(after, "rehearse", proofs))
	if err != nil {
		t.Fatal(err)
	}
	audit := result.(cutoverResult)
	if !slices.Equal(audit.Rehearsable, []string{"GY-1"}) || !slices.Equal(audit.RehearsalProofs["GY-1"], proofs) {
		t.Fatal(audit)
	}
	t.Run("production intake", func(t *testing.T) {
		checks := map[string]string{"build": "operator-build"}
		mirror := after
		mirror.target = inventoryHash([]byte("another mirror"))
		valid := propose(after, "resume", proofs)
		for _, tc := range []struct {
			name     string
			report   continuityReport
			proposal []byte
		}{
			{"unreconciled hold", before, propose(before, "resume", proofs)},
			{"stale snapshot", after, propose(before, "resume", proofs)},
			{"other mirror with same main", mirror, valid},
			{"missing destination proof", after, propose(after, "resume", nil)},
			{"rehearsal action", after, propose(after, "rehearse", proofs)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				if _, _, err := intakeBrief(tc.report, "GY-1", tc.proposal, checks, true); err == nil {
					t.Fatal("production intake accepted the plan")
				}
			})
		}
		if _, _, err := intakeBrief(after, "GY-1", valid, nil, true); err == nil {
			t.Fatal("production intake accepted a declared check without an operator command")
		}
		brief, head, err := intakeBrief(after, "GY-1", valid, checks, true)
		if err != nil || head != heads[1] || brief.Title != "Billing" || brief.Criteria != "AC1 · download" || !slices.Equal(brief.Proofs, proofs) {
			t.Fatalf("reconciled production brief = %+v, head = %q, error = %v", brief, head, err)
		}
	})
}

func TestCutoverPinnedScenario(t *testing.T) {
	// Compact V2 backup with a canonical digest over the synthetic work row.
	const backup = `{"digest":"sha256:7fab1a7ae3c3f70bbc29ba6ae4621ab5095b69330249c60cbfe3e4cfd81dff23","format":"graphyard-backup-v1","graphyardVersion":"2.0","schemaVersion":68,"sequences":[],` +
		`"tables":[{"name":"work_items","rows":[{"document":{"criteria":[{"id":"AC-1","proofs":["e2e:invoice","unit:invoice"],"text":"Verify invoice"}],"id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb","key":"GY-1","policy":{"checks":["check"]},"ready":true,"revision":1,` +
		`"scenarioRequirements":[{"environment":"uat","extra":"OMIT_PRIVATE_FIXTURE_FIELD","hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","proof":"e2e:invoice","revision":3}],"stage":"ready","title":"Invoice"},"id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb"}]}],"takenAt":"2026-12-13T20:00:00.000Z"}`
	raw, err := project(strings.NewReader(backup))
	if err != nil {
		t.Fatal(err)
	}
	replayed, _, err := projectForInventory(strings.NewReader(backup), raw)
	if err != nil || !bytes.Equal(replayed, raw) {
		t.Fatal("pin-aware archive projection did not replay", err)
	}
	if bytes.Contains(raw, []byte("OMIT_PRIVATE_FIXTURE_FIELD")) {
		t.Fatal("projected an unrelated scenario field")
	}
	repo, _ := testMirror(t)
	const digest = "sha256:7fab1a7ae3c3f70bbc29ba6ae4621ab5095b69330249c60cbfe3e4cfd81dff23"
	report, err := reconcile(context.Background(), raw, digest, repo)
	if err != nil {
		t.Fatal(err)
	}
	pin := scenarioPin{Proof: "e2e:invoice", Revision: 3, Hash: strings.Repeat("a", 64), Environment: "uat"}
	plan := draft(report)
	if got := plan.Items[0].ScenarioPins; !slices.Equal(got, []scenarioPin{pin}) {
		t.Fatalf("expected source pin, got %+v", got)
	}
	mapping := scenarioMapping{V2: pin, V3Proof: "invoice:access"}
	t.Run("resuming needs distinct receipts", func(t *testing.T) {
		proposal := draft(report)
		proposal.AvailableProofs = []string{"unit:invoice", mapping.V3Proof}
		proposal.AvailableChecks = []string{"check"}
		i := &proposal.Items[0]
		i.Action, i.Workspace = "resume", "clean"
		i.ScenarioMappings = []scenarioMapping{mapping}
		raw := planJSON(t, proposal)
		if _, _, err := intakeBrief(report, "GY-1", raw, nil, true); err == nil {
			t.Fatal("missing source check")
		}
		b, _, err := intakeBrief(report, "GY-1", raw, map[string]string{"check": "test"}, true)
		if err != nil || !slices.Equal(b.Proofs, []string{mapping.V3Proof, "unit:invoice"}) {
			t.Fatal(b, err)
		}
		i.ScenarioMappings[0].V3Proof = "unit:invoice"
		value, err := plan.audit(planJSON(t, proposal))
		if err == nil || !slices.Equal(value.(cutoverResult).Rejected["GY-1"], []string{"shared_proof_destination"}) {
			t.Fatal(value, err)
		}
	})
	t.Run("malformed mapping entries", func(t *testing.T) {
		proposal := draft(report)
		proposal.AvailableProofs = []string{mapping.V3Proof, "unit:invoice"}
		proposal.AvailableChecks = []string{"check"}
		item := &proposal.Items[0]
		item.Workspace = "clean"
		item.ScenarioMappings = []scenarioMapping{mapping}
		entry := planJSON(t, mapping)
		cases := map[string][]byte{
			"null entry":          []byte("null"),
			"null source":         []byte(`{"v2":null,"v3_proof":"invoice:access"}`),
			"missing source":      []byte(`{"v3_proof":"invoice:access"}`),
			"null destination":    bytes.Replace(entry, []byte(`"invoice:access"`), []byte("null"), 1),
			"missing destination": planJSON(t, map[string]any{"v2": pin}),
		}
		for _, field := range []string{"proof", "revision", "hash", "environment"} {
			source := map[string]any{"proof": pin.Proof, "revision": pin.Revision, "hash": pin.Hash, "environment": pin.Environment}
			source[field] = nil
			cases["null v2."+field] = planJSON(t, map[string]any{"v2": source, "v3_proof": mapping.V3Proof})
			delete(source, field)
			cases["missing v2."+field] = planJSON(t, map[string]any{"v2": source, "v3_proof": mapping.V3Proof})
		}
		for _, action := range []string{"rehearse", "hold"} {
			item.Action = action
			raw := planJSON(t, proposal)
			for name, malformed := range cases {
				t.Run(action+"/"+name, func(t *testing.T) {
					value, err := plan.audit(bytes.Replace(raw, entry, malformed, 1))
					if err == nil || value != nil {
						t.Fatalf("expected a malformed proposal error without a report, got %+v, %v", value, err)
					}
				})
			}
		}
	})
	for _, tt := range []struct {
		name         string
		edit         func(*cutoverPlan)
		rehearsable  bool
		unexpected   bool
		gap          string
		destinations []string
		invalidName  bool
	}{
		{name: "exact pin", rehearsable: true},
		{name: "names alone", edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings = nil }},
		{name: "wrong source name", unexpected: true, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V2.Proof = "E2E:invoice" }},
		{name: "wrong revision", unexpected: true, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V2.Revision++ }},
		{name: "wrong hash", unexpected: true, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V2.Hash = strings.Repeat("b", 64) }},
		{name: "wrong environment", unexpected: true, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V2.Environment = "live" }},
		{name: "undeclared destination", gap: "unavailable_destination", destinations: []string{"Invoice:access"}, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V3Proof = "Invoice:access" }},
		{name: "empty destination", gap: "unavailable_destination", destinations: []string{""}, invalidName: true, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings[0].V3Proof = "" }},
		{name: "declared destination with NUL", gap: "unavailable_destination", destinations: []string{"invoice:\x00access"}, invalidName: true, edit: func(p *cutoverPlan) {
			p.Items[0].ScenarioMappings[0].V3Proof = "invoice:\x00access"
			p.AvailableProofs = append(p.AvailableProofs, "invoice:\x00access")
		}},
		{name: "declared padded destination", gap: "unavailable_destination", destinations: []string{"invoice:access "}, invalidName: true, edit: func(p *cutoverPlan) {
			p.Items[0].ScenarioMappings[0].V3Proof = "invoice:access "
			p.AvailableProofs = append(p.AvailableProofs, "invoice:access ")
		}},
		{name: "repeated destination", gap: "ambiguous_mapping", destinations: []string{"invoice:access", "invoice:access"}, edit: func(p *cutoverPlan) { p.Items[0].ScenarioMappings = append(p.Items[0].ScenarioMappings, mapping) }},
		{name: "conflicting destinations", gap: "ambiguous_mapping", destinations: []string{"invoice:access", "invoice:uat"}, edit: func(p *cutoverPlan) {
			p.AvailableProofs = append(p.AvailableProofs, "invoice:uat")
			p.Items[0].ScenarioMappings = append(p.Items[0].ScenarioMappings, scenarioMapping{V2: pin, V3Proof: "invoice:uat"})
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			proposal := draft(report)
			item := &proposal.Items[0]
			item.Action, item.Workspace = "rehearse", "clean"
			item.ScenarioMappings = []scenarioMapping{mapping}
			proposal.AvailableProofs = []string{"unit:invoice", pin.Proof, mapping.V3Proof}
			proposal.AvailableChecks = []string{"check"}
			if tt.edit != nil {
				tt.edit(&proposal)
			}
			value, err := plan.audit(planJSON(t, proposal))
			result, ok := value.(cutoverResult)
			if !ok {
				t.Fatal(value, err)
			}
			wantReasons := []string{"unmapped_proof"}
			if tt.unexpected {
				wantReasons = append([]string{"unexpected_scenario_mapping"}, wantReasons...)
				if len(result.UnexpectedScenarioMappings) != 1 ||
					!slices.Equal(result.UnexpectedScenarioMappings["GY-1"], item.ScenarioMappings) {
					t.Fatal(result.UnexpectedScenarioMappings)
				}
			} else if len(result.UnexpectedScenarioMappings) != 0 {
				t.Fatal(result.UnexpectedScenarioMappings)
			}
			if tt.rehearsable {
				if err != nil || !slices.Equal(result.Rehearsable, []string{"GY-1"}) ||
					!slices.Equal(result.RehearsalProofs["GY-1"], []string{"invoice:access", "unit:invoice"}) {
					t.Fatal(result, err)
				}
			} else if err == nil || !slices.Equal(result.Rejected["GY-1"], wantReasons) ||
				!slices.Equal(result.MissingProofs["GY-1"], []string{pin.Proof}) || len(result.RehearsalProofs) != 0 {
				t.Fatal(result, err)
			}
			if tt.rehearsable {
				if len(result.ScenarioMappingGaps) != 0 {
					t.Fatal(result.ScenarioMappingGaps)
				}
			} else {
				reason := tt.gap
				if reason == "" {
					reason = "missing_mapping"
				}
				var emitted cutoverResult
				reportJSON := planJSON(t, result)
				if err := json.Unmarshal(reportJSON, &emitted); err != nil {
					t.Fatal(err)
				}
				if bytes.Contains(reportJSON, []byte(`"invalid_destination_name":true`)) != tt.invalidName {
					t.Fatalf("unexpected destination name diagnostic: %s", reportJSON)
				}
				want := []scenarioMappingGap{{
					V2: pin, Reason: reason, SubmittedDestinations: tt.destinations, InvalidDestinationName: tt.invalidName,
				}}
				if !reflect.DeepEqual(emitted.ScenarioMappingGaps["GY-1"], want) {
					t.Fatal(result.ScenarioMappingGaps)
				}
			}
		})
	}
	proposal := draft(report)
	proposal.Items[0].Action, proposal.Items[0].Workspace = "rehearse", "clean"
	proposal.AvailableProofs = []string{"unit:invoice", mapping.V3Proof}
	proposal.AvailableChecks = []string{"check"}
	proposal.Items[0].ScenarioMappings = []scenarioMapping{mapping}
	validPlan := planJSON(t, proposal)
	for _, tt := range []struct {
		name, field, repeated string
	}{
		{"mapping list", `"scenario_mappings":`, `"scenario_mappings":[],"scenario_mappings":`},
		{"case variant", `"scenario_mappings":`, `"SCENARIO_MAPPINGS":[],"scenario_mappings":`},
		{"mapping destination", `"v3_proof":`, `"v3_proof":"wrong:destination","v3_proof":`},
	} {
		t.Run("duplicate "+tt.name, func(t *testing.T) {
			raw := bytes.Replace(validPlan, []byte(tt.field), []byte(tt.repeated), 1)
			if bytes.Equal(raw, validPlan) {
				t.Fatal("fixture field is missing")
			}
			if value, err := plan.audit(raw); err == nil || value != nil {
				t.Fatalf("accepted duplicate proposal field: %+v, %v", value, err)
			}
		})
	}
	t.Run("invalid UTF-8 destination", func(t *testing.T) {
		edited := draft(report)
		edited.Items[0].Action, edited.Items[0].Workspace = "rehearse", "clean"
		const name = "invoice:�access"
		edited.Items[0].ScenarioMappings = []scenarioMapping{{V2: pin, V3Proof: name}}
		edited.AvailableProofs = []string{"unit:invoice", name}
		edited.AvailableChecks = []string{"check"}
		valid := planJSON(t, edited)
		value, err := plan.audit(valid)
		if err != nil || !slices.Equal(value.(cutoverResult).RehearsalProofs["GY-1"], []string{name, "unit:invoice"}) {
			t.Fatal(value, err)
		}
		raw := bytes.Replace(valid, []byte(`"v3_proof":"invoice:�access"`), []byte("\"v3_proof\":\"invoice:\xffaccess\""), 1)
		if bytes.Equal(raw, valid) {
			t.Fatal("fixture destination is missing")
		}
		if value, err := plan.audit(raw); err == nil || value != nil {
			t.Fatalf("accepted malformed destination as a declared V3 proof: %+v, %v", value, err)
		}
	})
	for _, tt := range []struct {
		name, encoded, decoded string
		valid                  bool
	}{
		{"lone high", `\uD800`, "�", false},
		{"lone low", `\udfff`, "�", false},
		{"high before BMP escape", `\udbff\u0061`, "�a", false},
		{"reversed pair", `\udc00\ud800`, "��", false},
		{"surrogate pair", `\uD83D\uDE80`, "🚀", true},
		{"escaped replacement character", `\ufffd`, "�", true},
		{"literal escape after quote", `\"\\ud800`, "\"\\ud800", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			edited := draft(report)
			edited.Items[0].Action, edited.Items[0].Workspace = "rehearse", "clean"
			name := "invoice:" + tt.decoded + "access"
			edited.AvailableProofs = []string{"unit:invoice", name}
			edited.AvailableChecks = []string{"check"}
			edited.Items[0].ScenarioMappings = []scenarioMapping{mapping}
			valid := planJSON(t, edited)
			raw := bytes.Replace(valid, []byte(`"v3_proof":"invoice:access"`), []byte(`"v3_proof":"invoice:`+tt.encoded+`access"`), 1)
			if bytes.Equal(raw, valid) {
				t.Fatal("fixture destination is missing")
			}
			value, err := plan.audit(raw)
			if !tt.valid {
				if err == nil || value != nil {
					t.Fatalf("accepted unpaired surrogate as a declared V3 proof: %+v, %v", value, err)
				}
				return
			}
			if err != nil || !slices.Equal(value.(cutoverResult).RehearsalProofs["GY-1"], []string{name, "unit:invoice"}) {
				t.Fatal(value, err)
			}
		})
	}
	proposal.Items[0].ScenarioPins = nil
	if _, err := plan.audit(planJSON(t, proposal)); err == nil {
		t.Fatal("accepted removal of the snapshot pin")
	}
	legacy, _, err := projectForInventory(strings.NewReader(backup), []byte(`{"digest":"example"}`))
	if err != nil || bytes.Contains(legacy, []byte("scenario_pins")) {
		t.Fatal("legacy archive projection changed", err)
	}
	report, err = reconcile(context.Background(), legacy, digest, repo)
	if err != nil {
		t.Fatal(err)
	}
	plan = draft(report)
	proposal = draft(report)
	if value, err := plan.audit(planJSON(t, proposal)); err != nil ||
		value.(cutoverResult).Held != 1 || len(value.(cutoverResult).UnpinnedScenarioProofs) != 0 {
		t.Fatal("expected the legacy item to remain held without proof diagnostics", value, err)
	}
	proposal.Items[0].Action, proposal.Items[0].Workspace = "rehearse", "clean"
	proposal.AvailableProofs = []string{"unit:invoice", pin.Proof, mapping.V3Proof}
	proposal.AvailableChecks = []string{"check"}
	proposal.Items[0].ScenarioMappings = []scenarioMapping{mapping}
	value, err := plan.audit(planJSON(t, proposal))
	result, ok := value.(cutoverResult)
	if err == nil || !ok ||
		!slices.Equal(result.Rejected["GY-1"], []string{"unexpected_scenario_mapping", "unmapped_proof"}) ||
		!slices.Equal(result.MissingProofs["GY-1"], []string{pin.Proof}) ||
		!slices.Equal(result.UnpinnedScenarioProofs["GY-1"], []string{pin.Proof}) ||
		len(result.ScenarioMappingGaps) != 0 || len(result.RehearsalProofs) != 0 {
		t.Fatal("expected a source pin diagnostic with no rehearsal proofs", value, err)
	}
}

func TestCutoverProofMappingGapsByItem(t *testing.T) {
	uat := scenarioPin{Proof: "e2e:invoice", Revision: 3, Hash: strings.Repeat("a", 64), Environment: "uat"}
	live := uat
	live.Environment = "live"
	uatMapping := scenarioMapping{V2: uat, V3Proof: "invoice:access"}
	liveMapping := scenarioMapping{V2: live, V3Proof: "invoice:access"}
	// One V3 proof can cover two pins when both mappings are explicitly declared.
	makeItem := func(key string, proofs []string) proposalItem {
		return proposalItem{Key: key, Action: "hold", Proofs: proofs, ScenarioPins: []scenarioPin{uat, live}, Checks: []string{"check"}}
	}
	plan := cutoverPlan{Digest: "snapshot", Main: "main", Items: []proposalItem{
		makeItem("GY-1", []string{uat.Proof, "unit:invoice"}),
		makeItem("GY-2", []string{uat.Proof, "unit:tax"}),
		makeItem("GY-3", []string{uat.Proof}),
		makeItem("GY-4", []string{uat.Proof, "unit:held"}),
	}}
	// The source can repeat a pin across criteria. Each distinct tuple still needs one mapping.
	plan.Items[1].ScenarioPins = []scenarioPin{uat, live, live}
	plan.Items[1].Checks = []string{"check", "tax-check", "tax-check", "browser-check"}
	plan.Items[3].Checks = []string{"held-check"}
	proposal := plan
	proposal.Items = slices.Clone(plan.Items)
	proposal.AvailableProofs = []string{"invoice:access", "unit:invoice"}
	proposal.AvailableChecks = []string{"check", "Tax-check"}
	for i := range proposal.Items[:3] {
		proposal.Items[i].Action = "rehearse"
		proposal.Items[i].Workspace = "clean"
	}
	proposal.Items[0].ScenarioMappings = []scenarioMapping{uatMapping, liveMapping}
	proposal.Items[1].ScenarioMappings = []scenarioMapping{uatMapping}
	proposal.Items[2].ScenarioMappings = []scenarioMapping{liveMapping}

	value, err := plan.audit(planJSON(t, proposal))
	result, ok := value.(cutoverResult)
	if err == nil || !ok {
		t.Fatalf("expected a blocked rehearsal report, got %+v, %v", value, err)
	}
	if !result.DryRun || result.Held != 1 || !slices.Equal(result.Rehearsable, []string{"GY-1"}) ||
		len(result.RehearsalProofs) != 1 ||
		!slices.Equal(result.RehearsalProofs["GY-1"], []string{"invoice:access", "unit:invoice"}) {
		t.Fatalf("unexpected rehearsal coverage: %+v", result)
	}
	if len(result.Rejected) != 2 || len(result.MissingProofs) != 2 || len(result.UnpinnedScenarioProofs) != 0 ||
		!slices.Equal(result.Rejected["GY-2"], []string{"unmapped_proof", "unmapped_check"}) ||
		!reflect.DeepEqual(result.MissingChecks, map[string][]string{"GY-2": {"tax-check", "browser-check"}}) ||
		!slices.Equal(result.Rejected["GY-3"], []string{"unmapped_proof"}) ||
		!slices.Equal(result.MissingProofs["GY-2"], []string{"e2e:invoice", "unit:tax"}) ||
		!slices.Equal(result.MissingProofs["GY-3"], []string{"e2e:invoice"}) ||
		!reflect.DeepEqual(result.UndeclaredProofs, map[string][]string{"GY-2": {"unit:tax"}}) ||
		len(result.ScenarioMappingGaps) != 2 ||
		!reflect.DeepEqual(result.ScenarioMappingGaps["GY-2"], []scenarioMappingGap{{V2: live, Reason: "missing_mapping"}}) ||
		!reflect.DeepEqual(result.ScenarioMappingGaps["GY-3"], []scenarioMappingGap{{V2: uat, Reason: "missing_mapping"}}) {
		t.Fatalf("unexpected proof gaps: %+v", result)
	}
	if got := planJSON(t, result); !bytes.Contains(got, []byte(`"undeclared_proofs":{"GY-2":["unit:tax"]}`)) {
		t.Fatalf("expected exact-name proof gap in JSON, got %s", got)
	}
	if got := planJSON(t, result); !bytes.Contains(got, []byte(`"missing_checks":{"GY-2":["tax-check","browser-check"]}`)) {
		t.Fatalf("expected exact-name check gaps in JSON, got %s", got)
	}

	proposal.AvailableProofs = append(proposal.AvailableProofs, "unit:tax")
	proposal.Items[1].ScenarioMappings = append(proposal.Items[1].ScenarioMappings, liveMapping)
	proposal.Items[2].ScenarioMappings = append(proposal.Items[2].ScenarioMappings, uatMapping)
	value, err = plan.audit(planJSON(t, proposal))
	result, ok = value.(cutoverResult)
	if err == nil || !ok ||
		!reflect.DeepEqual(result.Rejected, map[string][]string{"GY-2": {"unmapped_check"}}) ||
		len(result.MissingProofs) != 0 || len(result.ScenarioMappingGaps) != 0 ||
		len(result.RehearsalProofs["GY-2"]) != 0 {
		t.Fatalf("expected the check gap to block rehearsal after repairing the proof gaps, got %+v, %v", value, err)
	}

	proposal.AvailableChecks = append(proposal.AvailableChecks, "tax-check", "browser-check")
	value, err = plan.audit(planJSON(t, proposal))
	result, ok = value.(cutoverResult)
	if err != nil || !ok || result.Held != 1 ||
		len(result.MissingChecks) != 0 ||
		len(result.MissingProofs) != 0 || len(result.UndeclaredProofs) != 0 || len(result.Rejected) != 0 || len(result.ScenarioMappingGaps) != 0 ||
		!slices.Equal(result.Rehearsable, []string{"GY-1", "GY-2", "GY-3"}) ||
		!slices.Equal(result.RehearsalProofs["GY-2"], []string{"invoice:access", "unit:tax"}) ||
		!slices.Equal(result.RehearsalProofs["GY-3"], []string{"invoice:access"}) {
		t.Fatalf("expected completed mappings to clear the proof gaps, got %+v, %v", value, err)
	}

	stale := liveMapping
	stale.V2.Revision--
	wrongHash := uatMapping
	wrongHash.V2.Hash = strings.Repeat("b", 64)
	proposal.Items[1].ScenarioMappings = append(proposal.Items[1].ScenarioMappings, stale, wrongHash)
	proposal.Items[3].ScenarioMappings = []scenarioMapping{stale}
	value, err = plan.audit(planJSON(t, proposal))
	result, ok = value.(cutoverResult)
	if err == nil || !ok || len(result.Rejected) != 1 || len(result.MissingProofs) != 0 || len(result.ScenarioMappingGaps) != 0 ||
		!slices.Equal(result.Rejected["GY-2"], []string{"unexpected_scenario_mapping"}) ||
		result.Held != 1 || len(result.UnexpectedScenarioMappings) != 1 ||
		!slices.Equal(result.UnexpectedScenarioMappings["GY-2"], []scenarioMapping{stale, wrongHash}) ||
		!slices.Equal(result.Rehearsable, []string{"GY-1", "GY-3"}) || len(result.RehearsalProofs["GY-2"]) != 0 {
		t.Fatalf("expected a stale extra mapping to block only its item, got %+v, %v", value, err)
	}
	proposal.Items[1].ScenarioMappings = []scenarioMapping{uatMapping, liveMapping}
	value, err = plan.audit(planJSON(t, proposal))
	result, ok = value.(cutoverResult)
	if err != nil || !ok || result.Held != 1 || len(result.UnexpectedScenarioMappings) != 0 ||
		!slices.Equal(result.Rehearsable, []string{"GY-1", "GY-2", "GY-3"}) {
		t.Fatalf("expected the corrected proposal to pass, got %+v, %v", value, err)
	}
}

func TestCutoverInvalidUnpinnedProofName(t *testing.T) {
	const proof = "unit:invoice "
	plan := cutoverPlan{AvailableChecks: []string{"check"}, AvailableProofs: []string{proof}, Items: []proposalItem{
		{Key: "GY-1", Action: "rehearse", Workspace: "clean", Proofs: []string{proof}, Checks: []string{"check"}},
		{Key: "GY-2", Action: "hold", Proofs: []string{proof}, Checks: []string{"check"}},
	}}
	raw, err := plan.audit(planJSON(t, plan))
	result, ok := raw.(cutoverResult)
	if err == nil || !ok || result.Held != 1 || len(result.RehearsalProofs) != 0 ||
		!reflect.DeepEqual(result.Rejected, map[string][]string{"GY-1": {"unmapped_proof"}}) ||
		!reflect.DeepEqual(result.MissingProofs, map[string][]string{"GY-1": {proof}}) ||
		!reflect.DeepEqual(result.InvalidProofNames, map[string][]string{"GY-1": {proof}}) ||
		len(result.UndeclaredProofs) != 0 {
		t.Fatal(raw, err)
	}
}

func TestCutoverScenarioPinWithoutRequirement(t *testing.T) {
	pin := scenarioPin{Proof: "e2e:invoice", Revision: 3, Hash: strings.Repeat("a", 64), Environment: "live"}
	work := &sourceWork{Ready: true, Stage: "ready", ScenarioPins: []scenarioPin{pin, pin}}
	work.Policy.Checks = []string{"check"}
	plan := draft(continuityReport{
		Digest: "snapshot", Main: "main",
		Unfinished: []continuityItem{{Key: "GY-1", source: work}, {Key: "GY-2", source: work}},
	})
	proposal := plan
	proposal.Items = slices.Clone(plan.Items)
	proposal.AvailableChecks = []string{"check"}
	proposal.AvailableProofs = []string{"invoice:access"}
	proposal.Items[0].Action = "rehearse"
	proposal.Items[0].Workspace = "clean"
	proposal.Items[0].ScenarioMappings = []scenarioMapping{{V2: pin, V3Proof: "invoice:access"}}

	value, err := plan.audit(planJSON(t, proposal))
	result, ok := value.(cutoverResult)
	if err == nil || !ok || result.Held != 1 ||
		!reflect.DeepEqual(result.Rejected, map[string][]string{"GY-1": {"scenario_pin_without_requirement"}}) ||
		len(result.MissingProofs) != 0 || len(result.RehearsalProofs) != 0 ||
		!reflect.DeepEqual(result.ScenarioMappingGaps, map[string][]scenarioMappingGap{
			"GY-1": {{V2: pin, Reason: "pin_without_requirement"}},
		}) {
		t.Fatalf("expected the source pin gap to block only the proposed rehearsal, got %+v, %v", value, err)
	}
}

func TestCutoverReadOnly(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	file := filepath.Join(t.TempDir(), "ledger")
	if err = os.WriteFile(file, zipped(t), 0600); err != nil {
		t.Fatal(err)
	}
	archive, err := Archive(ctx, db, "import", file)
	if err != nil {
		t.Fatal(err)
	}
	digest := archive["digest"].(string)
	defer Archive(ctx, db, "rollback", digest)
	store, err := ledger.Open(ctx, url, "archive:"+digest)
	if err != nil {
		t.Fatal(err)
	}
	store.Close()
	if _, err = Adopt(ctx, db, "import", digest, "", archive["inventory_sha256"].(string)); err != nil {
		t.Fatal(err)
	}
	defer Adopt(ctx, db, "rollback", digest, "", "")
	repo, _ := testMirror(t)
	if _, err = db.Exec(ctx, "SET default_transaction_read_only=on"); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, "RESET default_transaction_read_only")
	v, err := Cutover(ctx, db, digest, repo, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw := planJSON(t, v)
	if bytes.Contains(raw, []byte("SECRET")) || bytes.Contains(raw, []byte("Download")) {
		t.Fatal("unexpected free text")
	}
	result, err := Cutover(ctx, db, digest, repo, raw)
	if err != nil || result.(cutoverResult).Held != 1 {
		t.Fatal(result, err)
	}
	if _, err = db.Exec(ctx, "RESET default_transaction_read_only"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(body,'{legacy,criteria}','[]') WHERE project='archive:'||$1`, digest); err != nil {
		t.Fatal(err)
	}
	if _, err = Cutover(ctx, db, digest, repo, raw); err == nil {
		t.Fatal("accepted modified adoption")
	}
}

func TestSubmittedCaseRequiresBothReceipts(t *testing.T) {
	const name = "e2e:invoice"
	proof := name + "@sha256:" + strings.Repeat("b", 64)
	item := proposalItem{Key: "GY-1", Proofs: []string{name}, SubmittedCases: map[string]string{name: proof}, Workspace: "clean", Action: "resume"}
	source := cutoverPlan{Items: []proposalItem{item}}
	plan := source
	for _, available := range [][]string{{name}, {proof}, {name, proof}} {
		plan.AvailableProofs = available
		result, err := source.audit(planJSON(t, plan))
		if len(available) == 1 {
			if err == nil {
				t.Fatal("approved incomplete receipts", available)
			}
		} else if err != nil || !slices.Equal(result.(cutoverResult).ResumeProofs[item.Key], available) {
			t.Fatal(result, err)
		}
	}
	item.SubmittedCases = map[string]string{name: proof + "0"}
	plan.Items = []proposalItem{item}
	if _, err := source.audit(planJSON(t, plan)); err == nil {
		t.Fatal("accepted edited digest")
	}
}
