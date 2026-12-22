package ledger

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"path/filepath"
)

// Keep the original project key when the command set changes. A new
// policy cannot inherit in-flight verdicts, or hide the old work list.
func (s *Store) Bind(ctx context.Context, path string) error {
	repo, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	policy := s.project
	var project string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO mw3_projects(repo,project,policy) VALUES($1,$2,$2) ON CONFLICT(repo) DO NOTHING", repo, policy); err != nil {
			return err
		}
		var current string
		if err := tx.QueryRow(ctx, "SELECT project,policy FROM mw3_projects WHERE repo=$1 FOR UPDATE", repo).Scan(&project, &current); err != nil {
			return err
		}
		if current == policy {
			return nil
		}
		var active bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND body->>'stage'<>'live')", project).Scan(&active); err != nil {
			return err
		}
		if active {
			return errors.New("project has unfinished work under a different policy, restore its command configuration")
		}
		_, err := tx.Exec(ctx, "UPDATE mw3_projects SET policy=$2 WHERE repo=$1", repo, policy)
		return err
	})
	if err == nil {
		s.project, s.policy = project, policy
		s.repo = repo
	}
	return err
}

// PolicyHistory counts how many binding swaps from old to next were recorded
// for this store's project, so commands can verify an extension happened once.
func (s *Store) PolicyHistory(ctx context.Context, old, next string) (int, error) {
	var n int
	err := s.db.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE project=$1 AND old_policy=$2 AND new_policy=$3", s.project, old, next).Scan(&n)
	return n, err
}

// BoundPolicy returns the policy key bound to repo, or "" when the
// repository is not bound in this ledger.
func (s *Store) BoundPolicy(ctx context.Context, repo string) (string, error) {
	path, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return "", err
	}
	var policy string
	err = s.db.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", path).Scan(&policy)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return policy, err
}

// PausedIdle verifies, before a command replaces the bound project file, that
// the repository's bound project is paused with no active assignment.
// extendPolicy repeats both checks inside its own transaction. An unbound
// repository passes: there is nothing to protect.
func (s *Store) PausedIdle(ctx context.Context, repo string) error {
	path, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return nil
	}
	var project string
	if err := s.db.QueryRow(ctx, "SELECT project FROM mw3_projects WHERE repo=$1", path).Scan(&project); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	var paused bool
	if err := s.db.QueryRow(ctx, pausedSQL, project).Scan(&paused); err != nil {
		return err
	}
	if !paused {
		return errors.New("the project is not paused: run mw pause and wait until mw state shows nothing assigned")
	}
	var leased bool
	if err := s.db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND expires>clock_timestamp())", project).Scan(&leased); err != nil {
		return err
	}
	if leased {
		return errors.New("an assignment is active: wait until it finishes, then run mw pause and confirm with mw state that nothing is assigned")
	}
	return nil
}

func (s *Store) checkPolicy(ctx context.Context, tx pgx.Tx) error {
	if s.policy == "" {
		return nil
	}
	var valid bool
	if err := tx.QueryRow(ctx, "SELECT policy=$2 FROM mw3_projects WHERE project=$1 FOR SHARE", s.project, s.policy).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("policy changed, reload the project")
	}
	return nil
}

// BoundRepo returns the resolved repository used to select this ledger.
func (s *Store) BoundRepo() string { return s.repo }

// ExtendPolicy moves an unfinished project to a policy that the caller proved
// only appends Code Reviewer aliases, adds checks or enables Lead follow-up. It compares and swaps the binding and
// records history. Work items, Builders, counters and gates stay untouched.
// Bind still rejects every other policy change while work is unfinished.
func (s *Store) ExtendPolicy(ctx context.Context, path, old, next, note string) error {
	return s.extendPolicy(ctx, path, old, next, note, false, nil)
}

// ExtendLanes moves a project to a policy that only changes TestLanes.
// Lowering the count is refused inside the same transaction while any
// speculative test work still waits for or runs on the current capacity,
// so no finishing assignment can slip past the check.
func (s *Store) ExtendLanes(ctx context.Context, path, old, next, note string, had, lanes int) error {
	var guard func(context.Context, pgx.Tx, string) error
	if lanes < had {
		guard = func(ctx context.Context, tx pgx.Tx, project string) error {
			var pending int64
			if err := tx.QueryRow(ctx, pendingTestSQL, project).Scan(&pending); err != nil {
				return err
			}
			if pending > 0 {
				return fmt.Errorf("cannot lower test lanes from %d to %d while %d item(s) wait for or run speculative tests; finish the pending tests first (mw state)", had, lanes, pending)
			}
			return nil
		}
	}
	return s.extendPolicy(ctx, path, old, next, note, lanes == 1, guard)
}

// pendingTestSQL counts work that holds or waits for speculative pipeline
// capacity: everything queued plus every in-flight stage of the ordered
// merge queue (verifying, review, validation and approved).
const pendingTestSQL = `SELECT count(*) FROM mw3_work
 WHERE project=$1 AND body->>'stage' IN ('queued','verifying','review','validation','approved')`

// PendingTestWork reports the same count as the ExtendLanes reduction guard
// through the project bound to repo, resolved against mw3_projects so the
// answer stays correct after earlier policy moves.
func (s *Store) PendingTestWork(ctx context.Context, repo string) (int64, error) {
	repo, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return 0, err
	}
	var n int64
	err = s.db.QueryRow(ctx, `SELECT count(*) FROM mw3_work
 WHERE body->>'stage' IN ('queued','verifying','review','validation','approved')
 AND project=(SELECT project FROM mw3_projects WHERE repo=$1)`, repo).Scan(&n)
	return n, err
}

func (s *Store) extendPolicy(ctx context.Context, path, old, next, note string, serial bool, guard func(context.Context, pgx.Tx, string) error) error {
	if old == "" || next == "" || old == next {
		return errors.New("expected the bound policy and a different extended policy")
	}
	repo, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	var project string
	if err = s.db.QueryRow(ctx, "SELECT project FROM mw3_projects WHERE repo=$1", repo).Scan(&project); err != nil {
		return errors.New("repository is not bound in this ledger")
	}
	s.project, s.repo = project, repo
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// The same lock order as claims and pause.
		if err := s.lockDispatch(ctx, tx); err != nil {
			return err
		}
		var current string
		var paused, leased bool
		if err := tx.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1 AND project=$2 FOR UPDATE", repo, project).Scan(&current); err != nil {
			return err
		}
		if current != old {
			return errors.New("the bound policy differs from MW_PROJECT, nothing changed")
		}
		if err := tx.QueryRow(ctx, pausedSQL, project).Scan(&paused); err != nil {
			return err
		}
		if !paused {
			return errors.New("pause the project first (mw pause) and wait until mw state shows nothing assigned")
		}
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND expires>clock_timestamp())", project).Scan(&leased); err != nil {
			return err
		}
		if leased {
			return errors.New("wait until no assignment is active")
		}
		if guard != nil {
			if err := guard(ctx, tx, project); err != nil {
				return err
			}
		}
		if serial {
			var pending bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE project=$1 AND body->>'stage' NOT IN ('archived','live') AND (body->>'failed_release'<>'' OR (body->>'stage' IN ('merged','released') AND body ? 'publish_order')))`, project).Scan(&pending); err != nil {
				return err
			}
			if pending {
				return errors.New("finish pending deployments and repairs before switching to a single lane")
			}
		}
		tag, err := tx.Exec(ctx, "UPDATE mw3_projects SET policy=$3 WHERE repo=$1 AND project=$2 AND policy=$4", repo, project, next, old)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("the binding changed concurrently, nothing changed")
		}
		if _, err = tx.Exec(ctx, "INSERT INTO mw3_policy_history(project,repo,old_policy,new_policy,note) VALUES($1,$2,$3,$4,$5)", project, repo, old, next, note); err != nil {
			return err
		}
		return s.changed(ctx, tx)
	})
	if err == nil {
		s.policy = next
	}
	return err
}
