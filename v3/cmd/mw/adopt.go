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

func adopt(args []string) error {
	if !(len(args) == 2 && (args[0] == "import" || args[0] == "status" || args[0] == "rollback") || len(args) == 3 && args[0] == "show") {
		return errors.New("mw adopt import|status|rollback DIGEST | show DIGEST GY-N")
	}
	ctx := context.Background()
	url := os.Getenv("MW_DATABASE_URL")
	if url == "" {
		return errors.New("set MW_DATABASE_URL to the private archive database")
	}
	action, digest := args[0], args[1]
	if action == "import" {
		s, err := ledger.Open(ctx, url, "archive:"+digest)
		if err != nil {
			return err
		}
		s.Close()
	}
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	key := ""
	if action == "show" {
		key = args[2]
	}
	result, err := migrate.Adopt(ctx, db, action, digest, key, os.Getenv("MW_ARCHIVE_INVENTORY_SHA256"))
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}
