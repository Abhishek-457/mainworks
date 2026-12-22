package gitops

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTreeModes(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	_, head := submit(t, repo, base, "a", "first")
	modes, err := TreeModes(ctx, repo, head, []string{"a", "*", "missing"})
	check(t, err)
	if len(modes) != 1 || modes["a"] != "100644" {
		t.Fatalf("unexpected modes %v", modes)
	}
	if _, err = TreeModes(ctx, repo, "HEAD", []string{"a"}); err == nil {
		t.Fatal("accepted a symbolic revision")
	}
	if _, err = TreeModes(ctx, t.TempDir(), head, []string{"a"}); err == nil {
		t.Fatal("accepted a directory that is not a bare repository")
	}
}

// A plain ls-tree hides a directory entry when its children are requested in
// the same call. TreeModes must still report the directory, so callers can
// tell a directory from a missing path.
func TestTreeModesDirectoryWithChildren(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	dir := filepath.Join(t.TempDir(), "builder")
	check(t, Checkout(ctx, repo, base, dir))
	for name, body := range map[string]string{"top.txt": "top\n", "pkg/invoice/a_test.go": "package invoice\n", "pkg/invoice/b_test.go": "package invoice\n"} {
		path := filepath.Join(dir, name)
		check(t, os.MkdirAll(filepath.Dir(path), 0700))
		check(t, os.WriteFile(path, []byte(body), 0600))
	}
	mustGit(t, dir, "add", "-A")
	mustGit(t, dir, "commit", "-qm", "tree with a package directory")
	head, err := Submit(ctx, repo, dir, base)
	check(t, err)

	modes, err := TreeModes(ctx, repo, head, []string{"pkg/invoice", "pkg/invoice/a_test.go", "top.txt", "missing"})
	check(t, err)
	want := map[string]string{"pkg/invoice": "040000", "pkg/invoice/a_test.go": "100644", "top.txt": "100644"}
	if len(modes) != len(want) {
		t.Fatalf("got %v, want %v", modes, want)
	}
	for path, mode := range want {
		if modes[path] != mode {
			t.Errorf("%s: got %q, want %q", path, modes[path], mode)
		}
	}
	if _, ok := modes["missing"]; ok {
		t.Error("reported a missing path")
	}
}
