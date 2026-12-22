package main

import (
	"crypto/rand"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestHandoffStandby(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable PostgreSQL with createdb")
	}
	ctx := t.Context()
	admin, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	name := "mw3_handoff_" + rand.Text()
	ident := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Exec(ctx, "DROP DATABASE "+ident); err != nil {
			t.Error(err)
		}
	}()
	cfg := admin.Config()
	cfg.Database = name
	db, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	checkDrain(t, db)
	_, err = db.Exec(ctx, `CREATE SCHEMA mw_archive;
 CREATE TABLE mw_archive.adoptions(digest text primary key);
 INSERT INTO mw_archive.adoptions VALUES ('snapshot');
 CREATE TABLE mw3_work(project text,body jsonb,principal text,expires timestamptz,id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
 INSERT INTO mw3_work VALUES ('archive:snapshot','{"stage":"held"}');`)
	if err != nil {
		t.Fatal(err)
	}
	change := func(phase string) {
		t.Helper()
		if err := transferEvent(ctx, db, "source", "snapshot", phase, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	const add = `INSERT INTO mw3_work VALUES ('new','{"stage":"ready"}')`
	change("staged")
	if _, err = db.Exec(ctx, add); err == nil {
		t.Fatal("standby accepted work")
	}
	change("active")
	change("rollback")
	if _, err = db.Exec(ctx, add); err == nil {
		t.Fatal("rolled back database accepted work")
	}
	change("staged")
	change("active")
	if _, err = db.Exec(ctx, add); err != nil {
		t.Fatal(err)
	}
	if transferEvent(ctx, db, "source", "snapshot", "rollback", "", "") == nil {
		t.Fatal("lost new work on rollback")
	}
}

func checkDrain(t *testing.T, db *pgx.Conn) {
	ctx := t.Context()
	_, err := db.Exec(ctx, `CREATE TEMP TABLE work_items(document jsonb);
 CREATE TEMP TABLE delivery_leases(expires_at timestamptz);
 CREATE TEMP TABLE jobs(locked_until timestamptz);
 CREATE TEMP TABLE worker_checks(ended_at timestamptz);
 INSERT INTO worker_checks VALUES(NULL)`)
	if err != nil {
		t.Fatal(err)
	}
	var identity string
	if err = db.QueryRow(ctx, `SELECT system_identifier::text||'/'||oid::text FROM pg_database,pg_control_system() WHERE datname=current_database()`).Scan(&identity); err != nil {
		t.Fatal(err)
	}
	if r, e := readDrain(ctx, db); e != nil || r != (drainReport{Checks: 1}) {
		t.Fatalf("pending check report %+v %v", r, e)
	}
	if drained(ctx, db, identity) == nil {
		t.Fatal("pending verification was discarded")
	}

	if _, err = db.Exec(ctx, "UPDATE worker_checks SET ended_at=now()"); err != nil {
		t.Fatal(err)
	}
	if err = drained(ctx, db, identity); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, `INSERT INTO work_items VALUES('{"stage":"build","lease":{}}')`); err != nil {
		t.Fatal(err)
	}
	if drained(ctx, db, identity) == nil {
		t.Fatal("ignored active assignment")
	}
}

// A changed delivery policy can rebind only the same active, paused and idle handoff.
func TestHandoffRevalidate(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable PostgreSQL with createdb")
	}
	ctx := t.Context()
	admin, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	name := "mw3_revalidate_" + rand.Text()
	ident := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Exec(ctx, "DROP DATABASE "+ident); err != nil {
			t.Error(err)
		}
	}()
	cfg := admin.Config()
	cfg.Database = name
	db, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	exec := func(sql string) {
		t.Helper()
		if _, err := db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	event := func(phase, policy string) {
		t.Helper()
		if err := transferEvent(ctx, db, "source", "snapshot", phase, "/repo", policy); err != nil {
			t.Fatal(err)
		}
	}
	reject := func(want, digest, repo, old, policy string) {
		t.Helper()
		err := revalidateHandoff(ctx, db, digest, repo, old, policy)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("expected %q, got %v", want, err)
		}
	}
	exec(`CREATE SCHEMA mw_archive;
 CREATE TABLE mw_archive.adoptions(digest text primary key);
 INSERT INTO mw_archive.adoptions VALUES ('snapshot');
 CREATE TABLE mw3_work(project text,body jsonb,principal text,expires timestamptz,id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
 CREATE TABLE mw3_projects(repo text PRIMARY KEY,project text UNIQUE NOT NULL,policy text NOT NULL);
 CREATE TABLE mw3_control(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,project text NOT NULL,paused boolean NOT NULL);
 INSERT INTO mw3_work VALUES ('archive:snapshot','{"stage":"held"}');
 INSERT INTO mw3_projects VALUES ('/repo','key','new'),('/other','other','new');
 INSERT INTO mw3_control(project,paused) VALUES ('other',true)`)
	event("staged", "old")
	event("active", "old")
	reject("pause dispatch", "snapshot", "/repo", "old", "new")
	exec(`INSERT INTO mw3_control(project,paused) VALUES ('key',true);
 INSERT INTO mw3_work VALUES ('key','{"stage":"ready"}')`)
	reject("nonterminal work", "snapshot", "/repo", "old", "new")
	exec(`UPDATE mw3_work SET body='{"stage":"live"}' WHERE project='key';
 UPDATE mw3_work SET expires=now() WHERE project='archive:snapshot'`)
	reject("nonterminal work", "snapshot", "/repo", "old", "new")
	exec(`UPDATE mw3_work SET expires=NULL`)
	reject("bind the changed project", "snapshot", "/repo", "old", "newer")
	reject("stale", "snapshot", "/repo", "other", "new")
	reject("snapshot differs", "other", "/repo", "old", "new")
	reject("repository differs", "snapshot", "/other", "old", "new")
	exec(`UPDATE mw_archive.handoff SET destination='0/'||destination WHERE id=(SELECT max(id) FROM mw_archive.handoff)`)
	reject("destination database differs", "snapshot", "/repo", "old", "new")
	exec(`UPDATE mw_archive.handoff SET destination=substr(destination,3) WHERE id=(SELECT max(id) FROM mw_archive.handoff)`)
	if err = revalidateHandoff(ctx, db, "snapshot", "/repo", "old", "new"); err != nil {
		t.Fatal(err)
	}
	var count, held int
	var policy, prior, phase string
	var paused bool
	err = db.QueryRow(ctx, `SELECT (SELECT count(*) FROM mw_archive.handoff),h.policy,p.policy,h.phase,
 (SELECT paused FROM mw3_control WHERE project='key' ORDER BY id DESC LIMIT 1),
 (SELECT count(*) FROM mw3_work WHERE project='archive:snapshot' AND body->>'stage'='held')
 FROM mw_archive.handoff h JOIN mw_archive.handoff p ON p.id=h.revalidates ORDER BY h.id DESC LIMIT 1`).Scan(&count, &policy, &prior, &phase, &paused, &held)
	if err != nil || count != 3 || policy != "new" || prior != "old" || phase != "active" || !paused || held != 1 {
		t.Fatal("revalidation history", count, policy, prior, phase, paused, held, err)
	}
	reject("stale", "snapshot", "/repo", "old", "new")
	// Rollback ends the authority, and a database-only switch cannot regain it.
	exec(`DELETE FROM mw3_work WHERE project='key';
 UPDATE mw3_projects SET policy='newer' WHERE repo='/repo'`)
	event("rollback", "new")
	reject("not active", "snapshot", "/repo", "new", "newer")
	event("staged", "")
	event("active", "")
	reject("database-only", "snapshot", "/repo", "new", "newer")
	reject("previous project policy", "snapshot", "/repo", "", "newer")
}
