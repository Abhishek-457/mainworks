package ledger

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Ordered merge queue.
//
// Independent candidates progress through the Test Runner, independent code
// review and candidate validation concurrently. Each candidate after the
// first verifies on the exact expected predecessor commit, so a landed
// predecessor retains the approvals of its descendants and the chain
// publishes with no redundant test, review or validation run.
//
// Keep an unchanged candidate in the chain during a short review or
// validation backoff. Parked items release their lane and descendants.
const inFlight = ` AND r.body->>'stage' IN ('verifying','review','validation','approved')
 AND (coalesce(r.body->>'waiting','')='' OR r.body->>'hold_review_lane'='true')
 AND coalesce(r.body->>'attention','')=''
 AND coalesce((r.body->>'failures')::int,0)<3
 AND coalesce((r.body->>'retries')::int,0)<3
 AND coalesce((r.body->>'recoveries')::int,0)<3
 AND coalesce((r.body->>'conflicts')::int,0)<3`

// Rehearsals, migration checks and live repairs must use actual main.
const requiresMain = `(coalesce(body->>'rehearsal_base','')<>'' OR coalesce(body->>'resumed_from','')<>''
 OR coalesce((body->>'repairs')::int,0)>0 OR coalesce(jsonb_array_length(body->'source_checks'),0)>0)`

// queuedReady matches a queued item that could enter the pipeline now. It is
// the fairness test for priority, reviewed retests, then ID.
const queuedReady = ` AND e.body->>'stage'='queued'
 AND coalesce(e.body->>'attention','')=''
 AND (e.expires IS NULL OR e.expires<=clock_timestamp())
 AND coalesce((e.body->>'failures')::int,0)<3
 AND coalesce((e.body->>'retries')::int,0)<3
 AND coalesce((e.body->>'recoveries')::int,0)<3
 AND coalesce((e.body->>'conflicts')::int,0)<3
 AND coalesce((e.body->>'retry_at')::timestamptz,'-infinity')<=clock_timestamp()
 AND (coalesce((e.body->>'after')::bigint,0)=0 OR EXISTS
 (SELECT FROM mw3_work q WHERE q.id=(e.body->>'after')::bigint AND q.project=e.project AND q.body->>'stage'='live'))
 AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(e.body->'needs') required(id)
 WHERE NOT EXISTS (SELECT FROM mw3_work q WHERE q.id=required.id::bigint AND q.project=e.project AND q.body->>'stage'='live'))`

// A conflict with a speculative revision may disappear before it lands.
// Skip only that submission while the conflicting revision is in flight.
func conflictResolved(alias string) string {
	return ` AND NOT EXISTS (SELECT FROM mw3_work r WHERE r.project=` + alias + `.project
 AND (r.body->>'candidate'=nullif(` + alias + `.body->>'queue_base','')
 OR (r.body->>'stage'='verifying' AND ` + alias + `.body->>'needs_tested_base'='true'))` + inFlight + `)`
}

// orderedGate admits a queued item only while the pipeline has spare
// capacity, no earlier queued item waits ahead of it, and the latest
// in-flight member has already proven its candidate commit on the expected
// predecessor. That candidate becomes the entrant's speculative base.
func orderedGate(lanes int) string {
	if lanes < 1 {
		lanes = 1
	}
	return ` AND (w.body->>'stage'<>'queued' OR (
   (SELECT count(DISTINCT coalesce(nullif(r.body->>'group',''),r.id::text)) FROM mw3_work r WHERE r.project=w.project AND r.id<>w.id` + inFlight + `) < ` + fmt.Sprint(lanes) + conflictResolved("w") + `
   AND NOT EXISTS (SELECT FROM mw3_work r JOIN mw3_work stale
     ON stale.project=r.project AND stale.body->>'stage'='queued'
       AND stale.body->>'stale_predecessor'=r.body->>'candidate'
     WHERE r.project=w.project` + inFlight + `)
   AND NOT EXISTS (SELECT FROM mw3_work e WHERE e.project=w.project AND e.id<>w.id` + queuedReady + conflictResolved("e") + `
     AND ((coalesce((e.body->>'priority')::int,0), NOT coalesce((e.body->>'retest_first')::boolean,false), e.id)
        < (coalesce((w.body->>'priority')::int,0), NOT coalesce((w.body->>'retest_first')::boolean,false), w.id)))
   AND (NOT EXISTS (SELECT FROM mw3_work r WHERE r.project=w.project AND r.id<>w.id` + inFlight + `)
     OR (NOT ` + strings.ReplaceAll(requiresMain, "body", "w.body") + `
       AND NOT EXISTS (SELECT FROM mw3_work r WHERE r.project=w.project AND r.id<>w.id` + inFlight + `
          AND (` + strings.ReplaceAll(requiresMain, "body", "r.body") + ` OR coalesce(r.body->>'candidate','')=''))))
 ))`
}

// Even an unclaimed approval ahead of us owns the next publication.
const laneWriter = ` AND (w.body->>'stage'<>'approved' OR NOT EXISTS
 (SELECT FROM mw3_work r WHERE r.project=w.project AND r.id<>w.id` + inFlight + `
  AND coalesce((r.body->>'lane')::bigint,0) < coalesce((w.body->>'lane')::bigint,0)))`

// automaticFilter returns the automatic dispatch gate for a lane count.
// One lane is the historical serial test lane of dispatch.go.
func (s *Store) automaticFilter() string {
	if s.lanes <= 1 {
		return automatic
	}
	return automaticBase + orderedGate(s.lanes) + laneWriter
}

// automaticBase carries the defect bounds shared by both gates. The lane
// count never changes how failures, retries or backoff park work.
const automaticBase = ` AND coalesce((body->>'failures')::int,0)<3
 AND coalesce((body->>'retries')::int,0)<3
 AND coalesce((body->>'recoveries')::int,0)<3
 AND coalesce((body->>'conflicts')::int,0)<3
 AND coalesce((body->>'retry_at')::timestamptz,'-infinity')<=clock_timestamp()
`

// bindQueue assigns the entry order and speculative base to a queued item
// entering the pipeline. The predecessor is the latest in-flight member with
// a proven candidate; without one the item verifies on today's main.
func (s *Store) bindQueue(ctx context.Context, tx pgx.Tx, a *Assignment) error {
	err := tx.QueryRow(ctx, `SELECT coalesce(max(coalesce((body->>'lane')::bigint,0)),0)+1 FROM mw3_work WHERE project=$1`, s.project).Scan(&a.Lane)
	if err != nil {
		return err
	}
	var id int64
	var base string
	err = tx.QueryRow(ctx, `SELECT r.id,(r.body->>'candidate') FROM mw3_work r WHERE r.project=$1
`+inFlight+`
 AND coalesce(r.body->>'candidate','')<>''
 ORDER BY coalesce((r.body->>'lane')::bigint,0) DESC, r.id DESC LIMIT 1`, s.project).Scan(&id, &base)

	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	a.QueueAfter, a.QueueBase, a.StalePredecessor = id, base, ""
	return nil
}

// unbind clears a descendant's speculative binding without charging a
// defect. It is applied in rounds so the loss of a middle candidate
// invalidates the whole chain behind it. discarded is the predecessor's
// candidate commit as it was before the outcome was applied. Every requeued
// row gets a fresh transactional timestamp so the recorded requeue events
// keep the causal order behind the outcome that caused them.
func (s *Store) invalidateDescendants(ctx context.Context, tx pgx.Tx, w Work, discarded, detail string) error {
	ids := []int64{w.ID}
	cands := []string{}
	if discarded != "" {
		cands = append(cands, discarded)
	}
	for {
		rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1
 AND NOT (id=ANY($2)) AND coalesce(body->>'queue_base','')<>''
 AND ((body->>'queue_after')::bigint=ANY($2) OR body->>'queue_base'=ANY($3))
 AND body->>'stage' IN ('verifying','review','validation','approved','queued')
 ORDER BY id LIMIT 50 FOR UPDATE`, s.project, ids, cands)

		if err != nil {
			return err
		}
		found, err := pgx.CollectRows(rows, pgx.RowTo[Work])
		if err != nil {
			return err
		}
		if len(found) == 0 {
			return nil
		}
		for _, d := range found {
			ids = append(ids, d.ID)
			if d.Candidate != "" {
				cands = append(cands, d.Candidate)
			}
			if err := s.requeueCandidate(ctx, tx, d, detail); err != nil {
				return err
			}
		}
	}
}

// PrepareCandidates publishes the shared base only after checking every lease.
func (s *Store) PrepareCandidates(ctx context.Context, all []Assignment, base, candidate string) error {
	if len(all) == 0 {
		return ErrStale
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		for _, a := range all {
			var w Work
			err := tx.QueryRow(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND id=$2 AND principal=$3 AND expires>clock_timestamp() FOR UPDATE`, s.project, a.ID, a.principal).Scan(&w)
			// A predecessor can disappear while Git prepares this candidate.
			// Losing the lease is ordinary contention, not a dispatcher failure.
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrStale
			}
			if err != nil {
				return err
			}
			if a.principal == "" || w.Stage != "verifying" || a.Epoch != w.Epoch || w.Head != a.Head || w.Group != a.Group || w.Group != all[0].Group || candidate == "" || base == "" || (w.QueueBase != "" && w.QueueBase != base) {
				return ErrStale
			}
			w.Base, w.Candidate = base, candidate
			if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
				return err
			}
			if err = s.save(ctx, tx, w, "Coordinator", "prepared", candidate, a.principal, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) requeueCandidate(ctx context.Context, tx pgx.Tx, d Work, detail string) error {
	var err error
	// Rebuild reviewed work ahead of unproven peers. Do not tie its
	// next attempt to a fresh batch or reuse any prior verdict.
	if d.Stage == "validation" || d.Stage == "approved" {
		d.RetestFirst, d.Isolated = true, true
	}
	// A requeue behind a predecessor that did not land ends the shared
	// attempt uncounted, so no inert attempt stays open.
	if err = s.endBatchAttempt(ctx, tx, d.Group); err != nil {
		return err
	}
	d.Group, d.HoldReviewLane = "", false
	d.Account, d.Machine, d.Harness, d.Model, d.Waiting = "", "", "", "", ""
	d.Stage, d.Candidate, d.QueueAfter, d.QueueBase, d.Lane, d.Reason, d.Owner = "queued", "", 0, "", 0, detail, ""
	if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&d.Updated); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "UPDATE mw3_work SET principal=NULL,expires=NULL WHERE id=$1", d.ID); err != nil {
		return err
	}
	if err = s.save(ctx, tx, d, "Coordinator", "requeued", detail, "", nil); err != nil {
		return err
	}
	return nil
}

// Inspect only the first lane. A later candidate normally has a different
// base while the changes ahead of it are still being tested.
const firstLane = `SELECT r.body FROM mw3_work r WHERE r.project=$1 AND NOT (` + pausedSQL + `)` + inFlight + `
 ORDER BY (r.body->>'lane')::bigint,r.id LIMIT 1`

func (s *Store) FirstCandidate(ctx context.Context) (Work, error) {
	var w Work
	err := s.db.QueryRow(ctx, firstLane, s.project).Scan(&w)
	if errors.Is(err, pgx.ErrNoRows) {
		return Work{}, nil
	}
	return w, err
}

// RequeueDiverged only discards pre-publication checks. Never interrupt
// a merge writer or apply a scan to a replacement assignment.
func (s *Store) RequeueDiverged(ctx context.Context, seen Work, main string) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var w Work
		err := tx.QueryRow(ctx, firstLane+" FOR UPDATE", s.project).Scan(&w)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if main == "" || w.Candidate == "" || w.Base == main || w.Candidate == main || w.ID != seen.ID || w.Epoch != seen.Epoch || w.Candidate != seen.Candidate || w.Stage != seen.Stage || w.Group != seen.Group || w.Stage == "approved" {
			return nil
		}
		// A standalone validation is not blocking a speculative chain.
		// Leave it to the normal per-stage revision check.
		var blocking bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work r WHERE r.project=$1
          AND ((r.body->>'queue_base'=$2 `+inFlight+`)
           OR (r.body->>'stage'='queued' AND r.body->>'stale_predecessor'=$2)))`, s.project, w.Candidate).Scan(&blocking); err != nil {
			return err
		}
		if !blocking {
			return nil
		}
		if w.Group != "" {
			var publishing bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND body->>'group'=$2 AND body->>'stage'='approved' AND principal IS NOT NULL)`, s.project, w.Group).Scan(&publishing); err != nil {
				return err
			}
			if publishing {
				return nil
			}
		}
		reason := fmt.Sprintf("Main changed to %s outside the queue. Rechecking the saved submissions on the new base.", main)
		if _, err := s.dissolve(ctx, tx, w, false, reason); err != nil {
			return err
		}
		if err := s.requeueCandidate(ctx, tx, w, reason); err != nil {
			return err
		}
		return s.invalidateDescendants(ctx, tx, w, w.Candidate, reason)
	})
}
