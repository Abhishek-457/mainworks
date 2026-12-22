package dashboard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"mainworks.local/v3/internal/gitops"
)

// GuideService serves AGENTS.md at main for Product → Project guide. Repository text
// reaches the private operator listener. The read-only dashboard shows only
// blobs the operator reviewed and listed in Shared. An edit becomes an
// ordinary work item. Its draft stays in the private Drafts directory.
type GuideService struct {
	Repo     string
	Operator bool
	Shared   []string
	Drafts   string
	Create   func(ctx context.Context, title, criteria string) (int64, error)
}

// Obvious credentials are never shared and never proposed.
var credential = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bsk-[A-Za-z0-9_-]{20,}|[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]+@|(?i:\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"]?[^\s'"]{8,})`)

func RegisterGuide(m *http.ServeMux, g GuideService) {
	m.HandleFunc("GET /api/guide", g.view)
	if g.Operator && g.Create != nil {
		m.HandleFunc("POST /api/guide", g.propose)
	}
}

func (g GuideService) view(w http.ResponseWriter, r *http.Request) {
	rev, blob, text, err := gitops.ReadGuide(r.Context(), g.Repo)
	if err != nil {
		guideReadError(w, err)
		return
	}
	secret := credential.MatchString(text)
	out := map[string]any{"revision": rev}
	switch {
	case blob == "":
		out["missing"] = true
	// A credential-bearing guide is flagged, but its text and blob are never
	// returned, not even on the private operator listener.
	case secret:
		out["secret"] = true
	case g.Operator:
		out["blob"], out["text"] = blob, text
	case slices.Contains(g.Shared, blob):
		out["text"] = text
	default:
		out["withheld"] = true
	}
	if g.Operator && g.Create != nil && !secret {
		out["editable"] = true
	}
	body, err := json.Marshal(out)
	if err != nil {
		guideError(w, http.StatusInternalServerError, "Guide unavailable. Reload the page.")
		return
	}
	write(w, "application/json", body)
}

func (g GuideService) propose(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Base string `json:"base"`
		// Rev is the main commit the draft was made against. Binding it, not
		// only the AGENTS.md blob, refuses edits when main advanced without
		// changing the guide.
		Rev  string `json:"rev"`
		Text string `json:"text"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8*gitops.GuideLimit))
	dec.DisallowUnknownFields()
	if r.Header.Get("Content-Type") != "application/json" || dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
		guideError(w, http.StatusBadRequest, "Send the base, the main revision and the guide text as JSON.")
		return
	}
	text := strings.TrimSpace(in.Text)
	// The stored draft carries one trailing newline, so it must also fit.
	if text == "" || len(text)+1 > gitops.GuideLimit || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		guideError(w, http.StatusBadRequest, "Enter the guide text, up to 256 KiB.")
		return
	}
	if credential.MatchString(text) {
		guideError(w, http.StatusBadRequest, "Remove the credential from the draft, then preview again.")
		return
	}
	rev, blob, current, err := gitops.ReadGuide(r.Context(), g.Repo)
	if err != nil {
		guideReadError(w, err)
		return
	}
	// The edit is stale when AGENTS.md changed on main or when main itself
	// advanced after the page was loaded.
	if in.Base != blob || in.Rev != rev {
		guideError(w, http.StatusConflict, "Main has a newer guide. Reload the page and redo your edit.")
		return
	}
	if blob != "" && text == strings.TrimSpace(current) {
		guideError(w, http.StatusBadRequest, "The draft matches the guide on main. Nothing to submit.")
		return
	}
	digest, err := saveDraft(g.Drafts, text+"\n")
	if err != nil {
		guideError(w, http.StatusServiceUnavailable, "Set MW_GUIDE_DRAFTS on mw operator to a private directory, then retry.")
		return
	}
	replaced := "AGENTS.md is absent"
	if blob != "" {
		replaced = "AGENTS.md is blob " + blob
	}
	criteria := "Replace AGENTS.md at the repository root, byte for byte, with the operator's private guide draft " + digest + ".md (sha256 " + digest + "). " +
		"Base main " + rev + ", where " + replaced + ". If AGENTS.md on your base differs, stop and report a stale base. " +
		"Keep AGENTS.md a regular file and change no other file. The Code Reviewer confirms the sha256 of AGENTS.md."
	id, err := g.Create(r.Context(), "Update the project guide (AGENTS.md)", criteria)
	if err != nil {
		guideError(w, http.StatusServiceUnavailable, "Unable to confirm change. Refresh before retrying.")
		return
	}
	body, _ := json.Marshal(map[string]any{"ok": true, "id": id})
	write(w, "application/json", body)
}

// saveDraft keeps the draft only in the operator's private directory, named
// by its sha256, with mode 0600. Relative or linked directories are refused.
// An existing draft under the same digest must already hold these exact
// bytes; different bytes under a digest are refused so a stale or tampered
// file is never quietly accepted as this proposal.
func saveDraft(dir, text string) (string, error) {
	info, err := os.Lstat(dir)
	if !filepath.IsAbs(dir) || err != nil || !info.IsDir() {
		return "", errors.New("expected an absolute, real draft directory")
	}
	sum := sha256.Sum256([]byte(text))
	digest := hex.EncodeToString(sum[:])
	path := filepath.Join(dir, digest+".md")
	if old, err := os.Lstat(path); err == nil {
		if !old.Mode().IsRegular() {
			return "", errors.New("draft path is not a regular file")
		}
		if kept, err := os.ReadFile(path); err != nil || string(kept) != text {
			return "", errors.New("a different draft already exists under " + digest + "; remove it, then retry")
		}
		return digest, nil
	}
	f, err := os.CreateTemp(dir, ".draft-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(text); err == nil {
		err = f.Chmod(0o600)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(f.Name(), path)
	}
	return digest, err
}

func guideReadError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, gitops.ErrGuideNotFile):
		guideError(w, http.StatusConflict, "AGENTS.md on main is a link or directory. Replace it with a regular file through a work item.")
	case errors.Is(err, gitops.ErrGuideTooLarge):
		guideError(w, http.StatusConflict, "AGENTS.md on main is over 256 KiB. Shorten it through a work item.")
	default:
		guideError(w, http.StatusServiceUnavailable, "Guide unavailable. Check the project repository, then reload.")
	}
}

func guideError(w http.ResponseWriter, code int, message string) {
	body, _ := json.Marshal(map[string]string{"error": message})
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	w.Write(body)
}
