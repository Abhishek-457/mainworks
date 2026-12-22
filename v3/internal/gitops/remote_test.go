package gitops

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPublishRemote(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	remote := filepath.Join(t.TempDir(), "remote.git")
	mustGit(t, repo, "clone", "--bare", "--no-local", repo, remote)
	_, a := submit(t, repo, base, "a", "first")
	_, b := submit(t, repo, base, "b", "second")
	if PublishRemote(ctx, repo, remote, base, "HEAD") == nil ||
		PublishRemote(ctx, repo, remote, a, b) == nil {
		t.Fatal("accepted invalid candidate")
	}
	check(t, PublishRemote(ctx, repo, remote, base, a))
	check(t, PublishRemote(ctx, repo, remote, base, a))
	if got := mustGit(t, remote, "for-each-ref", "--format=%(refname) %(objectname)"); got != main+" "+a {
		t.Fatalf("unexpected publication: %s", got)
	}
	merge, err := Candidate(ctx, repo, a, b)
	check(t, err)
	// Even a fast-forward from the current tip needs the exact approved base.
	for _, id := range []string{b, merge} {
		if err = PublishRemote(ctx, repo, remote, base, id); !errors.Is(err, ErrStaleBase) {
			t.Fatalf("expected stale base, got %v", err)
		}
	}
	if mustGit(t, remote, "rev-parse", main) != a {
		t.Fatal("stale publication advanced remote")
	}
	// Simulate losing the acknowledgement, then another writer advancing.
	check(t, fetch(ctx, remote, repo, merge))
	check(t, Publish(ctx, remote, a, merge))
	_, later := submit(t, remote, merge, "c", "later")
	check(t, Publish(ctx, remote, merge, later))
	check(t, PublishRemote(ctx, repo, remote, a, merge))
	for _, dir := range []string{repo, remote} {
		if mustGit(t, dir, "rev-parse", main) != later {
			t.Fatal("retry lost later publication")
		}
	}
	mustGit(t, remote, "update-ref", main, a, later)
	if _, err = SyncMain(ctx, repo, remote); err == nil || mustGit(t, repo, "rev-parse", main) != later {
		t.Fatal("accepted remote rewind")
	}
}

func TestRemoteScope(t *testing.T) {
	repo, base := project(t)
	other, _ := project(t)
	link := filepath.Join(t.TempDir(), "alias")
	check(t, os.Symlink(other, link))
	for _, bad := range []string{"origin", "https://example.invalid/repo", repo, link, t.TempDir()} {
		if err := PublishRemote(t.Context(), repo, bad, base, base); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestRemoteRefFailureAndContention(t *testing.T) {
	ctx := t.Context()
	remote, base := project(t)
	mirror := func() string {
		dir := filepath.Join(t.TempDir(), "mirror.git")
		mustGit(t, remote, "clone", "--bare", "--no-local", remote, dir)
		return dir
	}
	left, right := mirror(), mirror()
	_, a := submit(t, left, base, "a", "first")
	_, b := submit(t, right, base, "b", "second")

	// Transferring objects alone must never count as publication.
	lock := filepath.Join(remote, main+".lock")
	check(t, os.WriteFile(lock, nil, 0600))
	err := PublishRemote(ctx, left, remote, base, a)
	if err == nil || errors.Is(err, ErrStaleBase) {
		t.Fatalf("expected retryable ref lock failure: %v", err)
	}
	for _, dir := range []string{left, remote} {
		if mustGit(t, dir, "rev-parse", main) != base {
			t.Fatal("failed publication changed main")
		}
	}
	check(t, os.Remove(lock))

	results := make(chan error, 2)
	go func() { results <- PublishRemote(ctx, left, remote, base, a) }()
	go func() { results <- PublishRemote(ctx, right, remote, base, b) }()
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, ErrStaleBase) {
		t.Fatalf("expected one winner and one stale approval: %v, %v", first, second)
	}
	winner := mustGit(t, remote, "rev-parse", main)
	if winner != a && winner != b {
		t.Fatalf("unexpected winner %s", winner)
	}
	for _, dir := range []string{left, right} {
		tip, err := SyncMain(ctx, dir, remote)
		check(t, err)
		if tip != winner {
			t.Fatal("mirror did not converge")
		}
	}
}

// Exercise the SSH transport without contacting GitHub or reading a key.
func TestHostedPublication(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	remote := filepath.Join(t.TempDir(), "target.git")
	mustGit(t, repo, "clone", "--bare", "--no-local", repo, remote)
	_, candidate := submit(t, repo, base, "hosted", "one")
	const origin = "git@github.com:example/project.git"
	if _, err := SyncMain(ctx, repo, origin); err == nil {
		t.Fatal("missing transport must fail closed")
	}
	wrapper := "#!/bin/sh\nset -eu\ncd '" + remote + "'\n" + `
test -z "${SSH_AUTH_SOCK:-}"
case "$*" in
 *"git@github.com git-upload-pack 'example/project.git'") exec git-upload-pack . ;;
 *"git@github.com git-receive-pack 'example/project.git'") exec git-receive-pack . ;;
 *) exit 2 ;;
esac
`
	check(t, os.WriteFile(repo+".ssh", []byte(wrapper), 0700))
	t.Setenv("SSH_AUTH_SOCK", "sentinel")
	hook := filepath.Join(remote, "hooks", "pre-receive")
	const tag = "mw-1"
	const ref = "refs/tags/" + tag
	if err := ReleaseRemote(ctx, repo, origin, candidate, tag); err == nil {
		t.Fatal("tagged a candidate outside remote main")
	}
	check(t, os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0700))
	if err := PublishRemote(ctx, repo, origin, base, candidate); err == nil || errors.Is(err, ErrStaleBase) {
		t.Fatalf("policy rejection misclassified %v", err)
	}
	for _, path := range []string{remote, repo} {
		if mustGit(t, path, "rev-parse", main) != base {
			t.Fatal("rejected push moved main")
		}
	}
	check(t, os.Remove(hook))
	check(t, PublishRemote(ctx, repo, origin, base, candidate))
	check(t, PublishRemote(ctx, repo, origin, base, candidate))
	check(t, os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0700))
	if err := ReleaseRemote(ctx, repo, origin, candidate, tag); err == nil {
		t.Fatal("release succeeded despite server rejection")
	}
	for _, dir := range []string{repo, remote} {
		if got := mustGit(t, dir, "tag", "--list"); got != "" {
			t.Fatalf("rejected tag appeared in %s: %s", dir, got)
		}
	}
	check(t, os.Remove(hook))
	mustGit(t, remote, "-c", "user.name=Test", "-c", "user.email=test@localhost", "tag", "-am", "annotated", tag, candidate)
	conflict := mustGit(t, remote, "rev-parse", ref)
	if err := ReleaseRemote(ctx, repo, origin, candidate, tag); err == nil {
		t.Fatal("accepted an annotated tag as the exact lightweight tag")
	}
	if got := mustGit(t, remote, "rev-parse", ref); got != conflict {
		t.Fatalf("release rewrote remote tag from %s to %s", conflict, got)
	}
	mustGit(t, remote, "update-ref", "-d", ref, conflict)
	// Exercise the protected-tag contract on this disposable receive-pack.
	check(t, os.WriteFile(hook, []byte(`#!/bin/sh
while read old new ref; do
 case "$ref" in
  refs/tags/mw-*) test "$old" = 0000000000000000000000000000000000000000 || exit 1 ;;
 esac
done
`), 0700))
	check(t, ReleaseRemote(ctx, repo, origin, candidate, tag))
	for _, spec := range []string{"+" + base + ":" + ref, ":" + ref} {
		if _, err := transport(ctx, repo, origin, "push", "--", origin, spec); err == nil {
			t.Fatal("test server accepted a change to a protected release tag")
		}
		if mustGit(t, remote, "rev-parse", ref) != candidate {
			t.Fatal("protected revision changed")
		}
	}
	// Simulate a crash after remote publication and before the mirror write.
	mustGit(t, repo, "update-ref", "-d", ref, candidate)
	check(t, ReleaseRemote(ctx, repo, origin, candidate, tag))
	for _, dir := range []string{repo, remote} {
		if got := mustGit(t, dir, "rev-parse", ref); got != candidate {
			t.Fatalf("release tag in %s points to %s", dir, got)
		}
	}
	_, next := submit(t, remote, candidate, "hosted2", "two")
	check(t, Publish(ctx, remote, candidate, next))
	got, err := SyncMain(ctx, repo, origin)
	check(t, err)
	if got != next || mustGit(t, repo, "rev-parse", main) != next {
		t.Fatal("remote update not fetched")
	}
}
