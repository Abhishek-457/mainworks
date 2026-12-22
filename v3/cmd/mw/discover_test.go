package main

import (
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"mainworks.local/v3/internal/dashboard"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

func TestDiscoverResultChecks(t *testing.T) {
	if _, err := readDiscoverResult(strings.NewReader(`{"proposals":[]}`)); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		"",
		"not json",
		`{"proposals":[]}{"proposals":[]}`,
		`{"proposals":[],"verified":true}`,
		`{"proposals":[{"feature":"A","flow":"B","proofs":["receipt"]}]}`,
		`{"proposals":[{"feature":"A","flow":"B","status":"accepted"}]}`,
	} {
		if _, err := readDiscoverResult(strings.NewReader(bad)); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

const (
	discoverNotesReply = `{"proposals":[
{"feature":"Notes","flow":"Create a note","steps":["Open notes","Type a note","Save"],"expected":"The note is listed","tests":["tests/notes.test.js"],"cases":["create-note"],"rationale":"README.md describes creating notes."},
{"feature":"Notes","flow":"Ghost","steps":["Open"],"expected":"Nothing","tests":["tests/missing.test.js"],"rationale":"Cites a missing file."},
{"feature":"Search","flow":"Find a note","steps":["Search for a word"],"expected":"Matching notes are listed","rationale":"README.md mentions search."}
]}`
	discoverShopMap = `{
 "featureDiscovery": {"enabled": true, "maxProposals": 2},
 "featureMap": [{"name": "Cart", "url": "/cart", "traps": ["Keep the manual trap."], "flows": [{"name": "Add item", "steps": ["Open the cart", "Add an item"], "expected": "The badge shows 1", "proofs": ["cart-badge"]}]}]
}`
	discoverShopReply = `{"proposals":[
{"feature":"Cart","flow":"Add item","tests":["e2e/cart.spec.ts"],"cases":["add-item"],"rationale":"cart.spec.ts adds an item."},
{"feature":"Cart","flow":"Remove item","steps":["Open the cart","Remove an item"],"expected":"The cart is empty","tests":["e2e/cart.spec.ts"],"rationale":"web/cart.ts exports remove."},
{"feature":"Wishlist","flow":"Save","steps":["Save an item"],"expected":"It is listed","rationale":"AGENTS.md mentions a wishlist."}
]}`
	discoverShopMerged = `{"proposals":[
{"feature":"Checkout","flow":"Pay","steps":["Open checkout","Pay"],"expected":"A receipt is shown","tests":["e2e/checkout.spec.ts"],"rationale":"The merge added checkout."},
{"feature":"Cart","flow":"Add item","tests":["e2e/cart.spec.ts"],"cases":["add-item"],"rationale":"cart.spec.ts adds an item."},
{"feature":"Wishlist","flow":"Save","steps":["Save an item"],"expected":"It is listed","rationale":"AGENTS.md mentions a wishlist."}
]}`
)

// Two unrelated disposable repositories, a fixture Lead that reads each
// repository's own guidance file, real Git and PostgreSQL.
func TestFeatureDiscoveryTwoRepositories(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	write := func(path, body string, mode os.FileMode) {
		t.Helper()
		check(os.MkdirAll(filepath.Dir(path), 0700))
		check(os.WriteFile(path, []byte(body), mode))
	}
	git := func(in string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = in
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@localhost", "GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@localhost")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(args, err, string(out))
		}
	}
	logFile, failFlag, lead := filepath.Join(dir, "lead.log"), filepath.Join(dir, "fail"), filepath.Join(dir, "lead")
	// The fixture Lead answers from guidance committed in the checkout it is given.
	write(lead, `#!/bin/sh
req=$(cat)
[ "$MW_PLANNER_MODE" = feature-discovery ] && [ -n "$MW_REVISION" ] || exit 4
printf '%s\n' "$req" >>'`+logFile+`'
[ -f '`+failFlag+`' ] && exit 5
exec cat lead-reply.json
`, 0700)
	t.Setenv("MW_PLANNER", lead)
	calls := func() int {
		data, _ := os.ReadFile(logFile)
		return strings.Count(string(data), `"mode":"feature-discovery"`)
	}
	lastRequest := func() string {
		data, _ := os.ReadFile(logFile)
		lines := strings.Split(strings.TrimSpace(string(data)), "\n")
		return lines[len(lines)-1]
	}
	requestHas := func(want ...string) {
		t.Helper()
		req := lastRequest()
		for _, s := range want {
			if !strings.Contains(req, s) {
				t.Fatalf("Lead request lacks %s: %s", s, req)
			}
		}
	}
	type fixture struct {
		work, repo, mapFile, stateFile string
		s                              *ledger.Store
		p                              runner.Project
	}
	commit := func(f fixture, files map[string]string, message string) {
		t.Helper()
		for path, body := range files {
			write(filepath.Join(f.work, path), body, 0600)
		}
		git(f.work, "add", ".")
		git(f.work, "commit", "-qm", message)
		git(f.work, "push", "-q", f.repo, "HEAD:refs/heads/main")
	}
	setup := func(name string, files map[string]string) fixture {
		t.Helper()
		root := filepath.Join(dir, name)
		f := fixture{work: filepath.Join(root, "work"), repo: filepath.Join(root, "origin.git"), mapFile: filepath.Join(root, "map.json"), stateFile: filepath.Join(root, "private", "proposals.json")}
		check(os.MkdirAll(f.work, 0700))
		git(root, "init", "-q", "--bare", f.repo)
		git(f.work, "init", "-q")
		commit(f, files, "initial")
		s, err := ledger.Open(ctx, url, rand.Text())
		check(err)
		t.Cleanup(s.Close)
		check(s.Bind(ctx, f.repo))
		f.s, f.p = s, runner.Project{Repo: f.repo}
		return f
	}
	find := func(st discoverState, feature, flow string) discoverProposal {
		t.Helper()
		for _, pr := range st.Proposals {
			if pr.Feature == feature && pr.Flow == flow {
				return pr
			}
		}
		t.Fatal("missing proposal", feature, flow, st)
		return discoverProposal{}
	}
	run := func(f fixture, force bool) discoverReport {
		t.Helper()
		r, err := runDiscovery(ctx, f.s, f.p, f.mapFile, f.stateFile, force)
		check(err)
		return r
	}
	decide := func(f fixture, accept bool, ids ...string) (discoverReport, error) {
		return decideDiscovery(ctx, f.p, f.mapFile, f.stateFile, ids, accept)
	}

	// A new installation without a map or a V2 import.
	notes := setup("notes", map[string]string{
		"README.md":                  "# Notes\nUsers create notes and search them.\n",
		"src/notes.js":               "export const add = text => text\n",
		"tests/notes.test.js":        "test('add', () => expect(add('a')).toBe('a'))\n",
		"e2e/cases/create-note.json": `{"id":"create-note","steps":[{"action":"type"}]}`,
		"e2e/cases/orphan.json":      `{"id":"orphan","steps":[{"action":"open"}]}`,
		"lead-reply.json":            discoverNotesReply,
	})
	check(notes.s.Pause(ctx, true))
	r, err := runDiscovery(ctx, notes.s, notes.p, notes.mapFile, notes.stateFile, true)
	if err != nil || !r.Paused || calls() != 0 {
		t.Fatal("paused discovery asked the Lead", err, r)
	}
	if _, err = os.Stat(notes.stateFile); !os.IsNotExist(err) {
		t.Fatal("paused discovery wrote proposals")
	}
	check(notes.s.Pause(ctx, false))
	r = run(notes, true)
	create, search := find(r.discoverState, "Notes", "Create a note"), find(r.discoverState, "Search", "Find a note")
	if calls() != 1 || len(r.Proposals) != 2 || len(r.Discarded) != 1 || create.Kind != "feature" || create.Status != "pending" || create.Verified || create.Source != "lead-suggestion" || !slices.Equal(r.UnmatchedCases, []string{"create-note", "orphan"}) {
		t.Fatal("first discovery", r)
	}
	requestHas(`"guidance":["README.md"]`, `"cases":["create-note","orphan"]`, `"features":[]`, `"changed_paths":[]`)
	if _, err = os.Stat(notes.mapFile); !os.IsNotExist(err) {
		t.Fatal("a proposal reached the map before review")
	}
	if info, err := os.Stat(notes.stateFile); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("proposals are not private", err)
	}
	if r = run(notes, true); calls() != 1 || r.Asked || len(r.Proposals) != 2 {
		t.Fatal("repeat asked the Lead again", r)
	}
	if _, err = decide(notes, false, search.ID); err != nil {
		t.Fatal(err)
	}
	r, err = decide(notes, true, create.ID)
	check(err)
	if _, err = decide(notes, true, create.ID); err == nil {
		t.Fatal("accepted twice")
	}
	if !slices.Equal(r.UnmatchedCases, []string{"orphan"}) || find(r.discoverState, "Search", "Find a note").Status != "rejected" {
		t.Fatal("after review", r)
	}
	m, err := readFlowMap(notes.mapFile)
	check(err)
	if len(m.FeatureMap) != 1 || m.FeatureMap[0].Name != "Notes" || len(m.FeatureMap[0].Flows) != 1 || !slices.Equal(m.FeatureMap[0].Flows[0].Paths, []string{"tests/notes.test.js"}) || len(m.FeatureMap[0].Flows[0].Steps) != 3 {
		t.Fatal("accepted map", m)
	}
	data, err := os.ReadFile(notes.mapFile)
	check(err)
	if !strings.Contains(string(data), `"create-note"`) || !strings.Contains(string(data), `"lead-suggestion"`) || strings.Contains(string(data), "proofs") || strings.Contains(string(data), "Search") {
		t.Fatal("map content", string(data))
	}

	// A failed Lead call is not retried automatically on the same revision.
	check(os.WriteFile(failFlag, nil, 0600))
	commit(notes, map[string]string{"src/notes.js": "export const add = text => text.trim()\n"}, "merge trim")
	if _, err = runDiscovery(ctx, notes.s, notes.p, notes.mapFile, notes.stateFile, true); err == nil {
		t.Fatal("failed Lead accepted")
	}
	before := calls()
	if r = run(notes, false); calls() != before || r.Failed == "" || r.Asked {
		t.Fatal("automatic retry of a failed revision", r)
	}
	check(os.Remove(failFlag))
	r = run(notes, true)
	if calls() != before+1 || r.Failed != "" || len(r.Proposals) != 2 || find(r.discoverState, "Notes", "Create a note").Status != "accepted" || find(r.discoverState, "Search", "Find a note").Status != "rejected" {
		t.Fatal("rerun after merge", r)
	}
	requestHas(`"changed_paths":["src/notes.js"]`, `"rejected":["Search / Find a note"]`, `"name":"Create a note"`, `"cases":["create-note"]`)

	// An existing installation with a manual map and different conventions.
	shop := setup("shop", map[string]string{
		"README.md":               "# Shop\n",
		"AGENTS.md":               "Journeys live in web/. A wishlist is planned.\n",
		"web/cart.ts":             "export const add = () => 1\nexport const remove = () => 0\n",
		"e2e/cart.spec.ts":        "test('cart', async () => {})\n",
		"e2e/cases/add-item.json": `{"id":"add-item","steps":[{"action":"click"}]}`,
		"lead-reply.json":         discoverShopReply,
	})
	write(shop.mapFile, discoverShopMap, 0640)
	check(os.Chmod(shop.mapFile, 0640))
	before = calls()
	r = run(shop, false)
	link, remove := find(r.discoverState, "Cart", "Add item"), find(r.discoverState, "Cart", "Remove item")
	if calls() != before+1 || len(r.Proposals) != 2 || r.Deferred != 1 || link.Kind != "link" || remove.Kind != "flow" || len(r.UnmatchedCases) != 1 {
		t.Fatal("discovery with a manual map", r)
	}
	requestHas(`"guidance":["AGENTS.md","README.md"]`, `"name":"Add item"`, `"max_proposals":2`)

	// A manual edit after discovery makes the proposals stale.
	edited := strings.Replace(discoverShopMap, "Keep the manual trap.", "Keep the edited manual trap.", 1)
	write(shop.mapFile, edited, 0640)
	if _, err = decide(shop, true, link.ID); err == nil || !strings.Contains(err.Error(), "changed since discovery") {
		t.Fatal("accepted against a stale map", err)
	}
	if data, _ = os.ReadFile(shop.mapFile); string(data) != edited {
		t.Fatal("stale accept changed the map")
	}
	before = calls()
	if r = run(shop, false); calls() != before || r.Asked || find(r.discoverState, "Cart", "Add item").Status != "pending" {
		t.Fatal("refresh asked the Lead", r)
	}
	_, err = decide(shop, true, link.ID)
	check(err)
	data, err = os.ReadFile(shop.mapFile)
	check(err)
	for _, want := range []string{`"Keep the edited manual trap."`, `"cart-badge"`, `"/cart"`, `"add-item"`, `"e2e/cart.spec.ts"`, `"enabled": true`, `"The badge shows 1"`} {
		if !strings.Contains(string(data), want) {
			t.Fatal("manual mapping lost", want, string(data))
		}
	}
	if info, err := os.Stat(shop.mapFile); err != nil || info.Mode().Perm() != 0640 {
		t.Fatal("map mode changed", err)
	}
	if _, err = dashboard.ProductData(shop.mapFile); err != nil {
		t.Fatal("dashboard rejects the updated map", err)
	}

	// A merge adds a new journey. Pending proposals now rest on an old base.
	commit(shop, map[string]string{
		"web/checkout.ts":      "export const pay = () => 'receipt'\n",
		"e2e/checkout.spec.ts": "test('pay', async () => {})\n",
		"lead-reply.json":      discoverShopMerged,
	}, "merge checkout")
	if _, err = decide(shop, true, remove.ID); err == nil || !strings.Contains(err.Error(), "main moved") {
		t.Fatal("accepted against a stale base", err)
	}
	before = calls()
	r = run(shop, false)
	pay := find(r.discoverState, "Checkout", "Pay")
	if calls() != before+1 || pay.Kind != "feature" || pay.Status != "pending" || find(r.discoverState, "Cart", "Remove item").Status != "pending" || find(r.discoverState, "Cart", "Add item").Status != "accepted" || r.Deferred != 1 || len(r.Proposals) != 3 {
		t.Fatal("discovery after a merge", r)
	}
	requestHas(`"e2e/checkout.spec.ts"`, `"previous_revision"`)
	_, err = decide(shop, true, pay.ID)
	check(err)
	m, err = readFlowMap(shop.mapFile)
	check(err)
	if len(m.FeatureMap) != 2 || m.FeatureMap[1].Name != "Checkout" || m.FeatureMap[1].Flows[0].Name != "Pay" || !slices.Equal(m.FeatureMap[1].Flows[0].Paths, []string{"e2e/checkout.spec.ts"}) || len(m.FeatureMap[0].Flows) != 1 {
		t.Fatal("new journey", m)
	}
	data, err = os.ReadFile(shop.mapFile)
	check(err)
	before = calls()
	r = run(shop, false)
	again, err := os.ReadFile(shop.mapFile)
	check(err)
	if calls() != before || r.Asked || string(again) != string(data) || find(r.discoverState, "Checkout", "Pay").Status != "accepted" {
		t.Fatal("repeat after accepting", r)
	}
	// The repositories stay independent.
	if data, err = os.ReadFile(notes.mapFile); err != nil || strings.Contains(string(data), "Cart") {
		t.Fatal("repositories share a map", err)
	}
}
