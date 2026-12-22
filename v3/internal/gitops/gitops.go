// Package gitops integrates immutable commits in a trusted local bare repository.
// The caller owns authorization and binds approvals to the exact candidate ID.
package gitops

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const main = "refs/heads/main"

var (
	ErrStaleBase = errors.New("main changed, prepare and verify a new candidate")
	ErrConflict  = errors.New("merge conflict, update the builder branch")
	fullID       = regexp.MustCompile("^[0-9a-f]{40}([0-9a-f]{24})?$")
)

// Never inherit the coordinator's credentials, GIT_DIR, hooks or commit signing.
func run(ctx context.Context, dir, date string, args ...string) (string, error) {
	return runGit(ctx, dir, date, false, args...)
}

func runGit(ctx context.Context, dir, date string, hosted bool, args ...string) (string, error) {
	out, err := gitOutput(ctx, dir, date, hosted, args...)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// gitOutput keeps stdout when git exits nonzero, as merge-tree reports do.
func gitOutput(ctx context.Context, dir, date string, hosted bool, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{
		"--no-replace-objects", "-c", "core.hooksPath=/dev/null",
		"-c", "user.name=Mainworks", "-c", "user.email=coordinator@mainworks.invalid",
	}, args...)...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null"}
	if hosted {
		// Only the coordinator mirror has a trusted SSH wrapper, outside its tree.
		cmd.Env = append(cmd.Env, "GIT_ALLOW_PROTOCOL=ssh", "GIT_SSH_VARIANT=ssh", "GIT_SSH="+filepath.Clean(dir)+".ssh")
	} else {
		cmd.Env = append(cmd.Env, "GIT_ALLOW_PROTOCOL=file")
	}
	if date != "" {
		cmd.Env = append(cmd.Env, "GIT_AUTHOR_DATE="+date, "GIT_COMMITTER_DATE="+date)
	}
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var failed *exec.ExitError
	if errors.As(err, &failed) {
		return out, fmt.Errorf("git %s: %w: %s", args[0], err, strings.TrimSpace(string(failed.Stderr)))
	}
	return out, err
}

func git(ctx context.Context, dir string, args ...string) (string, error) {
	return run(ctx, dir, "", args...)
}

// Require a bare repository at this exact path, never a discovered parent.
func bare(ctx context.Context, repo string) error {
	if !filepath.IsAbs(repo) {
		return errors.New("expected an absolute local repository path")
	}
	result, err := git(ctx, repo, "--git-dir=.", "rev-parse", "--is-bare-repository")
	if err != nil {
		return err
	}
	if result != "true" {
		return errors.New("repository must be bare")
	}
	return nil
}

func commit(ctx context.Context, repo, id string) error {
	if !fullID.MatchString(id) {
		return errors.New("expected a full commit ID")
	}
	kind, err := git(ctx, repo, "cat-file", "-t", id)
	if err != nil {
		return err
	}
	if kind != "commit" {
		return fmt.Errorf("%s is not a commit", id)
	}
	return nil
}

func Base(ctx context.Context, repo string) (string, error) {
	if err := bare(ctx, repo); err != nil {
		return "", err
	}
	return git(ctx, repo, "rev-parse", "--verify", main)
}

// Landed reports whether a revision is already an ancestor of main. A
// candidate that landed when an earlier member merged keeps a running review
// or candidate validation useful: publication accepts it without moving
// main, so supervision must not stop it as obsolete.
func Landed(ctx context.Context, repo, id string) (bool, error) {
	if err := bare(ctx, repo); err != nil {
		return false, err
	}
	tip, err := Base(ctx, repo)
	if err != nil {
		return false, err
	}
	return ancestor(ctx, repo, id, tip)
}

// Checkout copies just this commit and its ancestry. No shared objects or
// persistent remotes tie the checkout to its source.
func Checkout(ctx context.Context, repo, sha, newDir string) error {
	if err := bare(ctx, repo); err != nil {
		return err
	}
	if err := commit(ctx, repo, sha); err != nil {
		return err
	}
	format := "sha1"
	if len(sha) == 64 {
		format = "sha256"
	}
	if err := os.Mkdir(newDir, 0700); err != nil {
		return err
	}
	if _, err := git(ctx, newDir, "init", "-q", "--object-format="+format); err != nil {
		return err
	}
	if err := fetch(ctx, newDir, repo, sha); err != nil {
		return err
	}
	_, err := git(ctx, newDir, "checkout", "-q", "--detach", sha)
	return err
}

func fetch(ctx context.Context, to, from, id string) error {
	_, err := git(ctx, to, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--", from, id)
	return err
}

func exitOne(err error) bool {
	var e *exec.ExitError
	return errors.As(err, &e) && e.ExitCode() == 1
}

func ancestor(ctx context.Context, repo, a, b string) (bool, error) {
	_, err := git(ctx, repo, "merge-base", "--is-ancestor", a, b)
	if exitOne(err) {
		return false, nil
	}
	return err == nil, err
}

// Submit records the Builder's committed HEAD. Main may have moved since base.
func Submit(ctx context.Context, repo, dir, base string) (string, error) {
	if err := bare(ctx, repo); err != nil {
		return "", err
	}
	if err := commit(ctx, repo, base); err != nil {
		return "", err
	}
	if !filepath.IsAbs(dir) {
		return "", errors.New("expected an absolute Builder checkout path")
	}
	head, err := git(ctx, dir, "--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return "", err
	}
	if err = fetch(ctx, repo, dir, head); err != nil {
		return "", err
	}
	ok, err := ancestor(ctx, repo, base, head)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("submitted HEAD does not descend from the assigned base")
	}
	if err = createRef(ctx, repo, "refs/mw/submissions/"+head, head); err != nil {
		return "", err
	}
	return head, nil
}

// Candidate computes the exact integration commit for verification without moving main.
func Candidate(ctx context.Context, repo, base, head string) (string, error) {
	tip, err := Base(ctx, repo)
	if err != nil {
		return "", err
	}
	if tip != base {
		return "", ErrStaleBase
	}
	return integrate(ctx, repo, base, head)
}

// CandidateOn integrates head onto an expected base commit that may still be
// ahead of main. The ordered merge queue uses it to verify speculative
// candidates on the exact expected predecessor commit; publication keeps the
// compare-and-swap that fences a chain that did not land.
func CandidateOn(ctx context.Context, repo, base, head string) (string, error) {
	if err := commit(ctx, repo, base); err != nil {
		return "", err
	}
	return integrate(ctx, repo, base, head)
}

// Ancestor reports whether a is an ancestor of (or equal to) b.
func Ancestor(ctx context.Context, repo, a, b string) (bool, error) {
	return ancestor(ctx, repo, a, b)
}

// integrate merges head onto base. Callers check main when required.
func integrate(ctx context.Context, repo, base, head string) (string, error) {
	if err := commit(ctx, repo, head); err != nil {
		return "", err
	}
	if ok, err := ancestor(ctx, repo, base, head); err != nil {
		return "", err
	} else if ok {
		return head, nil
	}
	if ok, err := ancestor(ctx, repo, head, base); err != nil {
		return "", err
	} else if ok {
		return base, nil
	}
	tree, err := git(ctx, repo, "merge-tree", "--write-tree", "--no-messages", base, head)
	if exitOne(err) {
		return "", ErrConflict
	}
	if err != nil {
		return "", err
	}
	// Pin the merge identity, message and clock so a restart gives the same SHA.
	times, err := git(ctx, repo, "log", "--no-walk=sorted", "--format=%ct", base, head)
	if err != nil {
		return "", err
	}
	date := "@" + strings.Fields(times)[0] + " +0000"
	candidate, err := run(ctx, repo, date, "commit-tree", tree, "-p", base, "-p", head, "-m", "Merge "+head)
	if err != nil {
		return "", err
	}
	// Keep a pending integration reachable across restarts and Git maintenance.
	return candidate, createRef(ctx, repo, "refs/mw/candidates/"+candidate, candidate)
}

func validateAdvance(ctx context.Context, repo, base, candidate string) error {
	for _, id := range []string{base, candidate} {
		if err := commit(ctx, repo, id); err != nil {
			return err
		}
	}
	ok, err := ancestor(ctx, repo, base, candidate)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("candidate does not fast-forward main")
	}
	return nil
}

// Publish is a fast-forward compare-and-swap. A retry may arrive after
// another approved change has advanced main even further.
func Publish(ctx context.Context, repo, base, candidate string) error {
	tip, err := Base(ctx, repo)
	if err != nil {
		return err
	}
	if err = validateAdvance(ctx, repo, base, candidate); err != nil {
		return err
	}
	if tip == base {
		_, err = git(ctx, repo, "update-ref", "--no-deref", main, candidate, base)
		if err == nil {
			return nil
		}
		latest, readErr := Base(ctx, repo)
		if readErr != nil || latest == base {
			return err
		}
		tip = latest
	}
	if landed, err := ancestor(ctx, repo, candidate, tip); landed || err != nil {
		return err
	}
	return ErrStaleBase
}

func createRef(ctx context.Context, repo, ref, id string) error {
	_, err := git(ctx, repo, "update-ref", "--no-deref", ref, id, "")
	if err != nil {
		if old, e := git(ctx, repo, "rev-parse", "--verify", ref); e == nil && old == id {
			return nil
		}
	}
	return err
}

// Release creates an immutable lightweight tag for a commit already on main.
func Release(ctx context.Context, repo, candidate, tag string) error {
	tip, err := Base(ctx, repo)
	if err != nil {
		return err
	}
	ref := "refs/tags/" + tag
	if err = validateRelease(ctx, repo, candidate, tip, ref); err != nil {
		return err
	}
	return createRef(ctx, repo, ref, candidate)
}

func validateRelease(ctx context.Context, repo, candidate, tip, ref string) error {
	if err := commit(ctx, repo, candidate); err != nil {
		return err
	}
	ok, err := ancestor(ctx, repo, candidate, tip)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("cannot release a commit outside main")
	}
	_, err = git(ctx, repo, "check-ref-format", ref)
	return err
}
