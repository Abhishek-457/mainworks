package ledger

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// ResumeLegacy takes a verified brief from migration intake. Keep the held
// projection immutable so archive checks can still verify every source row.
func (s *Store) ResumeLegacy(ctx context.Context, digest string, keys []string, plan []byte, audit func(string) (Brief, string, error)) ([]int64, error) {
	ids := make([]int64, 0, len(keys))
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		for _, key := range keys {
			var id int64
			// Rollback takes an exclusive lock before it checks for new work.
			var archived int64
			var goal string
			var checks []string
			if err := tx.QueryRow(ctx, `SELECT id,coalesce(body->>'goal',''),body->'legacy'->'policy'->'checks' FROM mw3_work
            WHERE project='archive:'||$1 AND body->'legacy'->>'key'=$2
              AND body->>'stage'='held' AND principal IS NULL AND expires IS NULL FOR UPDATE`, digest, key).Scan(&archived, &goal, &checks); err != nil {
				return err
			}
			var handoff int64
			if err := tx.QueryRow(ctx, `SELECT h.id FROM (SELECT * FROM mw_archive.handoff ORDER BY id DESC LIMIT 1) h
            JOIN pg_database d ON d.datname=current_database() CROSS JOIN pg_control_system() c
            WHERE h.phase='active' AND h.digest=$1 AND h.repo=$2 AND h.policy=$3
              AND h.destination=c.system_identifier::text||'/'||d.oid::text`, digest, s.repo, s.policy).Scan(&handoff); err != nil {
				return errors.New("no active handoff for this snapshot, database and project policy")
			}
			var same bool
			err := tx.QueryRow(ctx, `SELECT work_id, plan=$2::jsonb FROM mw_archive.resumptions WHERE archived_id=$1`, archived, plan).Scan(&id, &same)
			if err == nil {
				if !same {
					return errors.New("already resumed under a different plan")
				}
				ids = append(ids, id)
				continue
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			brief, head, err := audit(key)
			if err != nil {
				return err
			}
			if len(checks) == 0 {
				return errors.New("missing source checks")
			}
			brief.previous, brief.resumedFrom, brief.sourceChecks = head, key, checks
			w, err := s.insert(ctx, tx, brief, goal, nil)
			if err != nil {
				return err
			}
			id = w.ID
			if _, err = tx.Exec(ctx, `INSERT INTO mw_archive.resumptions(handoff_id,archived_id,work_id,plan) VALUES($1,$2,$3,$4)`, handoff, archived, id, plan); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch)
           VALUES($1,clock_timestamp(),'Migration','resumed','ready',$2,0)`, id, key+" "+digest)
			if err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return ids, nil
}
