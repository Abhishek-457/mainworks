package ledger

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"mainworks.local/v3/internal/diagnose"
)

// The Lead follow-up reviews parked or long-waiting work once per item. A
// plain retry or escalate keeps its original meaning. A JSON answer can send
// parked Builder rework back once with a concrete repair plan: a diagnosis,
// a correction and a regression check for the failed revision. The plan
// never approves work, skips a gate or resets the one extra attempt limit.

// ErrLeadAnswer marks a follow-up answer that is not one JSON object with a
// known action. The Coordinator records a fixed reason, never the answer.
var ErrLeadAnswer = errors.New("unusable Lead follow-up answer")

// leadPlanLimit bounds each part of a plan.
const leadPlanLimit = 2000

// LeadPlan is an accepted repair plan. Revision is the failed revision the
// plan addresses, Failure the key of that failure and Epoch the decision.
type LeadPlan struct {
	Diagnosis  string `json:"diagnosis"`
	Correction string `json:"correction"`
	Regression string `json:"regression"`
	Revision   string `json:"revision"`
	Failure    string `json:"failure"`
	Signature  string `json:"signature,omitempty"`
	Epoch      int64  `json:"epoch"`
}

// FollowUpAnswer is one decoded follow-up answer. Legacy marks the plain
// words retry and escalate.
type FollowUpAnswer struct {
	Action     string `json:"action"`
	Diagnosis  string `json:"diagnosis,omitempty"`
	Correction string `json:"correction,omitempty"`
	Regression string `json:"regression,omitempty"`
	Revision   string `json:"revision,omitempty"`
	Reason     string `json:"reason,omitempty"`
	Legacy     bool   `json:"-"`
}

// DecodeFollowUp accepts the plain words retry or escalate, or exactly one
// JSON object with known fields. Other text is an error that records
// nothing, as before. A malformed JSON answer returns ErrLeadAnswer.
func DecodeFollowUp(data []byte) (FollowUpAnswer, error) {
	text := strings.TrimSpace(string(data))
	if text == "retry" || text == "escalate" {
		return FollowUpAnswer{Action: text, Legacy: true}, nil
	}
	if !strings.HasPrefix(text, "{") {
		return FollowUpAnswer{}, errors.New("Lead must choose retry or escalate")
	}
	var a FollowUpAnswer
	dec := json.NewDecoder(strings.NewReader(text))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&a); err != nil || dec.Decode(new(any)) != io.EOF {
		return FollowUpAnswer{}, fmt.Errorf("%w: answer with exactly one JSON object", ErrLeadAnswer)
	}
	if a.Action != "retry" && a.Action != "escalate" {
		return FollowUpAnswer{}, fmt.Errorf("%w: the action must be retry or escalate", ErrLeadAnswer)
	}
	return a, nil
}

// Plannable reports Builder rework parked by failed checks, the only work a
// Lead plan may send back. Retries, recoveries, conflicts, account and
// capacity waits and QA holds stay with the operator.
func (w Work) Plannable() bool {
	return w.Stage == "rework" && w.Failures >= 3 && w.Waiting == "" && w.Attention == ""
}

// FailureKey identifies the failed behavior by its deterministic summary.
func FailureKey(w Work) string {
	h := sha256.Sum256([]byte(diagnose.Summary(w.Reason, 1024)))
	return fmt.Sprintf("%x", h[:12])
}

func leadPlanText(s string) (string, bool) {
	s = strings.TrimSpace(s)
	return s, s != "" && len(s) <= leadPlanLimit && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

// leadEscalationReason bounds the Lead's escalation reason for the private
// event detail. It never decides anything.
func leadEscalationReason(s string) string {
	s = strings.Join(strings.Fields(strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "")), " ")
	if len(s) > leadPlanLimit {
		s = strings.ToValidUTF8(s[:leadPlanLimit], "")
	}
	return s
}

// leadPlanFor checks a retry answer against the current item. It returns the
// plan, or a fixed sentence that explains the refusal.
func leadPlanFor(w Work, a FollowUpAnswer) (LeadPlan, string) {
	if !w.Plannable() {
		return LeadPlan{}, "Only Builder rework parked by failed checks can go back with a plan. Retries, recoveries, QA holds, waits and account, budget, permission or policy decisions stay with the operator."
	}
	diagnosis, ok1 := leadPlanText(a.Diagnosis)
	correction, ok2 := leadPlanText(a.Correction)
	regression, ok3 := leadPlanText(a.Regression)
	if !ok1 || !ok2 || !ok3 {
		return LeadPlan{}, "A retry needs a diagnosis, a concrete correction and a regression check of at most 2000 bytes each."
	}
	if w.Head == "" || strings.TrimSpace(a.Revision) != w.Head {
		return LeadPlan{}, "The plan does not name the current failed revision."
	}
	key := FailureKey(w)
	signature := FailureSignature(w.Reason)
	// The stable signature decides. The generic FailureKey is only a
	// fallback for a reason that holds no signature evidence.
	if signature == "" {
		if w.LeadPlan != nil && w.LeadPlan.Failure == key {
			return LeadPlan{}, "The same failure already received a plan."
		}
	} else if slices.Contains(w.LeadSeen, signature) || w.LeadPlan != nil && w.LeadPlan.Signature == signature {
		return LeadPlan{}, "The same failure already received a plan."
	}
	if w.LeadPlan != nil && w.LeadPlan.Correction == correction && w.LeadPlan.Regression == regression {
		return LeadPlan{}, "The plan repeats the earlier plan unchanged."
	}
	return LeadPlan{Diagnosis: diagnosis, Correction: correction, Regression: regression, Revision: w.Head, Failure: key, Signature: signature}, ""
}

// grantLeadRetry grants the one extra attempt: each counter drops below the
// parking limit by one, so the next stall parks the item again.
func grantLeadRetry(w *Work) {
	w.Retries = min(w.Retries, 2)
	w.Failures = min(w.Failures, 2)
	w.Recoveries = min(w.Recoveries, 2)
	w.Conflicts = min(w.Conflicts, 2)
	w.RetryAt = nil
}

// leadDecide records one follow-up decision for the item the caller read.
// A moved epoch, a decided item or a lost race returns ErrStale.
func (s *Store) leadDecide(ctx context.Context, seen Work, decide func(*Work) (string, string)) (string, error) {
	var action string
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var w Work
		err := tx.QueryRow(ctx, "SELECT body"+s.eligible()+" AND id=$2 FOR UPDATE OF w", s.project, seen.ID).Scan(&w)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrBusy
		}
		if err != nil {
			return err
		}
		if w.Epoch != seen.Epoch || !w.NeedsLead() {
			return ErrStale
		}
		// A reopening after an accepted plan also needs recorded evidence of
		// a materially different failure. Same evidence never decides again.
		var older string
		if w.LeadReviewed {
			var ready bool
			if older, ready, err = s.leadEvidence(ctx, tx, w); err != nil {
				return err
			} else if !ready {
				return ErrStale
			}
		}
		signature, decisions := FailureSignature(w.Reason), w.leadInterventions()
		w.LeadReviewed = true
		var detail string
		action, detail = decide(&w)
		w.LeadInterventions = decisions + 1
		for _, sig := range []string{older, signature} {
			if sig != "" && !slices.Contains(w.LeadSeen, sig) {
				w.LeadSeen = append(w.LeadSeen, sig)
			}
		}
		if action == "escalated" {
			w.LeadEscalated = true
		}
		w.Epoch++
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		return s.save(ctx, tx, w, "Lead", action, detail, "", nil)
	})
	return action, err
}

// LeadFollowUp records a decoded JSON answer, or a zero answer for one that
// could not be decoded. An accepted plan grants the one extra attempt and
// reaches the next Builder. Anything else records an escalation with a
// fixed reason and leaves the item parked. The item's reason and failure
// events stay unchanged as evidence. It returns the recorded action.
func (s *Store) LeadFollowUp(ctx context.Context, seen Work, a FollowUpAnswer) (string, error) {
	return s.leadDecide(ctx, seen, func(w *Work) (string, string) {
		switch a.Action {
		case "escalate":
			note := "The Lead escalated this item."
			if reason := leadEscalationReason(a.Reason); reason != "" {
				note = "The Lead escalated this item: " + reason
			}
			return "escalated", w.Stage + "\n" + note
		case "retry":
			plan, refused := leadPlanFor(*w, a)
			if refused != "" {
				return "escalated", w.Stage + "\nThe Lead plan was refused. " + refused + " The item stays parked for an operator."
			}
			plan.Epoch = w.Epoch + 1
			reopened := ""
			if w.LeadPlan != nil {
				reopened = "\nReopened for a new failure after the plan for revision " + w.LeadPlan.Revision + "."
			}
			grantLeadRetry(w)
			w.LeadPlan = &plan
			return "retry-authorized", fmt.Sprintf("%s\nLead plan for revision %s\nDiagnosis: %s\nCorrection: %s\nRegression check: %s\nThe next Builder receives this plan beside the original failure.%s",
				w.Stage, plan.Revision, plan.Diagnosis, plan.Correction, plan.Regression, reopened)
		}
		return "escalated", w.Stage + "\nThe Lead follow-up answer was refused. Answer one JSON object with action retry or escalate. The item stays parked for an operator."
	})
}

// LeadAttempt is one earlier failed or retried attempt, summarized for the
// follow-up. The summary is deterministic, never the raw log.
type LeadAttempt struct {
	Epoch    int64  `json:"epoch"`
	Actor    string `json:"actor"`
	Action   string `json:"action"`
	Revision string `json:"revision,omitempty"`
	Summary  string `json:"summary"`
}

// LeadAttempts lists up to ten latest failed or retried attempts, oldest first.
func (s *Store) LeadAttempts(ctx context.Context, id int64) ([]LeadAttempt, error) {
	rows, err := s.db.Query(ctx, `SELECT e.epoch,e.actor,e.action,coalesce(nullif(e.result->>'Candidate',''),e.result->>'Head',''),e.detail
 FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.work_id=$2 AND e.action IN ('failed','retry') ORDER BY e.id DESC LIMIT 10`, s.project, id)
	if err != nil {
		return nil, err
	}
	attempts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (LeadAttempt, error) {
		var a LeadAttempt
		var detail string
		err := row.Scan(&a.Epoch, &a.Actor, &a.Action, &a.Revision, &detail)
		a.Summary = diagnose.Summary(detail, 512)
		return a, err
	})
	if err != nil {
		return nil, err
	}
	slices.Reverse(attempts)
	if attempts == nil {
		attempts = []LeadAttempt{}
	}
	return attempts, nil
}
