package migrate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestArchive(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(t.TempDir(), "ledger")
	// Two chunks, one containing history that must never appear in the projection.
	input := bytes.Repeat([]byte(" "), 1024*1024+10)
	input = append(input, backup...)
	must(os.WriteFile(file, input, 0600))
	report, err := Archive(ctx, db, "import", file)
	must(err)
	if _, err := Archive(ctx, db, "import-new", file); err == nil || !strings.Contains(err.Error(), "empty archive") {
		t.Fatal("rehearsal accepted an occupied database", err)
	}
	digest := report["digest"].(string)
	exported := filepath.Join(t.TempDir(), "source.gz")
	must(Export(ctx, db, digest, exported))
	data, readErr := os.ReadFile(exported)
	must(readErr)
	if !bytes.Equal(data, input) {
		t.Fatal("archive export changed bytes")
	}
	if err = Export(ctx, db, digest, exported); !os.IsExist(err) {
		t.Fatal("overwrote export", err)
	}
	defer db.Exec(ctx, "DELETE FROM mw_archive.snapshots WHERE digest=$1", digest)
	if report["archived_rows"].(map[string]int)["events"] != 1 {
		t.Fatal(report)
	}
	check := func(digest string, want []byte) {
		t.Helper()
		var raw []byte
		var work, proof, hold, dep string
		must(db.QueryRow(ctx, `SELECT string_agg(data,''::bytea ORDER BY part)
   FROM mw_archive.chunks c JOIN mw_archive.snapshots s ON s.id=c.snapshot WHERE s.digest=$1`, digest).Scan(&raw))
		if !bytes.Equal(raw, want) {
			t.Fatal("archive bytes changed")
		}
		must(db.QueryRow(ctx, `SELECT row_to_json(w)::text,criteria->0->'proofs'->>0,hold->>'reason',dependencies->>0
    FROM mw_archive.work w WHERE digest=$1`, digest).Scan(&work, &proof, &hold, &dep))
		if strings.Contains(work, "SECRET") || proof != "unit:download" || hold != "waiting" || dep != "GY-2" {
			t.Fatal("invalid work projection")
		}
		_, err := Archive(ctx, db, "inspect", digest)
		must(err)
	}
	check(digest, input)
	if _, err = Archive(ctx, db, "import", file); err == nil {
		t.Fatal("accepted duplicate")
	}
	must(os.WriteFile(file, []byte(strings.Replace(backup, "SECRET", "corrupt", 1)), 0600))
	if _, err = Archive(ctx, db, "import", file); err == nil {
		t.Fatal("accepted corrupted archive")
	}
	var incomplete int
	must(db.QueryRow(ctx, "SELECT count(*) FROM mw_archive.snapshots WHERE digest IS NULL").Scan(&incomplete))
	if incomplete != 0 {
		t.Fatal("failed import left records")
	}
	check(digest, input)
	_, err = db.Exec(ctx, "UPDATE mw_archive.snapshots SET inventory='{}' WHERE digest=$1", digest)
	must(err)
	if _, err = Archive(ctx, db, "inspect", digest); err == nil {
		t.Fatal("did not detect projection drift")
	}
	_, err = Archive(ctx, db, "rollback", digest)
	must(err)
	if _, err = Archive(ctx, db, "inspect", digest); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("rollback did not remove snapshot", err)
	}
	gz := zipped(t)
	must(os.WriteFile(file, gz, 0600))
	rpt, err := Archive(ctx, db, "import", file)
	must(err)
	before, _ := json.Marshal(report)
	after, _ := json.Marshal(rpt)
	if !bytes.Equal(before, after) {
		t.Fatal("gzip counts differ")
	}
	check(digest, gz)
}
