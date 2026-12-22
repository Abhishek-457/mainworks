package main

import (
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

const coverageSample = `{"featureMap":[{"name":"Invoices","flows":[
{"name":"Download an invoice","steps":["Sign in as a customer","Open Invoices","Select Download on the latest invoice"],"expected":"A PDF of that customer's invoice downloads","proofs":["invoice-download"],"tests":[
{"level":"unit","path":"internal/invoice/pdf_test.go","scenario":"Rendering an invoice returns a PDF for its owner"},
{"level":"integration","path":"internal/invoice/download_test.go","scenario":"Another customer receives 404 for the invoice"},
{"level":"e2e","path":"e2e/invoice-download.spec.ts","scenario":"Download saves the latest invoice PDF"}]},
{"name":"List invoices","steps":["Open Invoices"],"expected":"Invoices are listed newest first","proofs":["invoice-list"]},
{"name":"Print","steps":["Open Invoices","Print"],"expected":"A print layout opens","tests":[{"level":"unit","path":"internal/invoice/print_test.go","scenario":"Print layout fits A4"}]},
{"name":"Bad level","steps":["x"],"expected":"y","tests":[{"level":"smoke","path":"level_test.go","scenario":"s"}]},
{"name":"Escape","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"../outside_test.go","scenario":"s"}]},
{"name":"Git dir","steps":["x"],"expected":"y","tests":[{"level":"unit","path":".git/hooks/pre-commit","scenario":"s"}]},
{"name":"No steps","expected":"y","tests":[{"level":"unit","path":"nosteps_test.go","scenario":"s"}]},
{"name":"Extra field","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"extra_test.go","scenario":"s","approve":true}]},
{"name":"Blank scenario","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"blank_test.go","scenario":" "}]},
{"name":"Empty tests","steps":["x"],"expected":"y","tests":[]},
{"name":"Dup A","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"shared_test.go","scenario":"a"}]},
{"name":"Dup B","steps":["x"],"expected":"y","tests":[{"level":"e2e","path":"shared_test.go","scenario":"b"}]},
{"name":"Linked","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"link_test.go","scenario":"s"}]},
{"name":"Directory","steps":["x"],"expected":"y","tests":[{"level":"unit","path":"internal/invoice","scenario":"s"}]}]}]}`

var coverageInvalid = []string{"Bad level", "Escape", "Git dir", "No steps", "Extra field", "Blank scenario", "Empty tests", "Dup A", "Dup B"}

func coverageGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// coverageRepo returns an empty bare repository and a work tree that pushes to its main.
func coverageRepo(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	repo, work := filepath.Join(root, "repo.git"), filepath.Join(root, "work")
	coverageGit(t, root, "init", "-q", "--bare", "-b", "main", repo)
	coverageGit(t, root, "init", "-q", "-b", "main", work)
	return repo, work
}

// A value starting with -> becomes a symlink to the rest.
func coverageCommit(t *testing.T, work, repo string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		file := filepath.Join(work, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		var err error
		if target, ok := strings.CutPrefix(body, "->"); ok {
			err = os.Symlink(target, file)
		} else {
			err = os.WriteFile(file, []byte(body), 0600)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	coverageGit(t, work, "add", "-A")
	coverageGit(t, work, "commit", "-qm", "change")
	coverageGit(t, work, "push", "-q", repo, "HEAD:refs/heads/main")
}

var coverageFiles = map[string]string{
	"internal/invoice/pdf_test.go":   "package invoice\n",
	"internal/invoice/print_test.go": "package invoice\n",
	"link_test.go":                   "->internal/invoice/pdf_test.go",
}

func coverageStore(t *testing.T, url, key, repo string) *ledger.Store {
	t.Helper()
	s, err := ledger.Open(t.Context(), url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.RequiredProofs = []string{"project-gate"}
	if err = s.Bind(t.Context(), repo); err != nil {
		t.Fatal(err)
	}
	return s
}

func coverageMapFile(t *testing.T, body string) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "product.json")
	if err := os.WriteFile(file, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

func coverageFind(t *testing.T, r coverageReport, name string) coverageFlow {
	t.Helper()
	for _, f := range r.Flows {
		if f.Flow == name {
			return f
		}
	}
	t.Fatalf("flow %q not reported", name)
	return coverageFlow{}
}

func coverageWorkItems(t *testing.T, s *ledger.Store) []ledger.Work {
	t.Helper()
	st, err := s.State(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return st.Work
}

func TestCoverageMapValidation(t *testing.T) {
	flows, err := readCoverageMap(coverageMapFile(t, coverageSample))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"Download an invoice": "pending", "List invoices": "unplanned", "Print": "pending", "Linked": "pending", "Directory": "pending"}
	for _, name := range coverageInvalid {
		want[name] = "invalid"
	}
	if len(flows) != len(want) {
		t.Fatal(len(flows), len(want))
	}
	for _, f := range flows {
		if want[f.Flow] != f.Status {
			t.Errorf("%s: %s %s", f.Flow, f.Status, f.Reason)
		}
	}
	for _, bad := range []string{"", filepath.Join(t.TempDir(), "absent.json"), coverageMapFile(t, "{")} {
		if _, err := readCoverageMap(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestCoverageTestPaths(t *testing.T) {
	for _, p := range []string{"a_test.go", "internal/x/y_test.go", "e2e/flow.spec.ts", "tests/[id].test.ts"} {
		if !safeTestPath(p) {
			t.Error(p)
		}
	}
	for _, p := range []string{"", " ", "/abs_test.go", "../up_test.go", "a/../b_test.go", "./a_test.go", "a//b_test.go", "a/", ".", ".git/config", "x/.GIT/hooks", "a\\b_test.go", " a_test.go", "a\x00b", "a\nb"} {
		if safeTestPath(p) {
			t.Errorf("accepted %q", p)
		}
	}
}

func TestCoverageDryRunApplyAndRepeat(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	repo, work := coverageRepo(t)
	coverageCommit(t, work, repo, coverageFiles)
	mapFile := coverageMapFile(t, coverageSample)
	s := coverageStore(t, url, rand.Text(), repo)

	dry, err := coverage(ctx, s, mapFile, false)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"Download an invoice": "missing", "List invoices": "unplanned", "Print": "files-present", "Linked": "blocked", "Directory": "blocked"}
	for _, name := range coverageInvalid {
		want[name] = "invalid"
	}
	for name, status := range want {
		if f := coverageFind(t, dry, name); f.Status != status || len(f.Work) != 0 {
			t.Errorf("%s: %+v", name, f)
		}
	}
	var files []string
	for _, test := range coverageFind(t, dry, "Download an invoice").Tests {
		files = append(files, test.Level+"="+test.File)
	}
	if strings.Join(files, ",") != "unit=present,integration=missing,e2e=missing" || len(dry.Revision) < 40 || dry.Applied {
		t.Fatal(files, dry.Revision)
	}
	if len(coverageWorkItems(t, s)) != 0 {
		t.Fatal("dry run created work")
	}

	// Paused dispatch skips apply entirely.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	paused, err := coverage(ctx, s, mapFile, true)
	if err != nil || !paused.Paused || coverageFind(t, paused, "Download an invoice").Status != "missing" || len(coverageWorkItems(t, s)) != 0 {
		t.Fatal("paused apply created work", err)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}

	applied, err := coverage(ctx, s, mapFile, true)
	if err != nil {
		t.Fatal(err)
	}
	items := coverageWorkItems(t, s)
	if len(items) != 1 {
		t.Fatalf("expected one test-writing item, got %+v", items)
	}
	w := items[0]
	flow := coverageFind(t, applied, "Download an invoice")
	if flow.Status != "planned" || len(flow.Work) != 1 || flow.Work[0].ID != w.ID || flow.Work[0].Stage != "ready" || flow.Work[0].LastCheck != "" || w.Goal != flow.Goal {
		t.Fatalf("%+v %+v", flow, w)
	}
	// Required project gates are inherited. The flow's Validator proofs are not test code.
	if !slices.Equal(w.Proofs, []string{"project-gate"}) || w.Stage != "ready" || w.Title != "Add integration, e2e tests for Invoices: Download an invoice" {
		t.Fatalf("%+v", w)
	}
	for _, text := range []string{"internal/invoice/download_test.go", "Another customer receives 404 for the invoice", "e2e/invoice-download.spec.ts", "Download saves the latest invoice PDF", "1. Sign in as a customer", "3. Select Download on the latest invoice", "A PDF of that customer's invoice downloads", "existing fakes", "Never skip"} {
		if !strings.Contains(w.Criteria, text) {
			t.Errorf("criteria lack %q", text)
		}
	}
	if strings.Contains(w.Criteria, "pdf_test.go") || strings.Contains(w.Criteria, dry.Revision) {
		t.Error("criteria name a present file or the scanned revision")
	}
	if f := coverageFind(t, applied, "Print"); f.Status != "files-present" || len(f.Work) != 0 {
		t.Fatal("present files were planned or treated as passing", f)
	}

	// Repeat scans, unrelated main changes and partial delivery reuse the goal.
	for _, change := range []map[string]string{nil, {"README.md": "unrelated\n"}, {"internal/invoice/download_test.go": "package invoice\n"}} {
		if change != nil {
			coverageCommit(t, work, repo, change)
		}
		again, err := coverage(ctx, s, mapFile, true)
		if err != nil {
			t.Fatal(err)
		}
		f := coverageFind(t, again, "Download an invoice")
		if f.Status != "planned" || f.Goal != flow.Goal || len(f.Work) != 1 || f.Work[0].ID != w.ID || len(coverageWorkItems(t, s)) != 1 {
			t.Fatalf("duplicate work after %v: %+v", change, f)
		}
	}
}

func TestCoverageConcurrentApply(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	repo, work := coverageRepo(t)
	coverageCommit(t, work, repo, coverageFiles)
	mapFile := coverageMapFile(t, coverageSample)
	key := rand.Text()
	stores := make([]*ledger.Store, 8)
	for i := range stores {
		stores[i] = coverageStore(t, url, key, repo)
	}
	reports := make([]coverageReport, len(stores))
	errs := make([]error, len(stores))
	var wg sync.WaitGroup
	for i, s := range stores {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reports[i], errs[i] = coverage(ctx, s, mapFile, true)
		}()
	}
	wg.Wait()
	items := coverageWorkItems(t, stores[0])
	if len(items) != 1 {
		t.Fatalf("concurrent scans created %d items", len(items))
	}
	for i, r := range reports {
		if errs[i] != nil {
			t.Fatal(errs[i])
		}
		if f := coverageFind(t, r, "Download an invoice"); len(f.Work) != 1 || f.Work[0].ID != items[0].ID {
			t.Fatalf("scan %d: %+v", i, f)
		}
	}
}

func TestCoverageRefusesUnreadableGit(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	mapFile := coverageMapFile(t, coverageSample)
	empty, _ := coverageRepo(t)
	for _, repo := range []string{t.TempDir(), empty} {
		s := coverageStore(t, url, rand.Text(), repo)
		if _, err := coverage(ctx, s, mapFile, true); err == nil {
			t.Fatalf("%s: scanned without a readable main", repo)
		}
		if _, err := coverage(ctx, s, coverageMapFile(t, "{"), true); err == nil {
			t.Fatal("accepted an unreadable feature map")
		}
		if items := coverageWorkItems(t, s); len(items) != 0 {
			t.Fatalf("created work without a readable main: %+v", items)
		}
	}
}
