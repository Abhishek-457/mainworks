package gitops

import (
	"os"
	"path/filepath"
	"testing"
)

// Git C-quotes names with quotes or non-ASCII bytes in a custom ls-tree
// format. TreeModes must still find such committed files, or coverage
// would plan work for files that already exist.
func TestTreeModesQuotedNames(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	dir := filepath.Join(t.TempDir(), "builder")
	check(t, Checkout(ctx, repo, base, dir))
	names := []string{"ünïcode_test.go", `we"ird_test.go`, `sub dir/back\slash_test.go`, "tab\tname_test.go"}
	for _, name := range names {
		path := filepath.Join(dir, name)
		check(t, os.MkdirAll(filepath.Dir(path), 0700))
		check(t, os.WriteFile(path, []byte("package x\n"), 0600))
	}
	mustGit(t, dir, "add", "-A")
	mustGit(t, dir, "commit", "-qm", "odd names")
	head, err := Submit(ctx, repo, dir, base)
	check(t, err)

	modes, err := TreeModes(ctx, repo, head, append(names, "absent_test.go", "sub dir"))
	check(t, err)
	if len(modes) != len(names)+1 || modes["sub dir"] != "040000" {
		t.Fatalf("got %v", modes)
	}
	for _, name := range names {
		if modes[name] != "100644" {
			t.Errorf("%q: got %q, want 100644", name, modes[name])
		}
	}
}
