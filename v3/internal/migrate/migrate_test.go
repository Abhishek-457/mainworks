package migrate

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Digest computed by V2 backupDigest over these synthetic rows.
const backup = `{"format":"graphyard-backup-v1","graphyardVersion":"2.0","takenAt":"2026-12-13T20:00:00.000Z","schemaVersion":68,"sequences":[],"tables":[
{"name":"work_items","rows":[
{"id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb","document":{"id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb","key":"GY-1","revision":2,"title":"Download","goal":"Billing","stage":"build","dependencies":["GY-2"],"holdReason":"waiting","holdUntil":{"kind":"item","key":"GY-2"},"policy":{"checks":["test"],"token":"SECRET"},"epoch":2,"lease":{"epoch":2,"token":"SECRET"},"criteria":[{"id":"AC-1","text":"Can download","proofs":["unit:download"]}],"candidate":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}
]}
,{"name":"worker_checks","rows":[
{"id":"c","work_id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb","job":{"input":{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","token":"SECRET"}},"outcome":null,"ended_at":null}
]}
,{"name":"events","rows":[
{"credential":"SECRET","number":1e-7}
]}
],"digest":"sha256:6d8a92652e2f56886d536f85279f5d4a36690d310b8ed7ce449d0e3fdc0f6671"}
`

func zipped(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write([]byte(backup)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRehearse(t *testing.T) {
	for name, data := range map[string][]byte{"stream": zipped(t), "compact": []byte(strings.ReplaceAll(backup, "\n", ""))} {
		t.Run(name, func(t *testing.T) {
			d := t.TempDir()
			src, dst := filepath.Join(d, "ledger"), filepath.Join(d, "scratch")
			if err := os.WriteFile(src, data, 0600); err != nil {
				t.Fatal(err)
			}
			if err := Rehearse(src, dst); err != nil {
				t.Fatal(err)
			}
			if err := Rehearse(src, dst); !errors.Is(err, os.ErrExist) {
				t.Fatalf("reuse: %v", err)
			}
			raw, err := os.ReadFile(filepath.Join(dst, "inventory.json"))
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(raw, []byte("SECRET")) || !bytes.Contains(raw, []byte("Can download")) {
				t.Fatal("incomplete or unsafe projection")
			}
			var v inventory
			if err := json.Unmarshal(raw, &v); err != nil {
				t.Fatal(err)
			}
			counts, err := v.report()
			if err != nil || v.Rows["events"] != 1 || counts["held_assignments"] != 1 || counts["pending_checks"] != 1 || counts["checks_without_head"] != 0 {
				t.Fatalf("report: %v %v", counts, err)
			}
			v.Checks[0].WorkID = "missing"
			if _, err := v.report(); err == nil {
				t.Fatal("accepted orphan check")
			}
			v.Checks = nil
			v.Rows["worker_checks"] = 0
			v.Work = append(v.Work, v.Work[0])
			v.Rows["work_items"]++
			if _, err := v.report(); err == nil {
				t.Fatal("accepted duplicate work")
			}
		})
	}
}

func TestFailClosed(t *testing.T) {
	gz := zipped(t)
	for name, data := range map[string][]byte{
		"damaged gzip":       gz[:len(gz)-3],
		"omitted row edited": []byte(strings.Replace(backup, "1e-7", "1e-8", 1)),
		"missing footer":     []byte(strings.Split(backup, `],"digest"`)[0]),
		"invalid json":       []byte("{SECRET"),
	} {
		t.Run(name, func(t *testing.T) {
			d := t.TempDir()
			src, dst := filepath.Join(d, "ledger"), filepath.Join(d, "scratch")
			if err := os.WriteFile(src, data, 0600); err != nil {
				t.Fatal(err)
			}
			if err := Rehearse(src, dst); err == nil || strings.Contains(err.Error(), "SECRET") {
				t.Fatalf("bad error: %v", err)
			}
			if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("created output on failure")
			}
		})
	}
}

func TestBareHoldAndBootstrapContract(t *testing.T) {
	input := strings.NewReplacer(
		`"holdReason":"waiting","holdUntil":{"kind":"item","key":"GY-2"}`, `"hold":true`,
		`"proofs":["unit:download"]`, `"proofs":["unit:download"],"bootstrap":{"reason":"First check","contractPaths":["test.sh"],"token":"SECRET"}`,
		"6d8a92652e2f56886d536f85279f5d4a36690d310b8ed7ce449d0e3fdc0f6671", "5545f1989ab0eafaae700e24cec3c1d18587a133b2ffd93403eb2bedf04d6e78",
	).Replace(backup)
	raw, err := project(strings.NewReader(input))
	if err != nil || !bytes.Contains(raw, []byte(`"hold":{"active":true}`)) || !bytes.Contains(raw, []byte("test.sh")) || bytes.Contains(raw, []byte("SECRET")) {
		t.Fatal("incomplete hold or unsafe bootstrap projection", err)
	}
}

// Synthetic work created through Engine.execute and createBackup at Graphyard
// 145df7bd76d (0.1.0). This release predates worker_checks and V2 dashboards.
func TestOriginalGraphyardBackup(t *testing.T) {
	raw, err := os.ReadFile("testdata/schema1.json")
	if err != nil {
		t.Fatal(err)
	}
	var zipped bytes.Buffer
	w := gzip.NewWriter(&zipped)
	if _, err = w.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{raw, zipped.Bytes()} {
		projection, err := project(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		var v inventory
		if err = json.Unmarshal(projection, &v); err != nil {
			t.Fatal(err)
		}
		report, err := v.report()
		if err != nil || v.Schema != 1 || len(v.Rows) != 15 || len(v.Work) != 2 || v.Rows["events"] != 2 || report["worker_checks_present"] != false {
			t.Fatal(report, err)
		}
	}
	if _, err = project(bytes.NewReader(bytes.Replace(raw, []byte("Sample 1"), []byte("Changed"), 1))); err == nil {
		t.Fatal("accepted changed V1 backup")
	}
}
