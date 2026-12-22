package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testLanesProject(t *testing.T, dir, name string, mutate func(*Project), extra map[string]any) string {
	t.Helper()
	repo := filepath.Join(dir, "repo-"+name)
	if err := os.MkdirAll(repo, 0700); err != nil {
		t.Fatal(err)
	}
	p := Project{
		Repo:       repo,
		Seconds:    600,
		Builder:    "exit 0",
		TestRunner: "exit 0",
		Review:     "exit 0",
		Validate:   "exit 0",
		Deploy:     "exit 0",
		Live:       "exit 0",
	}
	if mutate != nil {
		mutate(&p)
	}
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err = json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	for k, v := range extra {
		raw[k] = v
	}
	data, err = json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name+".json")
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func lanesFile(t *testing.T, path string, tag string, lanes any) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err = json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	if lanes == nil {
		delete(raw, TestLanesKey)
	} else {
		raw[TestLanesKey] = lanes
	}
	b, err = json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	next := strings.TrimSuffix(path, ".json") + "-" + tag + ".json"
	if err = os.WriteFile(next, b, 0600); err != nil {
		t.Fatal(err)
	}
	return next
}

func TestTestLaneExtensionChangesPolicy(t *testing.T) {
	dir := t.TempDir()
	bound := testLanesProject(t, dir, "bound", func(p *Project) {}, nil)
	next := lanesFile(t, bound, "four", 4)
	old, key, n, err := TestLaneExtension(bound, next)
	if err != nil || n != 4 || old == key {
		t.Fatal(old, key, n, err)
	}
}

func TestTestLaneExtensionValidation(t *testing.T) {
	dir := t.TempDir()
	bound := testLanesProject(t, dir, "bound", func(p *Project) {}, nil)

	for name, next := range map[string]string{
		"no-lanes":  lanesFile(t, bound, "none", nil),
		"same":      lanesFile(t, bound, "same", float64(2)),
		"zero":      lanesFile(t, bound, "zero", float64(0)),
		"negative":  lanesFile(t, bound, "neg", float64(-2)),
		"fraction":  lanesFile(t, bound, "frac", 2.5),
		"string":    lanesFile(t, bound, "str", "four"),
		"more":      testLanesProject(t, dir, "more", func(p *Project) { p.Seconds = 900 }, map[string]any{TestLanesKey: 4}),
		"accounts":  testLanesProject(t, dir, "accounts", func(p *Project) { p.ReviewAccounts = []string{"a"} }, map[string]any{TestLanesKey: 4}),
		"unknown":   testLanesProject(t, dir, "unknown", func(p *Project) {}, map[string]any{TestLanesKey: 4, "TestRobots": 9}),
		"flow":      testLanesProject(t, dir, "flow", func(p *Project) { p.TestFlows = map[string]TestFlow{"checkout": {Suites: []string{"pkg.A"}}} }, map[string]any{TestLanesKey: 4}),
		"not-exist": filepath.Join(dir, "missing.json"),
	} {
		if _, _, _, err := TestLaneExtension(bound, next); err == nil {
			t.Fatal("accepted", name)
		} else {
			t.Log(name, err)
		}
	}
	// Invalid bound configuration is rejected before anything else.
	if _, _, _, err := TestLaneExtension(filepath.Join(dir, "missing.json"), bound); err == nil {
		t.Fatal("accepted a missing bound project")
	}
}

func TestTestLaneExtensionLowering(t *testing.T) {
	dir := t.TempDir()
	bound := testLanesProject(t, dir, "bound", func(p *Project) {}, map[string]any{TestLanesKey: 4})
	next := lanesFile(t, bound, "one", float64(1))
	_, _, lanes, err := TestLaneExtension(bound, next)
	if err != nil || lanes != 1 {
		t.Fatalf("lanes=%d err=%v", lanes, err)
	}
}
