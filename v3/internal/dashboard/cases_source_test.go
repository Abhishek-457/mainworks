package dashboard

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func caseGitIn(t *testing.T, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.com",
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func jsonLiteral(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// caseFixture is a real bare repository holding case definitions at
// several revisions. Every commit is pushed, and the bare repository is
// checked to hold it, so a failure below is about the definition itself.
type caseFixture struct {
	bare, revision, argvRevision, hugeRevision, head string
}

func buildCaseFixture(t *testing.T) caseFixture {
	t.Helper()
	root := t.TempDir()
	work := filepath.Join(root, "src")
	f := caseFixture{bare: filepath.Join(root, "repo.git")}
	caseGitIn(t, "init", "-q", "--bare", "--initial-branch=main", f.bare)
	caseGitIn(t, "init", "-q", "--initial-branch=main", work)
	caseGitIn(t, "-C", work, "remote", "add", "origin", f.bare)
	dir := filepath.Join(work, "e2e", "cases")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	commit := func(message string, files map[string]string) string {
		for name, body := range files {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		caseGitIn(t, "-C", work, "add", "-A")
		caseGitIn(t, "-C", work, "commit", "-q", "-m", message)
		caseGitIn(t, "-C", work, "push", "-q", "origin", "HEAD:refs/heads/main")
		revision := caseGitIn(t, "-C", work, "rev-parse", "HEAD")
		caseGitIn(t, "--git-dir="+f.bare, "cat-file", "-e", revision+"^{commit}")
		return revision
	}
	demo := func(description string) string {
		return `{"id":"demo-flow","title":"Demo","description":` + jsonLiteral(t, description) + `,"steps":[
{"kind":"command","name":"seed two blockers","run":"node --import tsx scripts/e2e-seed.mjs --secret hunter2","timeoutSeconds":60},
{"kind":"http","name":"the board keeps both blockers in Blocked","method":"GET","path":"/api/board?token=secret","status":200,
 "body":{"expectedRevision":1,"reason":"internal"},"headers":{"Authorization":"Bearer header-secret"},"expect":[{"path":"groups.blocked","includes":{"key":"GY-E"}}]},
{"kind":"http","name":"the aged blocker clears with the unblock","method":"POST","path":"/api/work/GY-E/unblock","status":200}]}`
	}
	f.revision = commit("demo", map[string]string{
		"demo-flow.json": demo("The served board keeps blockers in one blocked group.\n\nA second paragraph explains why."),
	})
	f.argvRevision = commit("argv and mismatch", map[string]string{
		"argv-case.json": `{"id":"argv-case","description":["First paragraph.","Second paragraph."],"steps":[
{"kind":"command","name":"seed with argv","run":["node","scripts/seed.mjs","--token","argv-secret"],"env":{"API_KEY":"env-secret"}},
{"kind":"http","name":"create item","method":"post","path":{"template":"/api/items?key=path-secret"},"headers":["Bearer header-secret"],"body":[1,2],"status":201,"expect":{"observed":"raw-observation"}},
{"kind":"http","name":42,"method":"GET /evil","status":"200"},
"not an object",
{"kind":"rm -rf /","name":"odd kind","status":200.5}]}`,
		"wrong-id.json": `{"id":"someone-else","description":"Not this case","steps":[]}`,
	})
	f.hugeRevision = commit("huge", map[string]string{
		"huge-case.json": `{"id":"huge-case","description":` + jsonLiteral(t, strings.Repeat("x", maxDefinitionBytes+4096)) + `,"steps":[{"kind":"http","name":"ok","method":"GET","status":200}]}`,
	})
	f.head = commit("head", map[string]string{
		"demo-flow.json": demo("The definition changed on HEAD, so the recorded revision must still serve the older text."),
	})
	return f
}

func fixtureCases(f caseFixture) []map[string]any {
	return []map[string]any{
		{"id": "demo-flow", "title": "Demo", "target": "uat", "runs": 3, "result": "pass", "sha": f.revision, "passRate": 1.0},
		{"id": "argv-case", "title": "Argv", "target": "uat", "runs": 2, "result": "pass", "sha": f.argvRevision},
		{"id": "wrong-id", "title": "Mismatch", "target": "uat", "runs": 1, "result": "fail", "sha": f.argvRevision},
		{"id": "missing-definition", "title": "Gone", "target": "uat", "runs": 1, "sha": f.revision,
			"source": map[string]any{"revision": f.revision, "description": "injected-secret", "steps": []any{map[string]any{"name": "injected-step"}}}},
		{"id": "never-run", "title": "Never run", "target": "uat", "runs": 0},
		{"id": "bad-revision", "title": "Bad", "target": "uat", "runs": 1, "sha": "HEAD"},
		{"id": "short-revision", "title": "Short", "target": "uat", "runs": 1, "sha": f.revision[:12]},
		{"id": "huge-case", "title": "Huge", "target": "uat", "runs": 1, "sha": f.hugeRevision},
		{"id": "registry-only", "title": "Registry", "runs": 2, "result": "pass",
			"source": map[string]any{"revision": f.revision, "description": "registry-secret"}},
	}
}

func writeArchive(t *testing.T, bare string, cases []map[string]any) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cases.json")
	data := jsonLiteral(t, map[string]any{"projectRepo": bare, "repository": "org/app", "takenAt": "2026-12-13T22:19:36Z", "window": 50, "cases": cases})
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func serveCaseArchive(t *testing.T, bare string, cases []map[string]any) (string, map[string]archivedCase) {
	t.Helper()
	m := http.NewServeMux()
	RegisterCases(m, writeArchive(t, bare, cases), "org/app", bare)
	w := httptest.NewRecorder()
	m.ServeHTTP(w, httptest.NewRequest("GET", "/api/case-archive", nil))
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	var payload struct{ Cases []archivedCase }
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	byID := map[string]archivedCase{}
	for _, c := range payload.Cases {
		byID[c.ID] = c
	}
	if len(byID) != len(cases) {
		t.Fatal(w.Body.String())
	}
	return w.Body.String(), byID
}

func unavailable(c archivedCase) bool {
	return c.Source != nil && c.Source.Unavailable && c.Source.Revision == "" && c.Source.Description == "" && len(c.Source.Steps) == 0
}

func TestCaseArchiveEnrichesDefinitions(t *testing.T) {
	f := buildCaseFixture(t)
	body, byID := serveCaseArchive(t, f.bare, fixtureCases(f))
	demo := byID["demo-flow"]
	if demo.PassRate == nil || demo.Runs != 3 || demo.Source == nil || demo.Source.Unavailable {
		t.Fatal(body)
	}
	// The definition is served from the recorded revision, not HEAD.
	if demo.Source.Revision != f.revision || f.revision == f.head {
		t.Fatalf("revision %q", demo.Source.Revision)
	}
	if demo.Source.Description != "The served board keeps blockers in one blocked group.\n\nA second paragraph explains why." {
		t.Fatalf("description %q", demo.Source.Description)
	}
	want := []caseStep{
		{Name: "seed two blockers", Kind: "command"},
		{Name: "the board keeps both blockers in Blocked", Kind: "http", Method: "GET", Status: intPtr(200)},
		{Name: "the aged blocker clears with the unblock", Kind: "http", Method: "POST", Status: intPtr(200)},
	}
	assertSteps(t, demo.Source.Steps, want)
	argv := byID["argv-case"]
	if argv.Source == nil || argv.Source.Unavailable || argv.Source.Description != "First paragraph.\n\nSecond paragraph." {
		t.Fatal(body)
	}
	// Discarded fields of any JSON type never fail the parse.
	assertSteps(t, argv.Source.Steps, []caseStep{
		{Name: "seed with argv", Kind: "command"},
		{Name: "create item", Kind: "http", Method: "POST", Status: intPtr(201)},
		{Kind: "http"},
		{Name: "odd kind"},
	})
	for _, id := range []string{"wrong-id", "missing-definition", "never-run", "bad-revision", "short-revision", "huge-case"} {
		if c := byID[id]; !unavailable(c) || c.Title == "" {
			t.Fatalf("%s must read as Definition unavailable and keep its stats:\n%s", id, body)
		}
	}
	if byID["missing-definition"].Runs != 1 || byID["wrong-id"].Result != "fail" {
		t.Fatal(body)
	}
	if byID["registry-only"].Source != nil {
		t.Fatal(body)
	}
	for _, secret := range []string{"tsx", "e2e-seed", "hunter2", "timeoutSeconds", "/api/", "token=", "expectedRevision", "groups.blocked", "GY-E",
		"Bearer", "header-secret", "argv-secret", "env-secret", "path-secret", "raw-observation", "/evil", "rm -rf", "Not this case",
		"injected-secret", "injected-step", "registry-secret", "changed on HEAD", "xxxxxxxx"} {
		if strings.Contains(body, secret) {
			t.Fatalf("response leaks %q:\n%s", secret, body)
		}
	}
}

func intPtr(n int) *int { return &n }

func assertSteps(t *testing.T, got, want []caseStep) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("steps %+v", got)
	}
	for i := range want {
		g, w := got[i], want[i]
		if g.Name != w.Name || g.Kind != w.Kind || g.Method != w.Method || (g.Status == nil) != (w.Status == nil) || (g.Status != nil && *g.Status != *w.Status) {
			t.Fatalf("step %d: got %+v want %+v", i, g, w)
		}
	}
}

func TestCaseArchiveRejectsOversizedBlob(t *testing.T) {
	f := buildCaseFixture(t)
	// The bare repository holds the commit and the blob really exceeds the
	// cap, so the unavailable result below comes from the size check.
	size, err := strconv.Atoi(caseGitIn(t, "--git-dir="+f.bare, "cat-file", "-s", f.hugeRevision+":e2e/cases/huge-case.json"))
	if err != nil || size <= maxDefinitionBytes {
		t.Fatal(size, err)
	}
	if s := readCaseDefinition(f.bare, "demo-flow", f.hugeRevision); s == nil || s.Unavailable || s.Revision != f.hugeRevision {
		t.Fatalf("a definition within the cap at the same revision must load: %+v", s)
	}
	if s := readCaseDefinition(f.bare, "huge-case", f.hugeRevision); s == nil || !s.Unavailable {
		t.Fatalf("oversized blob must read as unavailable: %+v", s)
	}
	body, byID := serveCaseArchive(t, f.bare, []map[string]any{{"id": "huge-case", "title": "Huge", "target": "uat", "runs": 1, "sha": f.hugeRevision}})
	if !unavailable(byID["huge-case"]) || byID["huge-case"].Runs != 1 {
		t.Fatal(body)
	}
}

func TestCaseArchiveUnboundHasNoDefinitions(t *testing.T) {
	f := buildCaseFixture(t)
	path := writeArchive(t, f.bare, fixtureCases(f))
	for _, args := range [][2]string{{"org/other", f.bare}, {"org/app", ""}, {"org/app", "/elsewhere"}} {
		m := http.NewServeMux()
		RegisterCases(m, path, args[0], args[1])
		w := httptest.NewRecorder()
		m.ServeHTTP(w, httptest.NewRequest("GET", "/api/case-archive", nil))
		if w.Code != 503 || strings.Contains(w.Body.String(), "demo-flow") {
			t.Fatal(args, w.Code, w.Body.String())
		}
	}
}

func TestCaseDefinitionGuards(t *testing.T) {
	f := buildCaseFixture(t)
	for _, c := range [][2]string{{"", f.revision}, {"../escape", f.revision}, {"e2e/cases/demo-flow", f.revision}, {"demo-flow", "HEAD"}, {"demo-flow", ""}, {"demo-flow", f.revision[:39]}, {"demo-flow", strings.Repeat("0", 40)}} {
		if s := readCaseDefinition(f.bare, c[0], c[1]); s == nil || !s.Unavailable {
			t.Fatalf("%q at %q must be unavailable", c[0], c[1])
		}
	}
	if s := readCaseDefinition("", "demo-flow", f.revision); s == nil || !s.Unavailable {
		t.Fatal("an unbound repository must be unavailable")
	}
	if s := readCaseDefinition(f.bare, "demo-flow", f.revision); s == nil || s.Unavailable {
		t.Fatal("the recorded revision must load")
	}
}

// TestFixtureDashboardServer serves the project dashboard backed by a real
// temporary Git repository. It runs only when DASHBOARD_FIXTURE_ADDR is
// set; tests/case-source.cjs drives a browser against it.
func TestFixtureDashboardServer(t *testing.T) {
	addr := os.Getenv("DASHBOARD_FIXTURE_ADDR")
	if addr == "" {
		t.Skip("set DASHBOARD_FIXTURE_ADDR to serve the browser fixture")
	}
	f := buildCaseFixture(t)
	mapPath := filepath.Join(t.TempDir(), "map.json")
	if err := os.WriteFile(mapPath, []byte(`{"repository":"org/app","featureMap":[{"name":"Board","url":"/board"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	m := http.NewServeMux()
	if err := RegisterProject(m, mapPath, writeArchive(t, f.bare, fixtureCases(f)), "", f.bare); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("fixture dashboard serving http://%s/product/quality", addr)
	if err := http.Serve(listener, m); err != nil {
		t.Log(err)
	}
}
