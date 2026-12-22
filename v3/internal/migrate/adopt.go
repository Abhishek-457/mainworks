package migrate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

func inventoryHash(raw []byte) string { return fmt.Sprintf("sha256:%x", sha256.Sum256(raw)) }

// Adopt copies only verified projections into an isolated, non-runnable
// namespace. The original archive is pinned until the copy is rolled back.
func Adopt(ctx context.Context, db *pgx.Conn, action, digest, key, pin string) (json.RawMessage, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	projectID := "archive:" + digest
	var snapshot int64
	var raw []byte
	// Serialize adoption and rollback per snapshot, including the first import.
	err = tx.QueryRow(ctx, "SELECT id, inventory::text FROM mw_archive.snapshots WHERE digest=$1 FOR UPDATE", digest).Scan(&snapshot, &raw)
	if err != nil {
		return nil, err
	}
	if action == "import" {
		_, err = tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS mw_archive.adoptions(
    digest text PRIMARY KEY REFERENCES mw_archive.snapshots(digest),
    checksum text NOT NULL, adopted_at timestamptz NOT NULL DEFAULT now())`)
		if err != nil {
			return nil, err
		}
	}
	var stored string
	err = tx.QueryRow(ctx, "SELECT checksum FROM mw_archive.adoptions WHERE digest=$1", digest).Scan(&stored)
	first := errors.Is(err, pgx.ErrNoRows) && action == "import"
	if err != nil && !first {
		return nil, err
	}
	hash := inventoryHash(raw)
	if (!first && stored != hash) || (action == "import" && pin != "" && pin != hash) {
		return nil, errors.New("archive inventory checksum mismatch")
	}
	if first {
		var goals []byte
		// An original pin verifies the inventory, but only the backup has its goals.
		if pin == "" || bytes.HasPrefix(raw, []byte(`{"digest":`)) {
			rows, err := tx.Query(ctx, "SELECT data FROM mw_archive.chunks WHERE snapshot=$1 ORDER BY part", snapshot)
			if err != nil {
				return nil, err
			}
			var verified []byte
			verified, goals, err = projectForInventory(&chunks{rows: rows}, raw)
			rows.Close()
			if err != nil {
				return nil, err
			}
			if !bytes.Equal(verified, raw) {
				return nil, errors.New("archive inventory differs from backup")
			}
		}
		if _, err = tx.Exec(ctx, "INSERT INTO mw_archive.adoptions(digest,checksum) VALUES($1,$2)", digest, hash); err != nil {
			return nil, err
		}
		if err = copyWork(ctx, tx, digest, projectID, goals); err != nil {
			return nil, err
		}
	}
	var v inventory
	if err = json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	if v.Digest != digest {
		return nil, errors.New("archive digest mismatch")
	}
	if _, err = v.report(); err != nil {
		return nil, err
	}
	var held, archived, total, events int
	err = tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE body->>'stage'='held'),
    count(*) FILTER (WHERE body->>'stage'='archived'),count(*),
    count(*) FILTER (WHERE body->'legacy'->>'digest'=$2 AND principal IS NULL AND expires IS NULL
      AND EXISTS(SELECT FROM mw3_events e WHERE e.work_id=w.id AND e.action='adopted'))
    FROM mw3_work w WHERE project=$1`, projectID, digest).Scan(&held, &archived, &total, &events)
	if err != nil {
		return nil, err
	}
	if held+archived != total || events != total || total != len(v.Work) {
		return nil, errors.New("adopted work changed or counts differ")
	}
	var result json.RawMessage
	switch action {
	case "import", "status":
		result, err = json.Marshal(map[string]any{"project": projectID, "digest": digest, "work_items": total, "held": held, "archived": archived, "legacy_events": v.Rows["events"], "legacy_checks": len(v.Checks), "adopted_events": events})
	case "show":
		err = tx.QueryRow(ctx, `SELECT json_build_object('work',body,'checks',
    COALESCE((SELECT json_agg(c) FROM mw_archive.checks c WHERE c.digest=$2 AND c.work_id=body->'legacy'->>'id'),'[]'),
    'adopted_at',a.adopted_at)
    FROM mw3_work w JOIN mw_archive.adoptions a ON a.digest=$2
    WHERE w.project=$1 AND body->'legacy'->>'key'=$3`, projectID, digest, key).Scan(&result)
	case "rollback":
		// Any subsequent event leaves a foreign key that blocks deletion.
		if _, err = tx.Exec(ctx, `DELETE FROM mw3_events e USING mw3_work w
   WHERE w.project=$1 AND w.id=e.work_id AND e.action='adopted'`, projectID); err != nil {
			return nil, err
		}
		if _, err = tx.Exec(ctx, "DELETE FROM mw3_work WHERE project=$1", projectID); err != nil {
			return nil, err
		}
		if _, err = tx.Exec(ctx, "DELETE FROM mw_archive.adoptions WHERE digest=$1", digest); err != nil {
			return nil, err
		}
		result, err = json.Marshal(map[string]any{"removed": total, "retained_archive": digest})
	default:
		return nil, errors.New("unknown adoption operation")
	}
	if err != nil {
		return nil, err
	}
	return result, tx.Commit(ctx)
}

// No source state, head or review is promoted into a live assignment field.
// Preserve the source identity and structured requirements under legacy.
func copyWork(ctx context.Context, tx pgx.Tx, digest, projectID string, goals []byte) error {
	_, err := tx.Exec(ctx, `INSERT INTO mw3_work(project,body)
 SELECT $1,jsonb_build_object('title',w.title,'goal',coalesce(to_jsonb(w)->>'goal',$3::jsonb->>w.id),'criteria',coalesce((
    SELECT string_agg(c->>'text', E'\n') FROM json_array_elements(w.criteria) c),''),
    'stage',CASE WHEN w.stage='done' THEN 'archived' ELSE 'held' END,
    'reason','Imported history only','legacy',to_jsonb(w),'updated_at',now())
 FROM mw_archive.work w WHERE w.digest=$2 ORDER BY w.key`, projectID, digest, goals)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `WITH copied AS (
   UPDATE mw3_work SET body=body||jsonb_build_object('id',id)
   WHERE project=$1 AND NOT (body ? 'id') RETURNING id,body
 ) INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch)
 SELECT id,now(),'Migration','adopted',body->>'stage',body->'legacy'->>'key',0 FROM copied`, projectID)
	return err
}
