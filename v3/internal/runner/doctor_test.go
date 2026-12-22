package runner

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/doctor"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// The nested worker fault from #5989: the Test Runner cannot create its
// namespace on build-1. The role line is what the runner writes on top.
const doctorBwrap = "Test Runner · build-1 · 1.2s · base b1 · submission · candidate\nbwrap: Creating new namespace failed: Not supported\nexit status 255\n"

const doctorHelper = "Test Runner · build-1 · 1.2s · base b1 · submission · candidate\n--- FAIL: TestHelper\nexpected 1, got 2\n"

const doctorFixtureBoiler = "Interactive QA was blocked. Nothing was approved. Inspect the private log and QA evidence"

// #145: the actual cause follows the blocked marker, not the boilerplate.
const doctorFixtureBlock = "Interactive QA · blocked · Missing inbound fixture for the preview\nwrapper log"

func doctorSetup(t *testing.T) (context.Context, *ledger.Store, Project, string) {
	t.Helper()
	ctx := t.Context()
	s, err := ledger.Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	dir := t.TempDir()
	// Repo is a real disposable Git repository, like the deployed runner uses.
	repo := filepath.Join(dir, "repo.git")
	if out, err := exec.Command("git", "init", "--bare", "-q", repo).CombinedOutput(); err != nil {
		t.Fatal("git init:", err, string(out))
	}
	return ctx, s, Project{Doctor: filepath.Join(dir, "doctor"), DoctorDir: filepath.Join(dir, "history"), Repo: repo}, dir
}

func doctorStep(t *testing.T, ctx context.Context, s *ledger.Store, id int64, r ledger.Result) {
	t.Helper()
	a, err := s.Claim(ctx, id, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, r); err != nil {
		t.Fatal(err)
	}
}

func doctorPreviewW(t *testing.T, ctx context.Context, s *ledger.Store, id int64) ledger.Work {
	t.Helper()
	w, err := s.Preview(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

// doctorFailing records two real verifying failures with the given detail.
func doctorFailing(t *testing.T, ctx context.Context, s *ledger.Store, title, reason string) ledger.Work {
	t.Helper()
	w, err := s.Create(ctx, title, "criteria", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Head: "h1", Base: "b1"})
		doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "failed", Detail: reason})
	}
	return doctorPreviewW(t, ctx, s, w.ID)
}

// doctorParked adds a third failure, which parks the item for the Lead.
func doctorParked(t *testing.T, ctx context.Context, s *ledger.Store, title, reason string) ledger.Work {
	t.Helper()
	w := doctorFailing(t, ctx, s, title, reason)
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Head: "h1", Base: "b1"})
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "failed", Detail: reason})
	w = doctorPreviewW(t, ctx, s, w.ID)
	if !w.NeedsLead() {
		t.Fatal("test precondition: the item must be parked for the Lead", w.Stage, w.Failures)
	}
	return w
}

// doctorHold drives an item through every gate into a blocked QA hold.
func doctorHold(t *testing.T, ctx context.Context, s *ledger.Store, title string) ledger.Work {
	t.Helper()
	w, err := s.Create(ctx, title, "criteria", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Base: "base", Head: "head"})
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Base: "base", Candidate: "tested"})
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Base: "base", Head: "head"})
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "attention", Candidate: "tested", Attention: doctorFixtureBoiler, Detail: doctorFixtureBlock})
	held := doctorPreviewW(t, ctx, s, w.ID)
	if !held.Held() {
		t.Fatal("test precondition: the item must be held", held.Stage, held.Attention)
	}
	return held
}

// doctorLive walks a work item through every gate until it is live.
func doctorLive(t *testing.T, ctx context.Context, s *ledger.Store, id int64) {
	t.Helper()
	for i := 0; i < 20; i++ {
		w := doctorPreviewW(t, ctx, s, id)
		if w.Stage == "live" {
			return
		}
		r := ledger.Result{Outcome: "passed", Base: "b", Head: w.Head, Candidate: w.Candidate}
		if r.Head == "" {
			r.Head = "h"
		}
		if r.Candidate == "" {
			r.Candidate = "c"
		}
		doctorStep(t, ctx, s, id, r)
	}
	t.Fatal("the repair never reached live")
}

// doctorScript installs a fake doctor that logs every request and answers
// with reply.
func doctorScript(t *testing.T, dir, reply string) {
	t.Helper()
	log := filepath.Join(dir, "requests")
	script := "#!/bin/sh\ncat >> " + log + "\necho >> " + log + "\nprintf '%s' '" + reply + "'\n"
	if err := os.WriteFile(filepath.Join(dir, "doctor"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
}

func doctorRequests(t *testing.T, dir string) []doctor.Request {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "requests"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []doctor.Request
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var r doctor.Request
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("request %q: %v", line, err)
		}
		out = append(out, r)
	}
	return out
}

func doctorBriefs(t *testing.T, ctx context.Context, s *ledger.Store, prefix string) int {
	t.Helper()
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, w := range st.Work {
		if strings.HasPrefix(w.Title, prefix) {
			n++
		}
	}
	return n
}

func doctorPasses(t *testing.T, ctx context.Context, s *ledger.Store, p Project, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		if err := p.DoctorPass(ctx, s); err != nil {
			t.Fatal(err)
		}
	}
}

func doctorIncidentFor(t *testing.T, ctx context.Context, s *ledger.Store, id int64) (ledger.State, doctor.Incident) {
	t.Helper()
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range doctor.Triage(st, time.Now(), 1) {
		if slices.Contains(c.Affected, id) {
			return st, c
		}
	}
	t.Fatal("test precondition: the work must be an incident")
	return st, doctor.Incident{}
}

// #5989: several jobs share one nested worker fault. An explicit request on
// a sibling, automatic passes and a second loop on another host all join
// one investigation that names every affected job.
func TestDoctorNestedWorkerFailureShared(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"infra-namespace","diagnosis":"the host cannot create namespaces","action":"escalate"}`)
	var jobs []ledger.Work
	for _, title := range []string{"nested unit", "nested docs", "nested export"} {
		jobs = append(jobs, doctorFailing(t, ctx, s, title, doctorBwrap))
	}
	if err := p.RequestDoctor(ctx, s, jobs[2].ID, jobs[2].Epoch+1); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("a request for another epoch was accepted:", err)
	}
	if err := p.RequestDoctor(ctx, s, jobs[1].ID, jobs[1].Epoch); err != nil {
		t.Fatal(err)
	}
	doctorPasses(t, ctx, s, p, 2)
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 1)
	got := doctorRequests(t, dir)
	if len(got) != 1 {
		t.Fatal("expected one shared investigation, got", len(got))
	}
	r := got[0]
	if len(r.Related) != 3 || r.Task != jobs[0].ID || r.Stage != "verifying" || r.Actor != "Test Runner" || r.Host != "build-1" || !strings.HasPrefix(r.Cause, "infra:namespace") {
		t.Fatalf("the request lost the incident identity: %+v", r)
	}
	if len(r.Evidence) == 0 || !strings.HasPrefix(r.Evidence[0], "events:work/") || strings.Contains(r.Summary, "exit status 255") {
		t.Fatal("the request lost its evidence reference or carried raw log text:", r.Evidence, r.Summary)
	}
	public, err := os.ReadFile(filepath.Join(p.DoctorDir, "doctor-incidents.json"))
	if err != nil || !strings.Contains(string(public), "infra-namespace") || strings.Contains(string(public), "bwrap") {
		t.Fatal("the public incident view is not safe:", string(public), err)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range jobs {
		if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != w.Epoch || after.Stage != w.Stage {
			t.Fatal("escalation changed unparked work:", after.Stage, after.Epoch)
		}
		escalated := false
		for _, e := range st.Events {
			if e.WorkID == w.ID && e.Actor == "Factory Doctor" && e.Action == "escalated" {
				escalated = true
			}
		}
		if !escalated {
			t.Fatal("the escalation never reached job", w.ID, "through the ledger")
		}
	}
}

// A healthy build and a first review rejection that quotes the namespace
// fault never pay for a diagnosis.
func TestDoctorHealthyAndQuotedRejectionNoop(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"x-y-z","diagnosis":"d","action":"escalate"}`)
	healthy, err := s.Create(ctx, "healthy outcome", "criteria", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Claim(ctx, healthy.ID, time.Hour); err != nil {
		t.Fatal(err)
	}
	review, err := s.Create(ctx, "review rejection", "criteria", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	doctorStep(t, ctx, s, review.ID, ledger.Result{Outcome: "passed", Head: "h", Base: "b"})
	doctorStep(t, ctx, s, review.ID, ledger.Result{Outcome: "passed", Base: "b", Candidate: "c"})
	doctorStep(t, ctx, s, review.ID, ledger.Result{Outcome: "failed", Detail: "Findings: revert. The helper quotes the runner:\n" + doctorBwrap})
	doctorPasses(t, ctx, s, p, 2)
	if err := p.RequestDoctor(ctx, s, healthy.ID, doctorPreviewW(t, ctx, s, healthy.ID).Epoch); !errors.Is(err, ErrNoIncident) {
		t.Fatal("healthy work must report no incident:", err)
	}
	if got := doctorRequests(t, dir); len(got) != 0 {
		t.Fatal("the doctor was paid for healthy work or a quoted rejection:", got)
	}
}

// A bogus reply is refused once, backs off, keeps the work untouched, stays
// private and is not re-asked by a competing loop either.
func TestDoctorBogusReplyIsBounded(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `total nonsense`)
	w := doctorFailing(t, ctx, s, "bogus target", doctorBwrap)
	if err := p.DoctorPass(ctx, s); err == nil {
		t.Fatal("expected a refusal error")
	}
	doctorPasses(t, ctx, s, p, 3)
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 2)
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("the refused call was re-asked:", len(got))
	}
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != w.Epoch || after.Stage != w.Stage {
		t.Fatal("a refused verdict changed the work")
	}
	public, _ := os.ReadFile(filepath.Join(p.DoctorDir, "doctor-incidents.json"))
	if strings.Contains(string(public), "nonsense") {
		t.Fatal("refusal text leaked into the public view")
	}
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Outcome != doctor.OutcomeRefused || h.Incidents[0].Attempts != 1 {
		t.Fatal("the refusal was not recorded once:", h, err)
	}
}

// A doctor escalation of parked work advances its epoch through the Lead
// path. Neither this loop nor a competing one asks again about it.
func TestDoctorEscalationDedupAcrossLoops(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"infra-namespace","diagnosis":"d","action":"escalate"}`)
	w := doctorParked(t, ctx, s, "escalated target", doctorBwrap)
	doctorPasses(t, ctx, s, p, 1)
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch == w.Epoch {
		t.Fatal("test precondition: the Lead escalation must advance the epoch")
	}
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 2)
	doctorPasses(t, ctx, s, p, 2)
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("an unchanged escalation was paid for again:", len(got))
	}
}

// An unchanged escalation of unparked work never buys a second paid call,
// on any host and even after the escalation marker's one-hour wait expired.
func TestDoctorEscalationDedupUnparkedAfterTimeout(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"infra-namespace","diagnosis":"d","action":"escalate"}`)
	w := doctorFailing(t, ctx, s, "unparked escalation", doctorBwrap)
	st, inc := doctorIncidentFor(t, ctx, s, w.ID)
	start := time.Now()
	if err := p.doctorIncident(ctx, s, &doctor.History{}, st, inc, start); err != nil {
		t.Fatal(err)
	}
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != w.Epoch || after.Stage != w.Stage {
		t.Fatal("escalation changed unparked work")
	}
	later := start.Add(4 * escalatedWait)
	st, _ = doctorIncidentFor(t, ctx, s, w.ID)
	for i := 0; i < 2; i++ {
		if err := p.doctorIncident(ctx, s, &doctor.History{}, st, inc, later); !errors.Is(err, ErrDoctorSkip) {
			t.Fatal("an expired escalation marker did not suppress the repeat call on another host:", err)
		}
	}
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("an unchanged escalation of unparked work was paid for again:", got)
	}
}

// A model-only verified claim never resumes parked work: the doctor's word
// is not evidence, the work stays parked and nothing is retried.
func TestDoctorParkedResumeNeedsLedgerEvidence(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"wrapper-fixed","diagnosis":"d","action":"resume","verified":true}`)
	w := doctorParked(t, ctx, s, "model-only resume", doctorBwrap)
	doctorPasses(t, ctx, s, p, 2)
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != w.Epoch {
		t.Fatal("parked work was resumed on the doctor's claim alone")
	}
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Outcome != doctor.OutcomeRefused {
		t.Fatal("the unverified resume was not refused:", h, err)
	}
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("the refused resume was re-asked:", got)
	}
}

// A verified resume moves parked work only with ledger-verified remediation:
// here a linked repair that went live.
func TestDoctorStaleRecoveryNeedsLiveRepair(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	w := doctorParked(t, ctx, s, "recovery target", doctorBwrap)
	doctorScript(t, dir, `{"code":"wrapper-fix","diagnosis":"d","action":"repair","repair_title":"Fix the wrapper","repair_criteria":"Make the wrapper work."}`)
	doctorPasses(t, ctx, s, p, 1)
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Repair == 0 {
		t.Fatal("no repair was linked:", h, err)
	}
	repair := h.Incidents[0].Repair
	doctorScript(t, dir, `{"code":"wrapper-fixed","diagnosis":"d","action":"resume","verified":true}`)
	doctorPasses(t, ctx, s, p, 1)
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != w.Epoch {
		t.Fatal("parked work resumed before the repair verified live")
	}
	doctorLive(t, ctx, s, repair)
	doctorPasses(t, ctx, s, p, 1)
	if resumed := doctorPreviewW(t, ctx, s, w.ID); resumed.Epoch == w.Epoch {
		t.Fatal("the verified resume did not go through the Lead path")
	}
	if n := doctorBriefs(t, ctx, s, "Fix the wrapper"); n != 1 {
		t.Fatal("the repair was bought more than once:", n)
	}
}

// #145: one missing inbound fixture blocks two jobs. One investigation keeps
// the actual block, one repair is linked to both holds, and after it
// verifies live each hold rechecks.
func TestDoctorMissingInboundFixture(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"missing-inbound-fixture","diagnosis":"the QA fixture is missing","action":"repair","repair_title":"Restore the inbound QA fixture","repair_criteria":"Serve the fixture the QA check reads."}`)
	h1 := doctorHold(t, ctx, s, "hold one")
	h2 := doctorHold(t, ctx, s, "hold two")
	doctorPasses(t, ctx, s, p, 2)
	got := doctorRequests(t, dir)
	if len(got) != 1 || got[0].Trigger != doctor.TriggerQABlock || len(got[0].Related) != 2 {
		t.Fatal("the shared hold was not investigated once:", got)
	}
	if !strings.Contains(got[0].Summary, "Missing inbound fixture") || len(got[0].Prior) == 0 || !strings.Contains(got[0].Prior[0], "Missing inbound fixture") {
		t.Fatal("the captured request dropped the actual block:", got[0].Summary, got[0].Prior)
	}
	one, two := doctorPreviewW(t, ctx, s, h1.ID), doctorPreviewW(t, ctx, s, h2.ID)
	if one.HoldRepair == 0 || one.HoldRepair != two.HoldRepair {
		t.Fatal("the repair was not linked to every hold:", one.HoldRepair, two.HoldRepair)
	}
	doctorScript(t, dir, `{"code":"fixture-restored","diagnosis":"d","action":"resume","verified":true}`)
	doctorPasses(t, ctx, s, p, 1)
	if !doctorPreviewW(t, ctx, s, h1.ID).Held() || !doctorPreviewW(t, ctx, s, h2.ID).Held() {
		t.Fatal("a hold rechecked before the linked repair verified live")
	}
	doctorLive(t, ctx, s, one.HoldRepair)
	doctorPasses(t, ctx, s, p, 2)
	for _, id := range []int64{h1.ID, h2.ID} {
		if doctorPreviewW(t, ctx, s, id).Held() {
			t.Fatal("hold", id, "was stranded after the verified repair")
		}
	}
	if n := doctorBriefs(t, ctx, s, "Restore the inbound QA fixture"); n != 1 {
		t.Fatal("the repair was bought twice:", n)
	}
	public, _ := os.ReadFile(filepath.Join(p.DoctorDir, "doctor-incidents.json"))
	if strings.Contains(string(public), "Missing inbound fixture") || strings.Contains(string(public), "wrapper log") {
		t.Fatal("hold text leaked into the public view")
	}
}

// A configured LeadFollowUp keeps parked work: the doctor never acts on it
// and an explicit request for it is a skip.
func TestDoctorPreservesLeadBehavior(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"lease-expired","diagnosis":"d","action":"escalate"}`)
	p.LeadFollowUp = filepath.Join(dir, "lead-followup")
	parked := doctorParked(t, ctx, s, "parked for the Lead", doctorBwrap)
	doctorPasses(t, ctx, s, p, 2)
	if got := doctorRequests(t, dir); len(got) != 0 {
		t.Fatal("the doctor acted on Lead-owned work:", got)
	}
	if err := p.RequestDoctor(ctx, s, parked.ID, parked.Epoch); !errors.Is(err, ErrDoctorSkip) {
		t.Fatal("an explicit request for Lead-owned work must be a skip:", err)
	}
}

// A shutdown during a call is neither a fault nor a refusal.
func TestDoctorShutdownIsNotARefusal(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	if err := os.WriteFile(p.Doctor, []byte("#!/bin/sh\nsleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}
	doctorFailing(t, ctx, s, "shutdown target", doctorBwrap)
	call, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := p.DoctorPass(call, s); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("expected the cancellation to surface, got", err)
	}
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Attempts != 0 {
		t.Fatal("a shutdown was recorded as an attempt:", h, err)
	}
	doctorScript(t, dir, `{"code":"infra-namespace","diagnosis":"d","action":"escalate"}`)
	doctorPasses(t, ctx, s, p, 1)
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("the pass after the shutdown did not investigate:", len(got))
	}
}

// Load validates Doctor like every other operator executable, and an absent
// setting loads unchanged with the same policy key.
func TestDoctorConfigValidation(t *testing.T) {
	dir := t.TempDir()
	load := func(extra map[string]any) (Project, string, error) {
		config := map[string]any{"Repo": filepath.Join(dir, "repo.git"), "Seconds": 60, "Builder": "/bin/true", "TestRunner": "/bin/true",
			"Review": "/bin/true", "Validate": "/bin/true", "Deploy": "/bin/true", "Live": "/bin/true"}
		for k, v := range extra {
			config[k] = v
		}
		data, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "project.json")
		if err = os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path)
	}
	if _, _, err := load(map[string]any{"Doctor": "doctor.sh"}); err == nil {
		t.Fatal("accepted a relative Doctor path")
	}
	_, plain, err := load(nil)
	if err != nil {
		t.Fatal(err)
	}
	p, withDoctor, err := load(map[string]any{"Doctor": filepath.Join(dir, "doctor")})
	if err != nil || p.Doctor == "" || withDoctor != plain {
		t.Fatal("Doctor must load without changing the policy key:", err)
	}
}

// Feedback stays inside the ledger limits however long the verdict is.
func TestDoctorFeedbackStaysBounded(t *testing.T) {
	long := strings.Repeat("ß word ", 400)
	v, err := doctor.DecodeVerdict([]byte(`{"code":"long-feedback","diagnosis":"` + long + `","suggested_fix":"` + long + `","regression_check":"` + long + `","action":"feedback"}`))
	if err != nil {
		t.Fatal(err)
	}
	repair := doctorFeedback(ledger.Work{ID: 123456789}, v)
	if repair.Action != doctor.Repair || len(repair.RepairTitle) > 200 || len(repair.RepairCriteria) > doctor.MaxCriteria+len("…") {
		t.Fatal("feedback exceeded the ledger limits:", len(repair.RepairTitle), len(repair.RepairCriteria))
	}
	if !strings.HasPrefix(repair.RepairTitle, "Builder feedback for work 123456789") || strings.ToValidUTF8(repair.RepairCriteria, "") != repair.RepairCriteria {
		t.Fatal("feedback lost its identity or split a character")
	}
	_ = fmt.Sprint()
}

// doctorToStage walks a work item through every gate with passing results
// until it reaches the named stage.
func doctorToStage(t *testing.T, ctx context.Context, s *ledger.Store, id int64, stage string) {
	t.Helper()
	for i := 0; i < 20; i++ {
		w := doctorPreviewW(t, ctx, s, id)
		if w.Stage == stage {
			return
		}
		r := ledger.Result{Outcome: "passed", Base: "b", Head: w.Head, Candidate: w.Candidate}
		if r.Head == "" {
			r.Head = "h"
		}
		if r.Candidate == "" {
			r.Candidate = "c"
		}
		doctorStep(t, ctx, s, id, r)
	}
	t.Fatal("the item never reached", stage)
}

// A parked item whose candidate failed a live check keeps that candidate, so
// its own earlier passing verify runs are at the same revision but BEFORE
// the failure. Such passes are not remediation: a resume verdict with the
// doctor's claim alone must be refused even though a pass at the current
// revision exists in the ledger.
func TestDoctorParkedResumeAfterLiveFailureNeedsEvidence(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"wrapper-fixed","diagnosis":"d","action":"resume","verified":true}`)
	w := doctorFailing(t, ctx, s, "live failure target", doctorBwrap)
	doctorToStage(t, ctx, s, w.ID, "released")
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "failed", Detail: doctorBwrap})
	after := doctorPreviewW(t, ctx, s, w.ID)
	if !after.Parked() || after.Candidate == "" {
		t.Fatal("test precondition: the live-check failure must park the item with its candidate", after.Stage, after.Failures, after.Candidate)
	}
	doctorPasses(t, ctx, s, p, 2)
	if resumed := doctorPreviewW(t, ctx, s, w.ID); resumed.Epoch != after.Epoch {
		t.Fatal("a pass predating the failure stood in for verified remediation")
	}
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Outcome != doctor.OutcomeRefused {
		t.Fatal("the unverified live-failure resume was not refused:", h, err)
	}
}

// One shared fault, one repair: when the primary of a shared incident
// recovers but a sibling keeps failing, a competing loop with a fresh
// history adopts the marker's repair instead of commissioning a second
// brief, and any follow-up request still names the original repair.
func TestDoctorSiblingKeepsRepairAfterPrimaryRecovers(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"wrapper-fix","diagnosis":"d","action":"repair","repair_title":"Fix the nested wrapper","repair_criteria":"Make the wrapper work."}`)
	primary := doctorFailing(t, ctx, s, "primary job", doctorBwrap)
	sibling := doctorFailing(t, ctx, s, "sibling job", doctorBwrap)
	doctorPasses(t, ctx, s, p, 1)
	if n := doctorBriefs(t, ctx, s, "Fix the nested wrapper"); n != 1 {
		t.Fatal("test precondition: exactly one repair must be commissioned:", n)
	}
	// The primary recovers through its own gates; the sibling keeps failing.
	doctorLive(t, ctx, s, primary.ID)
	if still := doctorPreviewW(t, ctx, s, sibling.ID); still.Stage == "live" {
		t.Fatal("test precondition: the sibling must keep failing")
	}
	// A competing loop on another host starts with no history at all.
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 2)
	if n := doctorBriefs(t, ctx, s, "Fix the nested wrapper"); n != 1 {
		t.Fatal("a recovered primary's sibling bought a second brief:", n)
	}
	got := doctorRequests(t, dir)
	for _, r := range got[1:] {
		if r.Repair == 0 {
			t.Fatal("a follow-up request lost the original repair link:", r.Task, r.Repair)
		}
	}
	h, err := doctor.Load(second.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Repair == 0 {
		t.Fatal("the competing loop did not adopt the linked repair:", h, err)
	}
}

// The paid call budget runs out on parked, doctor-owned work: three bogus
// replies, then the attempt-limit escalation goes through the Lead path and
// advances the epoch. The record and the marker follow the new epoch, so
// neither this loop after the one-hour escalation cooldown nor a competing
// loop with a fresh history ever pays again for the unchanged escalation.
// (Model-only resume and verdict escalation are covered above.)
func TestDoctorAttemptBudgetEscalationFollowsEpoch(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `total nonsense`)
	w := doctorParked(t, ctx, s, "budget target", doctorBwrap)
	h := &doctor.History{}
	start := time.Now()
	for i := 0; i < doctor.MaxAttempts; i++ {
		st, inc := doctorIncidentFor(t, ctx, s, w.ID)
		at := start.Add(time.Duration(i) * 2 * time.Hour)
		if err := p.doctorIncident(ctx, s, h, st, inc, at); err == nil || errors.Is(err, ErrDoctorSkip) {
			t.Fatal("a bogus reply was not refused as one paid call:", err)
		}
	}
	if got := doctorRequests(t, dir); len(got) != doctor.MaxAttempts {
		t.Fatal("test precondition: every bogus reply must be one paid call:", len(got))
	}
	st, inc := doctorIncidentFor(t, ctx, s, w.ID)
	if err := p.doctorIncident(ctx, s, h, st, inc, start.Add(8*time.Hour)); err != nil {
		t.Fatal(err)
	}
	after := doctorPreviewW(t, ctx, s, w.ID)
	if after.Epoch == w.Epoch {
		t.Fatal("test precondition: the attempt-limit escalation must advance the epoch through the Lead path")
	}
	if len(h.Incidents) != 1 || h.Incidents[0].Outcome != doctor.OutcomeEscalated || h.Incidents[0].Epoch != after.Epoch {
		t.Fatalf("the escalated record did not follow the new epoch: %+v", h.Incidents)
	}
	marker, err := s.DoctorLast(ctx, doctor.IncidentCode(inc.Key))
	if err != nil || !marker.Binds(w.ID, after.Epoch) || marker.Checked != doctorEscalatedCheck {
		t.Fatalf("the escalation marker did not bind the new epoch: %+v %v", marker, err)
	}
	// Long after the escalation wait, this loop and a fresh one both skip.
	later := start.Add(8*time.Hour + 4*escalatedWait)
	if st, err = s.State(ctx); err != nil {
		t.Fatal(err)
	}
	for _, c := range doctor.Triage(st, time.Now(), 1) {
		if !slices.Contains(c.Affected, w.ID) {
			continue
		}
		for _, hist := range []*doctor.History{h, {}} {
			if err := p.doctorIncident(ctx, s, hist, st, c, later); !errors.Is(err, ErrDoctorSkip) {
				t.Fatal("an unchanged budget escalation was reopened:", err)
			}
		}
	}
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 2)
	doctorPasses(t, ctx, s, p, 1)
	if got := doctorRequests(t, dir); len(got) != doctor.MaxAttempts {
		t.Fatal("an unchanged budget escalation bought another paid call:", len(got))
	}
}

// Recovery followed by recurrence: a repair goes live, the doctor resumes
// the parked work, the same fault recurs and parks again. The consumed
// repair never vouches for the recurrence: a resume verdict retries nothing,
// no competing loop adopts it, and a fresh repair stays commissionable.
func TestDoctorRecurrenceAfterResumeNeedsNewRepair(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	repairReply := `{"code":"wrapper-fix","diagnosis":"d","action":"repair","repair_title":"Fix the recurring wrapper","repair_criteria":"Make the wrapper work."}`
	resumeReply := `{"code":"wrapper-fixed","diagnosis":"d","action":"resume","verified":true}`
	w := doctorParked(t, ctx, s, "recurrence target", doctorBwrap)
	doctorScript(t, dir, repairReply)
	doctorPasses(t, ctx, s, p, 1)
	h, err := doctor.Load(p.DoctorDir)
	if err != nil || len(h.Incidents) != 1 || h.Incidents[0].Repair == 0 {
		t.Fatal("no repair was linked:", h, err)
	}
	doctorLive(t, ctx, s, h.Incidents[0].Repair)
	doctorScript(t, dir, resumeReply)
	doctorPasses(t, ctx, s, p, 1)
	resumed := doctorPreviewW(t, ctx, s, w.ID)
	if resumed.Epoch == w.Epoch {
		t.Fatal("test precondition: the verified live repair must resume the work")
	}
	// The same fault recurs and parks the work again.
	if resumed.Stage != "queued" {
		doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Head: "h1", Base: "b1"})
	}
	doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "failed", Detail: doctorBwrap})
	parked := doctorPreviewW(t, ctx, s, w.ID)
	if !parked.Parked() {
		t.Fatal("test precondition: the recurrence must park the work", parked.Stage, parked.Failures)
	}
	doctorPasses(t, ctx, s, p, 1)
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != parked.Epoch {
		t.Fatal("the recurrence was retried on a consumed repair")
	}
	// A competing loop with a fresh history never adopts the consumed repair.
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 1)
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != parked.Epoch {
		t.Fatal("a competing loop retried the recurrence on a consumed repair")
	}
	// A fresh repair stays commissionable for the recurrence.
	doctorScript(t, dir, repairReply)
	if h, err = doctor.Load(p.DoctorDir); err != nil {
		t.Fatal(err)
	}
	st, inc := doctorIncidentFor(t, ctx, s, w.ID)
	if err = p.doctorIncident(ctx, s, h, st, inc, time.Now().Add(3*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if n := doctorBriefs(t, ctx, s, "Fix the recurring wrapper"); n != 2 {
		t.Fatal("the recurrence could not commission a fresh repair:", n)
	}
}

// After the Lead follow-up recorded its one decision and handed parked
// work to the operator, the configured doctor diagnoses it once, without
// racing the Lead and without changing the work.
func TestDoctorDiagnosesAfterLeadHandOff(t *testing.T) {
	ctx, s, p, dir := doctorSetup(t)
	doctorScript(t, dir, `{"code":"infra-namespace","diagnosis":"d","action":"escalate"}`)
	p.LeadFollowUp = filepath.Join(dir, "lead-followup")
	w := doctorParked(t, ctx, s, "handed off by the Lead", doctorBwrap)
	if _, err := s.LeadFollowUp(ctx, w, ledger.FollowUpAnswer{Action: "escalate", Reason: "operator decides"}); err != nil {
		t.Fatal(err)
	}
	handed := doctorPreviewW(t, ctx, s, w.ID)
	if !handed.LeadReviewed || !handed.Parked() {
		t.Fatal("test precondition: the Lead must have decided and the work stays parked")
	}
	doctorPasses(t, ctx, s, p, 2)
	if got := doctorRequests(t, dir); len(got) != 1 || got[0].Task != w.ID {
		t.Fatal("the doctor did not diagnose work the Lead handed off exactly once:", got)
	}
	if after := doctorPreviewW(t, ctx, s, w.ID); after.Epoch != handed.Epoch || after.Stage != handed.Stage {
		t.Fatal("the doctor changed work the Lead handed off")
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	escalations := 0
	for _, e := range st.Events {
		if e.WorkID == w.ID && e.Action == "escalated" {
			escalations++
			if e.Actor == "Factory Doctor" {
				t.Fatal("the Doctor replaced the Lead's escalation")
			}
		}
	}
	if escalations != 1 {
		t.Fatal("expected the one original escalation, got", escalations)
	}
	second := p
	second.DoctorDir = filepath.Join(dir, "history2")
	doctorPasses(t, ctx, s, second, 2)
	if got := doctorRequests(t, dir); len(got) != 1 {
		t.Fatal("a competing loop paid again for the handed-off escalation:", len(got))
	}
}

// Live proof binds to the occurrence it remediates: a repair live before the
// latest failure or hold is consumed and never resumes the recurrence.
func TestDoctorRemediationPostdatesFailure(t *testing.T) {
	t0 := time.Now()
	ev := func(id int64, action, stage string, at time.Time) ledger.Event {
		return ledger.Event{WorkID: id, Action: action, Stage: stage, At: at}
	}
	w := ledger.Work{ID: 1, Stage: "rework", Failures: 3}
	st := ledger.State{Events: []ledger.Event{ev(9, "passed", "live", t0), ev(1, "failed", "rework", t0.Add(time.Minute))}}
	if parkedRemediationVerified(st, w, 9, "live") {
		t.Fatal("a repair live before the latest failure resumed the recurrence")
	}
	st.Events = append(st.Events, ev(9, "passed", "live", t0.Add(2*time.Minute)))
	if !parkedRemediationVerified(st, w, 9, "live") {
		t.Fatal("a repair live after the failure was not accepted")
	}
	st.Events = append(st.Events, ev(2, "attention", "validation", t0.Add(time.Minute)))
	if !liveAfter(st, 2, "attention", 9) {
		t.Fatal("a repair live after the hold did not clear it")
	}
	st.Events = append(st.Events, ev(2, "attention", "validation", t0.Add(3*time.Minute)))
	if liveAfter(st, 2, "attention", 9) {
		t.Fatal("a consumed repair cleared a new hold")
	}
}
