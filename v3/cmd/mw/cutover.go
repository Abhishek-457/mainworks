package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/migrate"
)

func cutover(args []string) error {
	if len(args) != 2 && len(args) != 3 {
		return errors.New("mw cutover DIGEST BARE_REPO [PLAN.json]")
	}
	url := os.Getenv("MW_DATABASE_URL")
	if url == "" {
		return errors.New("set MW_DATABASE_URL to the private archive database")
	}
	var proposal []byte
	var err error
	if len(args) == 3 {
		proposal, err = os.ReadFile(args[2])
		if err != nil {
			return err
		}
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	result, err := migrate.Cutover(ctx, db, args[0], args[1], proposal)
	if result != nil {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if writeErr := enc.Encode(result); writeErr != nil {
			return writeErr
		}
	}
	return err
}

func intakeItem(ctx context.Context, url string, s *ledger.Store, checks map[string]string, args []string, resume bool) error {
	plan, err := os.ReadFile(args[1])
	if err != nil {
		return err
	}
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	intake := migrate.RehearseItem
	if resume {
		intake = migrate.ResumeItem
	}
	ids, err := intake(ctx, db, s, args[0], args[2], plan, checks)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(ids)
}
