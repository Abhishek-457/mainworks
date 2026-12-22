package ledger

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// A blocked interactive QA run holds its item for a person. The Lead may
// investigate the hold first. Investigation never approves work, never skips
// a gate and never retries blindly: it records a diagnosis and may commission
// one linked repair for a missing fixture, wrapper or infrastructure fault.
// The held item rechecks only after that repair verified live.

// holdClaim bounds an undecided investigation so a lost process cannot stall
// a hold. A later pass asks again after it expires.
const holdClaim = 10 * time.Minute

// ErrHoldAnswer marks an unusable Lead answer. The caller records a fixed
// reason, never the answer itself.
var ErrHoldAnswer = errors.New("unusable Lead QA answer")

// HoldBackoff is the wait before asking again after failed investigations:
// 10 seconds, doubling per further failure, at most one hour.
func HoldBackoff(failures int) time.Duration {
	d := 10 * time.Second
	for i := 1; i < failures && d < time.Hour; i++ {
		d *= 2
	}
	return min(d, time.Hour)
}

// HoldKey identifies one hold by work, epoch and candidate. Restarts and
// concurrent Coordinator loops see the same key and ask the Lead once.
func (w Work) HoldKey() string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%d|%d|%s", w.ID, w.Epoch, w.Candidate)))
	return fmt.Sprintf("%x", h[:16])
}

// Held reports whether the item waits on a QA attention hold with no owner.
func (w Work) Held() bool {
	return w.Attention != "" && (w.Stage == "validation" || w.Stage == "queued") && w.Owner == ""
}

// HoldClaimed reports a recent, undecided investigation of this hold.
func (w Work) HoldClaimed(now time.Time) bool {
	return w.HoldSeen == w.HoldKey() && w.HoldAt != nil && now.Sub(*w.HoldAt) < holdClaim
}

// NeedsHoldReview reports a hold the Lead has not decided, nobody is
// investigating now and no failure backoff delays.
func (w Work) NeedsHoldReview(now time.Time) bool {
	if !w.Held() || (w.HoldRetryAt != nil && now.Before(*w.HoldRetryAt)) {
		return false
	}
	return w.HoldSeen != w.HoldKey() || (w.HoldAt != nil && !w.HoldClaimed(now))
}

// HoldCandidates lists QA attention holds without an owner.
func (s *Store) HoldCandidates(ctx context.Context) ([]Work, error) {
	rows, err := s.db.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND coalesce(body->>'attention','')<>''
 AND body->>'stage' IN ('validation','queued') AND coalesce(body->>'owner','')='' ORDER BY id`, s.project)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[Work])
}

func holdNote(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > 2000 || !utf8.ValidString(s) || strings.ContainsRune(s, 0) {
		return "", fmt.Errorf("%w: describe the diagnosis in a short note", ErrHoldAnswer)
	}
	return s, nil
}

// lockHeld locks one item for a hold change under the dispatch lock.
func (s *Store) lockHeld(ctx context.Context, tx pgx.Tx, id int64) (Work, string, error) {
	var w Work
	var principal string
	if err := s.lockDispatch(ctx, tx); err != nil {
		return w, "", err
	}
	if err := s.checkPolicy(ctx, tx); err != nil {
		return w, "", err
	}
	err := tx.QueryRow(ctx, "SELECT body,coalesce(principal,'') FROM mw3_work WHERE project=$1 AND id=$2 FOR UPDATE", s.project, id).Scan(&w, &principal)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrBusy
	}
	return w, principal, err
}

// ClaimHold marks a hold as under investigation. One caller wins per work and
// hold. Everyone else, including a restarted Coordinator, reads the marker and
// skips. This is supervision bookkeeping, not a transition, so no event.
func (s *Store) ClaimHold(ctx context.Context, id int64) (Work, error) {
	var w Work
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var principal string
		var err error
		if w, principal, err = s.lockHeld(ctx, tx, id); err != nil {
			return err
		}
		now := time.Now()
		if principal != "" || !w.NeedsHoldReview(now) {
			return ErrStale
		}
		w.HoldSeen, w.HoldAt, w.HoldRepair, w.HoldIssue = w.HoldKey(), &now, 0, ""
		_, err = tx.Exec(ctx, "UPDATE mw3_work SET body=$1 WHERE id=$2", w, w.ID)
		return err
	})
	return w, err
}

// FailHold records why the Lead could not investigate a claimed hold and
// releases the claim after a growing backoff. issue must be a fixed sentence,
// never adapter output or a path. It stays in the private ledger and the
// shared dashboard strips it.
func (s *Store) FailHold(ctx context.Context, id int64, issue string) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		w, principal, err := s.lockHeld(ctx, tx, id)
		if err != nil {
			return err
		}
		if principal != "" || !w.Held() || w.HoldSeen != w.HoldKey() || w.HoldAt == nil {
			return ErrStale
		}
		w.HoldIssue = truncateIssue(issue)
		w.HoldFailures++
		retry := time.Now().Add(HoldBackoff(w.HoldFailures))
		w.HoldSeen, w.HoldAt, w.HoldRetryAt = "", nil, &retry
		_, err = tx.Exec(ctx, "UPDATE mw3_work SET body=$1 WHERE id=$2", w, w.ID)
		return err
	})
}

// truncateIssue keeps only a short, single-line reason for mw attention.
func truncateIssue(s string) string {
	s = strings.ToValidUTF8(strings.TrimSpace(s), "")
	if i := strings.IndexAny(s, "\x00\n"); i >= 0 {
		s = s[:i]
	}
	if len(s) > 400 {
		s = strings.ToValidUTF8(s[:400], "")
	}
	return s
}

// ReleaseHold drops an undecided claim so the next pass asks again.
func (s *Store) ReleaseHold(ctx context.Context, id int64) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		w, principal, err := s.lockHeld(ctx, tx, id)
		if err != nil || principal != "" {
			return err
		}
		if !w.Held() || w.HoldSeen != w.HoldKey() || w.HoldAt == nil {
			return ErrStale
		}
		w.HoldSeen, w.HoldAt = "", nil
		_, err = tx.Exec(ctx, "UPDATE mw3_work SET body=$1 WHERE id=$2", w, w.ID)
		return err
	})
}

// HoldDecision is the Lead's answer for one hold. Wait keeps the hold for the
// operator. Repair commissions one linked item for a missing fixture, wrapper
// or infrastructure fault. Neither approves or retries the held item.
type HoldDecision struct {
	Action         string `json:"action"`
	Diagnosis      string `json:"diagnosis"`
	RepairTitle    string `json:"repair_title,omitempty"`
	RepairCriteria string `json:"repair_criteria,omitempty"`
}

// DecodeHoldDecision accepts exactly one JSON object with known fields.
func DecodeHoldDecision(data []byte) (HoldDecision, error) {
	var d HoldDecision
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&d); err != nil || dec.More() {
		return HoldDecision{}, fmt.Errorf("%w: the Lead answer must be one JSON object with action and diagnosis", ErrHoldAnswer)
	}
	return d, nil
}

// LeadHold records the Lead's diagnosis and action for a claimed hold. seen
// must still match the stored hold: the same epoch, candidate, hold text and
// undecided claim. Anything else returns ErrStale and leaves the item held.
func (s *Store) LeadHold(ctx context.Context, seen Work, d HoldDecision) error {
	diagnosis, err := holdNote(d.Diagnosis)
	if err != nil {
		return err
	}
	title, criteria := strings.TrimSpace(d.RepairTitle), strings.TrimSpace(d.RepairCriteria)
	switch {
	case d.Action != "wait" && d.Action != "repair":
		return fmt.Errorf("%w: the Lead must wait or commission a repair", ErrHoldAnswer)
	case d.Action == "repair" && (title == "" || criteria == "" || len(title) > 200 || len(criteria) > 4000 || !utf8.ValidString(title+criteria) || strings.ContainsRune(title+criteria, 0)):
		return fmt.Errorf("%w: a commissioned repair needs a short title and criteria", ErrHoldAnswer)
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		w, principal, err := s.lockHeld(ctx, tx, seen.ID)
		if err != nil {
			return err
		}
		if principal != "" || !w.Held() || w.HoldAt == nil || w.Epoch != seen.Epoch || w.Candidate != seen.Candidate || w.Attention != seen.Attention || w.HoldSeen != seen.HoldKey() {
			return ErrStale
		}
		w.HoldAt, w.HoldRepair, w.HoldIssue = nil, 0, ""
		w.HoldFailures, w.HoldRetryAt = 0, nil
		// Decision events carry the time of the decision, not the stale
		// timestamp of the original hold.
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		if d.Action == "wait" {
			next := fmt.Sprintf("Next: fix the cause, then run mw qa-retry %d %d 'what changed'.", w.ID, w.Epoch)
			return s.save(ctx, tx, w, "Lead", "hold-waiting", diagnosis+"\n"+next, "", nil)
		}
		repair, err := s.holdRepair(ctx, tx, w, title, criteria)
		if err != nil {
			return err
		}
		w.HoldRepair = repair.ID
		detail := fmt.Sprintf("%s\nCommissioned repair #%d: %s. The held item rechecks only after the repair verifies live.", diagnosis, repair.ID, repair.Title)
		return s.save(ctx, tx, w, "Lead", "hold-repair", detail, "", nil)
	})
}

// LinkHoldRepair links an already commissioned repair to one more hold of a
// shared incident under the same checks as LeadHold. It never commissions
// work or approves anything: the hold rechecks only through RecheckHold
// after the repair verified live.
func (s *Store) LinkHoldRepair(ctx context.Context, seen Work, repair int64, diagnosis string) error {
	diagnosis, err := holdNote(diagnosis)
	if err != nil {
		return err
	}
	if repair == 0 {
		return fmt.Errorf("%w: linking needs an existing repair", ErrHoldAnswer)
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		w, principal, err := s.lockHeld(ctx, tx, seen.ID)
		if err != nil {
			return err
		}
		if principal != "" || !w.Held() || w.HoldAt == nil || w.Epoch != seen.Epoch || w.Candidate != seen.Candidate || w.Attention != seen.Attention || w.HoldSeen != seen.HoldKey() {
			return ErrStale
		}
		var stage string
		err = tx.QueryRow(ctx, "SELECT body->>'stage' FROM mw3_work WHERE project=$1 AND id=$2", s.project, repair).Scan(&stage)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: the repair to link is missing", ErrHoldAnswer)
		}
		if err != nil {
			return err
		}
		w.HoldAt, w.HoldRepair, w.HoldIssue = nil, repair, ""
		w.HoldFailures, w.HoldRetryAt = 0, nil
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		detail := fmt.Sprintf("%s\nShared repair #%d (%s) now covers this hold too. The held item rechecks only after the repair verifies live.", diagnosis, repair, stage)
		return s.save(ctx, tx, w, "Lead", "hold-repair", detail, "", nil)
	})
}

// holdRepair creates or finds the one repair linked to this hold. The goal
// names the work and hold, so retries, restarts and concurrent loops never
// commission duplicate repair work.
func (s *Store) holdRepair(ctx context.Context, tx pgx.Tx, held Work, title, criteria string) (Work, error) {
	goal := fmt.Sprintf("QA hold repair #%d epoch %d", held.ID, held.Epoch)
	plan := map[string]any{"hold": held.ID, "epoch": held.Epoch, "candidate": held.Candidate}
	if _, err := tx.Exec(ctx, "INSERT INTO mw3_goals(project,goal,plan) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", s.project, goal, plan); err != nil {
		return Work{}, err
	}
	var ids []int64
	if err := tx.QueryRow(ctx, "SELECT coalesce(ids,'{}') FROM mw3_goals WHERE project=$1 AND goal=$2 FOR UPDATE", s.project, goal).Scan(&ids); err != nil {
		return Work{}, err
	}
	if len(ids) > 0 {
		var w Work
		err := tx.QueryRow(ctx, "SELECT body FROM mw3_work WHERE project=$1 AND id=$2", s.project, ids[0]).Scan(&w)
		return w, err
	}
	w, err := s.insert(ctx, tx, Brief{Title: title, Criteria: criteria, Feature: held.Feature}, goal, nil)
	if err != nil {
		return Work{}, err
	}
	_, err = tx.Exec(ctx, "UPDATE mw3_goals SET ids=ARRAY[$3::bigint] WHERE project=$1 AND goal=$2 AND cardinality(coalesce(ids,'{}'))=0", s.project, goal, w.ID)
	return w, err
}

// RecheckHold clears a hold after its linked repair verified live. The epoch,
// candidate and hold must match what the caller read. It never approves:
// the next assignment reruns every held check on the same candidate.
func (s *Store) RecheckHold(ctx context.Context, seen Work, note string) error {
	note, err := holdNote(note)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		w, principal, err := s.lockHeld(ctx, tx, seen.ID)
		if err != nil {
			return err
		}
		if principal != "" || !w.Held() || w.HoldAt != nil || w.Epoch != seen.Epoch || w.Candidate != seen.Candidate || w.Attention != seen.Attention || w.HoldSeen != w.HoldKey() {
			return ErrStale
		}
		if w.HoldRepair == 0 {
			return errors.New("no repair is linked to this hold")
		}
		var stage string
		err = tx.QueryRow(ctx, "SELECT body->>'stage' FROM mw3_work WHERE project=$1 AND id=$2", s.project, w.HoldRepair).Scan(&stage)
		if errors.Is(err, pgx.ErrNoRows) {
			return errors.New("the linked repair is missing")
		}
		if err != nil {
			return err
		}
		if stage != "live" {
			return errors.New("the linked repair has not verified live")
		}
		w.Attention, w.RetryAt, w.Retries = "", nil, 0
		w.HoldSeen, w.HoldAt, w.HoldRepair, w.HoldIssue = "", nil, 0, ""
		w.HoldFailures, w.HoldRetryAt = 0, nil
		w.Epoch++
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		return s.save(ctx, tx, w, "Lead", "hold-recheck", note, "", nil)
	})
}

// RepairStage reads the recorded stage of a linked repair. Missing reads empty.
func (s *Store) RepairStage(ctx context.Context, id int64) (string, error) {
	var stage string
	err := s.db.QueryRow(ctx, "SELECT body->>'stage' FROM mw3_work WHERE project=$1 AND id=$2", s.project, id).Scan(&stage)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return stage, err
}

// HoldEvidence returns references to the QA media of the latest attempt that
// archived any: the folder inside the private archive and the stored names.
// Contents never leave the archive.
func (s *Store) HoldEvidence(ctx context.Context, id int64) (string, []string, error) {
	var path string
	var files []string
	err := s.db.QueryRow(ctx, `SELECT e.result->>'qa_path',ARRAY(SELECT jsonb_array_elements_text(
 coalesce(e.result->'qa_interactive'->'qa_files','[]'::jsonb)||coalesce(e.result->'qa'->'qa_files','[]'::jsonb)))
 FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.work_id=$2 AND coalesce(e.result->>'qa_path','')<>'' ORDER BY e.id DESC LIMIT 1`, s.project, id).Scan(&path, &files)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, nil
	}
	return path, files, err
}

// HoldVerdict is one earlier interactive QA verdict on the held item.
type HoldVerdict struct {
	Epoch   int64  `json:"epoch"`
	Verdict string `json:"verdict"`
	Reason  string `json:"reason"`
}

// HoldPrior lists the item's interactive QA verdicts, oldest first.
func (s *Store) HoldPrior(ctx context.Context, id int64) ([]HoldVerdict, error) {
	rows, err := s.db.Query(ctx, `SELECT e.epoch,e.result->'qa_interactive'->>'qa_verdict',coalesce(e.result->'qa_interactive'->>'qa_reason','')
 FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.work_id=$2 AND coalesce(e.result->'qa_interactive'->>'qa_verdict','')<>'' ORDER BY e.id`, s.project, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (HoldVerdict, error) {
		var v HoldVerdict
		err := row.Scan(&v.Epoch, &v.Verdict, &v.Reason)
		return v, err
	})
}

// NoteHold says where a hold stands and what acts next, for mw attention.
// The text is private operator output.
func (s *Store) NoteHold(ctx context.Context, w Work) string {
	if w.Attention == "" {
		return ""
	}
	retry := fmt.Sprintf("mw qa-retry %d %d 'what changed'", w.ID, w.Epoch)
	switch {
	case w.HoldIssue != "":
		when := "on its next pass"
		if w.HoldRetryAt != nil {
			when = "after " + w.HoldRetryAt.UTC().Format(time.RFC3339)
		}
		return fmt.Sprintf("The Lead could not investigate this hold: %s The Coordinator asks again %s. Failed attempts so far: %d. Next: fix the Lead QA adapter setup, or fix the cause by hand and run %s.", w.HoldIssue, when, w.HoldFailures, retry)
	case w.HoldSeen != w.HoldKey():
		return "Not investigated yet. The Coordinator asks the Lead on its next hold pass, within about ten seconds."
	case w.HoldAt != nil:
		return "The Lead is investigating this hold."
	case w.HoldRepair != 0:
		stage, err := s.RepairStage(ctx, w.HoldRepair)
		switch {
		case err != nil:
			return fmt.Sprintf("The Lead commissioned repair #%d. Its stage cannot be read now.", w.HoldRepair)
		case stage == "live":
			return fmt.Sprintf("Repair #%d verified live. The Coordinator clears this hold and reruns every held check on its next supervision pass.", w.HoldRepair)
		case stage == "" || stage == "archived":
			return fmt.Sprintf("Repair #%d is missing or archived, so this hold cannot recheck automatically. Next: fix the cause and run %s.", w.HoldRepair, retry)
		}
		return fmt.Sprintf("The Lead commissioned repair #%d, now at %s. This item rechecks only after the repair verifies live. Next: let the repair finish, or fix the cause by hand and run %s.", w.HoldRepair, stage, retry)
	}
	var detail string
	err := s.db.QueryRow(ctx, `SELECT e.detail FROM mw3_events e JOIN mw3_work k ON k.id=e.work_id
 WHERE k.project=$1 AND e.work_id=$2 AND e.actor='Lead' AND e.action='hold-waiting' ORDER BY e.id DESC LIMIT 1`, s.project, w.ID).Scan(&detail)
	if err != nil {
		return "The Lead has not recorded a decision. Next: fix the cause and run " + retry + "."
	}
	if len(detail) > 1500 {
		detail = detail[:1500]
	}
	return "The Lead recorded: " + strings.ToValidUTF8(detail, "")
}
