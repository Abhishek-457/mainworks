package migrate

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"os"

	"github.com/jackc/pgx/v5"
)

//go:embed archive.sql
var schema string

// Archive keeps V2 data behind a separate schema. Import and inspect verify
// the bytes read back from PostgreSQL, including compressed stream integrity.
func Archive(ctx context.Context, db *pgx.Conn, action, arg string) (map[string]any, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var id int64
	var stored []byte
	switch action {
	case "check-empty", "import-new":
		var occupied bool
		err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f','S'))`).Scan(&occupied)
		if err != nil {
			return nil, err
		}
		if occupied {
			return nil, errors.New("destination must be a new, empty archive database")
		}
		if action == "check-empty" {
			return nil, nil
		}
		fallthrough
	case "import":
		id, err = load(ctx, tx, arg)
	case "inspect":
		err = tx.QueryRow(ctx, "SELECT id, inventory::text FROM mw_archive.snapshots WHERE digest=$1 FOR SHARE", arg).Scan(&id, &stored)
	case "rollback":
		err = tx.QueryRow(ctx, "DELETE FROM mw_archive.snapshots WHERE digest=$1 RETURNING id", arg).Scan(&id)
		if err != nil {
			return nil, err
		}
		return map[string]any{"removed": arg}, tx.Commit(ctx)
	default:
		return nil, errors.New("unknown archive operation")
	}
	if err != nil {
		return nil, err
	}

	rows, err := tx.Query(ctx, "SELECT data FROM mw_archive.chunks WHERE snapshot=$1 ORDER BY part", id)
	if err != nil {
		return nil, err
	}
	raw, _, err := projectForInventory(&chunks{rows: rows}, stored)
	rows.Close()
	if err != nil {
		return nil, err
	}
	var v inventory
	if err = json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	report, err := v.report()
	if err != nil {
		return nil, err
	}
	if action == "inspect" {
		if arg != v.Digest || !bytes.Equal(stored, raw) {
			return nil, errors.New("stored inventory differs from verified backup")
		}
	} else {
		_, err = tx.Exec(ctx, "UPDATE mw_archive.snapshots SET digest=$1, inventory=$2 WHERE id=$3", v.Digest, string(raw), id)
		if err != nil {
			return nil, err
		}
	}

	var work, checks int
	err = tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM mw_archive.work WHERE digest=$1),
                              (SELECT count(*) FROM mw_archive.checks WHERE digest=$1)`, v.Digest).Scan(&work, &checks)
	if err != nil {
		return nil, err
	}
	if work != len(v.Work) || checks != len(v.Checks) {
		return nil, errors.New("archive projection counts differ")
	}
	delete(report, "omitted_tables")
	report["mode"] = "archive"
	report["archived_rows"] = v.Rows
	report["inventory_sha256"] = inventoryHash(raw)
	return report, tx.Commit(ctx)
}

// Store the original file verbatim in bounded chunks, even above PostgreSQL's
// single field size limit. The digest stays private to this transaction until verified.
func load(ctx context.Context, tx pgx.Tx, path string) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if _, err = tx.Exec(ctx, schema); err != nil {
		return 0, err
	}
	var id int64
	if err = tx.QueryRow(ctx, "INSERT INTO mw_archive.snapshots DEFAULT VALUES RETURNING id").Scan(&id); err != nil {
		return 0, err
	}
	part := 0
	buf := make([]byte, 1024*1024)
	_, err = tx.CopyFrom(ctx, pgx.Identifier{"mw_archive", "chunks"}, []string{"snapshot", "part", "data"}, pgx.CopyFromFunc(func() ([]any, error) {
		n, err := io.ReadFull(f, buf)
		if err == io.EOF {
			return nil, nil
		}
		if err != nil && err != io.ErrUnexpectedEOF {
			return nil, err
		}
		part++
		return []any{id, part, buf[:n]}, nil
	}))
	return id, err
}

type chunks struct {
	rows pgx.Rows
	data bytes.Reader
}

func (c *chunks) Read(p []byte) (int, error) {
	for c.data.Len() == 0 {
		if !c.rows.Next() {
			if err := c.rows.Err(); err != nil {
				return 0, err
			}
			return 0, io.EOF
		}
		var chunk []byte
		if err := c.rows.Scan(&chunk); err != nil {
			return 0, err
		}
		c.data.Reset(chunk)
	}
	return c.data.Read(p)
}

// Export verifies the streamed source digest and removes incomplete output.
func Export(ctx context.Context, db *pgx.Conn, digest, path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			f.Close()
			os.Remove(path)
		}
	}()
	rows, err := db.Query(ctx, `SELECT c.data FROM mw_archive.chunks c JOIN mw_archive.snapshots s ON s.id=c.snapshot WHERE s.digest=$1 ORDER BY c.part`, digest)
	if err != nil {
		return err
	}
	defer rows.Close()
	raw, err := project(io.TeeReader(&chunks{rows: rows}, f))
	if err != nil {
		return err
	}
	var inv inventory
	if err = json.Unmarshal(raw, &inv); err != nil {
		return err
	}
	if inv.Digest != digest {
		return errors.New("exported backup digest mismatch")
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	ok = true
	return nil
}
