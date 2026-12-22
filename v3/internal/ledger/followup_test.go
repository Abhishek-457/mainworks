package ledger

import (
	"errors"
	"strings"
	"testing"
)

// Follow-up answers keep the plain words and accept exactly one JSON object.
func TestDecodeFollowUp(t *testing.T) {
	for _, word := range []string{"retry", "escalate", " retry\n", "escalate\n"} {
		a, err := DecodeFollowUp([]byte(word))
		if err != nil || !a.Legacy || a.Action != strings.TrimSpace(word) {
			t.Fatalf("plain %q: %+v %v", word, a, err)
		}
	}
	a, err := DecodeFollowUp([]byte(`{"action":"retry","diagnosis":"d","correction":"c","regression":"r","revision":"abc"}`))
	if err != nil || a.Legacy || a.Action != "retry" || a.Correction != "c" || a.Regression != "r" || a.Revision != "abc" {
		t.Fatalf("plan: %+v %v", a, err)
	}
	for _, bad := range []string{`{"action":"approve"}`, `{"action":"retry","waive":true}`, `{"action":"retry"} {"action":"retry"}`, `{"action":`, `{"action":"retry","Legacy":true}`} {
		if _, err := DecodeFollowUp([]byte(bad)); !errors.Is(err, ErrLeadAnswer) {
			t.Fatalf("accepted %s: %v", bad, err)
		}
	}
	// Other text keeps the old behavior: an error that records nothing.
	if _, err := DecodeFollowUp([]byte("maybe later")); err == nil || errors.Is(err, ErrLeadAnswer) {
		t.Fatal("plain text answer", err)
	}
}

// Only parked Builder rework with a complete plan for the current revision
// goes back. Everything else stays with the operator.
func TestLeadPlanRefusals(t *testing.T) {
	parked := Work{ID: 7, Stage: "rework", Failures: 3, Head: "abc", Reason: "Review finding: the count reads zero"}
	good := FollowUpAnswer{Action: "retry", Diagnosis: "d", Correction: "c", Regression: "r", Revision: "abc"}
	plan, refused := leadPlanFor(parked, good)
	if refused != "" || plan.Revision != "abc" || plan.Failure != FailureKey(parked) || plan.Regression != "r" {
		t.Fatalf("plan refused: %q %+v", refused, plan)
	}
	operator := []Work{parked, parked, parked, parked}
	operator[0].Waiting = "Waiting for account or workspace before launch"
	operator[1].Attention = "Interactive QA blocked"
	operator[2].Failures, operator[2].Retries = 0, 3
	operator[3].Stage = "queued"
	for _, w := range operator {
		if _, refused := leadPlanFor(w, good); !strings.Contains(refused, "stay with the operator") {
			t.Fatalf("plan accepted for %+v: %q", w, refused)
		}
	}
	missing, stale := good, good
	missing.Regression = " "
	stale.Revision = "def"
	again := parked
	again.LeadPlan = &plan
	for _, tc := range []struct {
		w    Work
		a    FollowUpAnswer
		want string
	}{{parked, missing, "regression check"}, {parked, stale, "current failed revision"}, {again, good, "already received a plan"}} {
		if _, refused := leadPlanFor(tc.w, tc.a); !strings.Contains(refused, tc.want) {
			t.Fatalf("want %q, got %q", tc.want, refused)
		}
	}
	// A bare retry with no plan is refused: the Lead must explain the repair.
	if _, refused := leadPlanFor(parked, FollowUpAnswer{Action: "retry"}); !strings.Contains(refused, "regression check") {
		t.Fatalf("bare retry accepted: %q", refused)
	}
	// Oversized plan parts are refused, never truncated into a valid plan.
	big := good
	big.Correction = strings.Repeat("x", leadPlanLimit+1)
	if _, refused := leadPlanFor(parked, big); !strings.Contains(refused, "2000 bytes") {
		t.Fatalf("oversized correction accepted: %q", refused)
	}
}
