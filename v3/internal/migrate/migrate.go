// Package migrate verifies V2 backups for rehearsal and private archival.
// Nothing in the inventory authorizes an execution, approval or release.
package migrate

import (
	"bufio"
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

//go:embed backup.mjs
var reader string

type inventory struct {
	Digest string
	Schema int
	Rows   map[string]int
	Work   []struct {
		ID, Key  string
		Assigned bool
	}
	Checks []struct {
		ID, Outcome, Head string
		WorkID            string `json:"work_id"`
	}
}

func (v inventory) report() (map[string]any, error) {
	n, ok := v.Rows["work_items"]
	if !ok || n != len(v.Work) || v.Rows["worker_checks"] != len(v.Checks) {
		return nil, errors.New("missing work_items or mismatched projected row counts")
	}
	ids, keys, checks := map[string]bool{}, map[string]bool{}, map[string]bool{}
	held, pending, missingHeads := 0, 0, 0
	for _, w := range v.Work {
		if ids[w.ID] || keys[w.Key] {
			return nil, errors.New("duplicate work ID or key")
		}
		ids[w.ID], keys[w.Key] = true, true
		if w.Assigned {
			held++
		}
	}
	for _, c := range v.Checks {
		if checks[c.ID] || !ids[c.WorkID] {
			return nil, errors.New("duplicate check or missing work item")
		}
		checks[c.ID] = true
		if c.Head == "" {
			missingHeads++
		}
		if c.Outcome == "pending" {
			pending++
		}
	}
	omitted := map[string]int{}
	for name, count := range v.Rows {
		if name != "work_items" && name != "worker_checks" {
			omitted[name] = count
		}
	}
	_, present := v.Rows["worker_checks"]
	return map[string]any{
		"mode": "quarantine", "schema": v.Schema, "digest": v.Digest, "work_items": n, "held_assignments": held,
		"worker_checks_present": present, "worker_checks": len(v.Checks), "pending_checks": pending, "checks_without_head": missingHeads,
		"omitted_tables": omitted,
	}, nil
}

func project(r io.Reader) ([]byte, error) {
	raw, _, err := projectForInventory(r, nil)
	return raw, err
}

// Inventories are byte-pinned. Reproduce the original field order and shape
// for archives written before the goal field and projection version existed.
func projectForInventory(r io.Reader, stored []byte) ([]byte, []byte, error) {
	stream := bufio.NewReader(r)
	cmd := exec.Command("node", "--input-type=module", "-e", reader)
	if bytes.HasPrefix(stored, []byte(`{"digest":`)) {
		cmd.Args = append(cmd.Args, "--", "--original-inventory")
	} else if bytes.HasPrefix(stored, []byte(`{"projection":2,`)) {
		cmd.Args = append(cmd.Args, "--", "--goal-inventory")
	}
	cmd.Env = []string{}
	cmd.Stdin = stream
	if magic, _ := stream.Peek(2); string(magic) == "\x1f\x8b" {
		gz, err := gzip.NewReader(stream)
		if err != nil {
			return nil, nil, err
		}
		defer gz.Close()
		cmd.Stdin = gz
	}
	projection, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return nil, nil, fmt.Errorf("verify backup: %s", exit.Stderr)
		}
		return nil, nil, fmt.Errorf("read backup with Node.js: %w", err)
	}
	raw, goals, _ := bytes.Cut(projection, []byte("\n"))
	return raw, goals, nil
}

// Rehearse refuses an existing destination, including an empty one.
func Rehearse(input, newScratchDir string) error {
	f, err := os.Open(input)
	if err != nil {
		return err
	}
	defer f.Close()
	projection, err := project(f)
	if err != nil {
		return err
	}
	var v inventory
	if err := json.Unmarshal(projection, &v); err != nil {
		return err
	}
	counts, err := v.report()
	if err != nil {
		return err
	}
	if err := os.Mkdir(newScratchDir, 0700); err != nil {
		return err
	}
	path := filepath.Join(newScratchDir, "inventory.json")
	if err := os.WriteFile(path, projection, 0600); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(counts)
}
