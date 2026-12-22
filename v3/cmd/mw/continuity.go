package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/migrate"
)

func continuity(args []string) error {
	if len(args) != 2 {
		return errors.New("mw continuity DIGEST BARE_REPO")
	}
	url := os.Getenv("MW_DATABASE_URL")
	if url == "" {
		return errors.New("set MW_DATABASE_URL to the private archive database")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	report, err := migrate.Continuity(ctx, db, args[0], args[1])
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(report)
}
