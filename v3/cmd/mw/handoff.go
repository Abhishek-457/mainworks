package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/migrate"
	"mainworks.local/v3/internal/runner"
)

// Dedicated databases only. Close the outgoing side before opening the other.
// A lost connection between commits leaves both sides closed.
func handoff(args []string) error {
	if len(args) == 1 && (args[0] == "check" || args[0] == "compare") {
		url := os.Getenv("MW_SOURCE_URL")
		if url == "" {
			return errors.New("set MW_SOURCE_URL to the original database")
		}
		ctx := context.Background()
		db, err := pgx.Connect(ctx, url)
		if err != nil {
			return errors.New("cannot connect to source")
		}
		defer db.Close(ctx)
		if args[0] == "compare" {
			restore := os.Getenv("MW_RESTORE_URL")
			if err := isolated(ctx, url, restore); err != nil {
				return err
			}
			copyDB, err := pgx.Connect(ctx, restore)
			if err != nil {
				return errors.New("cannot connect to restore")
			}
			defer copyDB.Close(ctx)
			if err = compareSource(ctx, db, copyDB); err != nil {
				return err
			}
			fmt.Println("Source and restore match across all public tables.")
			return nil
		}
		report, err := readDrain(ctx, db)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(report)
	}
	if len(args) > 0 && args[0] == "revalidate" {
		return handoffRevalidate(args[1:])
	}
	if (len(args) != 3 && !(len(args) == 4 && args[0] == "switch")) || (args[0] != "switch" && args[0] != "rollback") {
		return errors.New("mw handoff switch DIGEST BARE_REPO [PROJECT.json] | handoff rollback DIGEST BARE_REPO | handoff revalidate DIGEST BARE_REPO OLD_POLICY")
	}
	ctx := context.Background()
	action, digest, repo := args[0], args[1], args[2]
	var policy string
	if len(args) == 4 {
		project, key, err := runner.Load(args[3])
		if err != nil {
			return err
		}
		if len(project.MigrationChecks) == 0 {
			return errors.New("project requires MigrationChecks for legacy intake")
		}
		path, err := filepath.Abs(repo)
		if err != nil {
			return err
		}
		repo, err = filepath.EvalSymlinks(path)
		if err != nil {
			return err
		}
		bound, err := filepath.EvalSymlinks(project.Repo)
		if err != nil || bound != repo {
			return errors.New("project repository differs from handoff mirror")
		}
		policy = key
	}
	target, source, restore := os.Getenv("MW_DATABASE_URL"), os.Getenv("MW_SOURCE_URL"), os.Getenv("MW_RESTORE_URL")
	if target == "" || source == "" || digest == "" {
		return errors.New("set MW_DATABASE_URL and MW_SOURCE_URL")
	}
	config, err := pgx.ParseConfig(source)
	if err != nil || config.Database == "" || config.Database == "postgres" || config.Database == "template0" || config.Database == "template1" {
		return errors.New("a dedicated source database is required")
	}
	name := config.Database
	config.Database = "postgres"
	admin, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return errors.New("cannot connect to source maintenance database")
	}
	defer admin.Close(ctx)
	var identity string
	var open, locked bool
	err = admin.QueryRow(ctx, `SELECT system_identifier::text||'/'||oid::text,datallowconn,pg_try_advisory_lock(hashtextextended('mw-handoff/'||datname,0)) FROM pg_database, pg_control_system() WHERE datname=$1`, name).Scan(&identity, &open, &locked)
	if err != nil {
		return err
	}
	if !locked {
		return errors.New("another transfer is running")
	}
	dst, err := pgx.Connect(ctx, target)
	if err != nil {
		return errors.New("cannot connect to destination")
	}
	defer dst.Close(ctx)
	var destination string
	if err = dst.QueryRow(ctx, "SELECT system_identifier::text||'/'||oid::text FROM pg_database,pg_control_system() WHERE datname=current_database()").Scan(&destination); err != nil {
		return err
	}
	marker := fmt.Sprintf("mainworks.handoff=%x", sha256.Sum256([]byte(destination+"/"+digest)))
	alter := "ALTER DATABASE " + pgx.Identifier{name}.Sanitize()
	fence := func(close bool) error {
		return pgx.BeginFunc(ctx, admin, func(tx pgx.Tx) error {
			cmd := alter + " RESET mainworks.handoff"
			if close {
				cmd = alter + " SET mainworks.handoff TO '" + marker[len("mainworks.handoff="):] + "'"
			}
			if _, e := tx.Exec(ctx, cmd); e != nil {
				return e
			}
			_, e := tx.Exec(ctx, fmt.Sprintf("%s ALLOW_CONNECTIONS %t", alter, !close))
			return e
		})
	}
	if action == "rollback" {
		var bound bool
		if err = admin.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase WHERE d.datname=$1 AND s.setrole=0 AND $2=ANY(s.setconfig))`, name, marker).Scan(&bound); err != nil {
			return err
		}
		if !bound || open {
			return errors.New("source is not fenced for this destination and snapshot")
		}
		if err = transferEvent(ctx, dst, identity, digest, "rollback", "", ""); err != nil {
			return err
		}
		if err = fence(false); err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Source reopened. V3 work remains on standby.")
		return nil
	}
	if !open {
		return errors.New("source already closed, check the previous handoff before proceeding")
	}
	if err = isolated(ctx, source, restore, target); err != nil {
		return err
	}
	if err = reconcile([]string{digest}); err != nil {
		return err
	}
	if _, err = migrate.Cutover(ctx, dst, digest, repo, nil); err != nil {
		return err
	}
	src, err := pgx.Connect(ctx, source)
	if err != nil {
		return errors.New("cannot connect to source")
	}
	defer src.Close(ctx)
	copyDB, err := pgx.Connect(ctx, restore)
	if err != nil {
		return errors.New("cannot connect to restore")
	}
	defer copyDB.Close(ctx)
	if err = drained(ctx, src, identity); err != nil {
		return err
	}
	if err = transferEvent(ctx, dst, identity, digest, "staged", repo, policy); err != nil {
		return err
	}
	if err = fence(true); err != nil {
		return err
	}
	if err = drained(ctx, src, identity); err == nil {
		err = compareSource(ctx, src, copyDB)
	}
	if err != nil {
		reopen := fence(false)
		return errors.Join(err, reopen)
	}
	// Never reopen the source on ambiguous destination commit failure.
	if err = transferEvent(ctx, dst, identity, digest, "active", repo, policy); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Source closed. V3 database active. Imported work remains held.")
	return nil
}

type drainReport struct {
	Sessions    int `json:"other_sessions"`
	Prepared    int `json:"prepared_transactions"`
	Assignments int `json:"unfinished_assignments"`
	Jobs        int `json:"locked_jobs"`
	Delivery    int `json:"delivery_leases"`
	Checks      int `json:"pending_checks"`
}

func readDrain(ctx context.Context, db *pgx.Conn) (drainReport, error) {
	var r drainReport
	err := pgx.BeginTxFunc(ctx, db, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		var checks bool
		err := tx.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()),
 (SELECT count(*) FROM pg_prepared_xacts WHERE database=current_database()),
 (SELECT count(*) FROM work_items WHERE document->>'stage'<>'done' AND jsonb_typeof(document->'lease')='object'),
 (SELECT count(*) FROM jobs WHERE locked_until>now()),
 (SELECT count(*) FROM delivery_leases WHERE expires_at>now()),
 to_regclass('worker_checks') IS NOT NULL`).Scan(&r.Sessions, &r.Prepared, &r.Assignments, &r.Jobs, &r.Delivery, &checks)
		if err != nil || !checks {
			return err
		}
		return tx.QueryRow(ctx, "SELECT count(*) FROM worker_checks WHERE ended_at IS NULL").Scan(&r.Checks)
	})
	return r, err
}

func drained(ctx context.Context, db *pgx.Conn, identity string) error {
	var same bool
	if err := db.QueryRow(ctx, `SELECT system_identifier::text||'/'||oid::text=$1 FROM pg_database,pg_control_system() WHERE datname=current_database()`, identity).Scan(&same); err != nil {
		return err
	}
	if !same {
		return errors.New("source identity mismatch")
	}
	report, err := readDrain(ctx, db)
	if err != nil {
		return err
	}
	if report != (drainReport{}) {
		return fmt.Errorf("source still busy: %+v", report)
	}
	return nil
}

func compareSource(ctx context.Context, a, b *pgx.Conn) error {
	var tables [2][]string
	for i, db := range []*pgx.Conn{a, b} {
		if err := db.QueryRow(ctx, "SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_tables WHERE schemaname='public'").Scan(&tables[i]); err != nil {
			return err
		}
	}
	if !slices.Equal(tables[0], tables[1]) {
		missing := func(from, to []string) []string {
			var names []string
			for _, name := range from {
				if !slices.Contains(to, name) {
					names = append(names, name)
				}
			}
			return names
		}
		return fmt.Errorf("source and restore table lists differ: missing in restore %q, extra in restore %q", missing(tables[0], tables[1]), missing(tables[1], tables[0]))
	}
	for _, table := range tables[0] {
		var hashes [2]string
		for i, db := range []*pgx.Conn{a, b} {
			err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
				var e error
				_, hashes[i], e = fingerprint(ctx, tx, "SELECT sha256(convert_to(to_jsonb(t)::text,'UTF8')) FROM public."+pgx.Identifier{table}.Sanitize()+" t ORDER BY 1")
				return e
			})
			if err != nil {
				return err
			}
		}
		if hashes[0] != hashes[1] {
			return fmt.Errorf("source changed since backup in %s", table)
		}
	}
	return nil
}

func transferEvent(ctx context.Context, db *pgx.Conn, source, digest, phase, repo, policy string) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `LOCK TABLE mw3_work IN ACCESS EXCLUSIVE MODE;
 CREATE TABLE IF NOT EXISTS mw_archive.handoff(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, source text NOT NULL,
 digest text NOT NULL REFERENCES mw_archive.adoptions(digest), phase text NOT NULL,
 actor text DEFAULT session_user, at timestamptz DEFAULT clock_timestamp());
 ALTER TABLE mw_archive.handoff ADD COLUMN IF NOT EXISTS repo text,
 ADD COLUMN IF NOT EXISTS policy text, ADD COLUMN IF NOT EXISTS destination text;
 CREATE TABLE IF NOT EXISTS mw_archive.resumptions(
 handoff_id bigint NOT NULL REFERENCES mw_archive.handoff(id),
 archived_id bigint PRIMARY KEY REFERENCES mw3_work(id),
 work_id bigint UNIQUE NOT NULL REFERENCES mw3_work(id),
 plan jsonb NOT NULL, actor text DEFAULT session_user, at timestamptz DEFAULT clock_timestamp())`); err != nil {
			return err
		}
		var clean bool
		if err := tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM mw3_work WHERE project<>'archive:'||$1 OR body->>'stage' NOT IN ('held','archived') OR principal IS NOT NULL OR expires IS NOT NULL)
 AND EXISTS(SELECT FROM mw3_work WHERE project='archive:'||$1)`, digest).Scan(&clean); err != nil {
			return err
		}
		if !clean {
			return errors.New("destination must contain only this held archive, reconcile V3 work before rollback")
		}
		var last, origin, pin string
		err := tx.QueryRow(ctx, "SELECT phase,source,digest FROM mw_archive.handoff ORDER BY id DESC LIMIT 1").Scan(&last, &origin, &pin)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if last != "" && (origin != source || pin != digest) {
			return errors.New("handoff identity mismatch")
		}
		switch phase {
		case "active":
			if last != "staged" {
				return errors.New("destination has not been staged")
			}
			_, err = tx.Exec(ctx, "ALTER TABLE mw3_work DROP CONSTRAINT mw3_standby")
		case "staged", "rollback":
			if phase == "rollback" && last == "" || phase == "staged" && last == "active" {
				return errors.New("invalid handoff transition")
			}
			if phase == last {
				return nil
			}
			if last == "" || last == "active" {
				_, err = tx.Exec(ctx, "ALTER TABLE mw3_work ADD CONSTRAINT mw3_standby CHECK (false) NOT VALID")
			} else {
				err = nil
			}
		default:
			return errors.New("unknown phase")
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "INSERT INTO mw_archive.handoff(source,digest,phase,repo,policy,destination) SELECT $1,$2,$3,$4,$5,system_identifier::text||'/'||oid::text FROM pg_database,pg_control_system() WHERE datname=current_database()", source, digest, phase, repo, policy)
		return err
	})
}

// Revalidate binds the same active handoff to a changed project policy.
// It never reopens dispatch, rewrites archive rows or relaxes intake checks.
func handoffRevalidate(args []string) error {
	if len(args) != 3 {
		return errors.New("mw handoff revalidate DIGEST BARE_REPO OLD_POLICY")
	}
	project, policy, err := runner.Load(os.Getenv("MW_PROJECT"))
	if err != nil {
		return err
	}
	if len(project.MigrationChecks) == 0 {
		return errors.New("project requires MigrationChecks for legacy intake")
	}
	repo, err := filepath.Abs(args[1])
	if err == nil {
		repo, err = filepath.EvalSymlinks(repo)
	}
	if err != nil {
		return err
	}
	if bound, err := filepath.EvalSymlinks(project.Repo); err != nil || bound != repo {
		return errors.New("project repository differs from handoff mirror")
	}
	target := os.Getenv("MW_DATABASE_URL")
	if target == "" {
		return errors.New("set MW_DATABASE_URL")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, target)
	if err != nil {
		return errors.New("cannot connect to destination")
	}
	defer db.Close(ctx)
	if err = revalidateHandoff(ctx, db, args[0], repo, args[2], policy); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Handoff revalidated for the current project policy. Dispatch remains paused.")
	return nil
}

func revalidateHandoff(ctx context.Context, db *pgx.Conn, digest, repo, old, policy string) error {
	if digest == "" || old == "" || policy == "" || old == policy {
		return errors.New("expected digest and a different previous project policy are required")
	}
	var key string
	if err := db.QueryRow(ctx, "SELECT project FROM mw3_projects WHERE repo=$1", repo).Scan(&key); err != nil {
		return errors.New("repository is not bound on this destination")
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		// Dispatch order first, then the work lock taken by switch, rollback and intake.
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", key); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `LOCK TABLE mw3_work IN ACCESS EXCLUSIVE MODE;
 ALTER TABLE mw_archive.handoff ADD COLUMN IF NOT EXISTS revalidates bigint`); err != nil {
			return err
		}
		var bound string
		var paused, busy bool
		if err := tx.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1 AND project=$2 FOR SHARE", repo, key).Scan(&bound); err != nil {
			return err
		}
		if bound != policy {
			return errors.New("bind the changed project first by running mw pause with it")
		}
		if err := tx.QueryRow(ctx, "SELECT coalesce((SELECT paused FROM mw3_control WHERE project=$1 ORDER BY id DESC LIMIT 1),false)", key).Scan(&paused); err != nil {
			return err
		}
		if !paused {
			return errors.New("pause dispatch before revalidation")
		}
		var id int64
		var source, phase, pin, from, prior, destination, current string
		if err := tx.QueryRow(ctx, "SELECT id,source,phase,digest,coalesce(repo,''),coalesce(policy,''),coalesce(destination,'') FROM mw_archive.handoff ORDER BY id DESC LIMIT 1").Scan(&id, &source, &phase, &pin, &from, &prior, &destination); err != nil {
			return errors.New("no handoff recorded on this destination")
		}
		if err := tx.QueryRow(ctx, "SELECT system_identifier::text||'/'||oid::text FROM pg_database,pg_control_system() WHERE datname=current_database()").Scan(&current); err != nil {
			return err
		}
		switch {
		case phase != "active":
			return errors.New("latest handoff is not active")
		case pin != digest:
			return errors.New("snapshot differs from the active handoff")
		case from != repo:
			return errors.New("repository differs from the active handoff")
		case destination != current:
			return errors.New("destination database differs from the active handoff")
		case prior == "":
			return errors.New("a database-only handoff cannot gain project authority")
		case prior != old:
			return errors.New("stale revalidation, the active handoff has a different policy")
		}
		// Archive rows stay held. Leases, running stages and unfinished continuations block the change.
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mw3_work WHERE principal IS NOT NULL OR expires IS NOT NULL
 OR CASE WHEN project='archive:'||$1 THEN coalesce(body->>'stage','') NOT IN ('held','archived')
 ELSE coalesce(body->>'stage','') NOT IN ('live','archived') END)`, digest).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return errors.New("finish or reconcile nonterminal work before revalidation")
		}
		_, err := tx.Exec(ctx, `INSERT INTO mw_archive.handoff(source,digest,phase,repo,policy,destination,revalidates)
 VALUES($1,$2,'active',$3,$4,$5,$6)`, source, digest, repo, policy, current, id)
		return err
	})
}
