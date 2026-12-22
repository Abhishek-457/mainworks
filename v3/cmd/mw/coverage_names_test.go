package main

import (
	"crypto/rand"
	"testing"

	"mainworks.local/v3/internal/pgtest"
)

// Committed files whose names Git would quote must read as present, so
// neither the dry run nor apply plans work to create them.
func TestCoverageQuotedNamesArePresent(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	repo, work := coverageRepo(t)
	coverageCommit(t, work, repo, map[string]string{"ünïcode_test.go": "package x\n", `we"ird_test.go`: "package x\n"})
	mapFile := coverageMapFile(t, `{"featureMap":[{"name":"Names","flows":[
{"name":"Unicode","steps":["Open"],"expected":"Shown","tests":[{"level":"unit","path":"ünïcode_test.go","scenario":"s"}]},
{"name":"Quote","steps":["Open"],"expected":"Shown","tests":[{"level":"unit","path":"we\"ird_test.go","scenario":"s"}]}]}]}`)
	s := coverageStore(t, url, rand.Text(), repo)
	for _, apply := range []bool{false, true} {
		r, err := coverage(ctx, s, mapFile, apply)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"Unicode", "Quote"} {
			if f := coverageFind(t, r, name); f.Status != "files-present" || f.Tests[0].File != "present" || len(f.Work) != 0 {
				t.Errorf("apply=%v %s: %+v", apply, name, f)
			}
		}
	}
	if items := coverageWorkItems(t, s); len(items) != 0 {
		t.Fatalf("planned work for files present on main: %+v", items)
	}
}
