package ledger

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// After an accepted structured LeadPlan the Lead may be asked once more
// when a later submission parks in Builder rework with a materially
// different failure. Same evidence never goes back to the Lead, and every
// gate, the epoch lock and the one extra attempt per plan stay in force.

// Failure signatures ignore run metadata: the run header, timestamps,
// durations, temporary paths, hex identifiers and numbers. The same bug on
// a new revision keeps its signature.
var (
	sigTime     = regexp.MustCompile(`\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?`)
	sigUUID     = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	sigTemp     = regexp.MustCompile(`(?:/tmp|/var/tmp|/var/folders|/private/var)/\S*`)
	sigHex      = regexp.MustCompile(`(?i)\b(?:0x)?[0-9a-f]{7,64}\b`)
	sigDuration = regexp.MustCompile(`\b\d+(?:\.\d+)?(?:ns|us|\x{b5}s|ms|s|m|h)\b`)
	sigNumber   = regexp.MustCompile(`\d+`)
)

// FailureSignature is the stable signature of a failure reason, or empty
// when the reason holds no failure evidence.
func FailureSignature(reason string) string {
	var lines []string
	for _, line := range strings.Split(strings.ToValidUTF8(reason, ""), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.Contains(line, " · ") || strings.HasPrefix(line, "Account ") ||
			strings.HasPrefix(line, "Lead plan from decision") || strings.HasPrefix(line, "[... ") {
			continue
		}
		for _, re := range []*regexp.Regexp{sigTime, sigUUID, sigTemp, sigHex, sigDuration} {
			line = re.ReplaceAllString(line, "~")
		}
		lines = append(lines, strings.Join(strings.Fields(sigNumber.ReplaceAllString(line, "#")), " "))
	}
	if len(lines) == 0 {
		return ""
	}
	h := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return fmt.Sprintf("%x", h[:12])
}

// LeadInterventionLimit bounds automatic Lead decisions per item: the
// first one and at most two reopenings.
const LeadInterventionLimit = 3

// leadInterventions counts recorded Lead decisions. Rows decided before the
// count existed hold one.
func (w Work) leadInterventions() int {
	if w.LeadInterventions == 0 && w.LeadReviewed {
		return 1
	}
	return w.LeadInterventions
}

// LeadReopen reports parked Builder rework that may go back to the Lead
// after an accepted plan: nothing escalated since, a new revision and a
// stable failure signature different from every decided one, within the
// decision limit. Waits, holds, conflicts, retries and recoveries never
// reopen. A plan recorded before signatures existed is also checked
// against the event history, see LeadReopenReady.
func (w Work) LeadReopen() bool {
	p := w.LeadPlan
	if !w.LeadReviewed || w.LeadEscalated || p == nil || p.Epoch == 0 || !w.Plannable() {
		return false
	}
	if w.Retries >= 3 || w.Recoveries >= 3 || w.Conflicts >= 3 || w.Head == "" || w.Head == p.Revision {
		return false
	}
	if w.leadInterventions() >= LeadInterventionLimit {
		return false
	}
	signature := FailureSignature(w.Reason)
	return signature != "" && signature != p.Signature && !slices.Contains(w.LeadSeen, signature)
}

// rowQuerier is a transaction or the pool.
type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// leadEvidence checks a reopening against recorded evidence. A plan without
// a signature takes it from the latest failed event before its decision,
// and that older signature is returned so it is kept as decided.
func (s *Store) leadEvidence(ctx context.Context, q rowQuerier, w Work) (string, bool, error) {
	if !w.LeadReopen() {
		return "", false, nil
	}
	if w.LeadPlan.Signature != "" {
		return "", true, nil
	}
	var detail string
	err := q.QueryRow(ctx, `SELECT detail FROM mw3_events WHERE work_id=$1 AND action='failed' AND epoch<$2 ORDER BY epoch DESC, id DESC LIMIT 1`, w.ID, w.LeadPlan.Epoch).Scan(&detail)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	old := FailureSignature(detail)
	return old, old != "" && old != FailureSignature(w.Reason), nil
}

// LeadReopenReady reports whether the Lead may be asked again about w
// after an accepted plan. It reads evidence and never writes.
func (s *Store) LeadReopenReady(ctx context.Context, w Work) (bool, error) {
	_, ok, err := s.leadEvidence(ctx, s.db, w)
	return ok, err
}
