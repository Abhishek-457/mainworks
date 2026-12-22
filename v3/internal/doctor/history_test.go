package doctor

import (
	"strings"
	"testing"
	"time"
)

// clamp keeps a bounded byte length and never splits a UTF-8 character.
func TestClampByteLengthAndUTF8(t *testing.T) {
	long := strings.Repeat("a", MaxRepairTitle+50)
	got := clamp(long, MaxRepairTitle)
	if len(got) > MaxRepairTitle+3 || !strings.HasSuffix(got, "…") {
		t.Fatal("ascii clamp exceeded the byte budget", len(got))
	}
	// Multibyte characters: the cut lands on a rune start and stays bounded.
	multi := strings.Repeat("é", MaxRepairTitle)
	got = clamp(multi, MaxRepairTitle)
	if len(got) > MaxRepairTitle+3 {
		t.Fatal("utf-8 clamp exceeded the byte budget", len(got))
	}
	if r := []rune(got[:len(got)-3]); string(r)+got[len(got)-3:] != got || !utf8Valid(got) {
		t.Fatal("clamp split a character")
	}
	if short := clamp("short", MaxRepairTitle); short != "short" {
		t.Fatal("short text was changed:", short)
	}
	// A repair title stays inside the ledger's 200-byte hold limit.
	title := clamp(strings.Repeat("ß", 300), MaxRepairTitle)
	if len(title) > 200 {
		t.Fatal("repair title exceeds the 200-byte ledger limit", len(title))
	}
}

func utf8Valid(s string) bool { return strings.ToValidUTF8(s, "?") == s }

// Mark never changes the occurrence identity: epoch and revision stay as
// opened, so the marker keeps binding to exactly the state the incident was
// opened for, including on the attempt-limit escalation path.
func TestMarkPreservesEpochAndRevision(t *testing.T) {
	now := time.Now()
	r := IncidentRecord{Epoch: 7, Revision: "rev-7", Task: 42}
	r.Mark("", "some-code", OutcomeEscalated, "attempt limit reached", now)
	if r.Epoch != 7 || r.Revision != "rev-7" || r.Resolved == nil {
		t.Fatal("the closed record lost its occurrence identity:", r.Epoch, r.Revision)
	}
	r.Mark("escalate", "c", OutcomeInvestigating, "", now)
	if r.Epoch != 7 || r.Revision != "rev-7" {
		t.Fatal("an open outcome changed the occurrence identity")
	}
}

// Repeated same-epoch supervision after a closed state keeps the closed
// record; only a changed epoch or revision opens a new one, which inherits
// the linked repair.
func TestOpenSameEpochStaysClosedNewEpochReopens(t *testing.T) {
	now := time.Now()
	h := &History{}
	r := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 4, "rev-4", now)
	r.Repair = 99
	r.Mark("escalate", "code", OutcomeEscalated, "", now)
	again := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 4, "rev-4", now.Add(time.Minute))
	if again != r || again.Resolved == nil || len(h.Incidents) != 1 {
		t.Fatal("same-epoch supervision after a closed state reopened the incident")
	}
	// Same epoch after the escalation cooldown with a changed revision is a
	// new occurrence; it inherits the repair link.
	later := now.Add(2 * escalatedCooldown)
	next := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 5, "rev-5", later)
	if next == r || len(h.Incidents) != 2 || next.Repair != 99 {
		t.Fatal("a changed occurrence did not open a new record inheriting the repair:", len(h.Incidents), next.Repair)
	}
	// A refused record stays open behind its backoff at the same epoch.
	next.Mark("none", "", OutcomeRefused, "bad answer", later)
	r2 := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 5, "rev-5", later.Add(time.Minute))
	if r2 != next || r2.Resolved != nil || len(h.Incidents) != 2 {
		t.Fatal("a refused record did not stay the open incident of its occurrence")
	}
}

// A resumed record consumed its repair: a recurrence opens a fresh record
// with no repair, so a new one can be commissioned and the old live proof
// never resumes the recurrence.
func TestOpenDoesNotInheritConsumedRepair(t *testing.T) {
	now := time.Now()
	h := &History{}
	r := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 4, "rev", now)
	r.Repair = 99
	r.Mark("resume", "fixed", OutcomeResumed, "", now)
	next := h.Open("k", TriggerRecurring, "verifying", "Test Runner", 1, 6, "rev", now.Add(time.Minute))
	if next == r || next.Repair != 0 || next.RepairStage != "" || len(h.Incidents) != 2 {
		t.Fatal("a recurrence inherited a consumed repair:", next.Repair, len(h.Incidents))
	}
}
