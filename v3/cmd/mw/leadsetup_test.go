package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// leadProject writes a full project file with an extra unknown field so tests
// can prove the setup command preserves unrelated settings.
func leadProject(t *testing.T, dir string, extra map[string]any) (path string, raw []byte) {
	t.Helper()
	cfg := map[string]any{
		"Repo": filepath.Join(dir, "repo.git"), "Seconds": 60,
		"Builder": "true", "TestRunner": "true", "Review": "true",
		"Validate": "true", "Deploy": "true", "Live": "true",
		// Unrelated settings that must survive any rewrite.
		"RepairLive": true, "Rollback": filepath.Join(dir, "rollback"),
		"FutureUnknownField": map[string]any{"keep": "me"},
	}
	for k, v := range extra {
		cfg[k] = v
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(dir, "project.json")
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	return path, b
}

func leadExecutable(t *testing.T, dir, name string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func report(t *testing.T, project string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	err := reportLead(&out, project)
	return out.String(), err
}

func expectIncomplete(t *testing.T, out string, err error, want ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected nonzero exit for incomplete setup, got nil\n%s", out)
	}
	for _, s := range want {
		if !strings.Contains(out, s) {
			t.Fatalf("missing %q in\n%s", s, out)
		}
	}
}

// Missing: nothing configured anywhere.
func TestLeadSetupMissing(t *testing.T) {
	dir := t.TempDir()
	path, _ := leadProject(t, dir, nil)
	out, err := report(t, path)
	expectIncomplete(t, out, err, "Planner: not configured", "Follow-up: not configured",
		"Lead: not ready", "mw lead-setup -planner", "mw goal cannot plan")
	if strings.Contains(out, "/bin/sh") {
		t.Fatal("report must not start the executables")
	}
}

// Missing: MW_PROJECT unset.
func TestLeadSetupNoProject(t *testing.T) {
	out, err := report(t, "")
	expectIncomplete(t, out, err, "Project: not configured", "MW_PROJECT is unset")
}

// Partial: only the follow-up is configured.
func TestLeadSetupPartialPlanner(t *testing.T) {
	dir := t.TempDir()
	follow := leadExecutable(t, dir, "follow-up")
	path, _ := leadProject(t, dir, map[string]any{"LeadFollowUp": follow})
	out, err := report(t, path)
	expectIncomplete(t, out, err, "Planner: not configured", "Follow-up: "+follow, "Lead: not ready")
}

// Partial: only the planner is configured, through MW_PLANNER compatibility.
func TestLeadSetupPartialFollowUp(t *testing.T) {
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	t.Setenv("MW_PLANNER", planner)
	path, _ := leadProject(t, dir, nil)
	out, err := report(t, path)
	expectIncomplete(t, out, err, "Follow-up: not configured",
		"MW_PLANNER (compatibility", "environment MW_PLANNER")
	// The project setting wins over the environment.
	setPath, _ := leadProject(t, dir, map[string]any{"Planner": planner})
	out, err = report(t, setPath)
	expectIncomplete(t, out, err, "project setting Planner wins; MW_PLANNER in this shell is ignored")
}

// A set but non-canonical MW_PLANNER must be reported as an invalid path with
// an actionable fix, not as the effective source followed by not configured.
func TestLeadSetupInvalidEnvPlanner(t *testing.T) {
	dir := t.TempDir()
	follow := leadExecutable(t, dir, "follow-up")
	path, _ := leadProject(t, dir, map[string]any{"LeadFollowUp": follow})
	for _, bad := range []string{"relative/plan", "/opt/./plan", "/opt/../plan", " "} {
		t.Setenv("MW_PLANNER", bad)
		out, err := report(t, path)
		expectIncomplete(t, out, err, "not a canonical absolute path", "MW_PLANNER is set to")
		if strings.Contains(out, "environment MW_PLANNER (compatibility") {
			t.Fatalf("invalid MW_PLANNER reported as effective source:\n%s", out)
		}
		if strings.Contains(out, "Planner: not configured") {
			t.Fatalf("contradictory diagnostic for invalid MW_PLANNER:\n%s", out)
		}
	}
}

// Unusable: configured but broken paths are named with actionable fixes.
func TestLeadSetupUnusable(t *testing.T) {
	dir := t.TempDir()
	follow := leadExecutable(t, dir, "follow-up")
	missing := filepath.Join(dir, "nope")
	path, _ := leadProject(t, dir, map[string]any{"Planner": missing, "LeadFollowUp": follow})
	out, err := report(t, path)
	expectIncomplete(t, out, err, "does not exist")

	relative, _ := leadProject(t, dir, map[string]any{"Planner": "relative/plan", "LeadFollowUp": follow})
	out, err = report(t, relative)
	expectIncomplete(t, out, err, "must be an absolute path")

	dumb := filepath.Join(dir, "dumb")
	if err := os.WriteFile(dumb, []byte("#!/bin/sh\n"), 0600); err != nil {
		t.Fatal(err)
	}
	nonexec, _ := leadProject(t, dir, map[string]any{"Planner": dumb, "LeadFollowUp": follow})
	out, err = report(t, nonexec)
	expectIncomplete(t, out, err, "is not executable")

	insideRepo := filepath.Join(dir, "repo.git", "plan")
	if err := os.MkdirAll(filepath.Join(dir, "repo.git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(insideRepo, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	inside, _ := leadProject(t, dir, map[string]any{"Planner": follow, "LeadFollowUp": insideRepo})
	out, err = report(t, inside)
	expectIncomplete(t, out, err, "must be outside the repository")
}

// Success: the report says ready and the write form wires both roles together,
// leaving a private-mode rollback backup of the previous project file.
func TestLeadSetupSuccess(t *testing.T) {
	t.Setenv("MW_DATABASE_URL", pgtest.URL(t))
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	path, raw := leadProject(t, dir, nil)
	out, err := report(t, path)
	expectIncomplete(t, out, err)

	if err := leadSetup(nil, path, planner, ""); err == nil || !strings.Contains(err.Error(), "together") {
		t.Fatalf("expected the both-flags requirement, got %v", err)
	}

	if err := leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg["Planner"] != planner || cfg["LeadFollowUp"] != follow {
		t.Fatalf("roles not wired: %v", cfg)
	}
	// Every unrelated setting, including unknown fields, survived byte for byte.
	var before, after map[string]any
	if err := json.Unmarshal(raw, &before); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &after); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"Repo", "Seconds", "RepairLive", "Rollback", "FutureUnknownField"} {
		if before[k] == nil {
			t.Fatalf("setting %s missing after write", k)
		}
		a, _ := json.Marshal(after[k])
		ba, _ := json.Marshal(before[k])
		if !bytes.Equal(a, ba) {
			t.Fatalf("unrelated setting %s changed: %s -> %s", k, ba, a)
		}
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("file mode changed: %v %v", info.Mode(), err)
	}
	// The rollback backup holds the pre-change content with the same mode.
	backup := backupPath(path)
	bb, err := os.ReadFile(backup)
	if err != nil {
		t.Fatal("no rollback backup:", err)
	}
	if !bytes.Equal(bb, raw) {
		t.Fatal("rollback backup does not hold the pre-change project file")
	}
	if info, err := os.Stat(backup); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("backup file mode changed: %v %v", info.Mode(), err)
	}
	if _, _, err := runner.Load(path); err != nil {
		t.Fatal("written project no longer validates:", err)
	}
	// The report is now ready with a zero exit.
	out, err = report(t, path)
	if err != nil {
		t.Fatalf("expected success, got %v\n%s", err, out)
	}
	for _, s := range []string{"Lead: ready", planner + " (executable file)", follow + " (executable file)", "- None."} {
		if !strings.Contains(out, s) {
			t.Fatalf("missing %q in\n%s", s, out)
		}
	}
	// No secret material appears.
	if strings.Contains(out, "postgres") {
		t.Fatal("credentials leaked")
	}
}

// Repeat: idempotent. The same paths succeed without touching the file or the
// rollback backup again.
func TestLeadSetupRepeat(t *testing.T) {
	t.Setenv("MW_DATABASE_URL", pgtest.URL(t))
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	path, _ := leadProject(t, dir, map[string]any{"Planner": planner, "LeadFollowUp": follow})
	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	second, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("repeat rewrote the project file")
	}
	if _, err := os.Stat(backupPath(path)); !os.IsNotExist(err) {
		t.Fatal("repeat created or touched a rollback backup:", err)
	}
}

// A rollback backup from an earlier wiring is never clobbered or rewritten.
func TestLeadSetupBackupNotClobbered(t *testing.T) {
	t.Setenv("MW_DATABASE_URL", pgtest.URL(t))
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	path, _ := leadProject(t, dir, nil)
	if err := leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	backup := backupPath(path)
	original, err := os.ReadFile(backup)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backup, []byte("operator note\n"), 0600); err != nil {
		t.Fatal(err)
	}
	// A different valid wiring still refuses (no silent overwrite), so grow a
	// second project that adds the follow-up only: wiring is allowed.
	p2, _ := leadProject(t, dir, map[string]any{"Planner": planner})
	if err := leadSetup(os.Stdout, p2, planner, follow); err != nil {
		t.Fatal(err)
	}
	if now, err := os.ReadFile(backup); err != nil || !bytes.Equal(now, []byte("operator note\n")) {
		t.Fatal("existing rollback backup was clobbered", err)
	}
	_ = original
}

// No silent overwrites: different paths are refused and nothing is written.
func TestLeadSetupNoOverwrite(t *testing.T) {
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	other := leadExecutable(t, dir, "other")
	path, _ := leadProject(t, dir, map[string]any{"Planner": planner, "LeadFollowUp": follow})
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ p, f string }{
		{other, follow},
		{planner, other},
		{other, other},
	} {
		err := leadSetup(nil, path, tc.p, tc.f)
		if err == nil || (!strings.Contains(err.Error(), "never overwrites") && !strings.Contains(err.Error(), "separate executables")) {
			t.Fatalf("expected an overwrite refusal, got %v", err)
		}
	}
	if now, err := os.ReadFile(path); err != nil || !bytes.Equal(before, now) {
		t.Fatal("refused setup changed the project file", err)
	}
	if _, err := os.Stat(backupPath(path)); !os.IsNotExist(err) {
		t.Fatal("refused setup created a rollback backup", err)
	}
}

// Validation happens before anything is written.
func TestLeadSetupValidatesBeforeWrite(t *testing.T) {
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	path, _ := leadProject(t, dir, nil)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, follow := range []string{"relative/follow", planner, filepath.Join(dir, "missing")} {
		err := leadSetup(nil, path, planner, follow)
		if err == nil {
			t.Fatalf("accepted invalid follow-up %q", follow)
		}
		if now, err := os.ReadFile(path); err != nil || !bytes.Equal(before, now) {
			t.Fatal("invalid write changed the project file", err)
		}
	}
	if err := leadSetup(nil, "", planner, planner); err == nil {
		t.Fatal("accepted unset MW_PROJECT")
	}
}

// The dashboard settings view agrees with mw goal on the effective planner.
func TestDashboardSettingsLead(t *testing.T) {
	dir := t.TempDir()
	planner := leadExecutable(t, dir, "plan")
	s := projectSettings(runner.Project{})
	if s.LeadPlanner || s.LeadFollowUp {
		t.Fatal("unconfigured project reported as Lead ready")
	}
	t.Setenv("MW_PLANNER", planner)
	s = projectSettings(runner.Project{})
	if !s.LeadPlanner || s.LeadFollowUp {
		t.Fatalf("MW_PLANNER compatibility lost: %+v", s)
	}
	s = projectSettings(runner.Project{Planner: planner, LeadFollowUp: planner})
	if !s.LeadPlanner || !s.LeadFollowUp {
		t.Fatalf("configured roles not reported: %+v", s)
	}
}

// An invalid MW_PLANNER must read as unconfigured everywhere, so mw goal and
// the dashboard never disagree about the effective planner.
func TestDashboardSettingsRejectsUncleanEnvPlanner(t *testing.T) {
	for _, bad := range []string{"relative/plan", "/opt/./plan", " "} {
		t.Setenv("MW_PLANNER", bad)
		if s := projectSettings(runner.Project{LeadFollowUp: "/opt/private/follow"}); s.LeadPlanner {
			t.Fatalf("dashboard accepted invalid MW_PLANNER %q: %+v", bad, s)
		}
		_, _, err := launchPlanner(t.Context(), runner.Project{Repo: "/srv/repo.git"}, "", strings.NewReader("goal"))
		if err == nil || !strings.Contains(err.Error(), "absolute trusted planner") {
			t.Fatalf("mw goal accepted invalid MW_PLANNER %q: %v", bad, err)
		}
	}
}

// leadDBStore opens a ledger store for the given project key and binds the
// repository, mirroring what every mw command does before it reads state.
func leadDBStore(t *testing.T, ctx context.Context, url, key, repo string) *ledger.Store {
	t.Helper()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if err = s.Bind(ctx, repo); err != nil {
		s.Close()
		t.Fatal(err)
	}
	return s
}

// leadGitRepo creates a bare repository path that can be bound in a ledger.
func leadGitRepo(t *testing.T, dir string) string {
	t.Helper()
	repo := filepath.Join(dir, "repo.git")
	if out, err := exec.Command("git", "init", "-q", "--bare", repo).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	return repo
}

// leadGitRepoWithMain adds a seeded main branch, as mw goal needs a checkout.
func leadGitRepoWithMain(t *testing.T, dir string) string {
	t.Helper()
	repo := leadGitRepo(t, dir)
	seed := filepath.Join(dir, "seed")
	if err := os.MkdirAll(seed, 0700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", seed, "init", "-q", "-b", "main").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	if err := os.WriteFile(filepath.Join(seed, "README"), []byte("Lead setup fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "."}, {"-c", "user.name=Seed", "-c", "user.email=seed@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "Seed"}, {"push", "-q", repo, "main"}} {
		if out, err := exec.Command("git", append([]string{"-C", seed}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
		}
	}
	return repo
}

// The reported scenario: a paused project with one unassigned ready item is
// bound to its previous policy. Wiring both Lead roles must extend the
// binding transactionally so mw state, mw resume and the work keep working,
// and repeating it must be idempotent.
func TestLeadSetupBoundPausedIdleExtension(t *testing.T) {
	url := pgtest.URL(t)
	t.Setenv("MW_DATABASE_URL", url)
	ctx := context.Background()
	dir := t.TempDir()
	repo := leadGitRepo(t, dir)
	// Distinct Seconds keeps the policy key unique in a shared test database.
	path, _ := leadProject(t, dir, map[string]any{"Seconds": 61})
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	_, oldKey, err := runner.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s := leadDBStore(t, ctx, url, oldKey, repo)
	w, err := s.Create(ctx, "invoice", "private", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	before, err := s.Preview(ctx, w.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}

	if err := leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	_, nextKey, err := runner.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if nextKey == oldKey {
		t.Fatal("wiring did not change the project policy")
	}
	// mw state: Bind under the new policy must succeed, and the paused ready
	// item keeps its stage, epoch and history.
	s2 := leadDBStore(t, ctx, url, nextKey, repo)
	after, err := s2.Preview(ctx, w.ID)
	if err != nil || after.Epoch != before.Epoch || after.Stage != before.Stage {
		t.Fatal(before, after, err)
	}
	history, err := s2.PolicyHistory(ctx, oldKey, nextKey)
	if err != nil || history != 1 {
		t.Fatal(history, err)
	}
	// Old policy no longer binds; a store on it is refused like mw would.
	s3, err := ledger.Open(ctx, url, oldKey)
	if err != nil {
		t.Fatal(err)
	}
	if err = s3.Bind(ctx, repo); err == nil {
		t.Fatal("the old policy still binds the repository")
	}
	s3.Close()
	// mw resume continues under the new policy.
	if err = s2.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}

	// Idempotent: the same paths succeed without rewriting or re-swapping.
	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	second, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("repeat rewrote the project file")
	}
}

// Unsafe cases on a bound project: an active assignment, dispatch running,
// unrelated drift and an unset MW_DATABASE_URL are all refused before anything
// is written or replaced, and no temporary file is left behind.
func TestLeadSetupBoundRefusalsRestoreFile(t *testing.T) {
	url := pgtest.URL(t)
	t.Setenv("MW_DATABASE_URL", url)
	ctx := context.Background()
	dir := t.TempDir()
	repo := leadGitRepo(t, dir)
	path, _ := leadProject(t, dir, map[string]any{"Seconds": 62})
	planner := leadExecutable(t, dir, "plan")
	follow := leadExecutable(t, dir, "follow-up")
	_, key, err := runner.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s := leadDBStore(t, ctx, url, key, repo)
	if _, err = s.Create(ctx, "invoice", "private", 0, 1); err != nil {
		t.Fatal(err)
	}

	// Unset MW_DATABASE_URL: refused before anything is written.
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MW_DATABASE_URL", "")
	err = leadSetup(os.Stdout, path, planner, follow)
	if err == nil || !strings.Contains(err.Error(), "set MW_DATABASE_URL") {
		t.Fatalf("expected an unset-database refusal, got %v", err)
	}
	if now, err := os.ReadFile(path); err != nil || !bytes.Equal(now, before) {
		t.Fatal("unset-database refusal changed the project file", err)
	}
	t.Setenv("MW_DATABASE_URL", url)

	// Drift: the file no longer matches the bound policy. Refuse before
	// replacing the file.
	if err = os.WriteFile(path, bytes.Replace(before, []byte(`"Seconds":62`), []byte(`"Seconds":63`), 1), 0600); err != nil {
		t.Fatal(err)
	}
	err = leadSetup(os.Stdout, path, planner, follow)
	if err == nil || !strings.Contains(err.Error(), "different project policy") {
		t.Fatalf("expected a drift refusal, got %v", err)
	}
	if err = os.WriteFile(path, before, 0600); err != nil {
		t.Fatal(err)
	}

	// Active assignment: refused before the file is replaced. Claim first
	// because dispatch must be running for a lease to exist.
	stale := []byte("an older backup, not this run's pre-change file\n")
	if err = os.WriteFile(backupPath(path), stale, 0600); err != nil {
		t.Fatal(err)
	}
	w, err := s.Create(ctx, "second", "private", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	err = leadSetup(os.Stdout, path, planner, follow)
	if err == nil || !strings.Contains(err.Error(), "assignment is active") {
		t.Fatalf("expected an active-assignment refusal, got %v", err)
	}
	now, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(now, before) || bytes.Equal(now, stale) {
		t.Fatal("refusal changed the project file", err)
	}
	if _, err = os.Stat(path + ".lead-setup.tmp"); !os.IsNotExist(err) {
		t.Fatal("refusal left a staged file behind:", err)
	}
	if err = s.Finish(ctx, lease, ledger.Result{Outcome: "retry", Detail: "interrupted"}); err != nil {
		t.Fatal(err)
	}

	// Dispatch running (not paused): refused before the file is replaced.
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	if err = leadSetup(os.Stdout, path, planner, follow); err == nil || strings.Contains(err.Error(), "wait until no assignment is active") {
		t.Fatalf("expected a pause-first refusal from the precheck, got %v", err)
	}
	if now, err = os.ReadFile(path); err != nil || !bytes.Equal(now, before) {
		t.Fatal("refusal left a changed project file", err)
	}

	// Paused and idle: the wiring now succeeds in one transaction and the
	// binding follows, so mw state keeps working with the work intact.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err = leadSetup(os.Stdout, path, planner, follow); err != nil {
		t.Fatal(err)
	}
	_, nextKey, err := runner.Load(path)
	if err != nil || nextKey == key {
		t.Fatal(nextKey, key, err)
	}
	s2 := leadDBStore(t, ctx, url, nextKey, repo)
	if _, err = s2.Preview(ctx, w.ID); err != nil {
		t.Fatal("work lost after extension:", err)
	}
	// The stale backup was never clobbered by the failed attempts.
	if now, err = os.ReadFile(backupPath(path)); err != nil || !bytes.Equal(now, stale) {
		t.Fatal("failed attempts clobbered the older backup", err)
	}
}

// A failed swap after the file was replaced restores the exact pre-change
// bytes even when an older, stale backup is on disk.
func TestLeadSetupRestoreProject(t *testing.T) {
	dir := t.TempDir()
	path, raw := leadProject(t, dir, map[string]any{"Seconds": 64})
	mode := os.FileMode(0600)
	changed := append(bytes.Replace(raw, []byte(`"Seconds":64`), []byte(`"Seconds":65`), 1), '\n')
	if err := os.WriteFile(path, changed, mode); err != nil {
		t.Fatal(err)
	}
	if err := restoreProject(path, raw, mode); err != nil {
		t.Fatal(err)
	}
	now, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(now, raw) {
		t.Fatal("restore did not reproduce the pre-change bytes", err)
	}
	if _, _, err := runner.Load(path); err != nil {
		t.Fatal("restored file does not validate:", err)
	}
	if _, err := os.Stat(path + ".lead-setup.tmp"); !os.IsNotExist(err) {
		t.Fatal("restore left a staged file behind:", err)
	}
	// An invalid candidate is refused while staged, never replacing the file.
	before, _ := os.ReadFile(path)
	if _, err := stageProject(path, []byte("not json"), mode); err == nil {
		t.Fatal("staged an invalid project file")
	}
	if now, _ := os.ReadFile(path); !bytes.Equal(now, before) {
		t.Fatal("staging changed the live file")
	}
}

// The reported scenario end to end through the real mw binary in fresh
// processes: plan one item, pause, wire the Lead roles as a transactional
// extension, then mw state, a repeat and mw resume keep working and the work
// survives. Refusals (drift, unset MW_DATABASE_URL) leave the file untouched.
func TestLeadSetupCLIExtension(t *testing.T) {
	db := pgtest.URL(t)
	dir := t.TempDir()
	goTool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("go toolchain unavailable")
	}
	bin := filepath.Join(dir, "mw")
	if out, err := exec.Command(goTool, "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build mw: %v\n%s", err, out)
	}
	repo := leadGitRepoWithMain(t, dir)
	path, _ := leadProject(t, dir, map[string]any{"Seconds": 71, "Repo": repo})
	planner := leadExecutable(t, dir, "plan")
	if err := os.WriteFile(planner, []byte("#!/bin/sh\ncat >/dev/null\nprintf '[{\"title\":\"badge\",\"criteria\":\"the badge is blue\",\"priority\":1,\"feature\":0}]'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	follow := leadExecutable(t, dir, "follow-up")
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0700); err != nil {
		t.Fatal(err)
	}
	cli := leadCLI{bin: bin, db: db, home: home}

	// One ready item, then pause, exactly like the reported reproduction.
	idsOut := cli.must(t, path, planner, "goal", "Make the badge blue")
	var ids []int64
	if err := json.Unmarshal([]byte(idsOut), &ids); err != nil || len(ids) != 1 {
		t.Fatalf("expected one planned item, got %q %v", idsOut, err)
	}
	cli.must(t, path, "", "pause")

	// The wiring extends the binding in one transaction.
	out := cli.must(t, path, "", "lead-setup", "-planner", planner, "-follow-up", follow)
	if !strings.Contains(out, "extended the binding in one transaction") {
		t.Fatalf("missing extension report in\n%s", out)
	}
	// mw state reads the new policy and the work keeps its stage.
	st := cli.state(t, path)
	if !st.Paused || len(st.Work) != 1 || st.Work[0].ID != ids[0] || st.Work[0].Stage == "live" {
		t.Fatalf("unexpected state after extension: %+v", st)
	}
	wired, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	// Repeat in a fresh process: idempotent, nothing rewritten.
	out = cli.must(t, path, "", "lead-setup", "-planner", planner, "-follow-up", follow)
	if !strings.Contains(out, "already configured") {
		t.Fatalf("expected the idempotent report in\n%s", out)
	}
	if now, err := os.ReadFile(path); err != nil || !bytes.Equal(now, wired) {
		t.Fatal("repeat rewrote the project file", err)
	}

	// Drift in a fresh process: refused before anything is written.
	if err := os.WriteFile(path, bytes.Replace(wired, []byte(`"Seconds": 71`), []byte(`"Seconds": 72`), 1), 0600); err != nil {
		t.Fatal(err)
	}
	out, errOut, err := cli.run(t, path, "", "lead-setup", "-planner", planner, "-follow-up", follow)
	if err == nil || !strings.Contains(errOut+out, "different project policy") {
		t.Fatalf("expected a drift refusal, got %v\n%s\n%s", err, out, errOut)
	}
	if err := os.WriteFile(path, wired, 0600); err != nil {
		t.Fatal(err)
	}

	// Unset MW_DATABASE_URL in a fresh process: refused, nothing written.
	cliNone := leadCLI{bin: bin, db: "", home: home}
	out, errOut, err = cliNone.run(t, path, "", "lead-setup", "-planner", planner, "-follow-up", follow)
	if err == nil || !strings.Contains(errOut+out, "set MW_DATABASE_URL") {
		t.Fatalf("expected an unset-database refusal, got %v\n%s\n%s", err, out, errOut)
	}
	if now, err := os.ReadFile(path); err != nil || !bytes.Equal(now, wired) {
		t.Fatal("unset-database refusal changed the project file", err)
	}

	// mw resume continues under the new policy and the work is dispatchable.
	cli.must(t, path, "", "resume")
	if st = cli.state(t, path); st.Paused || len(st.Work) != 1 {
		t.Fatalf("unexpected state after resume: %+v", st)
	}
}
