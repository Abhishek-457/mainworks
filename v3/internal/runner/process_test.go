package runner

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"mainworks.local/v3/internal/ledger"
)

// File locks disappear on process exit, including children awaiting reaping.
func TestBuilderReleasesChildrenOnExit(t *testing.T) {
	p, _ := fixture(t)
	for _, exit := range []int{0, 75} {
		lock := filepath.Join(t.TempDir(), "child")
		p.Builder = fmt.Sprintf(`exec 3>%q
flock -n 3
sleep 10 >&3 2>&3 &
exit %d`, lock, exit)
		a := ledger.Assignment{Work: ledger.Work{ID: int64(exit + 1), Stage: "building"}}
		// A successful shell with no commit is rejected after cleanup.
		var r ledger.Result
		if err := p.execute(t.Context(), a, &r); err == nil {
			t.Fatal("unexpected success")
		}
		if _, err := os.Stat(lock); err != nil {
			t.Fatal(err)
		}
		if err := exec.Command("flock", "-w", "1", lock, "true").Run(); err != nil {
			t.Fatalf("child still running after shell exit %d: %v", exit, err)
		}
	}
}
