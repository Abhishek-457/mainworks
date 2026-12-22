package ledger

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Early conflict checks run while queued work waits for the Test Runner. A
// clean result only records which main and submission were inspected. It
// never approves, publishes or replaces a check. A genuine conflict returns
// the item to its Builder with the exact paths, without waiting for the
// candidate ahead of it.

// conflictLimit bounds the paths named in one reason.
const conflictLimit = 50

func conflictKey(base, head string) string { return base + ":" + head }

// ConflictCandidates lists queued submissions that have not been inspected
// against base. Grouped, held, parked, leased, rehearsal and paused work is
// left out, as is anything already skipped in this pass. Like the failure
// budget, three conflict returns park an item, so a repeated conflict cannot
// be re-selected forever. It never changes state, so an unreadable entry is
// retried by a later pass and can recover.
func (s *Store) ConflictCandidates(ctx context.Context, base string, limit int, skip []int64) ([]Work, error) {
	if base == "" || limit < 1 {
		return nil, nil
	}
	rows, err := s.db.Query(ctx, `SELECT body FROM mw3_work w WHERE project=$1 AND body->>'stage'='queued'
 AND coalesce(body->>'head','')<>'' AND coalesce(body->>'group','')='' AND coalesce(body->>'attention','')=''
 AND coalesce(body->>'rehearsal_base','')='' AND principal IS NULL AND (expires IS NULL OR expires<=clock_timestamp())
 AND coalesce(body->>'conflict_seen','')<>($2::text||':'||(body->>'head'))
 AND coalesce((body->>'failures')::int,0)<3 AND coalesce((body->>'retries')::int,0)<3
 AND coalesce((body->>'recoveries')::int,0)<3 AND coalesce((body->>'conflicts')::int,0)<3
 AND id<>ALL(coalesce($4::bigint[],'{}'))
 AND NOT (`+pausedSQL+`)
 ORDER BY (body->>'priority')::int,id LIMIT $3`, s.project, base, limit, skip)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[Work])
}

// ConflictObserved records one inspection of seen.Head against base. The
// caller has already confirmed main still equals base. Under the dispatch
// lock the item must still be queued, unleased, ungrouped, not held or
// parked, with the same epoch and submission, in an unpaused project.
// Anything else returns ErrStale and changes nothing. No paths means clean.
func (s *Store) ConflictObserved(ctx context.Context, seen Work, base string, paths []string) error {
	if base == "" || seen.Head == "" {
		return ErrStale
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var paused, leased bool
		if err := tx.QueryRow(ctx, pausedSQL, s.project).Scan(&paused); err != nil {
			return err
		}
		var w Work
		var principal string
		err := tx.QueryRow(ctx, `SELECT body,coalesce(principal,''),coalesce(expires>clock_timestamp(),false) FROM mw3_work WHERE id=$1 AND project=$2 FOR UPDATE`, seen.ID, s.project).Scan(&w, &principal, &leased)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrStale
		} else if err != nil {
			return err
		}
		if paused || leased || principal != "" || w.Stage != "queued" || w.Epoch != seen.Epoch || w.Head != seen.Head ||
			w.Group != "" || w.Attention != "" || w.RehearsalBase != "" || w.Parked() {
			return ErrStale
		}
		w.ConflictSeen = conflictKey(base, w.Head)
		if len(paths) == 0 {
			// Bookkeeping only. The item keeps its stage, epoch and every gate.
			_, err = tx.Exec(ctx, "UPDATE mw3_work SET body=$1 WHERE id=$2", w, w.ID)
			return err
		}
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		// A conflict caused by a new base is distinct from a failed
		// acceptance check: no test ran and nothing failed, so it counts
		// its own event and never consumes the failure budget that parks
		// work. Repeated conflicts still park through Conflicts, so a
		// stuck item cannot be re-selected forever.
		w.Conflicts++
		w.QueueBase, w.QueueAfter, w.Lane, w.StalePredecessor, w.Waiting = "", 0, 0, "", ""
		w.RetryAt = nil
		w.Stage, w.Candidate, w.Owner = "rework", "", ""
		w.Reason = ConflictReason(base, w.Head, paths)
		w.Epoch++
		return s.save(ctx, tx, w, "Coordinator", "conflict", w.Reason, "", nil)
	})
}

// ConflictReason tells the Builder which paths conflict with which main.
func ConflictReason(base, head string, paths []string) string {
	clean := strings.NewReplacer("\x00", "", "\n", `\n`, "\r", `\r`)
	var b strings.Builder
	fmt.Fprintf(&b, "Merge conflict: submission %s conflicts with current main %s. Nothing was tested or approved. Update the branch from main and resolve these paths:", head, base)
	for i, p := range paths {
		if i == conflictLimit {
			fmt.Fprintf(&b, "\n- and %d more", len(paths)-i)
			break
		}
		b.WriteString("\n- " + strings.ToValidUTF8(clean.Replace(p), "\ufffd"))
	}
	return b.String()
}
