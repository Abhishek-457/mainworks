package ledger

import "context"

// Paused reports whether dispatch is paused for this project.
func (s *Store) Paused(ctx context.Context) (bool, error) {
	var paused bool
	err := s.db.QueryRow(ctx, pausedSQL, s.project).Scan(&paused)
	return paused, err
}

// OpenGoalWork counts unfinished work whose saved goal starts with prefix.
// Held work and work waiting for attention count as unfinished.
func (s *Store) OpenGoalWork(ctx context.Context, prefix string) (int, error) {
	var n int
	err := s.db.QueryRow(ctx, `SELECT count(*) FROM mw3_work WHERE project=$1
 AND starts_with(coalesce(body->>'goal',''),$2) AND body->>'stage' NOT IN ('live','archived')`, s.project, prefix).Scan(&n)
	return n, err
}
