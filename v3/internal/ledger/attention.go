package ledger

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// ResolveAttention records a person's intervention after inconclusive
// interactive QA. It never advances or approves work. The next assignment
// reruns every check of the held stage. The epoch rejects a decision made
// on an item that changed since the person read it.
func (s *Store) ResolveAttention(ctx context.Context, id, epoch int64, note string) error {
	note = strings.TrimSpace(note)
	if note == "" || len(note) > 2000 || !utf8.ValidString(note) || strings.ContainsRune(note, 0) {
		return errors.New("describe the human intervention in a short note")
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var w Work
		var principal string
		err := tx.QueryRow(ctx, "SELECT body,coalesce(principal,'') FROM mw3_work WHERE project=$1 AND id=$2 FOR UPDATE", s.project, id).Scan(&w, &principal)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrBusy
		}
		if err != nil {
			return err
		}
		held := w.Stage == "validation" || w.Stage == "queued"
		if w.Attention == "" || !held || w.Epoch != epoch || w.Owner != "" || principal != "" {
			return ErrStale
		}
		w.Attention, w.RetryAt, w.Retries = "", nil, 0
		// A manual resolution also drops any automatic investigation state,
		// repair link and adapter backoff, so nothing survives the decision.
		w.HoldSeen, w.HoldAt, w.HoldRepair, w.HoldIssue = "", nil, 0, ""
		w.HoldFailures, w.HoldRetryAt = 0, nil
		w.Epoch++
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		return s.save(ctx, tx, w, "Operator", "attention-resolved", note, "", nil)
	})
}
