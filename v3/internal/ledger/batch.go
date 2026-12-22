package ledger

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Items that may share one Test Runner candidate. Solo work, isolated
// items, audited or resumed intake, source-check work and live repairs
// always run individually.
const batchable = ` AND body->>'stage'='queued'
 AND NOT coalesce((body->>'solo')::boolean,false)
 AND NOT coalesce((body->>'isolated')::boolean,false)
 AND coalesce(body->>'rehearsal_base','')='' AND coalesce(body->>'resumed_from','')=''
 AND coalesce((body->>'repairs')::int,0)=0
 AND coalesce(jsonb_array_length(body->'source_checks'),0)=0
 AND coalesce((body->>'failures')::int,0)<3 AND coalesce((body->>'retries')::int,0)<3
 AND coalesce((body->>'recoveries')::int,0)<3 AND coalesce((body->>'conflicts')::int,0)<3
 AND coalesce((body->>'retry_at')::timestamptz,'-infinity')<=clock_timestamp()`

// Fixed reasons shown next to an adapted shared-candidate size.
const (
	BatchSplitReason    = "Repeated shared candidates split; sharing fewer items"
	BatchRecoveryReason = "Clean deliveries; sharing again"
)

// BatchLimit reports the shared-candidate size learned from real outcomes,
// capped by the configured maximum. It is one bounded read of one row per
// project, so the feedback survives a restart and never crosses projects.
// Test lanes and environment groups never change it.
func (s *Store) BatchLimit(ctx context.Context, configured int) (int, string, error) {
	if configured < 2 {
		return 1, "", nil
	}
	var size int
	var reason string
	err := s.db.QueryRow(ctx, `SELECT size,reason FROM mw3_batch WHERE project=$1`, s.project).Scan(&size, &reason)
	if errors.Is(err, pgx.ErrNoRows) {
		return configured, "", nil
	}
	if err != nil {
		return 1, "", err
	}
	size = min(max(size, 1), configured)
	if size >= configured {
		reason = ""
	}
	return size, reason, nil
}

// sweepBatchAttempts drops this project's attempts that never reached a
// verdict within a week, such as a group whose Coordinator never returned.
// Every feedback write runs it, so the table stays small.
func (s *Store) sweepBatchAttempts(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `DELETE FROM mw3_batch_attempt WHERE project=$1 AND at<clock_timestamp()-interval '7 days'`, s.project)
	return err
}

// beginBatchAttempt records one shared attempt per group, so its outcome
// counts once however many members it requeues. A lowered maximum caps the
// stored size here.
func (s *Store) beginBatchAttempt(ctx context.Context, tx pgx.Tx, group string, ceiling int) error {
	if _, err := tx.Exec(ctx, `INSERT INTO mw3_batch(project,size,ceiling) VALUES($1,$2,$2)
 ON CONFLICT(project) DO UPDATE SET ceiling=$2,size=LEAST(mw3_batch.size,$2),at=clock_timestamp()`, s.project, ceiling); err != nil {
		return err
	}
	if err := s.sweepBatchAttempts(ctx, tx); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO mw3_batch_attempt(project,grp) VALUES($1,$2) ON CONFLICT DO NOTHING`, s.project, group)
	return err
}

// batchSplit counts a failed shared candidate once for its group. After two
// consecutive splits the size halves, and each further split halves it
// again, down to individual runs. Conflicts, stale bases and transport
// retries never reach it.
func (s *Store) batchSplit(ctx context.Context, tx pgx.Tx, group string) error {
	if group == "" {
		return nil
	}
	if err := s.sweepBatchAttempts(ctx, tx); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM mw3_batch_attempt WHERE project=$1 AND grp=$2`, s.project, group)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE mw3_batch SET splits=splits+1,good=0,
 size=CASE WHEN splits+1>=2 THEN GREATEST(size/2,1) ELSE size END,
 reason=CASE WHEN splits+1>=2 THEN $2::text ELSE reason END,
 at=clock_timestamp() WHERE project=$1`, s.project, BatchSplitReason)
	return err
}

// batchDelivery counts one successful delivery, a passed live check. Two
// clean deliveries raise the size by one, up to the configured maximum. A
// shared delivery also ends the split streak.
func (s *Store) batchDelivery(ctx context.Context, tx pgx.Tx, shared bool) error {
	if err := s.sweepBatchAttempts(ctx, tx); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE mw3_batch SET
 splits=CASE WHEN $2::boolean OR (size<ceiling AND good+1>=2) THEN 0 ELSE splits END,
 good=CASE WHEN size<ceiling AND good+1<2 THEN good+1 ELSE 0 END,
 size=CASE WHEN size<ceiling AND good+1>=2 THEN size+1 ELSE size END,
 reason=CASE WHEN size<ceiling AND good+1>=2 THEN $3::text ELSE reason END,
 at=clock_timestamp() WHERE project=$1`, s.project, shared, BatchRecoveryReason)
	return err
}

// endBatchAttempt ends a group's attempt without counting it, for a stale
// base, a transport retry, a lost run, a conflict, an attention hold, a
// requeue behind a predecessor that did not land or a failed live check.
func (s *Store) endBatchAttempt(ctx context.Context, tx pgx.Tx, group string) error {
	if group == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `DELETE FROM mw3_batch_attempt WHERE project=$1 AND grp=$2`, s.project, group)
	return err
}

// isolateAttempt handles one member leaving a shared candidate. A failed
// combined test is one split, counted by whichever member finishes first.
// A conflict exclusion leaves the attempt to the combined members and ends
// it uncounted once none remains.
func (s *Store) isolateAttempt(ctx context.Context, tx pgx.Tx, w Work, split bool) error {
	if split {
		return s.batchSplit(ctx, tx, w.Group)
	}
	var others bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND body->>'group'=$2 AND id<>$3)`, s.project, w.Group, w.ID).Scan(&others)
	if err != nil || others {
		return err
	}
	return s.endBatchAttempt(ctx, tx, w.Group)
}

// batchLive counts a passed live check, the only delivery that earns
// recovery. A deployment alone never counts. An item delivered alone counts
// once. A group counts once, when its last member passes live while its
// attempt is still open. Isolated, solo, audited and repair work, items
// released with a repair and any item whose live check failed or rolled
// back never count.
func (s *Store) batchLive(ctx context.Context, tx pgx.Tx, w Work) error {
	if w.NoBatchCredit || w.Isolated || w.Solo || w.Repairs > 0 || w.IncludedRevision != "" ||
		w.RehearsalBase != "" || w.ResumedFrom != "" || len(w.SourceChecks) > 0 || strings.HasPrefix(w.Group, "repair-") {
		return nil
	}
	if w.Group == "" {
		return s.batchDelivery(ctx, tx, false)
	}
	var pending bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND body->>'group'=$2 AND id<>$3 AND body->>'stage'<>'live')`, s.project, w.Group, w.ID).Scan(&pending)
	if err != nil || pending {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM mw3_batch_attempt WHERE project=$1 AND grp=$2`, s.project, w.Group)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	return s.batchDelivery(ctx, tx, true)
}

// CreateBrief adds one outcome, including the solo choice.
func (s *Store) CreateBrief(ctx context.Context, b Brief) (Work, error) {
	var w Work
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var err error
		w, err = s.insert(ctx, tx, b, "", nil)
		return err
	})
	return w, err
}

// JoinBatch adds queued items that are ready now, in priority order, to a
// claimed Test Runner assignment. It never waits to fill the group.
// Membership and leases commit together. No members means the lead runs alone.
// limit is the effective size after adaptation. The optional ceiling is the
// configured maximum that later clean deliveries may grow back to.
func (s *Store) JoinBatch(ctx context.Context, lead Assignment, ttl time.Duration, limit int, ceiling ...int) ([]Assignment, error) {
	return s.joinBatch(ctx, lead, ttl, limit, nil, nil, ceiling...)
}

// BatchKey binds one work item's environment classification, computed from
// Git outside any coordination transaction, to the exact head it was
// computed for. The group is empty when the item must run individually.
type BatchKey struct {
	Head  string
	Group string
}

// JoinBatchCompatible is JoinBatch with operator-defined environment groups:
// only items whose BatchKey matches the lead's group and whose head is still
// the classified one may join. The caller passes the keys of the lead and of
// every candidate it classified outside this transaction; membership is
// re-checked here against the leased rows, so a stale head or a moved item
// simply does not join. A nil or empty map keeps the original behavior and
// never forms a group.
func (s *Store) JoinBatchCompatible(ctx context.Context, lead Assignment, ttl time.Duration, limit int, keys map[int64]BatchKey, ceiling ...int) ([]Assignment, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	ids := make([]int64, 0, len(keys))
	for id := range keys {
		ids = append(ids, id)
	}
	return s.joinBatch(ctx, lead, ttl, limit, keys, ids, ceiling...)
}

// matchKey reports whether a candidate may join under the environment keys.
// A nil map accepts every eligible item, preserving the original behavior.
func matchKey(keys map[int64]BatchKey, lead Work, w Work) bool {
	if keys == nil {
		return true
	}
	lk, ok := keys[lead.ID]
	if !ok || lk.Group == "" || lk.Head != lead.Head {
		return false
	}
	k, ok := keys[w.ID]
	return ok && k.Head == w.Head && k.Group == lk.Group
}

// BatchCandidates lists one priority-ordered page of queued items that could
// still join a shared candidate, with the same Builder history as the lead,
// without touching any lease. The cursor is the (priority, id) of the last
// item of the previous page; a zero id starts from the front. The caller
// pages through until it has enough compatible members, so an incompatible
// neighbor never consumes a member slot.
func (s *Store) BatchCandidates(ctx context.Context, lead int64, builders []string, afterPriority any, afterID, size int64) ([]Work, error) {
	if size < 1 {
		return nil, nil
	}
	history, err := json.Marshal(append([]string{}, builders...))
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT body`+s.eligible()+batchable+conflictResolved("w")+` AND id<>$2 AND coalesce(body->'builders','[]'::jsonb)=$3::text::jsonb
 AND ($4::int IS NULL OR (body->>'priority')::int>$4 OR ((body->>'priority')::int=$4 AND id>$5))
 ORDER BY (body->>'priority')::int,id LIMIT $6`, s.project, lead, string(history), afterPriority, afterID, size)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[Work])
}

func (s *Store) joinBatch(ctx context.Context, lead Assignment, ttl time.Duration, limit int, keys map[int64]BatchKey, classified []int64, ceiling ...int) ([]Assignment, error) {
	if limit < 2 || ttl <= 0 || lead.principal == "" || lead.Stage != "verifying" || lead.Group != "" ||
		lead.Solo || lead.Isolated || lead.RehearsalBase != "" || lead.ResumedFrom != "" ||
		lead.Repairs > 0 || len(lead.SourceChecks) > 0 {
		return nil, nil
	}
	var members []Assignment
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		members = nil
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		var leader Work
		var principal string
		err := tx.QueryRow(ctx, `SELECT body,coalesce(principal,'') FROM mw3_work WHERE id=$1 AND project=$2 AND expires>clock_timestamp() FOR UPDATE`, lead.ID, s.project).Scan(&leader, &principal)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrStale
		} else if err != nil {
			return err
		}
		if principal != lead.principal || leader.Epoch != lead.Epoch || leader.Stage != "verifying" {
			return ErrStale
		}
		if leader.Group != "" {
			return nil
		}
		// Each member's reviewer must be independent of every Builder in the
		// combination. Only items with the same Builder history share one.
		builders, err := json.Marshal(append([]string{}, leader.Builders...))
		if err != nil {
			return err
		}
		// Without keys the original bounded window stands. With keys, the
		// candidate set was classified outside this transaction with no hard
		// cap, so the member limit is applied after compatibility filtering:
		// later compatible work passes an incompatible neighbor instead of
		// waiting behind it. Every row is re-checked under the row lock.
		query := `SELECT body` + s.eligible() + batchable + conflictResolved("w") + ` AND id<>$2 AND coalesce(body->'builders','[]'::jsonb)=$4::text::jsonb`
		var rows pgx.Rows
		var qerr error
		if keys == nil {
			rows, qerr = tx.Query(ctx, query+` ORDER BY (body->>'priority')::int,id LIMIT $3 FOR UPDATE OF w SKIP LOCKED`, s.project, lead.ID, limit-1, string(builders))
		} else {
			rows, qerr = tx.Query(ctx, query+` AND id=any($3::bigint[]) ORDER BY (body->>'priority')::int,id FOR UPDATE OF w SKIP LOCKED`, s.project, lead.ID, classified, string(builders))
		}
		if qerr != nil {
			return qerr
		}
		found, err := pgx.CollectRows(rows, pgx.RowTo[Work])
		if err != nil {
			return err
		}
		if keys != nil {
			compatible := found[:0]
			for _, w := range found {
				if matchKey(keys, leader, w) {
					compatible = append(compatible, w)
				}
			}
			if n := limit - 1; len(compatible) > n {
				compatible = compatible[:n]
			}
			found = compatible
		}
		if len(found) == 0 {
			return nil
		}
		group := fmt.Sprintf("%d-%s", lead.ID, rand.Text()[:10])
		ids := []string{fmt.Sprint(lead.ID)}
		for _, w := range found {
			a := Assignment{Work: w, principal: rand.Text()}
			a.Group, a.Owner, a.Stage = group, steps["queued"].actor, "verifying"
			a.Lane, a.QueueBase, a.QueueAfter = leader.Lane, leader.QueueBase, leader.QueueAfter
			a.StalePredecessor = ""
			a.Epoch++
			if err = tx.QueryRow(ctx, `UPDATE mw3_work SET principal=$2,expires=clock_timestamp()+$3::interval WHERE id=$1 RETURNING clock_timestamp()`, w.ID, a.principal, ttl).Scan(&a.Updated); err != nil {
				return err
			}
			if err = s.save(ctx, tx, a.Work, a.Owner, "assigned", fmt.Sprintf("Assignment %d, shared candidate with work %d", a.Epoch, lead.ID), a.principal, nil); err != nil {
				return err
			}
			members = append(members, a)
			ids = append(ids, fmt.Sprint(w.ID))
		}
		leader.Group = group
		top := limit
		if len(ceiling) > 0 && ceiling[0] > top {
			top = ceiling[0]
		}
		if err = s.beginBatchAttempt(ctx, tx, group, top); err != nil {
			return err
		}
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&leader.Updated); err != nil {
			return err
		}
		return s.save(ctx, tx, leader, "Coordinator", "grouped", "Shared Test Runner candidate for work "+strings.Join(ids, ", "), "", nil)
	})
	if err != nil {
		return nil, err
	}
	return members, nil
}

// Holds reports whether an assignment still owns its row: the same lease
// capability and epoch. It is one plain read with no transaction, so a
// runner can poll it while external work runs. It never changes state.
func (s *Store) Holds(ctx context.Context, a Assignment) (bool, error) {
	if a.principal == "" {
		return false, ErrStale
	}
	var held bool
	err := s.db.QueryRow(ctx, `SELECT coalesce(principal,'')=$3 AND (body->>'epoch')::bigint=$4 FROM mw3_work WHERE id=$1 AND project=$2`, a.ID, s.project, a.principal, a.Epoch).Scan(&held)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return held, nil
}

// groupAt returns the other members at a stage with the same candidate.
// A member held by another assignment is never moved on its behalf.
func (s *Store) groupAt(ctx context.Context, tx pgx.Tx, w Work, stage string) ([]Work, error) {
	rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND body->>'group'=$2 AND id<>$3
 AND body->>'stage'=$4 AND body->>'candidate'=$5 AND principal IS NULL ORDER BY id FOR UPDATE`, s.project, w.Group, w.ID, stage, w.Candidate)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[Work])
}

// moveGroup updates other members and records their own history.
func (s *Store) moveGroup(ctx context.Context, tx pgx.Tx, w Work, members []Work, change func(*Work), actor, action, detail string, r *Result) error {
	for _, m := range members {
		m.Owner, m.Account, m.Machine, m.Harness, m.Model, m.Waiting, m.RetryAt = "", "", "", "", "", "", nil
		change(&m)
		m.Epoch++
		m.Updated = w.Updated
		if _, err := tx.Exec(ctx, "UPDATE mw3_work SET principal=NULL,expires=NULL WHERE id=$1", m.ID); err != nil {
			return err
		}
		if err := s.save(ctx, tx, m, actor, action, detail, "", r); err != nil {
			return err
		}
	}
	return nil
}

// advanceGroup records one shared publication or deployment for each member.
func (s *Store) advanceGroup(ctx context.Context, tx pgx.Tx, w Work, from, actor string, r Result) error {
	members, err := s.groupAt(ctx, tx, w, from)
	if err != nil {
		return err
	}
	r.Detail = fmt.Sprintf("Shared step with work %d\n%s", w.ID, r.Detail)
	return s.moveGroup(ctx, tx, w, members, func(m *Work) { m.Stage, m.Reason, m.Retries = steps[from].next, "", 0; m.PublishOrder = w.PublishOrder }, actor, "passed", r.Detail, &r)
}

// dissolve requeues the other unmerged members, ending their leases and
// shared approvals. Isolated members run alone until a new submission.
// Without stages it covers every member that has not merged.
func (s *Store) dissolve(ctx context.Context, tx pgx.Tx, w Work, isolate bool, reason string, stages ...string) (int, error) {
	if w.Group == "" {
		return 0, nil
	}
	if len(stages) == 0 {
		stages = []string{"verifying", "review", "validation", "approved"}
	}
	rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND body->>'group'=$2 AND id<>$3
 AND body->>'stage'=ANY($4) ORDER BY id FOR UPDATE`, s.project, w.Group, w.ID, stages)
	if err != nil {
		return 0, err
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[Work])
	if err != nil {
		return 0, err
	}
	action := "requeued"
	if isolate {
		action = "isolated"
	}
	// A failed check on a shared candidate is one split for its attempt.
	// A retry, stale base, conflict, attention hold or lost run ends it
	// uncounted, and so does a group with no other member left to isolate.
	if isolate && len(members) > 0 {
		err = s.batchSplit(ctx, tx, w.Group)
	} else {
		err = s.endBatchAttempt(ctx, tx, w.Group)
	}
	if err != nil {
		return 0, err
	}
	return len(members), s.moveGroup(ctx, tx, w, members, func(m *Work) {
		m.Stage, m.Candidate, m.Group, m.Reason = "queued", "", "", reason
		m.QueueAfter, m.QueueBase, m.Lane = 0, "", 0
		m.Isolated = m.Isolated || isolate
	}, "Coordinator", action, reason, nil)
}

// rollBackShared takes every other item off a revision the deployment no
// longer runs, whether it passed live or had not checked yet. Each keeps its
// history and evidence, waits for the failed item's repair, then rechecks.
func (s *Store) rollBackShared(ctx context.Context, tx pgx.Tx, w Work) error {
	rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND id<>$2 AND body->>'candidate'=$3
 AND body->>'stage' IN ('released','live') ORDER BY id FOR UPDATE`, s.project, w.ID, w.Candidate)
	if err != nil {
		return err
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[Work])
	if err != nil {
		return err
	}
	detail := fmt.Sprintf("Work %d failed its live check on shared revision %s and the release is no longer verified. Waiting for its repair, then rechecking live.", w.ID, w.Candidate)
	return s.moveGroup(ctx, tx, w, members, func(m *Work) {
		m.Stage, m.Group, m.After, m.Recheck, m.Reason = "released", "", w.ID, true, detail
		m.NoBatchCredit = true
	}, "Coordinator", "rolled-back", detail, nil)
}

// recheck binds items rolled back with a repaired release to its revision,
// which contains their merged changes. Each then runs its own live check.
func (s *Store) recheck(ctx context.Context, tx pgx.Tx, w Work) error {
	rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND body->>'stage'='released'
 AND coalesce((body->>'recheck')::boolean,false) AND body->>'after'=$2 ORDER BY id FOR UPDATE`, s.project, fmt.Sprint(w.ID))
	if err != nil {
		return err
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[Work])
	if err != nil {
		return err
	}
	if len(members) == 0 {
		return nil
	}
	detail := fmt.Sprintf("Work %d repaired the rolled-back release. Recheck live on %s", w.ID, w.Candidate)
	return s.moveGroup(ctx, tx, w, members, func(m *Work) {
		m.Candidate, m.Base, m.Recheck, m.Reason = w.Candidate, w.Base, false, detail
	}, "Coordinator", "recheck", detail, nil)
}

// recordPublication runs under the dispatch lock. After a failed live check,
// later merges are already in main. Never deploy them over the rollback.
// Release them with the tested repair and verify each live independently.
func (s *Store) recordPublication(ctx context.Context, tx pgx.Tx, w *Work) error {
	if err := tx.QueryRow(ctx, `SELECT coalesce(max((body->>'publish_order')::bigint),0)+1 FROM mw3_work
 WHERE project=$1 AND body->>'stage' IN ('merged','released')`, s.project).Scan(&w.PublishOrder); err != nil {
		return err
	}
	if w.FailedRelease == "" {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT body FROM mw3_work WHERE project=$1 AND body->>'stage'='merged'
 ORDER BY id FOR UPDATE`, s.project)
	if err != nil {
		return err
	}
	pending, err := pgx.CollectRows(rows, pgx.RowTo[Work])
	if err != nil || len(pending) == 0 {
		return err
	}
	w.Group = fmt.Sprintf("repair-%d-%d", w.ID, w.Epoch)
	for _, m := range pending {
		if m.Owner != "" || m.Candidate == "" || m.Parked() || m.Attention != "" {
			return ErrBusy
		}
	}
	return s.moveGroup(ctx, tx, *w, pending, func(m *Work) {
		m.IncludedRevision, m.Candidate, m.Group, m.PublishOrder = m.Candidate, w.Candidate, w.Group, w.PublishOrder
		m.Reason = fmt.Sprintf("Merged before repair #%d. Waiting to deploy %s and verify this change live.", w.ID, w.Candidate)
	}, "Coordinator", "included-in-repair", fmt.Sprintf("Repair %d for %s will deploy %s", w.ID, w.FailedRelease, w.Candidate), nil)
}
