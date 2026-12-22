package gitops

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
)

// GuideLimit caps the project guide that Mainworks reads or proposes.
const GuideLimit = 256 << 10

var (
	ErrGuideNotFile  = errors.New("AGENTS.md on main is not a regular file")
	ErrGuideTooLarge = errors.New("AGENTS.md on main is too large")
	ErrGuideDigest   = errors.New("guide draft is not named and filled with its own sha256 digest")
)

// ReadGuide returns main and the fixed path AGENTS.md at main, read from
// committed objects only. A missing file returns an empty blob. Links,
// directories and submodules are refused. Nothing is executed or checked out.
// The committed bytes are returned exactly; no whitespace is trimmed.
func ReadGuide(ctx context.Context, repo string) (rev, blob, text string, err error) {
	if rev, err = Base(ctx, repo); err != nil {
		return "", "", "", err
	}
	modes, err := TreeModes(ctx, repo, rev, []string{"AGENTS.md"})
	if err != nil {
		return "", "", "", err
	}
	switch modes["AGENTS.md"] {
	case "":
		return rev, "", "", nil
	case "100644", "100755":
	default:
		return "", "", "", ErrGuideNotFile
	}
	if blob, err = git(ctx, repo, "rev-parse", "--verify", rev+":AGENTS.md"); err != nil {
		return "", "", "", err
	}
	data, err := Blob(ctx, repo, rev, "AGENTS.md", GuideLimit)
	if errors.Is(err, ErrTooLarge) {
		return "", "", "", ErrGuideTooLarge
	}
	if err != nil {
		return "", "", "", err
	}
	return rev, blob, string(data), nil
}

var digestName = regexp.MustCompile(`^[0-9a-f]{64}\.md$`)

// ApplyGuide is the packaged consumer for an approved guide proposal. A
// trusted Builder wrapper calls it with the operator's private draft
// $MW_GUIDE_DRAFTS/<digest>.md and its checkout. The draft must be a regular
// file whose name is its own sha256 digest and whose bytes hash to it. When
// base is not empty it must be the checkout's committed AGENTS.md blob, or
// empty when base is "-", so a stale checkout refuses the copy. AGENTS.md in
// the checkout may be absent; a link or directory refuses. The copy replaces
// AGENTS.md with the draft bytes as a regular file and touches nothing else.
func ApplyGuide(draft, checkout, base string) error {
	info, err := os.Lstat(draft)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !digestName.MatchString(filepath.Base(draft)) {
		return ErrGuideDigest
	}
	data, err := os.ReadFile(draft)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != filepath.Base(draft)[:64] {
		return ErrGuideDigest
	}
	target := filepath.Join(checkout, "AGENTS.md")
	if old, err := os.Lstat(target); err == nil && !old.Mode().IsRegular() {
		return ErrGuideNotFile
	}
	if base != "" {
		stale := errors.New("checkout AGENTS.md is not the reviewed base; stop and report a stale base")
		if base == "-" {
			// "-" means AGENTS.md was absent on the reviewed base.
			if _, err := git(context.Background(), checkout, "cat-file", "-e", "HEAD:AGENTS.md"); err == nil {
				return stale
			}
		} else if current, err := git(context.Background(), checkout, "rev-parse", "--verify", "--quiet", "HEAD:AGENTS.md"); err != nil || current != base {
			return stale
		}
	}
	f, err := os.CreateTemp(checkout, ".agents-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(f.Name(), 0o644); err != nil {
		return err
	}
	return os.Rename(f.Name(), target)
}
