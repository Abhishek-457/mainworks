package ledger

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Supersede records an operator's replacement without awarding any gate.
func (s *Store) Supersede(ctx context.Context, id, epoch int64, head, revision, note string) error {
	if head == "" || revision == "" || strings.TrimSpace(note) == "" {
		return errors.New("submission, replacement and explanation required")
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var paused, busy bool
		if err := tx.QueryRow(ctx, pausedSQL, s.project).Scan(&paused); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND
 (principal IS NOT NULL OR expires IS NOT NULL OR (body->>'stage' NOT IN ('live','archived') AND
 (body->'needs' @> jsonb_build_array($2::bigint) OR $2::bigint IN ((body->>'after')::bigint,(body->>'hold_repair')::bigint,(body->>'queue_after')::bigint)))))`, s.project, id).Scan(&busy); err != nil {
			return err
		}
		if !paused || busy {
			return errors.New("requires a paused, drained project and no outstanding dependents")
		}
		var w Work
		if err := tx.QueryRow(ctx, "SELECT body FROM mw3_work WHERE project=$1 AND id=$2 FOR UPDATE", s.project, id).Scan(&w); err != nil {
			return err
		}
		if w.Epoch != epoch || w.Head != head || (w.Stage != "queued" && w.Stage != "rework") || w.Group != "" || w.Attention != "" || w.After != 0 || w.HoldRepair != 0 || len(w.Legacy) > 0 || w.Recheck || w.FailedRelease != "" || w.PublishOrder != 0 || w.RehearsalBase != "" {
			return ErrStale
		}
		w.Epoch++
		w.Stage = "archived"
		w.Reason = fmt.Sprintf("Submission %s superseded on main by %s. %s", head, revision, note)
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		return s.save(ctx, tx, w, "Operator", "superseded", w.Reason, "", nil)
	})
}
