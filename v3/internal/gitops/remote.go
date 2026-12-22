package gitops

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var github = regexp.MustCompile(`^git@github\.com:[A-Za-z0-9][-A-Za-z0-9]*/[A-Za-z0-9_][-A-Za-z0-9_.]*\.git$`)

func IsGitHub(remote string) bool { return github.MatchString(remote) }

func transport(ctx context.Context, repo, remote string, args ...string) (string, error) {
	return runGit(ctx, repo, "", IsGitHub(remote), args...)
}

func remoteTip(ctx context.Context, repo, remote string) (string, error) {
	if IsGitHub(remote) {
		out, err := transport(ctx, repo, remote, "ls-remote", "--exit-code", "--refs", remote, main)
		if err != nil {
			return "", err
		}
		id, ref, _ := strings.Cut(out, "\t")
		if !fullID.MatchString(id) || ref != main {
			return "", errors.New("expected one main branch")
		}
		return id, nil
	}
	if !filepath.IsAbs(remote) {
		return "", errors.New("expected an absolute remote repository path")
	}
	path, err := filepath.EvalSymlinks(remote)
	if err != nil {
		return "", err
	}
	local, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return "", err
	}
	if path != remote || path == local {
		return "", errors.New("remote must be a distinct canonical repository path")
	}
	return Base(ctx, remote)
}

// SyncMain advances the coordinator's mirror without ever resetting it.
// Divergence, a remote rewind or a concurrent local update requires a retry
// or operator reconciliation. Never fall back to a cached base on failure.
func SyncMain(ctx context.Context, repo, remote string) (string, error) {
	local, err := Base(ctx, repo)
	if err != nil {
		return "", err
	}
	tip, err := remoteTip(ctx, repo, remote)
	if err != nil {
		return "", err
	}
	if tip != local {
		if _, err = transport(ctx, repo, remote, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--", remote, tip); err != nil {
			return "", err
		}
		if err = Publish(ctx, repo, local, tip); err != nil {
			return "", fmt.Errorf("syncing remote main: %w", err)
		}
	}
	return tip, nil
}

// PublishRemote transfers only the approved commit and its history. The
// destination performs the same atomic old-ID check as local publication.
// A crash between the two ref updates is recoverable from remote main.
func PublishRemote(ctx context.Context, repo, remote, base, candidate string) error {
	if err := bare(ctx, repo); err != nil {
		return err
	}
	if err := validateAdvance(ctx, repo, base, candidate); err != nil {
		return err
	}
	tip, err := remoteTip(ctx, repo, remote)
	if err != nil {
		return err
	}
	if tip == base {
		local, err := Base(ctx, repo)
		if err != nil {
			return err
		}
		if local != base {
			return ErrStaleBase
		}
		// validateAdvance already proved fast-forward ancestry. The explicit
		// lease also rejects another writer moving main within that history.
		_, pushErr := transport(ctx, repo, remote, "push", "--porcelain", "--no-follow-tags", "--force-with-lease="+main+":"+base, "--", remote, candidate+":"+main)
		if pushErr != nil {
			current, readErr := remoteTip(ctx, repo, remote)
			if readErr != nil || current == base {
				return pushErr
			}
			// A concurrent push or lost acknowledgment requires reconciliation.
		}
	}
	// A later main counts as success only if it contains the exact commit.
	tip, err = SyncMain(ctx, repo, remote)
	if err != nil {
		return err
	}
	landed, err := ancestor(ctx, repo, candidate, tip)
	if err != nil {
		return err
	}
	if !landed {
		return ErrStaleBase
	}
	return nil
}

// ReleaseRemote creates the tag on the publication target before recording it
// in the mirror. A retry can repair the mirror after a successful remote write.
func ReleaseRemote(ctx context.Context, repo, remote, candidate, tag string) error {
	tip, err := SyncMain(ctx, repo, remote)
	if err != nil {
		return err
	}
	ref := "refs/tags/" + tag
	if err = validateRelease(ctx, repo, candidate, tip, ref); err != nil {
		return err
	}
	old, err := git(ctx, repo, "rev-parse", "--verify", "--quiet", ref)
	if err == nil && old != candidate {
		return fmt.Errorf("local release tag %s already points to %s", ref, old)
	}
	var exit *exec.ExitError
	if err != nil && (!errors.As(err, &exit) || exit.ExitCode() != 1) {
		return err
	}

	// An empty lease requires an absent ref, including when another writer
	// races this push. After failure only the exact lightweight tag counts.
	_, pushErr := transport(ctx, repo, remote, "push", "--porcelain", "--no-follow-tags",
		"--force-with-lease="+ref+":", "--", remote, candidate+":"+ref)
	if pushErr != nil {
		out, readErr := transport(ctx, repo, remote, "ls-remote", "--refs", "--", remote, ref)
		if readErr != nil || out != candidate+"\t"+ref {
			return fmt.Errorf("publishing release tag %s: %w", ref, pushErr)
		}
	}
	return createRef(ctx, repo, ref, candidate)
}
