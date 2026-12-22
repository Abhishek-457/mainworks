package runner

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
)

func TestMigrationSandbox(t *testing.T) {
	requireSandbox(t)
	p, _ := fixture(t)
	root := t.TempDir()
	p.Registry = filepath.Join(root, "accounts")
	p.ScenarioProducer = filepath.Join(root, "producer")
	p.BuilderAccounts = []string{"b"}
	p.ReviewAccounts = []string{"r"}
	p.MigrationChecks = map[string]string{"test": `grep -qx pinned /dependencies; test ! -w /dependencies; test "$(id -un)" = runner; touch /tmp/first /scratch/first`}
	p.TestRunner = `test ! -f /tmp/first; test ! -e /scratch/first; grep -qx pinned /dependencies; test "$(df -k --output=size /tmp | tail -1 | tr -d ' ')" = 1048576`
	path := filepath.Join(root, "project.json")
	load := func() (Project, string, error) {
		data, _ := json.Marshal(p)
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path)
	}
	_, base, err := load()
	if err != nil {
		t.Fatal(err)
	}
	deps := filepath.Join(root, "bundle")
	disk := t.TempDir()
	p.MigrationSandbox = &MigrationSandbox{Dependencies: deps, TempMiB: 1024, ScratchRoot: disk}
	if _, _, err = load(); err == nil {
		t.Fatal("accepted an unpinned file")
	}
	data := []byte("pinned\n")
	p.MigrationSandbox.SHA256 = fmt.Sprintf("%x", sha256.Sum256(data))
	if err = os.WriteFile(deps, data, 0600); err != nil {
		t.Fatal(err)
	}
	project, key, err := load()
	if err != nil || key == base {
		t.Fatalf("sandbox missing from policy: %v", err)
	}
	head, err := project.Base(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	a := ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head, ResumedFrom: "GY-1", SourceChecks: []string{"test"}}}
	var r ledger.Result
	if err = project.execute(t.Context(), a, &r); err != nil {
		t.Fatalf("%v %s", err, r.Detail)
	}
	if files, err := os.ReadDir(disk); err != nil || len(files) != 0 {
		t.Fatalf("scratch cleanup: %v %v", files, err)
	}
	if err = os.WriteFile(deps, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	r = ledger.Result{}
	if err = project.execute(t.Context(), a, &r); err == nil || !strings.Contains(err.Error(), "SHA256 mismatch") || r.Outcome == "failed" {
		t.Fatalf("modified bundle: %v %s", err, r.Outcome)
	}
}
