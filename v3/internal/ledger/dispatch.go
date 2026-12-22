package ledger

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The Lead supplies the outcomes in dependency order. There is no client
// input for lifecycle state, identities, evidence or approvals.
type Brief struct {
	Solo                               bool `json:"solo,omitempty"`
	previous, auditedBase, resumedFrom string
	sourceChecks                       []string
	Needs                              *[]int   `json:"needs,omitempty"`
	Proofs                             []string `json:"proofs,omitempty"`
	Title                              string   `json:"title"`
	Criteria                           string   `json:"criteria"`
	Priority                           int      `json:"priority"`
	Feature                            int      `json:"feature"`
}

// Previous submissions are supplied only by verified migration intake.
func (s *Store) Rehearse(ctx context.Context, goal string, b Brief, head, base, intake string) ([]int64, error) {
	b.previous, b.auditedBase = head, base
	return s.plan(ctx, goal, []Brief{b}, map[string]any{"intake": intake, "base": base, "rehearsal_head": head, "brief": b})
}

// Replaying a recorded intake only returns IDs. It cannot authorize another run.
func (s *Store) RehearsalReplay(ctx context.Context, goal, intake string) ([]int64, error) {
	var ids []int64
	err := s.db.QueryRow(ctx, "SELECT ids FROM mw3_goals WHERE project=$1 AND goal=$2 AND plan->>'intake'=$3", s.project, goal, intake).Scan(&ids)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return ids, err
}

func (s *Store) Plan(ctx context.Context, goal string, steps []Brief) ([]int64, error) {
	return s.plan(ctx, goal, steps, steps)
}

// ErrPaused reports that dispatch is paused and nothing was planned.
var ErrPaused = errors.New("dispatch is paused")

// PlanWhileRunning is Plan for automatic publishers. It takes the dispatch
// lock, the same one mw pause takes, and refuses with ErrPaused while the
// project is paused. An identical goal still deduplicates as with Plan.
func (s *Store) PlanWhileRunning(ctx context.Context, goal string, steps []Brief) ([]int64, error) {
	return s.planChecked(ctx, goal, steps, steps, true)
}

func (s *Store) plan(ctx context.Context, goal string, steps []Brief, identity any) ([]int64, error) {
	return s.planChecked(ctx, goal, steps, identity, false)
}

func (s *Store) planChecked(ctx context.Context, goal string, steps []Brief, identity any, running bool) ([]int64, error) {
	goal = strings.TrimSpace(goal)
	if goal == "" || len(steps) == 0 {
		return nil, errors.New("goal and outcomes required")
	}
	ids := []int64{}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if running {
			// Pause takes the same lock, so no commission slips past it.
			if err := s.lockDispatch(ctx, tx); err != nil {
				return err
			}
			var paused bool
			if err := tx.QueryRow(ctx, pausedSQL, s.project).Scan(&paused); err != nil {
				return err
			}
			if paused {
				return ErrPaused
			}
		}
		_, err := tx.Exec(ctx, "INSERT INTO mw3_goals(project,goal,plan) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", s.project, goal, identity)
		if err != nil {
			return err
		}
		var same bool
		if err = tx.QueryRow(ctx, "SELECT plan=$3::jsonb,ids FROM mw3_goals WHERE project=$1 AND goal=$2 FOR UPDATE", s.project, goal, identity).Scan(&same, &ids); err != nil {
			return err
		}
		if !same {
			return errors.New("existing goal has a different plan")
		}
		if len(ids) > 0 {
			return nil
		}
		for _, b := range steps {
			var needs []int64
			if b.Needs != nil {
				for _, n := range *b.Needs {
					if n < 1 || n > len(ids) || slices.Contains(needs, ids[n-1]) {
						return errors.New("needs must name distinct earlier outcomes starting at 1")
					}
					needs = append(needs, ids[n-1])
				}
			} else if len(ids) > 0 {
				needs = []int64{ids[len(ids)-1]}
			}
			w, err := s.insert(ctx, tx, b, goal, needs)
			if err != nil {
				return err
			}
			ids = append(ids, w.ID)
		}
		_, err = tx.Exec(ctx, "UPDATE mw3_goals SET ids=$3 WHERE project=$1 AND goal=$2", s.project, goal, ids)
		return err
	})
	return ids, err
}

// ValidProofName reports whether the ledger can store this name as a required proof.
func ValidProofName(name string) bool {
	// PostgreSQL jsonb cannot store a NUL character, even when JSON escapes it.
	return name != "" && name == strings.TrimSpace(name) && !strings.ContainsRune(name, '\x00')
}

func (s *Store) insert(ctx context.Context, tx pgx.Tx, b Brief, goal string, needs []int64) (Work, error) {
	if err := s.checkPolicy(ctx, tx); err != nil {
		return Work{}, err
	}
	seen := map[string]bool{}
	for _, name := range b.Proofs {
		if !ValidProofName(name) || seen[name] {
			return Work{}, errors.New("each proof needs a distinct name")
		}
		seen[name] = true
	}
	for _, name := range s.RequiredProofs {
		if !seen[name] {
			b.Proofs = append(b.Proofs, name)
			seen[name] = true
		}
	}
	w := Work{ResumedFrom: b.resumedFrom, SourceChecks: b.sourceChecks, RehearsalBase: b.auditedBase, Head: b.previous, Proofs: b.Proofs, Title: strings.TrimSpace(b.Title), Criteria: strings.TrimSpace(b.Criteria), Stage: "ready", Feature: b.Feature, Priority: b.Priority, Goal: goal, Needs: needs}
	if w.Title == "" || w.Criteria == "" || b.Feature < 0 || b.Feature > 20 || b.Priority < 0 || b.Priority > 2 {
		return Work{}, errors.New("provide title, criteria, feature 0–20 and priority 0–2")
	}
	w.Solo = b.Solo
	if err := tx.QueryRow(ctx, "INSERT INTO mw3_work(project,body) VALUES($1,'{}') RETURNING id,clock_timestamp()", s.project).Scan(&w.ID, &w.Updated); err != nil {
		return Work{}, err
	}
	return w, s.save(ctx, tx, w, "Lead", "created", w.Title, "", nil)
}

// Claim predicates span multiple rows. Lock in a separate statement so a
// waiting claim sees the previous commit before evaluating the queue.
func (s *Store) lockDispatch(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", s.project)
	return err
}

func (s *Store) Pause(ctx context.Context, pause bool) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO mw3_control(project,paused) VALUES($1,$2)", s.project, pause)
		if err != nil {
			return err
		}
		return s.changed(ctx, tx)
	})
}

const pausedSQL = `SELECT coalesce((SELECT paused FROM mw3_control WHERE project=$1 ORDER BY id DESC LIMIT 1),false)`

// A parked release retains its failed evidence. It cannot prevent a
// correction from shipping. The Git rollout fence rejects a late downgrade.
const progressing = `coalesce((prev.body->>'failures')::int,0)<3
 AND coalesce((prev.body->>'retries')::int,0)<3
 AND coalesce((prev.body->>'recoveries')::int,0)<3
 AND coalesce((prev.body->>'conflicts')::int,0)<3`
const availableWork = ` FROM mw3_work w WHERE project=$1
 AND (expires IS NULL OR expires<=clock_timestamp())
 AND body->>'stage' NOT IN ('live','archived','held')
 AND coalesce(body->>'attention','')=''
 AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(w.body->'needs') required(id)
 WHERE NOT EXISTS (SELECT FROM mw3_work prev WHERE prev.id=required.id::bigint AND prev.project=w.project AND prev.body->>'stage'='live'))
 AND (coalesce((body->>'after')::bigint,0)=0 OR EXISTS
 (SELECT FROM mw3_work prev WHERE prev.id=(w.body->>'after')::bigint AND prev.project=w.project AND prev.body->>'stage'='live'))
 AND (body->>'stage'<>'approved' OR coalesce(body->>'group','')='' OR NOT EXISTS
 (SELECT FROM mw3_work g WHERE g.project=w.project AND g.id<>w.id AND g.body->>'group'=w.body->>'group'
 AND g.body->>'stage' NOT IN ('approved','merged','released','live')))
 AND NOT (` + pausedSQL + `)`

// A single lane retains the legacy serial publication policy. In parallel
// projects a merge owns main, while deployment and live QA own the environment.
// Once merged, order follows publication, even across retries or priority changes.
func (s *Store) eligible() string {
	if s.lanes <= 1 {
		return availableWork + ` AND (body->>'stage' NOT IN ('approved','merged','released') OR NOT EXISTS
 (SELECT FROM mw3_work prev WHERE prev.project=w.project AND prev.expires>clock_timestamp()
 AND prev.body->>'stage' IN ('approved','merged','released')))
 -- Items rolled back with a failed release wait for its repair to ship.
 AND (body->>'stage'<>'approved' OR NOT EXISTS
 (SELECT FROM mw3_work prev WHERE prev.project=w.project AND ` + progressing + ` AND prev.body->>'stage' IN ('merged','released')
 AND NOT coalesce((prev.body->>'recheck')::boolean,false)))
`
	}
	return availableWork + `
 AND (body->>'stage'<>'approved' OR NOT EXISTS (
 SELECT FROM mw3_work prev WHERE prev.project=w.project AND prev.expires>clock_timestamp()
 AND prev.body->>'stage'='approved'))
 AND (body->>'stage' NOT IN ('merged','released') OR NOT EXISTS (
 SELECT FROM mw3_work prev WHERE prev.project=w.project AND prev.expires>clock_timestamp()
 AND prev.body->>'stage' IN ('merged','released')))
 AND (body->>'stage'<>'merged' OR NOT EXISTS (
 SELECT FROM mw3_work prev WHERE prev.project=w.project AND prev.id<>w.id AND (
  (prev.body->>'stage'='released' AND NOT coalesce((prev.body->>'recheck')::boolean,false))
  OR (prev.body->>'stage'='merged' AND coalesce((prev.body->>'publish_order')::bigint,0)<coalesce((w.body->>'publish_order')::bigint,0))
  OR (prev.body->>'failed_release'<>'' AND prev.body->>'stage' NOT IN ('archived','live')
      AND coalesce(prev.body->>'group','')<>coalesce(w.body->>'group','-'))
 )))`
}

// A candidate approved against today's main expires when another lands.
// Keep Builders parallel but avoid paying twice for speculative tests.
// Delayed retries and parked reviews must not monopolize the queue.
// holdsLane matches a candidate that keeps queued work from testing.
const holdsLane = `prev.body->>'stage' IN ('verifying','review','validation','approved')
 AND coalesce(prev.body->>'waiting','')=''
 AND coalesce(prev.body->>'attention','')=''
 AND ` + progressing + `
 AND coalesce((prev.body->>'retry_at')::timestamptz,'-infinity')<=clock_timestamp()`
const automatic = ` AND (w.body->>'stage'<>'queued' OR NOT EXISTS
 (SELECT FROM mw3_work prev WHERE prev.project=w.project
 AND ` + holdsLane + `))
 AND coalesce((body->>'failures')::int,0)<3
 AND coalesce((body->>'retries')::int,0)<3
 AND coalesce((body->>'recoveries')::int,0)<3
 AND coalesce((body->>'conflicts')::int,0)<3
 AND coalesce((body->>'retry_at')::timestamptz,'-infinity')<=clock_timestamp()
`

// Prefer finishing accepted work. Explicit step/run can retry a parked item.
func (s *Store) Next(ctx context.Context, skip ...int64) (int64, error) {
	var id int64
	// The ordered gate compares the same rows many times. Strip large display
	// fields once, including prior test logs, before comparing candidates.
	// Keep live rows for dependency checks. Disable JIT only in this transaction:
	// compiling the correlated predicates can cost more than the entire lookup.
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SET LOCAL jit=off"); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `WITH mw3_work AS MATERIALIZED (
 SELECT id, project, expires, body - ARRAY['reason','criteria','title','proofs','builders']::text[] AS body
 FROM mw3_work WHERE project=$1
 ) SELECT id`+s.eligible()+`
`+s.automaticFilter()+` AND id<>ALL(coalesce($2::bigint[],'{}')) ORDER BY
 (body->>'priority')::int,
 (body->>'stage' IN ('approved','merged','released')) DESC,
 (body->>'stage' IN ('ready','building','rework')),
 coalesce((body->>'lane')::bigint,0),id LIMIT 1`, s.project, skip).Scan(&id)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return id, err
}

func (w *Work) record(outcome string) {
	w.RetryAt = nil
	w.Slot = outcome == "slot"
	if w.Slot {
		next := w.Updated.Add(time.Minute)
		w.RetryAt = &next
		return
	}
	if outcome == "retry" {
		w.Retries++
		next := w.Updated.Add(time.Duration(w.Retries) * time.Minute)
		w.RetryAt = &next
	} else {
		w.Retries = 0
		if outcome == "failed" {
			w.Failures++
		}
	}
}

func (s *Store) Goal(ctx context.Context, goal string) ([]int64, error) {
	var ids []int64
	err := s.db.QueryRow(ctx, "SELECT ids FROM mw3_goals WHERE project=$1 AND goal=$2", s.project, goal).Scan(&ids)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return ids, err
}

// FollowUp is a private Coordinator view. Avoid reading the full event history.
func (s *Store) FollowUp(ctx context.Context) ([]Work, error) {
	rows, err := s.db.Query(ctx, `SELECT body,expires FROM mw3_work WHERE project=$1 AND body->>'stage' NOT IN ('live','archived','held') ORDER BY id`, s.project)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Work, error) {
		var w Work
		err := row.Scan(&w, &w.Expires)
		return w, err
	})
}

func (s *Store) LeadCandidates(ctx context.Context) ([]Work, error) {
	rows, err := s.db.Query(ctx, "SELECT body"+s.eligible()+" ORDER BY id", s.project)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[Work])
}

func (w Work) Parked() bool { return max(w.Failures, w.Retries, w.Recoveries, w.Conflicts) >= 3 }

// A Lead can authorize one more attempt per item. After an accepted repair
// plan, a materially different failure on a new revision can reopen it, see
// LeadReopen. Neither choice can approve work or change a gate.
func (w Work) NeedsLead() bool {
	if w.Expires != nil && time.Now().Before(*w.Expires) {
		return false
	}
	if w.LeadReviewed {
		return w.LeadReopen()
	}
	return w.Parked() || w.Waiting != "" && time.Since(w.Updated) >= 15*time.Minute
}

// LeadDecision records a plain retry or escalate answer. A plain retry
// keeps its original meaning: one extra attempt for a parked item. It never
// authorizes a repeat after a Lead repair plan.
func (s *Store) LeadDecision(ctx context.Context, seen Work, retry bool) error {
	_, err := s.leadDecide(ctx, seen, func(w *Work) (string, string) {
		if retry && w.LeadPlan != nil {
			return "escalated", w.Stage + "\nA plain retry cannot authorize another attempt after a Lead repair plan. The item stays parked for an operator."
		}
		if retry && w.Parked() {
			grantLeadRetry(w)
			return "retry-authorized", w.Stage
		}
		return "escalated", w.Stage
	})
	return err
}

// QueueReason explains why a queued item has not started testing. The
// ledger evaluates the same predicates the Coordinator uses to dispatch.
type QueueReason struct {
	TestLanes    int        `json:"test_lanes,omitempty"`
	LanesBusy    int        `json:"lanes_busy,omitempty"`
	WorkID       int64      `json:"work_id"`
	Reason       string     `json:"reason"`
	Blocker      int64      `json:"blocker,omitempty"`
	BlockerStage string     `json:"blocker_stage,omitempty"`
	RetryAt      *time.Time `json:"retry_at,omitempty"`
	Needs        []int64    `json:"needs,omitempty"`
}

// queueReasons reports only recorded state. It never estimates a position or time.
func (s *Store) queueReasons(ctx context.Context, tx pgx.Tx, st State) ([]QueueReason, error) {
	reasons := []QueueReason{}
	if !slices.ContainsFunc(st.Work, func(w Work) bool { return w.Stage == "queued" }) {
		return reasons, nil
	}
	ids := func(query string) (map[int64]bool, error) {
		rows, err := tx.Query(ctx, query, s.project)
		if err != nil {
			return nil, err
		}
		found, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		set := map[int64]bool{}
		for _, id := range found {
			set[id] = true
		}
		return set, err
	}
	// Eligible ignores the test lane. Automatic adds it, exactly as Next does.
	open, err := ids(`SELECT id` + s.eligible() + ` AND body->>'stage'='queued'`)
	if err != nil {
		return nil, err
	}
	ready, err := ids(`SELECT id` + s.eligible() + s.automaticFilter() + ` AND body->>'stage'='queued'`)
	if err != nil {
		return nil, err
	}
	var blocker int64
	var blockerStage string
	busy := 1
	if s.lanes <= 1 {
		err = tx.QueryRow(ctx, `SELECT prev.id,prev.body->>'stage' FROM mw3_work prev WHERE prev.project=$1 AND `+holdsLane+` ORDER BY prev.id LIMIT 1`, s.project).Scan(&blocker, &blockerStage)
	} else {
		err = tx.QueryRow(ctx, `WITH active AS (
 SELECT DISTINCT ON (coalesce(nullif(r.body->>'group',''),r.id::text))
 r.id,r.body->>'stage' AS stage,coalesce((r.body->>'lane')::bigint,0) AS lane
 FROM mw3_work r WHERE r.project=$1`+inFlight+`
 ORDER BY coalesce(nullif(r.body->>'group',''),r.id::text),r.id)
 SELECT id,stage,count(*) OVER () FROM active ORDER BY lane DESC,id DESC LIMIT 1`, s.project).Scan(&blocker, &blockerStage, &busy)
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	var now time.Time
	if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return nil, err
	}
	stages := map[int64]string{}
	var testing int64
	for _, w := range st.Work {
		stages[w.ID] = w.Stage
		if w.Stage == "verifying" && !w.Parked() && w.Attention == "" && (w.Waiting == "" || w.HoldReviewLane) {
			testing = w.ID
		}
	}
	for _, w := range st.Work {
		if w.Stage != "queued" {
			continue
		}
		r := QueueReason{WorkID: w.ID, Reason: "unknown"}
		switch {
		case st.Paused:
			r.Reason = "paused"
		case w.Parked():
			r.Reason = "parked"
		case w.Attention != "":
			r.Reason = "attention"
		case w.RetryAt != nil && w.RetryAt.After(now):
			r.Reason, r.RetryAt = "retry", w.RetryAt
			if w.Slot {
				r.Reason = "slot"
			}
		case w.Expires != nil && w.Expires.After(now):
			r.Reason = "assigned"
		case ready[w.ID]:
			r.Reason = "next"
		case open[w.ID] && len(ready) > 0 && (blocker == 0 ||
			(!w.NeedsTestedBase || testing == 0) && w.QueueBase == "" && w.RehearsalBase == "" && w.ResumedFrom == "" && w.Repairs == 0 && len(w.SourceChecks) == 0):
			// Another submission can start now. Its place in line is
			// the only thing keeping this ordinary submission waiting.
			r.Reason = "order"
		case open[w.ID] && blocker != 0:
			r.Reason, r.Blocker, r.BlockerStage = "lane", blocker, blockerStage
			// A deferred merge conflict waits on its own predecessor even
			// when unrelated work has entered a later lane.
			if w.NeedsTestedBase && testing != 0 {
				r.Blocker, r.BlockerStage = testing, "verifying"
			} else if w.QueueBase != "" && w.QueueAfter != 0 {
				switch stages[w.QueueAfter] {
				case "verifying", "review", "validation", "approved":
					r.Blocker, r.BlockerStage = w.QueueAfter, stages[w.QueueAfter]
				}
			}
			r.TestLanes, r.LanesBusy = max(s.lanes, 1), busy
		case !open[w.ID]:
			for _, id := range append(slices.Clone(w.Needs), w.After) {
				if id != 0 && stages[id] != "live" && !slices.Contains(r.Needs, id) {
					r.Needs = append(r.Needs, id)
				}
			}
			if len(r.Needs) > 0 {
				r.Reason = "dependency"
			}
		}
		reasons = append(reasons, r)
	}
	return reasons, nil
}
