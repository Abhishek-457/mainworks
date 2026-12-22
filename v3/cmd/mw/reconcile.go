package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"github.com/jackc/pgx/v5"
)

// Compare the authoritative V2 restore and the actual V3 work list.
// Each side emits the same ordered, normalized rows. Only counts leave the host console.
const restored = `SELECT jsonb_build_array(document->>'id',document->>'key',document->>'title',
 document->>'stage',document->'revision',document->'candidate'->>'sha',
 coalesce(document->'dependencies','[]'),document->'criteria',
 jsonb_strip_nulls(document->'policy'),document->>'blocker',
 document->'lease' IS NOT NULL AND document->'lease'<>'null',
 coalesce(document->'hold'='true',false) OR coalesce(document->>'holdReason',document->>'heldAt',document->>'holdUntil') IS NOT NULL,
 coalesce((SELECT jsonb_agg(jsonb_build_object('proof', pin->'proof', 'revision', pin->'revision',
   'hash', pin->'hash', 'environment', pin->'environment') ORDER BY ord)
   FROM jsonb_array_elements(nullif(document->'scenarioRequirements','null')) WITH ORDINALITY AS pins(pin,ord)), '[]'))
 FROM work_items ORDER BY document->>'id'`

const adopted = `SELECT jsonb_build_array(v->>'id',v->>'key',body->>'title',
 v->>'stage',v->'revision',v->>'head',v->'dependencies',v->'criteria',
 jsonb_strip_nulls(v->'policy'),v->>'blocker',v->'assigned',v->'hold'<>'null',
 CASE WHEN item->'invalid_scenario_pins'='true' THEN NULL
 ELSE coalesce(nullif(item->'scenario_pins','null'),'[]') END)
 FROM (SELECT body,body->'legacy' v FROM mw3_work WHERE project='archive:'||$1
 AND expires IS NULL AND principal IS NULL AND body->>'stage'=
 CASE WHEN body->'legacy'->>'stage'='done' THEN 'archived' ELSE 'held' END) AS items
 JOIN (SELECT jsonb_array_elements(inventory::jsonb->'work') AS item FROM mw_archive.snapshots WHERE digest=$1) pins
 ON item->>'id'=v->>'id' ORDER BY v->>'id'`

func fingerprint(ctx context.Context, tx pgx.Tx, q string, args ...any) (int, string, error) {
	rows, err := tx.Query(ctx, q, args...)
	if err != nil {
		return 0, "", err
	}
	defer rows.Close()
	h := sha256.New()
	n := 0
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			return 0, "", err
		}
		h.Write(raw)
		h.Write([]byte{'\n'})
		n++
	}
	return n, fmt.Sprintf("%x", h.Sum(nil)), rows.Err()
}

func reconcile(args []string) error {
	if len(args) != 1 || os.Getenv("MW_DATABASE_URL") == "" || os.Getenv("MW_RESTORE_URL") == "" {
		return errors.New("mw reconcile DIGEST requires MW_DATABASE_URL and MW_RESTORE_URL pointing to isolated archive and restoration databases")
	}
	ctx := context.Background()
	var count [2]int
	var hash [2]string
	var pins, missing, expected, total int
	for i, name := range []string{"MW_RESTORE_URL", "MW_DATABASE_URL"} {
		db, err := pgx.Connect(ctx, os.Getenv(name))
		if err != nil {
			return err
		}
		defer db.Close(ctx)
		err = pgx.BeginTxFunc(ctx, db, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
			var e error
			if i == 0 {
				count[i], hash[i], e = fingerprint(ctx, tx, restored)
				if e != nil {
					return e
				}
				return tx.QueryRow(ctx, `SELECT count(*),count(*) FILTER (WHERE s.id IS NULL)
 FROM work_items w CROSS JOIN LATERAL jsonb_array_elements(nullif(w.document->'scenarioRequirements','null')) pin
 LEFT JOIN scenarios s ON 'e2e:'||s.id=pin->>'proof'
 AND s.revision=(pin->>'revision')::int AND s.document->>'hash'=pin->>'hash'
 AND s.document->>'environment'=pin->>'environment'
 WHERE w.document->>'stage'<>'done'`).Scan(&pins, &missing)
			}
			// A join alone cannot distinguish an empty installation from a missing
			// adoption or rows hidden by the stage and assignment filters.
			e = tx.QueryRow(ctx, `SELECT (inventory->'rows'->>'work_items')::int,
 (SELECT count(*) FROM mw3_work WHERE project='archive:'||$1)
 FROM mw_archive.snapshots JOIN mw_archive.adoptions USING (digest)
 WHERE digest=$1 AND inventory->>'digest'=$1
 AND checksum='sha256:'||encode(sha256(convert_to(inventory::text,'UTF8')), 'hex')
 AND json_array_length(inventory->'work')=(inventory->'rows'->>'work_items')::int`, args[0]).Scan(&expected, &total)
			if e != nil {
				return fmt.Errorf("cannot verify adopted inventory: %w", e)
			}
			count[i], hash[i], e = fingerprint(ctx, tx, adopted, args[0])
			return e
		})
		if err != nil {
			return err
		}
	}
	if expected != count[0] || total != expected || count[0] != count[1] || hash[0] != hash[1] {
		return fmt.Errorf("work mismatch between restoration (%d) and adoption (%d)", count[0], count[1])
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"matched_items": count[0], "unfinished_scenario_pins": pins, "unmatched_pins": missing}); err != nil {
		return err
	}
	if missing != 0 {
		return errors.New("unresolved scenario revisions in restore")
	}
	return nil
}
