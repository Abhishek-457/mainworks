// Package ledger owns the local pilot's transitions. Only the trusted Coordinator
// calls it. Workers receive a checkout and a brief, never this database handle.
package ledger

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mainworks.local/v3/internal/diagnose"
)

const SessionsBusy = "All eligible sessions busy"

type Work struct {
	RetestFirst      bool     `json:"retest_first,omitempty"`
	HoldReviewLane   bool     `json:"hold_review_lane,omitempty"`
	Solo             bool     `json:"solo,omitempty"`
	NeedsTestedBase  bool     `json:"needs_tested_base,omitempty"`
	Isolated         bool     `json:"isolated,omitempty"`
	NoBatchCredit    bool     `json:"no_batch_credit,omitempty"`
	Group            string   `json:"group,omitempty"`
	LeadReviewed     bool     `json:"lead_reviewed,omitempty"`
	Machine          string   `json:"machine,omitempty"`
	ResumedFrom      string   `json:"resumed_from,omitempty"`
	SourceChecks     []string `json:"source_checks,omitempty"`
	CheckedRevision  string   `json:"checked_revision,omitempty"`
	PublishOrder     int64    `json:"publish_order,omitempty"`
	FailedRelease    string   `json:"failed_release,omitempty"`
	IncludedRevision string   `json:"included_revision,omitempty"`
	Repairs          int      `json:"repairs,omitempty"`
	Recheck          bool     `json:"recheck,omitempty"`
	Account          string   `json:"account,omitempty"`
	Harness          string   `json:"harness,omitempty"`
	Model            string   `json:"model,omitempty"`
	Builders         []string `json:"builders,omitempty"`
	Waiting          string   `json:"waiting,omitempty"`
	Attention        string   `json:"attention,omitempty"`

	// LeadPlan is the Lead's repair plan for parked Builder rework. The next
	// Builder receives it beside the original failure. It stays private.
	LeadPlan *LeadPlan `json:"lead_plan,omitempty"`

	// Reopening after an accepted plan. LeadInterventions counts the Lead
	// decisions, LeadSeen keeps stable failure signatures already decided
	// and LeadEscalated ends automatic reopening. All stay private.
	LeadInterventions int      `json:"lead_interventions,omitempty"`
	LeadSeen          []string `json:"lead_seen,omitempty"`
	LeadEscalated     bool     `json:"lead_escalated,omitempty"`

	// QA attention hold investigation. HoldSeen is the key of the hold the
	// Lead last handled, HoldAt marks an undecided claim and HoldRepair links
	// the commissioned repair. HoldIssue is a fixed reason the Lead could not
	// answer, HoldFailures and HoldRetryAt back off a failing adapter.
	// HoldNote is only filled for mw attention. None reach shared views.
	HoldSeen     string     `json:"hold_seen,omitempty"`
	HoldAt       *time.Time `json:"hold_at,omitempty"`
	HoldRepair   int64      `json:"hold_repair,omitempty"`
	HoldIssue    string     `json:"hold_issue,omitempty"`
	HoldFailures int        `json:"hold_failures,omitempty"`
	HoldRetryAt  *time.Time `json:"hold_retry_at,omitempty"`
	HoldNote     string     `json:"hold_note,omitempty"`

	// Ordered merge queue. Lane records entry order, QueueAfter binds the
	// item to its expected predecessor work and QueueBase is that
	// predecessor's proven candidate commit. See queue.go.
	Lane             int64  `json:"lane,omitempty"`
	QueueAfter       int64  `json:"queue_after,omitempty"`
	QueueBase        string `json:"queue_base,omitempty"`
	StalePredecessor string `json:"stale_predecessor,omitempty"`

	Needs      []int64         `json:"needs,omitempty"`
	Proofs     []string        `json:"proofs,omitempty"`
	Expires    *time.Time      `json:"expires,omitempty"`
	Legacy     json.RawMessage `json:"legacy,omitempty"`
	Goal       string          `json:"goal,omitempty"`
	After      int64           `json:"after,omitempty"`
	Failures   int             `json:"failures,omitempty"`
	Retries    int             `json:"retries,omitempty"`
	Recoveries int             `json:"recoveries,omitempty"`
	// Conflicts counts early conflict returns. It stays separate from
	// Failures: a conflict caused by a new base is not a failed check.
	Conflicts int `json:"conflicts,omitempty"`
	// ConflictSeen is "base:head" of the latest early conflict check, so a
	// submission is inspected once per main revision. It never approves.
	ConflictSeen  string     `json:"conflict_seen,omitempty"`
	Slot          bool       `json:"slot,omitempty"`
	RetryAt       *time.Time `json:"retry_at,omitempty"`
	ID            int64      `json:"id"`
	Title         string     `json:"title"`
	Criteria      string     `json:"criteria"`
	Feature       int        `json:"feature"`
	Priority      int        `json:"priority"`
	Stage         string     `json:"stage"`
	RehearsalBase string     `json:"rehearsal_base,omitempty"`
	Base          string     `json:"base"`
	Head          string     `json:"head"`
	Candidate     string     `json:"candidate"`
	Owner         string     `json:"owner"`
	Epoch         int64      `json:"epoch"`
	Updated       time.Time  `json:"updated_at"`
	Reason        string     `json:"reason"`
}

type QARecord struct {
	Files   []string `json:"qa_files,omitempty"`
	Verdict string   `json:"qa_verdict,omitempty"`
	Reason  string   `json:"qa_reason,omitempty"`
}
type Event struct {
	QARecord
	Summary     string    `json:"summary,omitempty"`
	Tests       int       `json:"tests,omitempty"`
	Screenshot  string    `json:"screenshot,omitempty"`
	Observed    string    `json:"observed_revision,omitempty"`
	Environment string    `json:"environment,omitempty"`
	Revision    string    `json:"revision,omitempty"`
	Evidence    *Evidence `json:"evidence,omitempty"`
	Interactive *QARecord `json:"interactive_qa,omitempty"`
	ID          int64     `json:"id"`
	WorkID      int64     `json:"work_id"`
	At          time.Time `json:"at"`
	Actor       string    `json:"actor"`
	Action      string    `json:"action"`
	Stage       string    `json:"stage"`
	Detail      string    `json:"detail"`

	// PrivateQA marks an event whose recorded QA verdicts were withheld by the
	// privacy policy. The dashboard uses it to say what is known without
	// claiming a browser walkthrough never happened.
	PrivateQA bool `json:"private_qa,omitempty"`

	// Harness and model selected for a Builder or Code Reviewer assignment.
	Agent *AgentRecord `json:"agent,omitempty"`
}

// AgentRecord is recorded once per assignment from trusted operator
// registry metadata. Empty means unknown. It never holds credentials, hosts
// or paths, and later configuration never rewrites it.
type AgentRecord struct {
	Harness string `json:"harness,omitempty"`
	Model   string `json:"model,omitempty"`
}

var (
	agentLabel  = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,46}[A-Za-z0-9])?$`)
	opaqueAgent = regexp.MustCompile(`^(?:[0-9a-fA-F]{16,}|[A-Za-z0-9_-]{32,})$`)
)

// AgentLabel returns s when it is a short plain identifier such as
// claude-code or gpt-5.1. Paths, URLs, emails, tokens and anything else
// become empty, which reads as unknown.
func AgentLabel(s string) string {
	if agentLabel.MatchString(s) && !opaqueAgent.MatchString(s) && !strings.Contains(s, "..") {
		return s
	}
	return ""
}

func (r *AgentRecord) clean() *AgentRecord {
	if r == nil {
		return nil
	}
	c := AgentRecord{Harness: AgentLabel(r.Harness), Model: AgentLabel(r.Model)}
	if c == (AgentRecord{}) {
		return nil
	}
	return &c
}

type State struct {
	QAEnabled bool          `json:"qa_enabled"`
	Paused    bool          `json:"paused"`
	Work      []Work        `json:"work"`
	Events    []Event       `json:"events"`
	Queue     []QueueReason `json:"queue"`
}

type Store struct {
	Prepared       chan struct{}
	ShareQA        bool
	RequiredProofs []string
	RepairLive     bool
	PostMerge      bool
	repo           string
	db             *pgxpool.Pool
	project        string
	policy         string
	// lanes is the ordered merge queue capacity. The default of one keeps
	// the single-lane behavior. SetLanes configures it after Open.
	lanes int
}
type Assignment struct {
	previouslyWaiting                                                        bool
	previousFailures, previousRetries, previousRecoveries, previousConflicts int
	Members                                                                  []Work
	Work
	LastLive       string
	TestReport     string
	PreviousReview string
	// TestFlows holds the trusted Test Runner receipts for this work item and
	// exact candidate, loaded at a validation claim. TestMatch is matched,
	// stale or missing, and receipts are loaded only when matched.
	TestFlows map[string]map[string]SuiteProof
	TestMatch string
	// SuiteProof is the latest trusted Test Runner suite record for this
	// candidate and base. The ledger loads it only when validation is claimed.
	SuiteProof      *SuiteRecord
	SuiteProofEvent int64
	principal       string
	reservedStage   string
	newBuilder      bool
}
type Evidence struct {
	Revision    string            `json:"revision"`
	Environment string            `json:"environment"`
	Passed      map[string]string `json:"passed"`
}

// SuiteProof is the receipt of one suite inside one journey on one
// candidate: its status, case count and the assertion IDs it reported. Only
// the trusted flow check writes it. Interactive QA accepts a mapped
// fixture-only assertion only when it is listed here.
type SuiteProof struct {
	Status     string   `json:"status"`
	Cases      int      `json:"cases"`
	Assertions []string `json:"assertions,omitempty"`
}

// SuiteRecord attributes suite executions and reuse to one stage. The
// Coordinator writes it from trusted runner results, never from a Builder.
type SuiteRecord struct {
	Stage     string       `json:"stage"`
	Candidate string       `json:"candidate"`
	Base      string       `json:"base"`
	Seconds   float64      `json:"seconds,omitempty"`
	Executed  []SuiteRun   `json:"executed,omitempty"`
	Reused    []SuiteReuse `json:"reused,omitempty"`
}

// SuiteRun is one suite that actually executed.
type SuiteRun struct {
	ID      string  `json:"id"`
	Cases   int     `json:"cases"`
	Seconds float64 `json:"seconds,omitempty"`
	Digest  string  `json:"digest"`
	Runner  string  `json:"runner"`
}

// SuiteReuse is one suite a stage took from an earlier Test Runner event
// instead of executing it again.
type SuiteReuse struct {
	ID        string  `json:"id"`
	Event     int64   `json:"event"`
	Candidate string  `json:"candidate"`
	Base      string  `json:"base"`
	Digest    string  `json:"digest"`
	Runner    string  `json:"runner"`
	Cases     int     `json:"cases"`
	Seconds   float64 `json:"seconds,omitempty"`
}

func (w Work) CheckEvidence(e *Evidence) error {
	if len(w.Proofs) == 0 || w.Stage != "validation" && w.Stage != "released" {
		return nil
	}
	environment := "candidate"
	if w.Stage == "released" {
		environment = "live"
	}
	if e == nil || e.Revision != w.Candidate || e.Environment != environment {
		return errors.New("missing evidence for the required revision and environment")
	}
	for _, name := range w.Proofs {
		if strings.TrimSpace(e.Passed[name]) == "" {
			return fmt.Errorf("missing observation for %q", name)
		}
	}
	return nil
}

type Result struct {
	// Flows holds the per-journey suite receipts the flow check recorded for
	// this candidate. See SuiteProof.
	Flows       map[string]map[string]SuiteProof `json:"flows,omitempty"`
	QA          *QARecord                        `json:"qa,omitempty"`
	Interactive *QARecord                        `json:"qa_interactive,omitempty"`
	Attention   string                           `json:"attention,omitempty"`
	QAPath      string                           `json:"qa_path,omitempty"`
	Observed    string                           `json:"observed_revision,omitempty"`
	Environment string                           `json:"environment,omitempty"`
	Evidence    *Evidence                        `json:"evidence,omitempty"`
	RolledBack  bool                             `json:"rolled_back,omitempty"`
	Suites      *SuiteRecord                     `json:"suites,omitempty"`
	Split       bool                             `json:"split,omitempty"`
	Outcome     string
	Detail      string
	Base        string
	Head        string
	Candidate   string
}

var ErrBusy = errors.New("no available assignment")
var ErrStale = errors.New("expired or superseded assignment")
var ErrConflict = errors.New("conflicting verdict replay")

// testTotalsPattern keeps only the Node test runner summary lines and the full
// suite shard markers from an event's recorded output. It mirrors the patterns
// in diagnose.PassedTests; TestTestTotalsPattern checks it against realistic
// logs so the reduction never keeps anything else.
const testTotalsPattern = `((?:^|\n)(?:# |ℹ )(?:tests|pass|fail) [0-9]+(?=\r?\n|$)|Full suite shard [0-9]+/[0-9]+ \(exit -?[0-9]+\))`

const schema = `
CREATE TABLE IF NOT EXISTS mw3_projects(repo text PRIMARY KEY, project text UNIQUE NOT NULL, policy text NOT NULL);
CREATE TABLE IF NOT EXISTS mw3_policy_history(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, project text NOT NULL, repo text NOT NULL, old_policy text NOT NULL, new_policy text NOT NULL, note text NOT NULL, actor text DEFAULT session_user, at timestamptz DEFAULT clock_timestamp());
CREATE TABLE IF NOT EXISTS mw3_changes(project text PRIMARY KEY, stamp text NOT NULL);
CREATE TABLE IF NOT EXISTS mw3_control(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,project text NOT NULL,paused boolean NOT NULL,at timestamptz DEFAULT clock_timestamp(),actor text DEFAULT 'Lead');
CREATE TABLE IF NOT EXISTS mw3_goals(project text, goal text, plan jsonb NOT NULL, ids bigint[] DEFAULT '{}', PRIMARY KEY(project,goal));
CREATE TABLE IF NOT EXISTS mw3_work (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project text NOT NULL, body jsonb NOT NULL, principal text, expires timestamptz
);
CREATE TABLE IF NOT EXISTS mw3_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, work_id bigint NOT NULL REFERENCES mw3_work,
 at timestamptz NOT NULL, actor text NOT NULL, action text NOT NULL, stage text NOT NULL,
 detail text NOT NULL, epoch bigint NOT NULL, principal text, result jsonb,
 UNIQUE(work_id,epoch,action)
);
CREATE TABLE IF NOT EXISTS mw3_batch_attempt(project text NOT NULL, grp text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(project,grp));
CREATE TABLE IF NOT EXISTS mw3_batch(project text PRIMARY KEY, splits int NOT NULL DEFAULT 0, good int NOT NULL DEFAULT 0, size int NOT NULL, ceiling int NOT NULL, reason text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT clock_timestamp());
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='mw3_events' AND column_name='agent') THEN
  ALTER TABLE mw3_events ADD COLUMN agent jsonb;
 END IF;
END $$;`

func Open(ctx context.Context, url, project string) (*Store, error) {
	if url == "" || project == "" {
		return nil, errors.New("a dedicated V3 database and project are required")
	}
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	// Concurrent first starts can race in the PostgreSQL type catalog even
	// with CREATE TABLE IF NOT EXISTS. Serialize only schema setup.
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext('mw3-schema'),1)"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, schema)
		return err
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db, project: project, Prepared: make(chan struct{}, 1)}, nil
}
func (s *Store) Close() { s.db.Close() }

// Write the dashboard stamp in the same transaction as the visible change.
// Sequence IDs alone miss concurrent transactions that commit out of order.
func (s *Store) changed(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "INSERT INTO mw3_changes VALUES($1,$2) ON CONFLICT(project) DO UPDATE SET stamp=excluded.stamp", s.project, rand.Text())
	return err
}

func (s *Store) save(ctx context.Context, tx pgx.Tx, w Work, actor, action, detail, principal string, r *Result) error {
	if _, err := tx.Exec(ctx, "UPDATE mw3_work SET body=$1 WHERE id=$2", w, w.ID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch,principal,result)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, w.ID, w.Updated, actor, action, w.Stage, detail, w.Epoch, principal, r)
	if err != nil {
		return err
	}
	return s.changed(ctx, tx)
}
func (s *Store) Create(ctx context.Context, title, criteria string, feature, priority int) (Work, error) {
	var w Work
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var err error
		w, err = s.insert(ctx, tx, Brief{Title: title, Criteria: criteria, Priority: priority, Feature: feature}, "", nil)
		return err
	})
	return w, err
}

type step struct{ active, actor, next string }

var steps = map[string]step{
	"ready":      {"building", "Builder", "queued"},
	"rework":     {"building", "Builder", "queued"},
	"building":   {"building", "Builder", "queued"},
	"queued":     {"verifying", "Test Runner", "review"},
	"verifying":  {"verifying", "Test Runner", "review"},
	"review":     {"review", "Code Reviewer", "validation"},
	"validation": {"validation", "Validator", "approved"},
	"approved":   {"approved", "Merge writer", "merged"},
	"merged":     {"merged", "Deployer", "released"},
	"released":   {"released", "Validator", "live"},
}

func ActiveStage(stage string) string { return steps[stage].active }

// StageActor names the role that owns a stage.
func StageActor(stage string) string { return steps[stage].actor }

func (s *Store) Claim(ctx context.Context, id int64, ttl time.Duration) (Assignment, error) {
	return s.claim(ctx, id, ttl, "", nil)
}
func (s *Store) ClaimAutomatic(ctx context.Context, id int64, ttl time.Duration) (Assignment, error) {
	return s.claim(ctx, id, ttl, s.automaticFilter(), nil)
}

// SetLanes configures the ordered merge queue capacity. It must be called
// right after Open, before any dispatch. One keeps the single-lane behavior.
func (s *Store) SetLanes(lanes int) {
	if lanes < 1 {
		lanes = 1
	}
	s.lanes = lanes
}

// Lanes reports the configured ordered queue capacity.
func (s *Store) Lanes() int { return s.lanes }

// Select a slot outside the transaction, then compare the work under lock.
func (s *Store) Preview(ctx context.Context, id int64) (Work, error) {
	var w Work
	err := s.db.QueryRow(ctx, "SELECT body FROM mw3_work WHERE project=$1 AND id=$2", s.project, id).Scan(&w)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrBusy
	}
	return w, err
}
func (s *Store) ClaimReserved(ctx context.Context, w Work, ttl time.Duration, auto bool) (Assignment, error) {
	filter := ""
	if auto {
		filter = s.automaticFilter()
	}
	return s.claim(ctx, w.ID, ttl, filter, &w)
}
func (s *Store) claim(ctx context.Context, id int64, ttl time.Duration, filter string, selected *Work) (Assignment, error) {
	if ttl <= 0 {
		return Assignment{}, ErrBusy
	}
	var a Assignment
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		if err := s.checkPolicy(ctx, tx); err != nil {
			return err
		}
		manual := filter == ""
		if s.lanes > 1 && manual && id != 0 {
			// Manual steps must respect ordering, including the audited base.
			filter = orderedGate(s.lanes) + laneWriter
		}
		err := tx.QueryRow(ctx, `SELECT body`+s.eligible()+filter+` AND id=$2 FOR UPDATE OF w SKIP LOCKED`, s.project, id).Scan(&a.Work)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrBusy
		}
		if err != nil {
			return err
		}
		step, ok := steps[a.Stage]
		if a.Stage == "merged" && s.PostMerge && a.CheckedRevision != a.Candidate {
			step.actor = "Test Runner"
		}
		if !ok {
			return ErrBusy
		}
		if s.lanes > 1 && a.Stage == "queued" {
			if err = s.bindQueue(ctx, tx, &a); err != nil {
				return err
			}
		}
		if selected != nil {
			if selected.Epoch != a.Epoch || selected.Stage != a.Stage {
				return ErrBusy
			}
			if selected.Waiting != "" {
				// A busy but healthy reviewer can free up while the next test
				// runs. Keep that work for one minute, retrying reservation
				// on each poll. Never renew the hold on repeated polls.
				var now time.Time
				if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
					return err
				}
				if a.Waiting == selected.Waiting && (!a.HoldReviewLane || now.Sub(a.Updated) < time.Minute) {
					return ErrBusy
				}
				a.HoldReviewLane = s.lanes > 1 && a.Stage == "review" && a.Candidate != "" &&
					a.Waiting == "" && selected.Waiting == SessionsBusy
				if a.Stage == "review" && a.Candidate != "" && !a.HoldReviewLane {
					if err := s.invalidateDescendants(ctx, tx, a.Work, a.Candidate, "Predecessor waiting for review. Requeued for verification on the new base; not a defect."); err != nil {
						return err
					}
				}
				a.Waiting = selected.Waiting
				a.Epoch++
				a.Updated = now
				return s.save(ctx, tx, a.Work, "Coordinator", "waiting", a.Waiting, "", nil)
			}
			a.previousFailures, a.previousRetries, a.previousRecoveries, a.previousConflicts = a.Failures, a.Retries, a.Recoveries, a.Conflicts
			a.previouslyWaiting = a.Waiting != ""
			a.reservedStage = a.Stage
			a.Machine = selected.Machine
			a.Account = selected.Account
			// Keep only bounded labels selected with this Builder or reviewer slot.
			a.Harness, a.Model = AgentLabel(selected.Harness), AgentLabel(selected.Model)
			if a.Account == "" || (step.active != "building" && step.active != "review") {
				a.Harness, a.Model = "", ""
			}
			if a.Account != "" {
				if step.active == "review" && slices.Contains(a.Builders, a.Account) {
					return ErrBusy
				}
				if step.active == "building" && !slices.Contains(a.Builders, a.Account) {
					a.newBuilder = true
					a.Builders = append(a.Builders, a.Account)
				}
			}
		}
		a.Waiting, a.HoldReviewLane = "", false
		if selected == nil {
			a.Machine = ""
			a.Harness, a.Model = "", ""
		}
		// A combined run that lost its process recovers as individual runs.
		// The other members lose the shared candidate, without blame.
		lostGroup := ""
		if a.Stage == "verifying" && a.Group != "" {
			lostGroup, a.Group = a.Group, ""
		}
		if a.Stage == "merged" || a.Stage == "released" {
			// Never restore a revision that some item on it has not verified live.
			err = tx.QueryRow(ctx, `SELECT coalesce((SELECT body->>'candidate' FROM mw3_work w WHERE project=$1 AND body->>'stage'='live' AND body->>'candidate'<>$2
 AND NOT EXISTS (SELECT FROM mw3_work o WHERE o.project=w.project AND o.body->>'candidate'=w.body->>'candidate' AND o.body->>'stage' NOT IN ('live','archived'))
 ORDER BY (body->>'updated_at')::timestamptz DESC LIMIT 1),'')`, s.project, a.Candidate).Scan(&a.LastLive)
			if err != nil {
				return err
			}
		}
		if a.Stage == "merged" && a.Group != "" {
			if a.Members, err = s.groupAt(ctx, tx, a.Work, "merged"); err != nil {
				return err
			}
		}
		if a.Stage == "review" {
			err = tx.QueryRow(ctx, `SELECT detail, COALESCE((
               SELECT detail FROM mw3_events
               WHERE work_id=$1 AND actor=$3 AND action='failed'
               ORDER BY epoch DESC LIMIT 1
           ), '') FROM mw3_events
           WHERE work_id=$1 AND stage='review' AND action='passed' AND result->>'Candidate'=$2
           ORDER BY epoch DESC LIMIT 1`, id, a.Candidate, step.actor).Scan(&a.TestReport, &a.PreviousReview)
			if err != nil {
				return fmt.Errorf("load candidate test report: %w", err)
			}
		}
		if a.Stage == "validation" {
			// Interactive QA receives the trusted Test Runner receipts for this
			// work item and exact candidate. A latest pass for another candidate
			// is stale. Output text never travels.
			var latest string
			var flows []byte
			err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT result->>'Candidate' FROM mw3_events
               WHERE work_id=$1 AND actor='Test Runner' AND action='passed' ORDER BY epoch DESC, id DESC LIMIT 1), ''),
           COALESCE((SELECT result->'flows' FROM mw3_events
               WHERE work_id=$1 AND actor='Test Runner' AND action='passed' AND result->>'Candidate'=$2
               ORDER BY epoch DESC, id DESC LIMIT 1), '{}'::jsonb)`, id, a.Candidate).Scan(&latest, &flows)
			if err != nil {
				return fmt.Errorf("load candidate test evidence: %w", err)
			}
			switch {
			case a.Candidate != "" && latest == a.Candidate:
				a.TestMatch = "matched"
				if err = json.Unmarshal(flows, &a.TestFlows); err != nil {
					return fmt.Errorf("load candidate test evidence: %w", err)
				}
			case latest != "":
				a.TestMatch = "stale"
			default:
				a.TestMatch = "missing"
			}
			// Validation may also reuse suites only from this work item's own
			// latest Test Runner run on the same candidate and base, and only
			// when that latest run passed. Builder output is never read as
			// proof, and a later failed run invalidates an earlier pass.
			a.SuiteProofEvent, a.SuiteProof = 0, nil
			var proofAction string
			var proofEvent int64
			var proofJSON []byte
			err = tx.QueryRow(ctx, `SELECT id, action, result->'suites' FROM mw3_events
 WHERE work_id=$1 AND actor='Test Runner' AND result->>'Candidate'=$2 AND result->>'Base'=$3
 ORDER BY epoch DESC, id DESC LIMIT 1`, id, a.Candidate, a.Base).Scan(&proofEvent, &proofAction, &proofJSON)
			if errors.Is(err, pgx.ErrNoRows) {
				err, proofAction = nil, ""
			}
			if err != nil {
				return fmt.Errorf("load suite proof: %w", err)
			}
			if proofAction == "passed" && len(proofJSON) > 0 && string(proofJSON) != "null" {
				var proof SuiteRecord
				if err = json.Unmarshal(proofJSON, &proof); err != nil {
					return fmt.Errorf("load suite proof: %w", err)
				}
				a.SuiteProof, a.SuiteProofEvent = &proof, proofEvent
			}
		}
		parked := a.Parked()
		action := "assigned"
		if a.Owner != "" {
			action = "recovered"
			a.Recoveries++
		}
		// A manual claim of a parked item starts a fresh automatic budget.
		// Never reset on intermediate passes between repeated review failures.
		if manual && parked {
			a.Failures, a.Recoveries, a.Retries, a.Conflicts = 0, 0, 0, 0
		}
		a.Epoch++
		a.Owner, a.Stage = step.actor, step.active
		a.principal = rand.Text()
		err = tx.QueryRow(ctx, `UPDATE mw3_work SET principal=$2,expires=clock_timestamp()+$3::interval
    WHERE id=$1 RETURNING clock_timestamp()`, id, a.principal, ttl).Scan(&a.Updated)
		if err != nil {
			return err
		}
		if lostGroup != "" {
			lost := a.Work
			lost.Group = lostGroup
			if a.Candidate != "" {
				if err = s.invalidateDescendants(ctx, tx, lost, a.Candidate, "Shared verification interrupted. Requeued for fresh verification."); err != nil {
					return err
				}
				a.Candidate = ""
			}
			if _, err = s.dissolve(ctx, tx, lost, false, "A shared run was lost before every member finished. Requeued for a fresh candidate."); err != nil {
				return err
			}
		}
		// Lease every member while one runs the group's deployment.
		if len(a.Members) > 0 {
			ids := make([]int64, len(a.Members))
			for i, m := range a.Members {
				ids[i] = m.ID
			}
			if _, err = tx.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp()+$2::interval WHERE id=ANY($1) AND principal IS NULL", ids, ttl); err != nil {
				return err
			}
		}
		detail := fmt.Sprintf("Assignment %d", a.Epoch)
		if a.Machine != "" {
			detail += " · " + a.Machine
		}
		if a.Account != "" {
			detail += " · Reserved alias " + a.Account
		}
		if err = s.save(ctx, tx, a.Work, a.Owner, action, detail, a.principal, nil); err != nil {
			return err
		}
		// One durable record per assignment, including retries and recoveries.
		if a.Harness != "" || a.Model != "" {
			_, err = tx.Exec(ctx, "UPDATE mw3_events SET agent=$4 WHERE work_id=$1 AND epoch=$2 AND action=$3", a.ID, a.Epoch, action, AgentRecord{Harness: a.Harness, Model: a.Model})
		}
		return err
	})
	if err == nil && a.Waiting != "" {
		return Assignment{}, fmt.Errorf("%w: %s", ErrBusy, a.Waiting)
	}
	return a, err
}

// Finish binds a result to the assignment capability under a row lock.
// Retry of an already committed result acknowledges it without another event.
func (s *Store) Finish(ctx context.Context, a Assignment, r Result) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Group outcomes update sibling rows. Take locks in dispatch order.
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		var w Work
		var principal string
		var expires *time.Time
		err := tx.QueryRow(ctx, `SELECT body,coalesce(principal,''),expires FROM mw3_work WHERE id=$1 AND project=$2 FOR UPDATE`, a.ID, s.project).Scan(&w, &principal, &expires)
		if err != nil {
			return err
		}
		if a.principal == "" {
			return ErrStale
		}
		if principal != a.principal || w.Epoch != a.Epoch || expires == nil {
			var same bool
			err := tx.QueryRow(ctx, `SELECT result=$4::jsonb FROM mw3_events WHERE work_id=$1 AND epoch=$2 AND principal=$3 AND result IS NOT NULL`, a.ID, a.Epoch, a.principal, r).Scan(&same)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrStale
			}
			if err != nil {
				return err
			}
			if !same {
				return ErrConflict
			}
			return nil
		}
		if err = tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&w.Updated); err != nil {
			return err
		}
		if !w.Updated.Before(*expires) {
			return ErrStale
		}
		actor := w.Owner
		step := steps[w.Stage]
		from := w.Stage
		discarded, leasedGroup := w.Candidate, w.Group
		if w.Owner != a.Owner || w.Stage != a.Stage || w.Head != a.Head || w.Base != a.Base || w.Candidate != a.Candidate {
			return ErrStale
		}
		w.Owner, w.Reason, w.Account, w.Machine = "", r.Detail, "", ""
		w.Harness, w.Model = "", ""
		// A failure can come from the untested change underneath this one.
		// Keep the exact failed result for replay, but wait for a tested base
		// before assigning blame to this submission.
		action := r.Outcome
		checking := from == "merged" && s.PostMerge && w.CheckedRevision != w.Candidate
		if checking && (action == "passed" || w.Candidate == "" || r.Candidate != w.Candidate) {
			return errors.New("missing post-merge check for this revision")
		}
		if action == "failed" && from == "verifying" && w.Group == "" && w.QueueBase != "" && w.Candidate != "" {
			var testing bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM mw3_work WHERE project=$1 AND id=$2 AND body->>'stage'='verifying' AND body->>'candidate'=$3)`, s.project, w.QueueAfter, w.QueueBase).Scan(&testing); err != nil {
				return err
			}
			if testing {
				action = "deferred"
				w.Candidate = ""
				w.Reason = fmt.Sprintf("Waiting for a tested base. #%d was still in testing when this check failed.\n%s", w.QueueAfter, r.Detail)
			}
		}
		if action != "waiting" && action != "isolate" && action != "deferred" && action != "conflict" {
			w.record(action)
		}
		switch action {
		case "waiting":
			if a.Account == "" || a.reservedStage == "" || (w.Stage != "building" && w.Stage != "review") {
				return ErrConflict
			}
			if a.newBuilder {
				w.Builders = slices.DeleteFunc(w.Builders, func(alias string) bool { return alias == a.Account })
			}
			w.Stage, w.Waiting = a.reservedStage, "Waiting for account or workspace before launch"
			w.Failures, w.Retries, w.Recoveries, w.Conflicts = a.previousFailures, a.previousRetries, a.previousRecoveries, a.previousConflicts
			w.Reason = a.Reason
			// A reviewer can lose eligibility between reservation and launch.
			// Keep the unchanged candidate for one handoff. A second release
			// must free the lane so a broken launcher cannot block the queue.
			w.HoldReviewLane = s.lanes > 1 && w.Stage == "review" && w.Candidate != "" && !a.previouslyWaiting && !w.Parked()
			r.Detail = "Reservation released before launch"
		case "checked":
			if !checking || actor != "Test Runner" {
				return errors.New("unexpected post-merge check")
			}
			w.CheckedRevision, w.Reason = w.Candidate, ""
			if w.Group != "" {
				members, e := s.groupAt(ctx, tx, w, "merged")
				if e != nil {
					return e
				}
				if err = s.moveGroup(ctx, tx, w, members, func(m *Work) { m.CheckedRevision = w.Candidate }, actor, action, r.Detail, &r); err != nil {
					return err
				}
			}
		case "passed":
			if err = w.CheckEvidence(r.Evidence); err != nil {
				return err
			}
			if w.Stage == "building" {
				if r.Head == "" || r.Base == "" {
					return errors.New("missing submission")
				}
				w.RetestFirst = false
				w.Head, w.Base, w.Candidate = r.Head, r.Base, ""
				w.Isolated, w.NeedsTestedBase = false, false
				w.NoBatchCredit = false
			}
			if w.Stage == "verifying" {
				if r.Candidate == "" || r.Base == "" {
					return errors.New("missing candidate")
				}
				w.NeedsTestedBase, w.RetestFirst = false, false
				w.Candidate, w.Base = r.Candidate, r.Base
			}
			if from == "approved" && s.lanes > 1 {
				if err = s.recordPublication(ctx, tx, &w); err != nil {
					return err
				}
			}
			if from == "released" {
				w.FailedRelease = ""
			}
			w.Stage = step.next
			w.Reason = ""
		case "deferred":
			if w.Stage != "verifying" || w.Group != "" || w.Candidate != "" || w.QueueBase == "" {
				return errors.New("unexpected speculative conflict")
			}
			// A merge conflict waits for one specific revision. A failed
			// check must avoid *any* untested replacement base on retry.
			if r.Outcome == "failed" {
				w.NeedsTestedBase, w.Isolated = true, true
				w.QueueBase, w.QueueAfter = "", 0
			}
			w.Stage, w.Lane = "queued", 0
		case "retry", "slot":
			if r.Outcome == "slot" && w.Stage != "verifying" {
				return errors.New("unexpected slot refusal")
			}
			switch w.Stage {
			case "building":
				w.Stage = "rework"
			case "verifying":
				// Members that already passed on this shared candidate start over.
				if _, err = s.dissolve(ctx, tx, w, false, "A shared run needs a retry. Requeued for a fresh candidate.", "review", "validation", "approved"); err != nil {
					return err
				}
				w.Stage, w.Group = "queued", ""
				w.Candidate, w.QueueBase, w.QueueAfter, w.Lane = "", "", 0, 0
			}
		case "failed":
			switch w.Stage {
			case "building", "verifying", "review", "validation":
				w.Stage = "rework"
				w.Candidate = ""
				// A rebuilt candidate verifies fresh: keep no binding to the
				// failed predecessor, or queue ordering would exclude the row
				// while that predecessor is in flight.
				w.QueueBase, w.QueueAfter, w.Lane, w.StalePredecessor = "", 0, 0, ""
				// A shared candidate cannot show which member broke it.
				if n, err := s.dissolve(ctx, tx, w, true, "Another member failed a check on the shared candidate. Requeued for an individual run."); err != nil {
					return err
				} else if n > 0 {
					w.Stage, w.Isolated = "queued", true
					w.Failures--
					w.Reason = "The shared candidate failed a check. Requeued for an individual run.\n" + r.Detail
				}
				w.Group = ""
			case "merged":
				// The environment was never touched. Fence later releases until
				// recordPublication folds the outstanding merges into a tested repair.
				if !checking || actor != "Test Runner" || s.lanes < 2 || !s.RepairLive {
					return errors.New("invalid post-merge failure")
				}
				if err = s.endBatchAttempt(ctx, tx, w.Group); err != nil {
					return err
				}
				w.NoBatchCredit = true
				w.FailedRelease = w.Candidate
				w.Repairs++
				w.Group = ""
				w.Stage = "rework"
				w.Reason = "Post-merge checks failed before deployment for " + w.Candidate + ". Repair on current main.\n" + r.Detail
			case "released":
				// A failed live check never earns a delivery, for the item or
				// its shared attempt, even when a later check passes.
				w.NoBatchCredit = true
				if err = s.endBatchAttempt(ctx, tx, w.Group); err != nil {
					return err
				}
				// Repair on current main with the same criteria, proofs and dependencies.
				if s.RepairLive {
					// The restored deployment no longer runs this revision.
					if r.RolledBack || s.lanes > 1 {
						if err = s.rollBackShared(ctx, tx, w); err != nil {
							return err
						}
					}
					if w.RehearsalBase != "" {
						w.RehearsalBase = w.Candidate
					}
					if s.lanes > 1 {
						w.FailedRelease = w.Candidate
					}
					w.Repairs++
					w.Stage = "rework"
					w.Group = ""
					w.Reason = "Live check failed for " + w.Candidate + ". Repair on current main.\n" + r.Detail
				}
			default:
				return errors.New("invalid failure transition")
			}
		case "base-moved":
			switch w.Stage {
			case "verifying", "review", "validation":
				// Trusted main moved past the tested base before review or
				// validation ran. Requeue for verification on the new base in
				// this same transaction, preserving work and attention state.
				// Base movement is never counted as a defect.
				w.Reason = "Main moved past the tested base. Requeued for verification on the new base.\n" + r.Detail
			case "approved":
			default:
				return errors.New("unexpected base change")
			}
			// An outside push can invalidate an in-flight predecessor while
			// its test is still running. Do not build more work on that commit.
			w.StalePredecessor = w.QueueBase
			w.Stage, w.Candidate = "queued", ""
			w.QueueAfter, w.QueueBase, w.Lane = 0, "", 0
			if _, err = s.dissolve(ctx, tx, w, false, "Main moved before the shared candidate merged. Requeued for a fresh candidate."); err != nil {
				return err
			}
			w.Group = ""
		case "attention":
			// Interactive QA could not decide. Hold the item for a person.
			if w.Stage != "validation" || strings.TrimSpace(r.Attention) == "" {
				return errors.New("unexpected attention")
			}
			w.Attention = r.Attention
			// A shared candidate cannot merge while one member is held. Requeue
			// the others, and run this item alone once a person resolves it.
			if w.Group != "" {
				if _, err = s.dissolve(ctx, tx, w, false, "Another member of the shared candidate needs human attention. Requeued for a fresh candidate."); err != nil {
					return err
				}
				w.Stage, w.Candidate, w.Group, w.Isolated = "queued", "", "", true
			}
		case "isolate":
			if w.Group == "" || w.Stage != "verifying" {
				return errors.New("unexpected isolation")
			}
			// A failed shared candidate is one split for its group, counted by
			// the first member to finish. A conflict exclusion ends the attempt
			// uncounted once no member is left.
			if err = s.isolateAttempt(ctx, tx, w, r.Split); err != nil {
				return err
			}
			w.Stage, w.Candidate, w.Group, w.Isolated = "queued", "", "", true
		case "conflict":
			// Trusted typed evidence from gitops at candidate creation, before
			// the Test Runner ran. Never a parsed test verdict. Return the
			// submission for Builder conflict resolution with its genuine
			// failure count intact; repeated unresolved conflicts park through
			// Conflicts instead of retrying forever.
			if w.Stage != "verifying" {
				return errors.New("unexpected conflict")
			}
			w.Conflicts++
			w.RetryAt = nil
			if _, err = s.dissolve(ctx, tx, w, false, "Main conflicts with the shared candidate. Requeued for a fresh candidate."); err != nil {
				return err
			}
			w.Stage, w.Candidate, w.Group = "rework", "", ""
			w.Reason = "Main conflicts with the submission. Requeued for Builder conflict resolution on the new base.\n" + r.Detail
			w.QueueBase, w.QueueAfter, w.Lane, w.StalePredecessor = "", 0, 0, ""
		default:
			return errors.New("unknown outcome")
		}
		if _, err = tx.Exec(ctx, "UPDATE mw3_work SET principal=NULL,expires=NULL WHERE id=$1", w.ID); err != nil {
			return err
		}
		if err = s.save(ctx, tx, w, actor, action, r.Detail, a.principal, &r); err != nil {
			return err
		}
		// A predecessor that did not land invalidates every descendant bound
		// to its expected candidate: requeued once on the new base, leases
		// and reservations released, never charged as a defect. The rebuilt
		// candidates are rechecked from verification. It runs after this
		// outcome is recorded so the event log keeps the causal order.
		lostCandidate := r.Outcome == "slot" || (r.Outcome == "retry" && (from == "verifying" || w.Retries >= 3))
		// Deployment and live checks run after publication. A failure
		// there does not change the commit already on main.
		preMerge := from == "verifying" || from == "review" || from == "validation" || from == "approved"
		if preMerge && (r.Outcome == "failed" || r.Outcome == "conflict" || lostCandidate || r.Outcome == "base-moved" || r.Outcome == "isolate" || r.Outcome == "attention" || (r.Outcome == "waiting" && !w.HoldReviewLane)) {
			if err = s.invalidateDescendants(ctx, tx, w, discarded, fmt.Sprintf("Expected predecessor work %d did not land. Requeued for verification on the new base; not a defect.", w.ID)); err != nil {
				return err
			}
		}
		// A repaired release lets the items it rolled back recheck live.
		if r.Outcome == "passed" && from == "released" {
			if err = s.recheck(ctx, tx, w); err != nil {
				return err
			}
			// Only a passed live check is a delivery. See batchLive.
			if err = s.batchLive(ctx, tx, w); err != nil {
				return err
			}
		}
		// Publish and deploy once for the whole group.
		if r.Outcome == "passed" && w.Group != "" && (from == "approved" || from == "merged") {
			return s.advanceGroup(ctx, tx, w, from, actor, r)
		}
		// An unfinished deployment releases the members it leased.
		if from == "merged" && leasedGroup != "" {
			_, err = tx.Exec(ctx, `UPDATE mw3_work SET expires=NULL WHERE project=$1 AND body->>'group'=$2 AND id<>$3 AND principal IS NULL AND body->>'stage'='merged'`, s.project, leasedGroup, w.ID)
			return err
		}
		return nil
	})
}

func (s *Store) State(ctx context.Context) (State, error) {
	state, _, err := s.snapshot(ctx, false, false, "")
	return state, err
}

// Dashboard omits raw runner logs. The CLI still exposes the full audit trail.
func (s *Store) Dashboard(ctx context.Context, compact bool, known string, public ...string) (State, string, error) {
	return s.snapshot(ctx, true, compact, known, public...)
}

func (s *Store) snapshot(ctx context.Context, shared, compact bool, known string, public ...string) (State, string, error) {
	var tag string
	state := State{Work: []Work{}, Events: []Event{}, Queue: []QueueReason{}}
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if shared {
			var stamp string
			if err := tx.QueryRow(ctx, "SELECT coalesce((SELECT stamp FROM mw3_changes WHERE project=$1),'initial')", s.project).Scan(&stamp); err != nil {
				return err
			}
			tag = fmt.Sprintf(`"summary-12-%t-%t-%s-%s-%s-%x"`, compact, s.ShareQA, s.project, s.policy, stamp, sha256.Sum256([]byte(strings.Join(public, "\x00"))))
			if known == tag {
				return nil
			}
		}
		if err := tx.QueryRow(ctx, pausedSQL, s.project).Scan(&state.Paused); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT CASE
 WHEN $3 AND body->>'stage'='live' THEN jsonb_build_object('id',id,'goal',body->>'goal','stage','live','title',body->>'title','feature',body->'feature','updated_at',body->'updated_at')
 WHEN $2 THEN body-'reason'-'builders'-'account'-'source_checks'-'hold_seen'-'hold_at'-'hold_repair'-'hold_issue'-'hold_failures'-'hold_retry_at'-'hold_note'-'lead_plan'-'lead_seen'-'lead_interventions'-'lead_escalated' ELSE body END, expires FROM mw3_work WHERE project=$1 ORDER BY (body->>'priority')::int,id`, s.project, shared, compact)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var w Work
			if err := rows.Scan(&w, &w.Expires); err != nil {
				return err
			}
			state.Work = append(state.Work, w)
		}
		if err = rows.Err(); err != nil {
			return err
		}
		if state.Queue, err = s.queueReasons(ctx, tx, state); err != nil {
			return err
		}
		required := make(map[int64][]string)
		for _, w := range state.Work {
			if len(w.Proofs) > 0 {
				required[w.ID] = w.Proofs
			}
		}
		// Failure output is read only to derive a fixed diagnosis. A passing Test Runner run is
		// reduced to its shard markers and Node summary lines in the database. Shared views drop both below.
		events := `SELECT e.id,work_id,at,actor,action,stage,CASE WHEN $2 AND action NOT IN ('failed','retry') THEN '' ELSE detail END,
 CASE WHEN e.actor='Validator' AND e.action='passed' AND e.stage IN ('approved','live') THEN e.result->'evidence' END,
 coalesce(e.result->>'Candidate',''),coalesce(e.result->>'environment',''),coalesce(e.result->>'observed_revision',''),coalesce(e.result->'qa','{}'::jsonb),e.result->'qa_interactive',e.agent,
 CASE WHEN e.actor IN ('Test Runner','Verifier') AND e.action='passed' THEN array_to_string(ARRAY(SELECT t.m[1] FROM regexp_matches(e.detail,'` + testTotalsPattern + `','g') AS t(m)),E'\n') ELSE '' END
 FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id WHERE w.project=$1 ORDER BY e.id`
		if compact {
			// The overview needs only the latest activity and the last verdict on each open item.
			events = `WITH recent AS (
 SELECT e.id FROM mw3_events e JOIN mw3_work w ON e.work_id=w.id
 WHERE w.project=$1 AND e.action NOT LIKE 'doctor %' ORDER BY e.id DESC LIMIT 8
 ), wanted AS (
 SELECT id FROM recent UNION
 SELECT (SELECT id FROM mw3_events WHERE work_id=w.id AND action NOT LIKE 'doctor %' ORDER BY epoch DESC,id DESC LIMIT 1)
 FROM mw3_work w WHERE project=$1 AND body->>'stage'<>'live')
 SELECT e.id,work_id,at,actor,action,stage,CASE WHEN $2 AND action NOT IN ('failed','retry') THEN '' ELSE detail END, NULL::jsonb, ''::text, ''::text, ''::text,'{}'::jsonb,NULL::jsonb,e.agent,''::text
 FROM wanted JOIN mw3_events e USING(id) ORDER BY e.id`
		}
		rows, err = tx.Query(ctx, events, s.project, shared)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e Event
			var totals string
			if err := rows.Scan(&e.ID, &e.WorkID, &e.At, &e.Actor, &e.Action, &e.Stage, &e.Detail, &e.Evidence, &e.Revision, &e.Environment, &e.Observed, &e.QARecord, &e.Interactive, &e.Agent, &totals); err != nil {
				return err
			}
			e.Agent = e.Agent.clean()
			// Only a validated Node test total leaves the summary lines.
			if totals != "" {
				e.Tests = diagnose.PassedTests(totals)
			}
			// Fixed wording and a validated count reach the dashboard. The CLI
			// audit trail keeps its raw output; the additive tests and private_qa
			// fields only appear on shared dashboard views.
			if shared {
				e.Summary = diagnose.Sentence(e.Actor, e.Action, e.Stage, e.Detail)
				e.Detail = ""
			}
			if shared && !s.ShareQA {
				e.PrivateQA = len(e.QARecord.Files) > 0 || e.QARecord.Verdict != "" || e.QARecord.Reason != "" || e.Interactive != nil
				e.QARecord = QARecord{}
				e.Interactive = nil
			}
			// Expose only required checks, never arbitrary producer fields. Empty
			// values mean the result passed but its observation is private.
			if receipt := e.Evidence; receipt != nil {
				passed := map[string]string{}
				for _, name := range required[e.WorkID] {
					if value := receipt.Passed[name]; strings.TrimSpace(value) != "" {
						passed[name] = ""
						if slices.Contains(public, fmt.Sprintf("%d:%s:%s", e.ID, receipt.Revision, url.QueryEscape(name))) {
							passed[name] = value
						}
					}
				}
				if len(passed) == 0 {
					e.Evidence = nil
				} else {
					receipt.Passed = passed
				}
			}
			state.Events = append(state.Events, e)
		}
		return rows.Err()
	})
	return state, tag, err
}

// QAPath only resolves files attached to a completed attempt in this project.
func (s *Store) QAPath(ctx context.Context, id int64, name string) (string, error) {
	var dir string
	err := s.db.QueryRow(ctx, `SELECT e.result->>'qa_path' FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.id=$2 AND ((e.result->'qa'->'qa_files') ? $3 OR (e.result->'qa_interactive'->'qa_files') ? $3)`, s.project, id, name).Scan(&dir)
	return dir, err
}
