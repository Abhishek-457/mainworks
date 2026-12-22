package runner

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestBatchGroupsSettings(t *testing.T) {
	p, _ := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	load := func(edit func(q *Project)) (Project, string, error) {
		q := p
		edit(&q)
		data, err := json.Marshal(q)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path)
	}
	_, plainKey, err := load(func(q *Project) {})
	if err != nil {
		t.Fatal(err)
	}
	groups := func(q *Project) {
		q.ReleaseStrategy = "adaptive"
		q.BatchGroups = map[string][]string{"web": {"web"}, "api": {"api", "shared/protocol"}}
	}
	configured, key, err2 := load(groups)
	if err = err2; err != nil {
		t.Fatal(err)
	}
	if len(configured.BatchGroups) != 2 {
		t.Fatal("lost the groups")
	}
	if key == plainKey {
		t.Fatal("groups must bind into the policy key")
	}
	if _, sameKey, _ := load(func(q *Project) {
		q.ReleaseStrategy = "adaptive"
		q.BatchGroups = map[string][]string{"api": {"api", "shared/protocol"}, "web": {"web"}}
	}); sameKey != key {
		t.Fatal("group order changed the policy key")
	}
	// TestLanes keeps its own binding next to the new setting.
	if _, lanesKey, _ := load(func(q *Project) { q.TestLanes = 3 }); lanesKey == plainKey {
		t.Fatal("TestLanes must still bind into the policy key")
	}
	if _, both, _ := load(func(q *Project) { groups(q); q.TestLanes = 3 }); both == key {
		t.Fatal("TestLanes must bind beside BatchGroups")
	}
	for name, bad := range map[string]func(*Project){
		"without adaptive": func(q *Project) { q.BatchGroups = map[string][]string{"web": {"web"}} },
		"unnamed":          func(q *Project) { q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"": {"web"}} },
		"empty group":      func(q *Project) { q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"web": nil} },
		"absolute":         func(q *Project) { q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"web": {"/web"}} },
		"escaping": func(q *Project) {
			q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"web": {"../web"}}
		},
		"trailing slash": func(q *Project) {
			q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"web": {"web/"}}
		},
		"overlap": func(q *Project) {
			q.ReleaseStrategy, q.BatchGroups = "adaptive", map[string][]string{"web": {"web"}, "api": {"web/api"}}
		},
	} {
		if _, _, err := load(bad); err == nil {
			t.Fatal("accepted", name)
		}
	}
}

// groupFixture builds each item inside the directory its title names, so a
// change stays inside one test environment group. A title containing
// "broken" submits a file the Test Runner rejects. The batch size of two
// makes any compatibility leak visible: without groups an interleaved
// queue would pair items across environments.
func groupFixture(t *testing.T, titles ...string) (Project, *ledger.Store, string, []int64) {
	t.Helper()
	p, key := fixture(t)
	s, err := ledger.Open(t.Context(), pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.RequiredProofs = []string{"own-file"}
	dir := t.TempDir()
	evidence := `printf '{"revision":"%s","environment":"%s","passed":{"own-file":"present"}}' "$MW_REVISION" "$MW_ENVIRONMENT" > "$MW_EVIDENCE"`
	p.ReleaseStrategy = "adaptive"
	p.MaxBatchSize = 2
	p.BatchGroups = map[string][]string{"web": {"web"}, "api": {"api"}}
	p.Builder = `mkdir -p "${MW_TITLE%% *}"
case "$MW_TITLE" in *broken*) echo broken ;; *) echo ok ;; esac > "${MW_TITLE%% *}/item-$MW_ID"
git add -A
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`
	p.TestRunner = `echo "$MW_REVISION" >> '` + filepath.Join(dir, "tests") + `'
if grep -q broken item-* */item-* 2>/dev/null; then exit 1; fi`
	p.Review = `test -n "$MW_SUBMISSION"`
	p.Validate = `test -f "${MW_TITLE%% *}/item-$MW_ID"` + "\n" + evidence
	p.Deploy = `echo "$MW_REVISION" >> '` + filepath.Join(dir, "deploys") + `'
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	p.Live = `test -f "${MW_TITLE%% *}/item-$MW_ID"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"` + "\n" + evidence

	var ids []int64
	for _, title := range titles {
		w, err := s.Create(t.Context(), title, "Adds its own file", 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		if r, err := p.Step(t.Context(), s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		ids = append(ids, w.ID)
	}
	return p, s, dir, ids
}

func TestBatchGroupClassification(t *testing.T) {
	p, _ := fixture(t)
	p.BatchGroups = map[string][]string{"web": {"web"}, "api": {"api"}}
	seed := filepath.Join(t.TempDir(), "seed")
	email := []string{"-c", "user.email=t@localhost", "-c", "user.name=t"}
	commit := func(message string) string {
		t.Helper()
		add := append(append([]string{"-C", seed}, email...), "add", "-A")
		batchGit(t, add...)
		batchGit(t, append(append([]string{"-C", seed}, email...), "commit", "-qm", message)...)
		return batchGit(t, "-C", seed, "rev-parse", "HEAD")
	}
	write := func(path, body string) {
		t.Helper()
		full := filepath.Join(seed, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	batchGit(t, "init", "-q", "-b", "main", seed)
	batchGit(t, "-C", seed, "add", "-A")
	batchGit(t, append(append([]string{"-C", seed}, email...), "commit", "--allow-empty", "-qm", "base")...)
	base := batchGit(t, "-C", seed, "rev-parse", "HEAD")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main:refs/heads/classify")
	// Every classified head must exist in the trusted project repository,
	// so push each commit before reading its changed paths.
	push := func() {
		t.Helper()
		batchGit(t, "-C", seed, "push", "-qf", p.Repo, "HEAD:refs/heads/classify")
	}
	if got, err := p.batchGroup(t.Context(), base, base); err != nil || got != "" {
		t.Fatal("expected unclassified empty change", got, err)
	}

	write("web/app.ts", "x")
	head := commit("web change")
	push()
	if got, err := p.batchGroup(t.Context(), base, head); err != nil || got != "web" {
		t.Fatal(got, err)
	}
	// A renamed file classifies through its new path, seen by diffing the
	// change against its own base, not an empty tree.
	prev := head
	batchGit(t, "-C", seed, "mv", "web/app.ts", "web/renamed.ts")
	head = commit("rename")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "web" {
		t.Fatal("rename", got, err)
	}
	// A deletion still appears in the changed paths.
	prev = head
	batchGit(t, "-C", seed, "rm", "-q", "web/renamed.ts")
	head = commit("delete")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "web" {
		t.Fatal("delete", got, err)
	}
	// A rename across groups is uncertain and runs individually.
	prev = head
	write("web/app.ts", "x")
	batchGit(t, "-C", seed, "add", "-A")
	batchGit(t, append(append([]string{"-C", seed}, email...), "commit", "-qm", "restore")...)
	head = batchGit(t, "-C", seed, "rev-parse", "HEAD")
	push()
	prev = head
	if err := os.MkdirAll(filepath.Join(seed, "api"), 0700); err != nil {
		t.Fatal(err)
	}
	batchGit(t, "-C", seed, "mv", "web/app.ts", "api/x.ts")
	head = commit("cross-group rename")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "" {
		t.Fatal("expected unclassified cross-group rename", got, err)
	}
	// Mixed paths span two groups and run individually.
	prev = head
	write("web/app.ts", "x")
	write("api/y.ts", "x")
	head = commit("mixed change")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "" {
		t.Fatal("expected unclassified mixed change", got, err)
	}
	// A path outside every group is unclassified as well.
	prev = head
	write("docs/note.md", "x")
	head = commit("docs change")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "" {
		t.Fatal("expected unclassified unlisted change", got, err)
	}
	// Without groups nothing is classified and the default behavior stands.
	p.BatchGroups = nil
	prev = head
	write("web/app.ts", "y")
	head = commit("web again")
	push()
	if got, err := p.batchGroup(t.Context(), prev, head); err != nil || got != "" {
		t.Fatal(got, err)
	}
	// Unreadable paths are an error, and the caller must treat the item as
	// uncertain rather than batchable.
	p.BatchGroups = map[string][]string{"web": {"web"}}
	if _, err := p.batchGroup(t.Context(), prev, "does-not-exist"); err == nil {
		t.Fatal("expected an error for an unreadable head")
	}
}

func TestBatchGroupsSplitTheQueue(t *testing.T) {
	// Interleaved environments with a batch size of two: neither environment
	// may starve behind the other, and each pair shares one candidate.
	p, s, dir, ids := groupFixture(t, "web first", "api first", "web second", "api second", "mixed both")
	batchDrain(t, p, s)
	web, api, mixed := []int64{ids[0], ids[2]}, []int64{ids[1], ids[3]}, ids[4]
	byID := map[int64]ledger.Work{}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		byID[id] = w
	}
	// Every item reached live: neither environment starved the other.
	for id, w := range byID {
		if w.Stage != "live" || w.Failures != 0 {
			t.Fatal("did not ship", id, w.Stage, w.Failures)
		}
	}
	// Exact group membership: each pair shared one candidate, the pairs
	// differ, and the mixed change never joined either environment.
	if byID[web[0]].Candidate == "" || byID[web[0]].Candidate != byID[web[1]].Candidate {
		t.Fatal("web pair did not share a candidate", byID[web[0]].Candidate, byID[web[1]].Candidate)
	}
	if byID[api[0]].Candidate == "" || byID[api[0]].Candidate != byID[api[1]].Candidate {
		t.Fatal("api pair did not share a candidate", byID[api[0]].Candidate, byID[api[1]].Candidate)
	}
	if byID[web[0]].Candidate == byID[api[0]].Candidate {
		t.Fatal("the two environments shared a candidate")
	}
	if byID[mixed].Group != "" || byID[mixed].Candidate == byID[web[0]].Candidate || byID[mixed].Candidate == byID[api[0]].Candidate {
		t.Fatal("mixed change joined a group", byID[mixed])
	}
	grouped := map[int64]string{}
	state, err := s.State(t.Context())
	for _, e := range state.Events {
		if e.Action == "grouped" {
			grouped[e.WorkID] = e.Detail
		}
	}
	if err != nil || len(grouped) != 2 {
		t.Fatal("expected two groups", grouped, err)
	}
	for lead, detail := range grouped {
		web1, api1, mixedID := fmt.Sprint(web[1]), fmt.Sprint(api[1]), fmt.Sprint(mixed)
		if strings.Contains(detail, mixedID) {
			t.Fatal("mixed change joined a group", lead, detail)
		}
		webGroup := strings.Contains(detail, web1)
		apiGroup := strings.Contains(detail, api1)
		if webGroup == apiGroup {
			t.Fatal("wrong membership", lead, detail)
		}
	}
	// One shared test and deployment per environment, plus the mixed item.
	if tests := batchLines(dir, "tests"); len(tests) != 3 {
		t.Fatal("expected three test runs", tests)
	}
	if deploys := batchLines(dir, "deploys"); len(deploys) != 3 {
		t.Fatal("expected three deployments", deploys)
	}
}

func TestBatchGroupSetupFailureStaysConfined(t *testing.T) {
	// The broken api submission fails the shared api candidate. Both api
	// members are isolated and requeued; the web pair is never blamed,
	// delayed by the failure or isolated, and still ships on its turn.
	p, s, dir, ids := groupFixture(t, "web first", "web second", "api good", "api broken")
	batchDrain(t, p, s)
	web, apiGood := ids[0:2], ids[2]
	byID := map[int64]ledger.Work{}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		byID[id] = w
	}
	if byID[web[0]].Candidate != byID[web[1]].Candidate {
		t.Fatal("web pair lost its shared candidate", byID[web[0]].Candidate, byID[web[1]].Candidate)
	}
	for _, id := range web {
		if byID[id].Stage != "live" || byID[id].Failures != 0 {
			t.Fatal("web did not ship untouched", byID[id])
		}
		if byID[id].Candidate == byID[apiGood].Candidate {
			t.Fatal("candidates must stay per environment", byID[id].Candidate, byID[apiGood].Candidate)
		}
	}
	apiBroken := ids[3]
	w, err := s.Preview(t.Context(), apiBroken)
	if err != nil || w.Stage == "live" || w.Failures == 0 {
		t.Fatal("broken api item shipped", w, err)
	}
	isolated := map[int64]bool{}
	state, err := s.State(t.Context())
	for _, e := range state.Events {
		isolated[e.WorkID] = isolated[e.WorkID] || e.Action == "isolate"
	}
	if err != nil || !isolated[apiGood] || !isolated[apiBroken] || isolated[web[0]] || isolated[web[1]] {
		t.Fatal("isolation left its group", isolated, err)
	}
	// The web pair still shared exactly one deployment despite the api
	// failure: one for the web pair, one for the api good item's solo run.
	if deploys := batchLines(dir, "deploys"); len(deploys) != 2 {
		t.Fatal("expected web shared deploy and api good solo deploy", deploys)
	}
}

func TestBatchGroupsMultipleLanes(t *testing.T) {
	// Interleaved compatible jobs across two environments with explicit
	// lanes: each environment pairs on its own turn and both groups fit in
	// the lane budget without ever sharing a candidate.
	p, s, dir, ids := groupFixture(t, "web first", "api first", "web second", "api second")
	p.TestLanes = 2
	batchDrain(t, p, s)
	web, api := []int64{ids[0], ids[2]}, []int64{ids[1], ids[3]}
	byID := map[int64]ledger.Work{}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		byID[id] = w
	}
	for id, w := range byID {
		if w.Stage != "live" || w.Failures != 0 {
			t.Fatal("did not ship", id, w.Stage, w.Failures)
		}
	}
	if byID[web[0]].Candidate == "" || byID[web[0]].Candidate != byID[web[1]].Candidate {
		t.Fatal("web pair did not share a candidate", byID[web[0]].Candidate, byID[web[1]].Candidate)
	}
	if byID[api[0]].Candidate == "" || byID[api[0]].Candidate != byID[api[1]].Candidate {
		t.Fatal("api pair did not share a candidate", byID[api[0]].Candidate, byID[api[1]].Candidate)
	}
	if byID[web[0]].Candidate == byID[api[0]].Candidate {
		t.Fatal("the two environments shared a candidate")
	}
	// One shared test and deployment per environment.
	if tests := batchLines(dir, "tests"); len(tests) != 2 {
		t.Fatal("expected two test runs", tests)
	}
	if deploys := batchLines(dir, "deploys"); len(deploys) != 2 {
		t.Fatal("expected two deployments", deploys)
	}
}
