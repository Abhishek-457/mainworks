package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

func TestBuilderRetryKeepsReviewer(t *testing.T) {
	p := Project{BuilderAccounts: []string{"a", "b"}, ReviewAccounts: []string{"a", "b"}}
	w := ledger.Work{ID: 1, Stage: "rework", Builders: []string{"a"}}
	for w.Retries = 0; w.Retries < 4; w.Retries++ {
		if name, _, _, err := p.reserve(w); err != nil || name != "a" {
			t.Fatal("spent the last independent reviewer on a retry", w.Retries, name, err)
		}
	}
	w.Stage = "review"
	if name, _, _, err := p.reserve(w); err != nil || name != "b" {
		t.Fatal("prior Builder reviewing", name, err)
	}
	w.Stage, w.Builders = "ready", nil
	seen := map[string]bool{}
	for w.Retries = 0; w.Retries < 2; w.Retries++ {
		name, _, _, _ := p.reserve(w)
		seen[name] = true
	}
	if !seen["a"] || !seen["b"] {
		t.Fatal("first build lost rotation", seen)
	}
	p.Registry = filepath.Join(t.TempDir(), "accounts.json")
	host, _ := os.Hostname()
	fresh := Account{Host: host, Roles: []string{"worker", "reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	spent := fresh
	spent.State = "exhausted"
	data, _ := json.Marshal(map[string]Account{"a": spent, "b": fresh, "c": fresh})
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	w = ledger.Work{ID: 1, Stage: "rework", Builders: []string{"a"}}
	if name, slot, wait, err := p.reserve(w); err != nil || slot != nil || !strings.Contains(wait, "withheld") {
		t.Fatal("consumed the last reviewer while the earlier Builder waits", name, wait, err)
	}
	p.ReviewAccounts = []string{"a", "b", "c"}
	name, slot, _, err := p.reserve(w)
	if err != nil || slot == nil || name != "b" {
		t.Fatal("added reviewer capacity unused", name, err)
	}
	slot.Close()
	// Items that already used both aliases keep both exclusions and retry either.
	p.ReviewAccounts = []string{"a", "b"}
	w.Builders = []string{"a", "b"}
	name, slot, _, err = p.reserve(w)
	if err != nil || slot == nil || name != "b" {
		t.Fatal("earlier Builder not retried", name, err)
	}
	slot.Close()
}

func TestReviewerExtension(t *testing.T) {
	p, _ := fixture(t)
	dir := t.TempDir()
	write := func(name string, q Project) string {
		data, _ := json.Marshal(q)
		path := filepath.Join(dir, name+".json")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	p.BuilderAccounts = []string{"a", "b"}
	p.ReviewAccounts = []string{"a", "b"}
	bound := write("bound", p)
	grown := p
	grown.ReviewAccounts = []string{"a", "b", "c", "d"}
	path := write("grown", grown)
	_, oldKey, err := Load(bound)
	if err != nil {
		t.Fatal(err)
	}
	_, newKey, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	next, from, to, added, err := ReviewerExtension(bound, path)
	if err != nil || from != oldKey || to != newKey || from == to || next.Repo != p.Repo || !slices.Equal(added, []string{"c", "d"}) {
		t.Fatal(from, to, added, err)
	}
	for name, change := range map[string]func(*Project){
		"unchanged":       func(q *Project) {},
		"reordered":       func(q *Project) { q.ReviewAccounts = []string{"b", "a", "c"} },
		"replaced":        func(q *Project) { q.ReviewAccounts = []string{"a", "c"} },
		"duplicate":       func(q *Project) { q.ReviewAccounts = []string{"a", "b", "a"} },
		"builder-added":   func(q *Project) { q.BuilderAccounts = []string{"a", "b", "c"}; q.ReviewAccounts = []string{"a", "b", "c"} },
		"command-changed": func(q *Project) { q.Review = "exit 0"; q.ReviewAccounts = []string{"a", "b", "c"} },
	} {
		q := p
		change(&q)
		if _, _, _, _, err := ReviewerExtension(bound, write(name, q)); err == nil {
			t.Fatal("accepted", name)
		}
	}
	empty := p
	empty.ReviewAccounts = nil
	first := p
	first.ReviewAccounts = []string{"c"}
	if _, _, _, _, err := ReviewerExtension(write("empty", empty), write("first", first)); err == nil {
		t.Fatal("extended an empty reviewer pool")
	}
}
