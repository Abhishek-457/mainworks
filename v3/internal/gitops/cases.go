package gitops

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
)

// ReadMirror returns a local-only, read-only Git command runner for archived objects.
func ReadMirror(ctx context.Context, repo string) func(string, ...string) (string, error) {
	return func(input string, args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, "git", append([]string{"--git-dir=.", "--no-replace-objects", "-c", "core.hooksPath=/dev/null"}, args...)...)
		cmd.Dir = repo
		cmd.Env = []string{
			"PATH=" + os.Getenv("PATH"), "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1",
			"GIT_ALLOW_PROTOCOL=", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "LC_ALL=C",
		}
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.Output()
		if err != nil {
			return "", fmt.Errorf("mirror %s: %w", args[0], err)
		}
		return string(out), nil
	}
}

var caseID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)

// CaseProof binds a scenario to the exact bytes checked into a revision.
func CaseProof(ctx context.Context, repo, head, name string) string {
	id := strings.TrimPrefix(name, "e2e:")
	if !caseID.MatchString(id) || !fullID.MatchString(head) {
		return ""
	}
	read := ReadMirror(ctx, repo)
	entry, err := read("", "ls-tree", "--format=%(objectmode) %(objectname)", head, "--", "e2e/cases/"+id+".json")
	fields := strings.Fields(entry)
	// Git stores symlink targets as blobs too. Hash only a regular case file.
	if err != nil || len(fields) != 2 || (fields[0] != "100644" && fields[0] != "100755") {
		return ""
	}
	raw, err := read("", "cat-file", "blob", fields[1])
	var spec struct {
		ID    string
		Steps []json.RawMessage
	}
	if err != nil || json.Unmarshal([]byte(raw), &spec) != nil || spec.ID != id || len(spec.Steps) == 0 {
		return ""
	}
	return fmt.Sprintf("%s@sha256:%x", name, sha256.Sum256([]byte(raw)))
}
