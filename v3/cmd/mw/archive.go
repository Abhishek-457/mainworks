package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/migrate"
)

func archive(args []string) error {
	if len(args) == 1 && args[0] == "check-isolated" {
		return isolated(context.Background(), os.Getenv("MW_DATABASE_URL"), os.Getenv("MW_RESTORE_URL"), os.Getenv("DATABASE_URL"))
	}
	if !(len(args) == 1 && args[0] == "check-empty" || len(args) == 2 && (args[0] == "import" || args[0] == "import-new" || args[0] == "inspect" || args[0] == "rollback") || len(args) == 3 && args[0] == "export") {
		return errors.New("mw archive check-empty | import BACKUP | import-new BACKUP | export DIGEST NEW_FILE | inspect DIGEST | rollback DIGEST")
	}
	url := os.Getenv("MW_DATABASE_URL")
	if url == "" {
		return errors.New("set MW_DATABASE_URL to the private V3 archive database")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	if args[0] == "export" {
		return migrate.Export(ctx, db, args[1], args[2])
	}
	if args[0] == "check-empty" {
		_, err = migrate.Archive(ctx, db, args[0], "")
		return err
	}
	result, err := migrate.Archive(ctx, db, args[0], args[1])
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

// Transaction locks share a namespace only inside the same PostgreSQL database.
// This also catches aliases, different users and URL options for the same DB.
func isolated(ctx context.Context, urls ...string) error {
	key := rand.Text()
	for _, url := range urls {
		if url == "" {
			return errors.New("missing migration database URL")
		}
		db, err := pgx.Connect(ctx, url)
		if err != nil {
			return errors.New("cannot connect to migration database")
		}
		defer db.Close(ctx)
		tx, err := db.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		var distinct bool
		if err = tx.QueryRow(ctx, "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))", key).Scan(&distinct); err != nil {
			return err
		}
		if !distinct {
			return errors.New("source, restore and archive databases must be distinct")
		}
	}
	return nil
}
