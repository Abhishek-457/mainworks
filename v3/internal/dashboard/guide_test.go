package dashboard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
)

// guideRepo is a bare repository with main and a work tree that pushes to it.
type guideRepo struct{ repo, work string }

func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(args, err, string(out))
	}
}

func newGuideRepo(t *testing.T) guideRepo {
	dir := t.TempDir()
	g := guideRepo{filepath.Join(dir, "repo.git"), filepath.Join(dir, "work")}
	gitIn(t, dir, "init", "-q", "--bare", "-b", "main", g.repo)
	gitIn(t, dir, "init", "-q", "-b", "main", g.work)
	return g
}

// commit puts text in AGENTS.md on main, a symlink when link is set, or no file when text is empty.
func (g guideRepo) commit(t *testing.T, text string, link bool) {
	t.Helper()
	path := filepath.Join(g.work, "AGENTS.md")
	os.Remove(path)
	if link {
		if err := os.Symlink("README.md", path); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
	} else if text != "" {
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	gitIn(t, g.work, "add", "-A")
	gitIn(t, g.work, "commit", "-q", "--allow-empty", "-m", "guide")
	gitIn(t, g.work, "push", "-q", g.repo, "HEAD:refs/heads/main")
}

type guideView struct {
	Revision, Blob, Text                string
	Missing, Withheld, Editable, Secret bool
}

func guideServer(g GuideService) func(method, body string) *httptest.ResponseRecorder {
	m := http.NewServeMux()
	RegisterGuide(m, g)
	return func(method, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/guide", strings.NewReader(body))
		if body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		m.ServeHTTP(w, r)
		return w
	}
}

func readGuide(t *testing.T, w *httptest.ResponseRecorder) guideView {
	t.Helper()
	var v guideView
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	return v
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// proposals records created work items in place of the ledger.
func proposals(created *[]string) func(context.Context, string, string) (int64, error) {
	return func(_ context.Context, title, criteria string) (int64, error) {
		*created = append(*created, title+"\n"+criteria)
		return int64(len(*created)), nil
	}
}

func TestGuideOperatorAndSharedViews(t *testing.T) {
	g := newGuideRepo(t)
	g.commit(t, "# Guide\n<script>alert(1)</script>\n", false)
	var created []string
	operator := guideServer(GuideService{Repo: g.repo, Operator: true, Create: proposals(&created)})
	w := operator("GET", "")
	v := readGuide(t, w)
	if len(v.Revision) != 40 || v.Blob == "" || !strings.Contains(v.Text, "alert(1)") || !v.Editable || v.Missing || strings.Contains(w.Body.String(), "<script>") {
		t.Fatal(w.Body.String())
	}
	// Without opt-in the read-only dashboard shows the revision and withholds the text.
	shared := guideServer(GuideService{Repo: g.repo})
	w = shared("GET", "")
	if s := readGuide(t, w); !s.Withheld || s.Text != "" || s.Editable || s.Revision != v.Revision || strings.Contains(w.Body.String(), "alert") {
		t.Fatal(w.Body.String())
	}
	if w := shared("POST", `{"base":"","rev":"","text":"x"}`); w.Code == 200 || len(created) != 0 {
		t.Fatal("shared dashboard accepted an edit", w.Code)
	}
	// The operator opts in to one reviewed blob. A changed guide needs a new review.
	approved := guideServer(GuideService{Repo: g.repo, Shared: []string{v.Blob}})
	if s := readGuide(t, approved("GET", "")); s.Withheld || !strings.Contains(s.Text, "alert(1)") || s.Editable {
		t.Fatal("approved guide withheld", s)
	}
	g.commit(t, "# Guide\nChanged.\n", false)
	if s := readGuide(t, approved("GET", "")); !s.Withheld || s.Text != "" {
		t.Fatal("unreviewed guide shared", s)
	}
	// A credential is never shared, and even the operator listener withholds
	// its text and blob.
	g.commit(t, "# Guide\ntoken = abcdefghijklmnop\n", false)
	secret := readGuide(t, operator("GET", ""))
	if !secret.Secret || secret.Text != "" || secret.Blob != "" || secret.Editable {
		t.Fatal("credential text exposed")
	}
	// The flagged response carries no text and no blob to share.
	if w := operator("GET", ""); strings.Contains(w.Body.String(), "abcdefgh") || strings.Contains(w.Body.String(), `"blob"`) {
		t.Fatal("credential response leaks", w.Body.String())
	}
	g.commit(t, "# Guide\nSecret guide.\n", false)
	again := readGuide(t, operator("GET", ""))
	if again.Secret || !strings.Contains(again.Text, "Secret guide.") {
		t.Fatal(again)
	}
}

func TestGuideProposal(t *testing.T) {
	g := newGuideRepo(t)
	g.commit(t, "# Guide\nOld rule.\n", false)
	drafts := t.TempDir()
	var created []string
	operator := guideServer(GuideService{Repo: g.repo, Operator: true, Drafts: drafts, Create: proposals(&created)})
	v := readGuide(t, operator("GET", ""))
	post := func(base, rev, text string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"base": base, "rev": rev, "text": text})
		return operator("POST", string(body))
	}
	draft := "# Guide\nPrivate new rule.\n"
	if w := post(v.Blob, v.Revision, draft); w.Code != 200 || !strings.Contains(w.Body.String(), `"id":1`) {
		t.Fatal(w.Code, w.Body.String())
	}
	digest := sha256Hex(draft)
	// The ledger gets an ordinary revision-bound item that names the draft, never its text.
	if len(created) != 1 || strings.Contains(created[0], "Private new rule") || !strings.Contains(created[0], digest) ||
		!strings.Contains(created[0], v.Revision) || !strings.Contains(created[0], v.Blob) {
		t.Fatal(created)
	}
	path := filepath.Join(drafts, digest+".md")
	data, err := os.ReadFile(path)
	info, statErr := os.Stat(path)
	if err != nil || statErr != nil || string(data) != draft || info.Mode().Perm() != 0o600 {
		t.Fatal("draft not kept privately", err, statErr)
	}
	// Refusals create nothing.
	for _, w := range []*httptest.ResponseRecorder{
		post(v.Blob, v.Revision, "  "),
		post(v.Blob, v.Revision, "# Guide\nOld rule."),
		post(v.Blob, v.Revision, "Deploy key\n-----BEGIN OPENSSH PRIVATE KEY-----\n"),
		operator("POST", `{"base":"`+v.Blob+`","rev":"`+v.Revision+`","text":"x","path":"/etc/passwd"}`),
	} {
		if w.Code != 400 {
			t.Fatal("accepted", w.Code, w.Body.String())
		}
	}
	// A main revision other than the one loaded makes the edit stale, even
	// when the base blob still matches.
	if w := post(v.Blob, v.Revision[:39], draft); w.Code != 409 {
		t.Fatal("revision-bound edit accepted", w.Code, w.Body.String())
	}
	// A stale base is refused once main's guide changes.
	g.commit(t, "# Guide\nNewer rule.\n", false)
	if w := post(v.Blob, v.Revision, draft); w.Code != 409 || !strings.Contains(w.Body.String(), "Reload") {
		t.Fatal("stale edit accepted", w.Code)
	}
	if len(created) != 1 {
		t.Fatal(created)
	}
	// Main advancing without changing AGENTS.md also makes the edit stale.
	current := readGuide(t, operator("GET", ""))
	gitIn(t, g.work, "commit", "-q", "--allow-empty", "-m", "unrelated")
	gitIn(t, g.work, "push", "-q", g.repo, "HEAD:refs/heads/main")
	if w := post(current.Blob, current.Revision, "# Guide\nEdited elsewhere.\n"); w.Code != 409 || !strings.Contains(w.Body.String(), "Reload") {
		t.Fatal("edit on moved main accepted", w.Code, w.Body.String())
	}
	if len(created) != 1 {
		t.Fatal(created)
	}
	// Without a private draft directory nothing is proposed.
	private := guideServer(GuideService{Repo: g.repo, Operator: true, Create: proposals(&created)})
	current = readGuide(t, private("GET", ""))
	if w := private("POST", `{"base":"`+current.Blob+`","rev":"`+current.Revision+`","text":"# Another"}`); w.Code != 503 || len(created) != 1 {
		t.Fatal("proposed without a draft store", w.Code)
	}
	// A draft whose stored bytes are exactly GuideLimit is accepted and stays readable.
	store := guideServer(GuideService{Repo: g.repo, Operator: true, Drafts: drafts, Create: proposals(&created)})
	exact := "# Guide\n" + strings.Repeat("x", gitops.GuideLimit-9) + "\n"
	if len(exact) != gitops.GuideLimit {
		t.Fatal("boundary draft size", len(exact))
	}
	current = readGuide(t, store("GET", ""))
	if w := store("POST", `{"base":"`+current.Blob+`","rev":"`+current.Revision+`","text":`+strconv.Quote(exact)+`}`); w.Code != 200 {
		t.Fatal("boundary draft refused", w.Code, w.Body.String())
	}
	kept, err := os.ReadFile(filepath.Join(drafts, sha256Hex(exact)+".md"))
	if err != nil || len(kept) != gitops.GuideLimit {
		t.Fatal("boundary draft not stored", err, len(kept))
	}
	// One byte larger is refused.
	current = readGuide(t, store("GET", ""))
	if w := store("POST", `{"base":"`+current.Blob+`","rev":"`+current.Revision+`","text":`+strconv.Quote(strings.Repeat("y", gitops.GuideLimit))+`}`); w.Code != 400 {
		t.Fatal("oversized draft accepted", w.Code)
	}
	// A draft file whose bytes were replaced after a proposal is not accepted
	// again under the same digest. The next proposal with the same text fails
	// clearly instead of endorsing the changed bytes.
	tampered := "# Guide\nRevised draft.\n"
	latest := readGuide(t, store("GET", ""))
	if w := store("POST", `{"base":"`+latest.Blob+`","rev":"`+latest.Revision+`","text":`+strconv.Quote(tampered)+`}`); w.Code != 200 {
		t.Fatal("tamper setup refused", w.Code, w.Body.String())
	}
	sum := sha256.Sum256([]byte(tampered))
	tamperPath := filepath.Join(drafts, hex.EncodeToString(sum[:])+".md")
	if err := os.WriteFile(tamperPath, []byte("incomplete"), 0o600); err != nil {
		t.Fatal(err)
	}
	if w := store("POST", `{"base":"`+latest.Blob+`","rev":"`+latest.Revision+`","text":`+strconv.Quote(tampered)+`}`); w.Code == 200 {
		t.Fatal("accepted tampered draft bytes")
	}
	if kept, err := os.ReadFile(tamperPath); err != nil || string(kept) != "incomplete" {
		t.Fatal("tampered draft changed", err)
	}
	if len(created) == 1 {
		t.Fatal("tampered proposal created work", created)
	}
	// Removing the stale file lets the proposal through again.
	if err := os.Remove(tamperPath); err != nil {
		t.Fatal(err)
	}
	if w := store("POST", `{"base":"`+latest.Blob+`","rev":"`+latest.Revision+`","text":`+strconv.Quote(tampered)+`}`); w.Code != 200 {
		t.Fatal("retry after removing stale draft refused", w.Code, w.Body.String())
	}
}

// A proposal must reach the Builder checkout through the packaged consumer,
// with no per-project adapter: the draft lands on AGENTS.md only after the
// digest and the base blob check out.
func TestGuideProposalReachesBuilderCheckout(t *testing.T) {
	g := newGuideRepo(t)
	g.commit(t, "# Guide\nOld rule.\n", false)
	drafts := t.TempDir()
	var created []string
	operator := guideServer(GuideService{Repo: g.repo, Operator: true, Drafts: drafts, Create: proposals(&created)})
	v := readGuide(t, operator("GET", ""))
	body, _ := json.Marshal(map[string]string{"base": v.Blob, "rev": v.Revision, "text": "# Guide\nMerged rule.\n"})
	if w := operator("POST", string(body)); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	digest := sha256Hex("# Guide\nMerged rule.\n")
	draft := filepath.Join(drafts, digest+".md")
	// The builder checks out the reviewed base revision.
	checkout := filepath.Join(t.TempDir(), "checkout")
	if err := gitops.Checkout(context.Background(), g.repo, v.Revision, checkout); err != nil {
		t.Fatal(err)
	}
	// A base blob that the checkout does not carry refuses the copy.
	if err := gitops.ApplyGuide(draft, checkout, strings.Repeat("0", 40)); err == nil {
		t.Fatal("applied on a stale base")
	}
	// The reviewed base blob matches and the copy lands byte for byte.
	if err := gitops.ApplyGuide(draft, checkout, v.Blob); err != nil {
		t.Fatal(err)
	}
	kept, err := os.ReadFile(filepath.Join(checkout, "AGENTS.md"))
	if err != nil || string(kept) != "# Guide\nMerged rule.\n" {
		t.Fatal("draft not applied", err, string(kept))
	}
	if info, err := os.Lstat(filepath.Join(checkout, "AGENTS.md")); err != nil || !info.Mode().IsRegular() {
		t.Fatal("AGENTS.md is not a regular file", err)
	}
	// A draft renamed or refilled with other bytes is refused.
	misnamed := filepath.Join(drafts, "draft.md")
	if err := os.WriteFile(misnamed, []byte("# Guide\nMerged rule.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := gitops.ApplyGuide(misnamed, checkout, ""); err == nil {
		t.Fatal("accepted a misnamed draft")
	}
	// A symlink target refuses, both as draft and as destination.
	if err := os.Symlink(draft, filepath.Join(drafts, digest+"x.md")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if err := gitops.ApplyGuide(filepath.Join(drafts, digest+"x.md"), checkout, ""); err == nil {
		t.Fatal("applied a symlink draft")
	}
	// A base without AGENTS.md must stay without it.
	absent := newGuideRepo(t)
	absent.commit(t, "", false)
	var more []string
	absentOp := guideServer(GuideService{Repo: absent.repo, Operator: true, Drafts: drafts, Create: proposals(&more)})
	av := readGuide(t, absentOp("GET", ""))
	body, _ = json.Marshal(map[string]string{"base": "", "rev": av.Revision, "text": "# Created guide\n"})
	if w := absentOp("POST", string(body)); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	newDigest := sha256Hex("# Created guide\n")
	ac := filepath.Join(t.TempDir(), "empty")
	if err := gitops.Checkout(context.Background(), absent.repo, av.Revision, ac); err != nil {
		t.Fatal(err)
	}
	if err := gitops.ApplyGuide(filepath.Join(drafts, newDigest+".md"), ac, "-"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(ac, "AGENTS.md")); err != nil {
		t.Fatal("created guide missing", err)
	}
}

func TestGuideMissingAndLinked(t *testing.T) {
	g := newGuideRepo(t)
	g.commit(t, "", false)
	var created []string
	operator := guideServer(GuideService{Repo: g.repo, Operator: true, Drafts: t.TempDir(), Create: proposals(&created)})
	v := readGuide(t, operator("GET", ""))
	if !v.Missing || !v.Editable || v.Text != "" || v.Blob != "" {
		t.Fatal(v)
	}
	if v := readGuide(t, guideServer(GuideService{Repo: g.repo})("GET", "")); !v.Missing || v.Editable {
		t.Fatal(v)
	}
	if w := operator("POST", `{"base":"","rev":"`+v.Revision+`","text":"# New guide"}`); w.Code != 200 || len(created) != 1 {
		t.Fatal(w.Code, w.Body.String())
	}
	if !strings.Contains(created[0], "AGENTS.md is absent") {
		t.Fatal(created)
	}
	g.commit(t, "", true)
	for _, w := range []*httptest.ResponseRecorder{
		operator("GET", ""),
		guideServer(GuideService{Repo: g.repo, Shared: []string{"x"}})("GET", ""),
		operator("POST", `{"base":"","rev":"","text":"# New guide"}`),
	} {
		if w.Code != 409 || strings.Contains(w.Body.String(), "README") {
			t.Fatal("linked guide served", w.Code, w.Body.String())
		}
	}
}

func TestGuideLinks(t *testing.T) {
	file := filepath.Join(t.TempDir(), "map.json")
	if err := os.WriteFile(file, []byte(`{"productSpecURL":"/spec","styleGuideURL":"https://alice:private@example.org/style"}`), 0600); err != nil {
		t.Fatal(err)
	}
	body, err := ProductData(file)
	if err != nil || !strings.Contains(string(body), `"ProductSpecURL":"/spec"`) || strings.Contains(string(body), "private") || !strings.Contains(string(body), `href="/product/guide">Project guide`) {
		t.Fatal(err, body)
	}
}

// The page metadata must name every Product route, or the page script stops at startup.
func TestGuidePageMetadata(t *testing.T) {
	if !strings.Contains(string(reports), `'product/guide':[`) {
		t.Fatal("reports.html has no metadata for /product/guide")
	}
}
