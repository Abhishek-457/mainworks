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
	"time"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/ledger"
)

func TestAdopt(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	must(err)
	defer db.Close(ctx)
	file := filepath.Join(t.TempDir(), "ledger.gz")
	must(os.WriteFile(file, zipped(t), 0600))
	report, err := Archive(ctx, db, "import", file)
	must(err)
	digest := report["digest"].(string)
	pin := report["inventory_sha256"].(string)
	defer Archive(ctx, db, "rollback", digest)
	store, err := ledger.Open(ctx, url, "archive:"+digest)
	must(err)
	defer store.Close()
	if _, err = Adopt(ctx, db, "import", digest, "", "wrong"); err == nil {
		t.Fatal("accepted false inventory pin")
	}
	for _, proof := range []string{pin, ""} {
		_, err = Adopt(ctx, db, "import", digest, "", proof)
		must(err)
		defer Adopt(ctx, db, "rollback", digest, "", "")
		status, err := Adopt(ctx, db, "status", digest, "", "")
		must(err)
		replay, err := Adopt(ctx, db, "import", digest, "", proof)
		must(err)
		if !bytes.Equal(status, replay) || !bytes.Contains(status, []byte(`"legacy_events":1`)) {
			t.Fatal(string(status))
		}
		state, err := store.State(ctx)
		must(err)
		if len(state.Work) != 1 || len(state.Events) != 1 || state.Events[0].Action != "adopted" {
			t.Fatal("duplicate or missing rows")
		}
		w := state.Work[0]
		if w.Stage != "held" || w.Owner != "" || w.Epoch != 0 || w.Head != "" || w.Candidate != "" || w.Criteria != "Can download" || w.Goal != "Billing" {
			t.Fatal("source authority or lost criteria")
		}
		id, err := store.Next(ctx)
		must(err)
		if id != 0 {
			t.Fatal("adopted work is runnable")
		}
		if _, err = store.Claim(ctx, w.ID, time.Minute); !errors.Is(err, ledger.ErrBusy) {
			t.Fatal("adopted work claimable")
		}
		lookup, err := Adopt(ctx, db, "show", digest, "GY-1", "")
		must(err)
		if !json.Valid(lookup) || bytes.Contains(lookup, []byte("SECRET")) {
			t.Fatal("unsafe projection")
		}
		for _, expect := range []string{"unit:download", "waiting", "GY-2", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "pending", digest} {
			if !bytes.Contains(lookup, []byte(expect)) {
				t.Fatal("lost source field", expect)
			}
		}
		if _, err = Archive(ctx, db, "rollback", digest); err == nil {
			t.Fatal("removed linked history")
		}
		_, err = Adopt(ctx, db, "rollback", digest, "", "")
		must(err)
		state, err = store.State(ctx)
		must(err)
		if len(state.Work)+len(state.Events) != 0 {
			t.Fatal("incomplete rollback")
		}
		_, err = Archive(ctx, db, "inspect", digest)
		must(err)
	}

	// Original inventories omitted the goal even when the backup contained it.
	_, err = db.Exec(ctx, `UPDATE mw_archive.snapshots SET inventory=replace(replace(replace(inventory::text,
  '"projection":3,',''),'"goal":"Billing",',''),'"scenario_pins":[],','')::json WHERE digest=$1`, digest)
	must(err)
	original, err := Archive(ctx, db, "inspect", digest)
	must(err)
	for _, proof := range []string{"", original["inventory_sha256"].(string)} {
		_, err = Adopt(ctx, db, "import", digest, "", proof)
		must(err)
		state, err := store.State(ctx)
		must(err)
		if len(state.Work) != 1 || state.Work[0].Goal != "Billing" || state.Work[0].Stage != "held" {
			t.Fatal("original archive lost its goal or hold")
		}
		_, err = Adopt(ctx, db, "rollback", digest, "", "")
		must(err)
	}

	// The V2 digest for the same fixture with the lease cleared and stage done.
	done := strings.NewReplacer(`"stage":"build"`, `"stage":"done"`,
		`"lease":{"epoch":2,"token":"SECRET"}`, `"lease":null`,
		digest, "sha256:178f49d7d664710b8d14f5bb2c56588d5c1e3bff853f982010560d88b1a4fe93").Replace(backup)
	must(os.WriteFile(file, []byte(done), 0600))
	closed, err := Archive(ctx, db, "import", file)
	must(err)
	closedDigest := closed["digest"].(string)
	defer Archive(ctx, db, "rollback", closedDigest)
	result, err := Adopt(ctx, db, "import", closedDigest, "", "")
	must(err)
	defer Adopt(ctx, db, "rollback", closedDigest, "", "")
	if !bytes.Contains(result, []byte(`"archived":1`)) {
		t.Fatal("completed task counted as live or pending")
	}
	closedStore, err := ledger.Open(ctx, url, "archive:"+closedDigest)
	must(err)
	defer closedStore.Close()
	state, err := closedStore.State(ctx)
	must(err)
	if len(state.Work) != 1 || state.Work[0].Stage != "archived" || state.Work[0].Goal != "Billing" {
		t.Fatal("completed work lost its stage or goal")
	}
}
