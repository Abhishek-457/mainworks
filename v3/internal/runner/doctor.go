package runner

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"

	"mainworks.local/v3/internal/diagnose"
	"mainworks.local/v3/internal/doctor"
	"mainworks.local/v3/internal/ledger"
)

// Factory Doctor supervision. The Coordinator detects incidents from ledger
// state, groups shared root causes under their authoritative actor and asks
// the operator-configured doctor once per incident. Verdicts act only
// through existing authorized ledger paths. A configured LeadQA or
// LeadFollowUp keeps its work and the doctor never acts twice on it.

const (
	// doctorMaxCalls bounds the doctor calls of one pass.
	doctorMaxCalls = 4
	// doctorQueueConfirm is how long a queue stall must persist first.
	doctorQueueConfirm = 10 * time.Minute
	// doctorQueueGap is the longest pause between sightings that still
	// counts as one continuously observed queue stall.
	doctorQueueGap = 5 * time.Minute
	// doctorClosedWait keeps the cross-host marker of a closed incident in
	// force. A changed epoch is a new question regardless.
	doctorClosedWait = 30 * 24 * time.Hour
	// escalatedWait bounds the wait-until of an escalated incident's
	// marker. The decision itself stays in the marker's checked field
	// forever, so an unchanged escalation never buys a second paid call
	// even after this wait, on any host.
	escalatedWait = time.Hour
	// doctorEscalatedCheck marks a marker as recording an escalation
	// decision for its exact work item and epoch.
	doctorEscalatedCheck = "esc"
	// doctorUsedPrefix marks a marker whose repair a resume consumed. The
	// repair never vouches for a later occurrence and never links again.
	doctorUsedPrefix = "used-"
)

var (
	// ErrNoIncident: the requested work is healthy; the doctor is not called.
	ErrNoIncident = errors.New("no incident")
	// ErrDoctorSkip: the Lead owns the work, or the incident is closed,
	// backing off, waiting on its repair or handled by another loop.
	ErrDoctorSkip      = errors.New("skipped")
	errDoctorDuplicate = errors.New("duplicate repair verdict")
	errDoctorNoResume  = errors.New("resume has no authorized path")
)

// doctorPreview is the read seam for a linked repair's state. ErrBusy means
// the repair row is locked by another writer right now: the incident waits
// instead of guessing an empty state.
var doctorPreview = func(ctx context.Context, s *ledger.Store, id int64) (ledger.Work, error) {
	return s.Preview(ctx, id)
}

// DoctorPass investigates the incidents detected now. Without Doctor it does
// nothing, so an upgrade without the setting keeps the previous behavior.
func (p Project) DoctorPass(ctx context.Context, s *ledger.Store) error {
	return p.doctorPass(ctx, s, 0, 0)
}

// RequestDoctor asks about one work item at its current epoch. It joins the
// same incident and dedup as automatic detection and offers no stage control.
func (p Project) RequestDoctor(ctx context.Context, s *ledger.Store, task, epoch int64) error {
	if task == 0 {
		return ErrNoIncident
	}
	return p.doctorPass(ctx, s, task, epoch)
}

func (p Project) doctorWorkers() int {
	if p.Workers > 0 {
		return p.Workers
	}
	return 1
}

// doctorLeadOwned reports work an existing Lead path owns. Holds stay with
// LeadQA, including the holds it explicitly left for the operator. Parked
// and long-waiting work stays with LeadFollowUp until the Lead recorded its
// one decision; after it handed off or exhausted its path the doctor may
// diagnose it, through the same ledger checks and never at the same time.
// With the setting absent the doctor owns the category.
func (p Project) doctorLeadOwned(w ledger.Work) bool {
	if w.Held() {
		return p.LeadQA != ""
	}
	if w.Parked() || (w.Waiting != "" && time.Since(w.Updated) >= doctor.AgentGrace) {
		return p.LeadFollowUp != "" && !w.LeadReviewed
	}
	return false
}

// doctorLeadOwnedIncident reports whether every affected item of an
// incident is owned by an existing Lead path.
func (p Project) doctorLeadOwnedIncident(st ledger.State, inc doctor.Incident) bool {
	byID := map[int64]ledger.Work{}
	for _, w := range st.Work {
		byID[w.ID] = w
	}
	for _, id := range inc.Affected {
		if w, ok := byID[id]; ok && !p.doctorLeadOwned(w) {
			return false
		}
	}
	return true
}

// doctorActing picks the item this pass acts on: the lowest-ID affected
// item the doctor owns. Lead ownership of one sibling must never starve
// the rest of a shared incident.
func (p Project) doctorActing(ctx context.Context, s *ledger.Store, inc doctor.Incident) (ledger.Work, bool) {
	if !p.doctorLeadOwned(inc.Primary) {
		return inc.Primary, true
	}
	for _, id := range inc.Affected {
		if id == inc.Primary.ID {
			continue
		}
		if w, err := doctorPreview(ctx, s, id); err == nil && !p.doctorLeadOwned(w) {
			return w, true
		}
	}
	return ledger.Work{}, false
}

func (p Project) doctorDir() string {
	if p.DoctorDir != "" {
		return p.DoctorDir
	}
	if p.LeadDir != "" {
		return p.LeadDir + "-doctor"
	}
	return ""
}

func quietDoctor(err error) bool {
	return errors.Is(err, ErrDoctorSkip) || errors.Is(err, ledger.ErrStale) || errors.Is(err, ledger.ErrBusy) || errors.Is(err, syscall.EWOULDBLOCK)
}

// doctorPass runs one bounded pass under the history lock, so restarts and
// competing loops on this host share incidents. An explicit request (task
// != 0) uses the same detection and the same incident.
func (p Project) doctorPass(ctx context.Context, s *ledger.Store, task, epoch int64) error {
	if p.Doctor == "" {
		return nil
	}
	dir := p.doctorDir()
	if dir == "" {
		return errors.New("doctor history directory is not set")
	}
	lock, err := doctor.Lock(ctx, dir)
	if err != nil {
		return err
	}
	defer lock.Close()
	h, err := doctor.Load(dir)
	if err != nil {
		return err
	}
	st, err := s.State(ctx)
	if err != nil {
		return err
	}
	now := time.Now()
	incidents := doctor.Triage(st, now, p.doctorWorkers())
	if task != 0 {
		return errors.Join(p.doctorExplicit(ctx, s, h, st, incidents, task, epoch, now), h.Save(dir))
	}
	// Lead-owned work never takes a slot: an incident is dropped only when
	// every affected item belongs to an existing Lead path, so one owned
	// sibling never starves the rest of a shared incident.
	kept := slices.DeleteFunc(incidents, func(inc doctor.Incident) bool { return p.doctorLeadOwnedIncident(st, inc) })
	type rank struct{ attempts, seen int }
	ranks := map[string]rank{}
	for _, inc := range kept {
		a, seen := h.Rank(inc.Key)
		ranks[inc.Key] = rank{a, seen}
	}
	sort.SliceStable(kept, func(i, j int) bool {
		a, b := ranks[kept[i].Key], ranks[kept[j].Key]
		if a.attempts != b.attempts {
			return a.attempts < b.attempts
		}
		return a.seen < b.seen
	})
	called := 0
	var failures error
	for _, inc := range kept {
		if ctx.Err() != nil || called >= doctorMaxCalls {
			break
		}
		err := p.doctorIncident(ctx, s, h, st, inc, now)
		if !errors.Is(err, ErrDoctorSkip) {
			called++
		}
		if err != nil && ctx.Err() == nil && !quietDoctor(err) {
			failures = errors.Join(failures, err)
		}
		// Persist after every incident so a commissioned repair link survives
		// a shutdown mid-pass.
		if err := h.Save(dir); err != nil {
			return errors.Join(failures, err)
		}
	}
	if ctx.Err() != nil {
		return errors.Join(ctx.Err(), h.Save(dir))
	}
	return errors.Join(failures, h.Save(dir))
}

// doctorExplicit asks about one work item at its current epoch through the
// incident automatic detection builds for it, with every sibling that
// shares its cause. Healthy work reports no incident.
func (p Project) doctorExplicit(ctx context.Context, s *ledger.Store, h *doctor.History, st ledger.State, incidents []doctor.Incident, task, epoch int64, now time.Time) error {
	i := slices.IndexFunc(st.Work, func(w ledger.Work) bool { return w.ID == task })
	if i < 0 {
		return fmt.Errorf("no work item %d", task)
	}
	if st.Work[i].Epoch != epoch {
		return ledger.ErrStale
	}
	if p.doctorLeadOwned(st.Work[i]) {
		return ErrDoctorSkip
	}
	for _, inc := range incidents {
		if slices.Contains(inc.Affected, task) {
			return p.doctorIncident(ctx, s, h, st, inc, now)
		}
	}
	return ErrNoIncident
}

// doctorRepairWaiting reports a linked repair still being built or checked.
func doctorRepairWaiting(stage string) bool {
	return stage != "" && stage != "live" && stage != "archived" && stage != "rework"
}

// doctorIncident deduplicates locally and across loops, asks the doctor at
// most once and applies the verdict through authorized ledger paths only.
func (p Project) doctorIncident(ctx context.Context, s *ledger.Store, h *doctor.History, st ledger.State, inc doctor.Incident, now time.Time) error {
	acting, ok := p.doctorActing(ctx, s, inc)
	if !ok {
		return ErrDoctorSkip
	}
	// The previous sighting, before this pass touches it, tells whether a
	// queue stall was watched continuously or only seen again after a gap.
	_, prevSeen := h.Rank(inc.Key)
	record := h.Open(inc.Key, inc.Trigger, inc.Stage, inc.Actor, acting.ID, acting.Epoch, inc.Revision, now)
	if record.Resolved != nil {
		// Escalated or operator-resolved with an unchanged occurrence.
		return ErrDoctorSkip
	}
	record.Touch(inc.Affected, acting.ID, acting.Epoch, inc.Revision, now)
	if record.Holds == nil {
		record.Holds = map[int64]string{}
	}
	code := doctor.IncidentCode(inc.Key)
	if record.Attempts >= doctor.MaxAttempts {
		// The paid budget is spent, but the incident must not vanish: the
		// Lead and the operator are told through the authorized escalation
		// path before the pass closes the occurrence.
		escErr := p.doctorEscalate(ctx, s, inc, code)
		record.Mark("", record.Code, doctor.OutcomeEscalated, "attempt limit reached; the Lead and the operator decide the next step", now)
		// The Lead escalation path advances the epoch of parked work. The
		// record and the marker follow it, exactly as on the verdict path,
		// so neither this loop after the cooldown nor a competing loop with
		// a fresh history pays again for the unchanged escalation.
		if after, err := doctorPreview(ctx, s, acting.ID); err == nil {
			record.Epoch = after.Epoch
		}
		return errors.Join(escErr, p.publishDoctor(ctx, s, acting.ID, code, record, now))
	}
	marker, err := s.DoctorLast(ctx, code)
	if err != nil {
		return err
	}
	// A marker speaks only for the work item and epoch it was recorded on.
	// A sibling's marker or one for an earlier epoch never suppresses this
	// occurrence; its repair link is adopted only from an affected item.
	bound := marker.Binds(acting.ID, acting.Epoch)
	if bound && marker.Checked == doctorEscalatedCheck {
		// Another loop already escalated exactly this occurrence. The
		// decision outlives the marker's wait-until, so a fresh history
		// on any host, at any later time, never pays for it again.
		return ErrDoctorSkip
	}
	// One repair per incident: adopt a link another loop or the hold path
	// recorded, link it to every eligible hold, and wait while it progresses.
	// The marker is keyed by the incident code, so its repair belongs to the
	// whole shared incident: a competing loop adopts it even when the
	// primary recovered and the marker's own task is no longer failing,
	// so a sibling with a fresh history never commissions a second brief.
	// A repair a resume already consumed, here or on another host, never
	// vouches for this occurrence and is never adopted again.
	if record.Repair != 0 && marker.Checked == doctorUsed(record.Repair) {
		record.Repair, record.RepairStage, record.RepairChecked = 0, "", ""
	}
	if record.Repair == 0 && marker.Repair != 0 && !strings.HasPrefix(marker.Checked, doctorUsedPrefix) {
		record.Repair = marker.Repair
	}
	if record.Repair == 0 && inc.Primary.Held() && inc.Primary.HoldRepair != 0 {
		record.Repair = inc.Primary.HoldRepair
	}
	// A linked repair that went live before the acting item's latest
	// failure or hold did not fix this occurrence: it is stale. Drop the
	// link so a fresh repair or Builder feedback stays commissionable.
	if record.Repair != 0 && doctorRepairStale(st, acting.ID, record.Repair) {
		record.Repair, record.RepairStage, record.RepairChecked = 0, "", ""
	}
	repairStage := record.RepairStage
	token := ""
	if record.Repair != 0 {
		repair, err := doctorPreview(ctx, s, record.Repair)
		if errors.Is(err, ledger.ErrBusy) {
			// The repair is locked by another writer: its true stage is
			// unknown, so this incident waits instead of assuming a state.
			return ErrDoctorSkip
		}
		if err != nil {
			return err
		}
		repairStage = repair.Stage
		record.RepairStage = repairStage
		if err = doctorLinkHolds(ctx, s, st, inc.Affected, record.Repair, fmt.Sprintf("Doctor incident %s shares repair #%d.", record.ID, record.Repair), record.Holds); err != nil {
			return err
		}
		if doctorRepairWaiting(repairStage) {
			return ErrDoctorSkip
		}
		// A finished repair is verified once per repair state, here or by a
		// competing loop. Otherwise backoff and markers apply as usual.
		token = fmt.Sprintf("%d:%d:%s", record.Repair, repair.Epoch, repairStage)
		if token == record.RepairChecked || token == marker.Checked {
			token = ""
		}
	}
	verifying := token != ""
	if !verifying {
		// A first queue-stall sighting only starts the confirmation window,
		// and so does one after any gap such as a restart or a stall that
		// cleared and came back: only a stall seen on every pass across the
		// window is worth a paid call. The gap is checked before the backoff,
		// so a gap inside the window restarts it.
		gap := now.Sub(time.Unix(int64(prevSeen), 0)) > doctorQueueGap
		if inc.Trigger == doctor.TriggerQueue && (!record.QueueConfirm || gap) {
			record.QueueConfirm = true
			at := now.Add(doctorQueueConfirm)
			record.NextAt = &at
			return ErrDoctorSkip
		}
		if record.NextAt != nil && now.Before(*record.NextAt) {
			return ErrDoctorSkip
		}
		if bound && marker.Until.After(now) {
			return ErrDoctorSkip
		}
	}
	req, err := p.doctorRequest(ctx, s, inc, acting, record)
	if err != nil {
		return err
	}
	verdict, err := doctor.Call(ctx, p.Doctor, req)
	if ctx.Err() != nil {
		// A shutdown is not a doctor fault and records nothing.
		return ctx.Err()
	}
	if verifying {
		record.RepairChecked = token
	}
	if err != nil {
		record.Mark(doctor.None, "", doctor.OutcomeRefused, doctor.ClampLine(err.Error(), 300), now)
		return errors.Join(fmt.Errorf("doctor incident %s: %w", record.ID, err), p.publishDoctor(ctx, s, acting.ID, code, record, now))
	}
	// Apply only to the exact state the doctor saw.
	current, err := doctorPreview(ctx, s, acting.ID)
	if err != nil {
		// A busy or unreadable primary never re-asks on every pass: the
		// answer is recorded as observed behind the usual backoff.
		record.Mark(doctor.None, verdict.Code, doctor.OutcomeObserved, "the work could not be read after the doctor answered", now)
		if pubErr := p.publishDoctor(ctx, s, acting.ID, code, record, now); pubErr != nil {
			return pubErr
		}
		return err
	}
	if current.Epoch != acting.Epoch || current.Stage != acting.Stage || doctorRevision(current) != doctorRevision(acting) {
		record.Mark(doctor.None, verdict.Code, doctor.OutcomeObserved, "the work changed while the doctor ran", now)
		return errors.Join(ledger.ErrStale, p.publishDoctor(ctx, s, acting.ID, code, record, now))
	}
	// Verified resumes are bounded per incident across epochs and hosts: a
	// fault that keeps recurring after resumes escalates instead.
	if verdict.Action == doctor.Resume {
		if resumes, err := s.DoctorResumes(ctx, code); err != nil || resumes >= doctor.MaxResumes {
			verdict.Action = doctor.Escalate
		}
	}
	action, outcome, repairID, applyErr := p.doctorApply(ctx, s, st, current, inc, verdict, record.ID, code, record.Repair, repairStage, record.Holds)
	if repairID != 0 {
		record.Repair, record.RepairStage = repairID, ""
	}
	if outcome == doctor.OutcomeResumed && applyErr != nil {
		outcome = doctor.OutcomeRefused
	}
	note := ""
	if applyErr != nil {
		note = doctor.ClampLine(applyErr.Error(), 300)
	}
	record.Mark(action, verdict.Code, outcome, note, now)
	// The Lead escalation path advances the epoch. The record and the marker
	// follow it, so neither this loop nor a competing one asks again about
	// the unchanged escalation. A call failure or refusal keeps the old
	// epoch: the occurrence did not change.
	if outcome == doctor.OutcomeEscalated && applyErr == nil {
		if after, err := doctorPreview(ctx, s, acting.ID); err == nil {
			record.Epoch = after.Epoch
		}
	}
	if err := p.publishDoctor(ctx, s, acting.ID, code, record, now); err != nil {
		return errors.Join(applyErr, err)
	}
	if errors.Is(applyErr, errDoctorDuplicate) || errors.Is(applyErr, errDoctorNoResume) {
		return nil
	}
	return applyErr
}

// doctorEscalate reports an incident to the Lead and the operator through
// the authorized ledger paths, item by item: a parked or waiting item goes
// through the Lead's decision path, and every other doctor-owned item gets
// one visible 'escalated' Factory Doctor event. Items an existing Lead path
// owns are left to that path. Neither route approves work, changes evidence
// or bypasses a gate. ErrStale races are benign.
func (p Project) doctorEscalate(ctx context.Context, s *ledger.Store, inc doctor.Incident, code string) error {
	var failures error
	for _, id := range inc.Affected {
		w, err := doctorPreview(ctx, s, id)
		if err != nil {
			failures = errors.Join(failures, err)
			continue
		}
		if p.doctorLeadOwned(w) {
			continue
		}
		if w.NeedsLead() {
			if err = s.LeadDecision(ctx, w, false); err != nil && !errors.Is(err, ledger.ErrStale) {
				failures = errors.Join(failures, fmt.Errorf("work %d: %w", id, err))
			}
			continue
		}
		if err = s.DoctorEscalate(ctx, w, code); err != nil && !errors.Is(err, ledger.ErrStale) {
			failures = errors.Join(failures, fmt.Errorf("work %d: %w", id, err))
		}
	}
	return failures
}

// publishDoctor records the safe cross-host marker for the record's wait:
// a closed record waits until its occurrence changes, an open one on its
// backoff or repair. The repair link and the verified repair state travel
// with it, so another loop adopts them instead of paying again. An
// escalation's decision is written as the checked state, so it suppresses
// unchanged repeat calls forever while its wait-until stays bounded.
func (p Project) publishDoctor(ctx context.Context, s *ledger.Store, work int64, code string, r *doctor.IncidentRecord, now time.Time) error {
	until := now
	checked := r.RepairChecked
	repair := r.Repair
	switch {
	case r.Resolved != nil && r.Outcome == doctor.OutcomeEscalated:
		until = now.Add(escalatedWait)
		checked = doctorEscalatedCheck
	case r.Resolved != nil && r.Outcome == doctor.OutcomeResumed:
		// The resume consumed its remediation: no loop adopts the repair
		// again and the marker counts toward the resume bound.
		until = now.Add(doctorClosedWait)
		checked, repair = doctorUsed(r.Repair), 0
	case r.Resolved != nil:
		until = now.Add(doctorClosedWait)
	case r.NextAt != nil:
		until = *r.NextAt
	}
	return s.DoctorSeen(ctx, work, code, ledger.DoctorMarker{Until: until, Repair: repair, Epoch: r.Epoch, Checked: checked})
}

// doctorRevision is the exact revision a verdict applies to. Failed work has
// no candidate, so its base binds.
func doctorRevision(w ledger.Work) string {
	if w.Candidate != "" {
		return w.Candidate
	}
	return w.Base
}

// doctorRequest scopes one incident: identity, attempts, the deterministic
// summary, the typed cause, bounded wait details and evidence references.
func (p Project) doctorRequest(ctx context.Context, s *ledger.Store, inc doctor.Incident, acting ledger.Work, record *doctor.IncidentRecord) (doctor.Request, error) {
	req, err := p.DoctorRequestFor(ctx, s, acting, record.Attempts)
	if err != nil {
		return req, err
	}
	req.Trigger, req.Related, req.Actor, req.Cause, req.Incident = inc.Trigger, inc.Affected, inc.Actor, inc.Cause, record.ID
	if inc.Stage != "" {
		req.Stage = inc.Stage
	}
	if inc.Host != "" {
		req.Host = inc.Host
	}
	if inc.Revision != "" {
		req.Revision = inc.Revision
	}
	if inc.Detail != "" {
		req.Summary += "\nWait: " + doctor.ClampLine(inc.Detail, 300)
	}
	if inc.Trigger == doctor.TriggerExpired || inc.Trigger == doctor.TriggerStalled {
		req.Summary += "\nOwner: " + acting.Owner
	}
	// The doctor learns of the repair already commissioned for this incident.
	if req.Repair == 0 && record.Repair != 0 {
		req.Repair, req.RepairStage = record.Repair, record.RepairStage
	}
	return req, nil
}

// DoctorRequestFor builds the private request for one work item. Evidence
// travels as references. For a hold the summary keeps the actual reported
// block and earlier verdict reasons, which the QA summary alone drops.
func (p Project) DoctorRequestFor(ctx context.Context, s *ledger.Store, w ledger.Work, attempts int) (doctor.Request, error) {
	req := doctor.Request{Task: w.ID, Stage: w.Stage, Epoch: w.Epoch, Revision: doctorRevision(w),
		Attempts: attempts, Failures: w.Failures, Retries: w.Retries, Recoveries: w.Recoveries, Host: w.Machine,
		Summary: diagnose.Summary(w.Reason, 1024), Evidence: []string{fmt.Sprintf("events:work/%d", w.ID)}}
	if !w.Held() {
		return req, nil
	}
	block := doctor.HoldBlock(w.Reason)
	if block == "" {
		block = w.Attention
	}
	req.Summary += "\nReported block: " + doctor.ClampLine(block, 300)
	archive, files, err := s.HoldEvidence(ctx, w.ID)
	if err != nil {
		return req, err
	}
	if archive != "" {
		req.Evidence = append(req.Evidence, "archive:"+archive)
	}
	req.Evidence = append(req.Evidence, files...)
	req.Prior = append(req.Prior, doctor.ClampLine(fmt.Sprintf("epoch %d blocked: %s", w.Epoch, block), 300))
	prior, err := s.HoldPrior(ctx, w.ID)
	if err != nil {
		return req, err
	}
	for _, v := range prior {
		req.Prior = append(req.Prior, doctor.ClampLine(fmt.Sprintf("epoch %d %s: %s", v.Epoch, v.Verdict, v.Reason), 300))
	}
	if w.HoldRepair != 0 {
		req.Repair = w.HoldRepair
		if req.RepairStage, err = s.RepairStage(ctx, w.HoldRepair); err != nil {
			return req, err
		}
	}
	return req, nil
}

// parkedRemediationVerified reports ledger evidence that a parked item's
// fault was actually remediated after its latest failure: the incident's
// own linked repair passing its live check after that failure, or a
// passing run at the item's current revision recorded after it. A repair
// that went live before the failure was consumed by an earlier occurrence
// and never vouches for a recurrence. The doctor's claim alone is never
// evidence.
func parkedRemediationVerified(st ledger.State, w ledger.Work, linked int64, linkedStage string) bool {
	// An earlier pass — for instance a verify run that later failed a live
	// check while keeping its candidate — never remediates either.
	lastFailed, failed := latestAt(st, w.ID, "failed")
	if !failed {
		return false
	}
	if linkedStage == "live" && liveAfter(st, w.ID, "failed", linked) {
		return true
	}
	revision := doctorRevision(w)
	if revision == "" {
		return false
	}
	for _, e := range st.Events {
		if e.WorkID == w.ID && e.Action == "passed" && e.Revision == revision && lastFailed.Before(e.At) {
			return true
		}
	}
	return false
}

// latestAt returns when work last recorded an event with action.
func latestAt(st ledger.State, work int64, action string) (time.Time, bool) {
	var at time.Time
	found := false
	for _, e := range st.Events {
		if e.WorkID == work && e.Action == action && (!found || e.At.After(at)) {
			at, found = e.At, true
		}
	}
	return at, found
}

// repairLiveAt returns when a repair last passed its live check.
func repairLiveAt(st ledger.State, repair int64) (time.Time, bool) {
	var at time.Time
	found := false
	for _, e := range st.Events {
		if repair != 0 && e.WorkID == repair && e.Action == "passed" && e.Stage == "live" && (!found || e.At.After(at)) {
			at, found = e.At, true
		}
	}
	return at, found
}

// liveAfter reports a linked repair that passed its live check after the
// latest event of work with action: the failure it remediates or the hold
// it clears. A repair live before that event belongs to an earlier
// occurrence.
func liveAfter(st ledger.State, work int64, action string, repair int64) bool {
	since, ok := latestAt(st, work, action)
	live, verified := repairLiveAt(st, repair)
	return ok && verified && since.Before(live)
}

// doctorUsed is the marker state of a repair a resume consumed.
func doctorUsed(repair int64) string {
	return fmt.Sprintf("%s%d", doctorUsedPrefix, repair)
}

// doctorRepairStale reports a linked repair that passed its live check
// before the acting item's latest failure or hold: it went live and did not
// fix this occurrence, so it never blocks a new repair or Builder feedback
// and never vouches for a resume.
func doctorRepairStale(st ledger.State, work, repair int64) bool {
	live, ok := repairLiveAt(st, repair)
	if !ok {
		return false
	}
	for _, action := range []string{"failed", "attention"} {
		if at, found := latestAt(st, work, action); found && live.Before(at) {
			return true
		}
	}
	return false
}

// doctorBrief commissions one ordinary linked brief for a repair or
// feedback verdict. It passes every gate like any other work.
func doctorBrief(ctx context.Context, s *ledger.Store, w ledger.Work, v doctor.Verdict, incident string) (int64, error) {
	created, err := s.CreateBrief(ctx, ledger.Brief{Title: v.RepairTitle, Feature: w.Feature,
		Criteria: fmt.Sprintf("Doctor incident %s (%s) for work %d. %s", incident, v.Code, w.ID, v.RepairCriteria)})
	return created.ID, err
}

// doctorApply routes a verdict through ledger paths that already exist:
// LeadHold and LinkHoldRepair for held work, LeadDecision for parked work
// the doctor owns, RecheckHold after verified remediation, DoctorEscalate
// and LeadDecision for escalations, and ordinary brief creation for linked
// repair or Builder feedback. Nothing approves, changes evidence, skips a
// gate or touches an active lease. A resume needs verified remediation in
// the ledger, never the model's claim alone.
func (p Project) doctorApply(ctx context.Context, s *ledger.Store, st ledger.State, w ledger.Work, inc doctor.Incident, v doctor.Verdict, incident, code string, linked int64, linkedStage string, bound map[int64]string) (string, string, int64, error) {
	switch v.Action {
	case doctor.None:
		return v.Action, doctor.OutcomeObserved, 0, nil
	case doctor.Escalate:
		if err := p.doctorEscalate(ctx, s, inc, code); err != nil {
			if errors.Is(err, ledger.ErrBusy) {
				return v.Action, doctor.OutcomeInvestigating, 0, err
			}
			return v.Action, doctor.OutcomeRefused, 0, err
		}
		return v.Action, doctor.OutcomeEscalated, 0, nil
	case doctor.Feedback:
		// Actionable Builder feedback is always commissionable: it travels
		// as its own linked brief through ordinary brief creation, on held
		// and unheld work alike, and is never refused as a duplicate repair.
		// The affected item, its hold and its lease never change here.
		id, err := doctorBrief(ctx, s, w, doctorFeedback(w, v), incident)
		if err != nil {
			return v.Action, doctor.OutcomeRefused, 0, err
		}
		return v.Action, doctor.OutcomeRepairing, id, nil
	case doctor.Repair:
		if linked != 0 {
			return v.Action, doctor.OutcomeObserved, 0, fmt.Errorf("%w: incident already has linked repair #%d", errDoctorDuplicate, linked)
		}
		if !w.Held() {
			id, err := doctorBrief(ctx, s, w, v, incident)
			if err != nil {
				return v.Action, doctor.OutcomeRefused, 0, err
			}
			return v.Action, doctor.OutcomeRepairing, id, nil
		}
		claimed, err := s.ClaimHold(ctx, w.ID)
		if err != nil {
			return v.Action, doctor.OutcomeInvestigating, 0, err
		}
		decision := ledger.HoldDecision{Action: "repair", Diagnosis: doctor.ClampLine(v.Code+": "+v.Diagnosis, 1900), RepairTitle: v.RepairTitle, RepairCriteria: v.RepairCriteria}
		if err = s.LeadHold(ctx, claimed, decision); err != nil {
			if !errors.Is(err, ledger.ErrStale) {
				err = errors.Join(err, s.ReleaseHold(ctx, claimed.ID))
			}
			return v.Action, doctor.OutcomeRefused, 0, err
		}
		current, err := doctorPreview(ctx, s, w.ID)
		if err != nil {
			return v.Action, doctor.OutcomeRepairing, 0, err
		}
		if current.HoldRepair != 0 {
			bound[w.ID] = holdBinding(current)
		}
		// The same repair covers every other eligible hold of the incident.
		return v.Action, doctor.OutcomeRepairing, current.HoldRepair, doctorLinkHolds(ctx, s, st, inc.Affected, current.HoldRepair, decision.Diagnosis, bound)
	case doctor.Resume:
		note := fmt.Sprintf("Doctor incident %s verified remediation (%s).", incident, v.Code)
		if w.Held() {
			// Each hold rechecks independently against the verified live
			// repair; one stale hold never strands the others. A hold only
			// rechecks while it is bound to this incident's live repair and
			// still has the exact epoch, candidate and attention it was
			// linked with: a drifted sibling keeps waiting on its own gate.
			accepted := 0
			var first error
			for _, id := range inc.Affected {
				held, err := doctorPreview(ctx, s, id)
				if err != nil || !held.Held() {
					continue
				}
				if linked == 0 || linkedStage != "live" || held.HoldRepair != linked {
					continue
				}
				// The repair must have gone live after this hold blocked: a
				// repair consumed by an earlier hold never clears a new one.
				if !liveAfter(st, id, "attention", linked) {
					continue
				}
				if want, ok := bound[id]; !ok || want != holdBinding(held) {
					continue
				}
				if err = s.RecheckHold(ctx, held, note); err != nil {
					first = errors.Join(first, err)
					continue
				}
				accepted++
			}
			if accepted == 0 {
				return v.Action, doctor.OutcomeRefused, 0, errors.Join(errors.New("no affected hold could recheck"), first)
			}
			return v.Action, doctor.OutcomeResumed, 0, nil
		}
		// Parked work resumes through the Lead's retry authorization only,
		// and only with remediation the ledger can verify: a linked repair
		// that verified live, or a passing run at the current revision
		// after the latest failure. The doctor's word alone is never enough.
		if !w.Parked() {
			return v.Action, doctor.OutcomeRefused, 0, fmt.Errorf("%w: work that is not parked or held", errDoctorNoResume)
		}
		if !parkedRemediationVerified(st, w, linked, linkedStage) {
			return v.Action, doctor.OutcomeRefused, 0, fmt.Errorf("%w: a parked resume needs ledger-verified remediation, not the doctor's claim alone", errDoctorNoResume)
		}
		if err := s.LeadDecision(ctx, w, true); err != nil {
			return v.Action, doctor.OutcomeRefused, 0, err
		}
		return v.Action, doctor.OutcomeResumed, 0, nil
	}
	return v.Action, doctor.OutcomeRefused, 0, errors.New("unhandled doctor action")
}

// doctorFeedback turns a feedback verdict into the linked repair brief that
// carries it, bounded inside the ledger's title, criteria and note limits.
func doctorFeedback(w ledger.Work, v doctor.Verdict) doctor.Verdict {
	criteria := v.Diagnosis
	if v.SuggestedFix != "" {
		criteria += " Suggested fix: " + v.SuggestedFix
	}
	if v.RegressionCheck != "" {
		criteria += " Regression check: " + v.RegressionCheck
	}
	title := doctor.ClampLine(fmt.Sprintf("Builder feedback for work %d: %s", w.ID, doctor.ClampLine(v.Diagnosis, 120)), doctor.MaxRepairTitle)
	return doctor.Verdict{Action: doctor.Repair, Code: v.Code, Diagnosis: v.Diagnosis,
		RepairCriteria: doctor.ClampLine(criteria, doctor.MaxCriteria), RepairTitle: title}
}

// doctorLinkHolds links one commissioned repair to every eligible hold of a
// shared incident that has none, each under its own claim and the unchanged
// epoch, candidate and text checks, and binds each linked hold to that exact
// state in bound. A changed hold keeps waiting.
func doctorLinkHolds(ctx context.Context, s *ledger.Store, st ledger.State, affected []int64, repair int64, note string, bound map[int64]string) error {
	if repair == 0 {
		return nil
	}
	var failures error
	for _, id := range affected {
		held, err := doctorPreview(ctx, s, id)
		if err != nil || !held.Held() {
			continue
		}
		// A repair that already went live before this hold blocked belongs
		// to an earlier occurrence and never covers the new hold.
		if _, live := repairLiveAt(st, repair); live && !liveAfter(st, id, "attention", repair) {
			continue
		}
		if held.HoldRepair == repair {
			// Already linked: bind it once, never re-bind a drifted hold.
			if _, ok := bound[id]; !ok {
				bound[id] = holdBinding(held)
			}
			continue
		}
		if held.HoldRepair != 0 {
			continue
		}
		claimed, err := s.ClaimHold(ctx, id)
		if errors.Is(err, ledger.ErrStale) {
			continue
		}
		if err == nil {
			err = s.LinkHoldRepair(ctx, claimed, repair, note)
			switch {
			case err == nil:
				bound[id] = holdBinding(claimed)
			case errors.Is(err, ledger.ErrStale):
				err = nil
			default:
				err = errors.Join(err, s.ReleaseHold(ctx, claimed.ID))
			}
		}
		if err != nil {
			failures = errors.Join(failures, fmt.Errorf("hold #%d: %w", id, err))
		}
	}
	return failures
}

// holdBinding is the exact state a hold was linked in: its epoch, candidate
// and a digest of its attention text. It stays in the private history.
func holdBinding(w ledger.Work) string {
	sum := sha256.Sum256([]byte(w.Attention))
	return fmt.Sprintf("%d:%s:%x", w.Epoch, w.Candidate, sum[:8])
}

// ResolveIncident closes a stuck incident on operator instruction and
// publishes the closed marker, so competing loops on other hosts stop too.
// Only a changed epoch or revision reopens it.
func (p Project) ResolveIncident(ctx context.Context, s *ledger.Store, id string) (bool, error) {
	dir := p.doctorDir()
	if dir == "" {
		return false, errors.New("doctor history directory is not set")
	}
	lock, err := doctor.Lock(ctx, dir)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	h, err := doctor.Load(dir)
	if err != nil {
		return false, err
	}
	found := h.Find(id)
	if found == nil {
		return false, nil
	}
	// The operator closes the occurrence they saw. Work that moved to a new
	// epoch is a new question: the record stays open and nothing publishes.
	if s != nil && found.Task != 0 {
		current, err := doctorPreview(ctx, s, found.Task)
		if err != nil {
			return true, err
		}
		if current.Epoch != found.Epoch {
			return true, ledger.ErrStale
		}
	}
	now := time.Now()
	record := h.ResolveByID(id, now)
	if err = h.Save(dir); err != nil {
		return true, err
	}
	if s == nil || record.Task == 0 {
		return true, nil
	}
	return true, p.publishDoctor(ctx, s, record.Task, doctor.IncidentCode(record.Key), record, now)
}

// DoctorHistory reads the safe public incident view.
func (p Project) DoctorHistory() ([]doctor.Public, error) {
	dir := p.doctorDir()
	if dir == "" {
		return nil, nil
	}
	h, err := doctor.Load(dir)
	if err != nil {
		return nil, err
	}
	out := make([]doctor.Public, 0, len(h.Incidents))
	for _, r := range h.Incidents {
		out = append(out, r.Public())
	}
	return out, nil
}

// DoctorHome is where mw keeps the private doctor history: MW_DOCTOR_DIR or
// PROJECT.doctor beside the project file, never inside the repository.
func DoctorHome(project string) string {
	dir := os.Getenv("MW_DOCTOR_DIR")
	if dir == "" && project != "" {
		dir = project + ".doctor"
	}
	if dir == "" {
		return ""
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	return abs
}
