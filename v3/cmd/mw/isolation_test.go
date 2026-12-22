package main

import (
	"net/url"
	"os"
	"strings"
	"testing"
)

func TestDatabaseAliases(t *testing.T) {
	raw := os.Getenv("MW_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("requires disposable database")
	}
	alias, err := url.Parse(raw)
	if err != nil {
		t.Fatal("invalid test database URL")
	}
	q := alias.Query()
	q.Set("application_name", "migration-check")
	alias.RawQuery = q.Encode()
	if err := isolated(t.Context(), raw, alias.String()); err == nil || !strings.Contains(err.Error(), "must be distinct") {
		t.Fatal(err)
	}
}
