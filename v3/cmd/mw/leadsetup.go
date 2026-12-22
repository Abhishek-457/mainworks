package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// leadUsage describes both forms of the command.
const leadUsage = `mw lead-setup reads a readiness report, or wires both Lead roles:
mw lead-setup
mw lead-setup -planner PLANNER -follow-up FOLLOWUP`

// leadSetup reports Lead readiness, or installs the planner and the follow-up
// executable together. The report form opens no database, runs no planner or
// follow-up and prints no credentials. It returns an error (a nonzero exit)
// when the setup is incomplete. The write form validates both operator-selected
// paths before it changes anything, never silently overwrites configured values
// and keeps every unrelated setting, including unknown fields.
func leadSetup(w io.Writer, project, plannerArg, followUpArg string) error {
	if (plannerArg == "") != (followUpArg == "") {
		return errors.New(leadUsage + "\nPass -planner and -follow-up together: both Lead roles are wired in one step.")
	}
	if plannerArg != "" {
		return wireLead(project, plannerArg, followUpArg)
	}
	return reportLead(w, project)
}

// executableOK checks that path names an existing regular executable file.
func executableOK(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return errors.New("does not exist")
		}
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("is not a regular file")
	}
	if info.Mode().Perm()&0o111 == 0 {
		return errors.New("is not executable")
	}
	return nil
}

// outsideRepo rejects executables inside the candidate repository, matching
// the InteractiveQA rule: a path in the tree can change with the work.
func outsideRepo(repo, path string) bool {
	rel, err := filepath.Rel(filepath.Clean(repo), path)
	return err != nil || !filepath.IsLocal(rel)
}

// validLeadExecutable enforces the full operator contract for one path.
func validLeadExecutable(label, repo, path string) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("%s must be an absolute path", label)
	}
	if filepath.Clean(path) != path {
		return fmt.Errorf("%s must be a canonical absolute path without . or .. parts", label)
	}
	if err := executableOK(path); err != nil {
		return fmt.Errorf("%s %s: %w", label, path, err)
	}
	if !outsideRepo(repo, path) {
		return fmt.Errorf("%s must be outside the repository %s", label, repo)
	}
	return nil
}

// reportLead prints the read-only Lead readiness report.
func reportLead(w io.Writer, project string) error {
	line := func(label, value string) { fmt.Fprintf(w, "%s: %s\n", label, value) }
	fmt.Fprintln(w, "Mainworks Lead setup (read-only, nothing is started or changed)")
	var todo []string
	incomplete := false
	fail := func(label, detail, fix string) {
		incomplete = true
		line(label, detail)
		todo = append(todo, fix)
	}
	var p runner.Project
	loaded := false
	if project == "" {
		fail("Project", "not configured. MW_PROJECT is unset.",
			"Set MW_PROJECT to the project JSON file and rerun mw lead-setup.")
	} else if q, _, err := runner.Load(project); err != nil {
		fail("Project", "configuration rejected: "+err.Error(),
			"Fix the project file until it passes validation, then rerun mw lead-setup.")
	} else {
		p, loaded = q, true
		line("Project", project)
	}
	envPlanner := os.Getenv("MW_PLANNER")
	effective := ""
	if loaded {
		effective = p.PlannerPath(envPlanner)
		switch {
		case p.Planner != "" && envPlanner != "":
			line("Planner source", "project setting Planner wins; MW_PLANNER in this shell is ignored")
		case p.Planner != "":
			line("Planner source", "project setting Planner")
		case envPlanner != "" && effective != "":
			line("Planner source", "environment MW_PLANNER (compatibility; add Planner to the project file to pin it)")
		case envPlanner != "":
			// MW_PLANNER is set but not a canonical absolute path, so it is
			// not usable. Say so instead of claiming it is the source and
			// then calling the planner unconfigured.
			fail("Planner", fmt.Sprintf("MW_PLANNER is set to %q, which is not a canonical absolute path, so it is ignored.", envPlanner),
				"Set MW_PLANNER to a canonical absolute path, or run mw lead-setup -planner PATH -follow-up PATH to install both Lead roles as project settings.")
		default:
			line("Planner source", "none")
		}
		if effective == "" && envPlanner == "" {
			fail("Planner", "not configured. mw goal cannot plan without it.",
				"Run mw lead-setup -planner PATH -follow-up PATH to install both Lead roles, or set MW_PLANNER for the temporary compatibility path.")
		} else if effective != "" {
			if err := validLeadExecutable("Planner", p.Repo, effective); err != nil {
				fail("Planner", err.Error(),
					"Install a trusted planner executable outside the repository, then rerun mw lead-setup.")
			} else {
				line("Planner", effective+" (executable file)")
			}
		}
		if p.LeadFollowUp == "" {
			fail("Follow-up", "not configured. Stalled work waits for an operator instead of automatic Lead review.",
				"Run mw lead-setup -planner PATH -follow-up PATH to install both Lead roles together.")
		} else if err := validLeadExecutable("LeadFollowUp", p.Repo, p.LeadFollowUp); err != nil {
			fail("Follow-up", err.Error(),
				"Install a trusted follow-up executable outside the repository, then rerun mw lead-setup.")
		} else {
			line("Follow-up", p.LeadFollowUp+" (executable file)")
		}
	}
	switch {
	case incomplete:
		line("Lead", "not ready")
	case loaded:
		line("Lead", "ready: planner and follow-up are configured and executable")
	}
	fmt.Fprint(w, `
How it works
- Planner plans a goal: mw goal sends the goal text on stdin and reads one JSON array of briefs. The project setting Planner wins; MW_PLANNER is the compatibility fallback for installations that predate the setting.
- LeadFollowUp reviews stalled work on its own loop about once a minute and answers retry or escalate. For parked Builder rework it can answer one concrete repair plan; scripts/lead-follow-up passes the brief to a configured local Lead. See docs/operations.md.
- Both are project policy like any command configuration. On a bound project with unfinished work the write form applies the wiring as a transactional policy extension while the project is paused with nothing assigned, so the work, its histories and every proof and reviewer requirement keep their binding. Run mw pause and wait until mw state shows nothing assigned first. This command never bypasses that binding, never creates accounts and never starts a model or the follow-up.
- Manual projects without Lead automation keep working: both settings are optional.

Upgrade and rollback
- The write form needs MW_DATABASE_URL so it can verify whether the repository is bound before anything is replaced. Without it the command refuses and writes nothing.
- Before anything is replaced the previous project file is copied to PROJECT.lead-setup.bak beside it, with its private file mode. An existing backup is never overwritten.
- If the transactional extension fails, this command restores the exact pre-change project file itself, so the binding and the file agree again. An older backup on disk may not hold this run's pre-change file; trust this command's own restore first.
- This command only adds Lead roles. To remove them on a bound project with unfinished work, a plain copy of the backup over the project file does not take effect: the ledger keeps the work bound to the current policy and refuses the previous one. Wait until mw state shows the work finished (nothing unfinished), stop every mw process, copy the backup over the project file and restart them; the ledger then re-binds to the previous policy. Never start mw processes while the file and the binding disagree.

Wire a fresh or migrated project (operator-selected paths, both validated before anything is written):
`)
	fmt.Fprintln(w, "  mw lead-setup -planner /opt/mainworks/lead/plan -follow-up /opt/mainworks/lead/follow-up")
	fmt.Fprintln(w, "\nNext steps")
	if len(todo) == 0 {
		fmt.Fprintln(w, "- None.")
	}
	for _, t := range todo {
		fmt.Fprintln(w, "- "+t)
	}
	if incomplete {
		return errors.New("Lead setup is incomplete. Follow the steps above, then rerun mw lead-setup.")
	}
	return nil
}

// backupPath is the rollback backup kept beside the project file. It holds the
// pre-change project file with its private file mode so an operator can
// restore the original wiring.
func backupPath(project string) string { return project + ".lead-setup.bak" }

// backupProject copies the current project file to path with its own file
// mode, atomically, without following or clobbering an existing backup. It
// reports whether a new backup was written.
func backupProject(project, path string) (bool, error) {
	raw, err := os.ReadFile(project)
	if err != nil {
		return false, err
	}
	info, err := os.Stat(project)
	if err != nil {
		return false, err
	}
	mode := info.Mode().Perm()
	if _, err := os.Stat(path); err == nil {
		// An earlier backup stays untouched: it holds the original state.
		return false, nil
	} else if !os.IsNotExist(err) {
		return false, err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, mode); err != nil {
		return false, err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		os.Remove(tmp)
		return false, err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return false, err
	}
	return true, nil
}

// stageProject writes out to a sibling temporary file with mode and validates
// it in place, returning the policy key the staged file will have. Nothing is
// replaced yet, so an unsafe or invalid candidate never touches the live file.
func stageProject(project string, out []byte, mode os.FileMode) (next string, err error) {
	tmp := project + ".lead-setup.tmp"
	defer func() {
		if err != nil {
			os.Remove(tmp)
		}
	}()
	if err = os.WriteFile(tmp, out, mode); err != nil {
		return "", err
	}
	if err = os.Chmod(tmp, mode); err != nil {
		return "", err
	}
	if _, next, err = runner.Load(tmp); err != nil {
		return "", fmt.Errorf("the new project file does not validate: %w", err)
	}
	return next, nil
}

// commitProject atomically moves the staged file over the live project file.
func commitProject(project string) error {
	return os.Rename(project+".lead-setup.tmp", project)
}

// restoreProject writes raw back over the project file after a failed policy
// extension, so the bound policy and the file agree again. raw is the exact
// pre-change content this run read, not a possibly older backup on disk.
func restoreProject(project string, raw []byte, mode os.FileMode) error {
	tmp := project + ".lead-setup.tmp"
	if err := os.WriteFile(tmp, raw, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		os.Remove(tmp)
		return err
	}
	if _, _, err := runner.Load(tmp); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("the pre-change content no longer validates: %w", err)
	}
	return os.Rename(tmp, project)
}

// boundLeadPolicy returns how the repository is bound in the ledger: "" when
// it is unbound, the bound policy key otherwise. A repository that does not
// exist on disk was never bound: Bind resolves the same path with
// EvalSymlinks first.
func boundLeadPolicy(ctx context.Context, s *ledger.Store, repo string) (string, error) {
	if _, err := filepath.EvalSymlinks(repo); err != nil {
		return "", nil
	}
	return s.BoundPolicy(ctx, repo)
}

// wireLead installs both Lead roles in one idempotent step. Both paths are
// fully validated before the file changes. Existing unrelated settings,
// including unknown JSON fields, are preserved. A configured value is never
// silently overwritten: repeating the same paths succeeds without rewriting,
// different paths are refused so an operator edits them explicitly. Before the
// file is replaced, a rollback backup of the original file keeps its private
// mode; an existing backup is never clobbered.
//
// The write form always verifies the ledger binding before anything is
// written: a bound repository keeps unfinished work under its previous policy,
// so the wiring is applied as a transactional paused idle extension (following
// extend-reviewers), refused unless the project is paused with nothing
// assigned, and the pre-change file is restored if the swap fails. Without
// MW_DATABASE_URL the command cannot verify the binding and refuses before
// anything is written.
func wireLead(project, planner, followUp string) error {
	if project == "" {
		return errors.New("set MW_PROJECT to the project JSON file, then rerun mw lead-setup -planner -follow-up")
	}
	p, old, err := runner.Load(project)
	if err != nil {
		return fmt.Errorf("the current project file is rejected, fix it first: %w", err)
	}
	if err = validLeadExecutable("Planner", p.Repo, planner); err != nil {
		return err
	}
	if err = validLeadExecutable("Follow-up", p.Repo, followUp); err != nil {
		return err
	}
	if filepath.Clean(planner) == filepath.Clean(followUp) {
		return errors.New("Planner and LeadFollowUp must be two separate executables")
	}
	if p.Planner != "" && p.Planner != planner {
		return fmt.Errorf("Planner is already %s in the project file. This command never overwrites it; edit the project file explicitly while no work is outstanding", p.Planner)
	}
	if p.LeadFollowUp != "" && p.LeadFollowUp != followUp {
		return fmt.Errorf("LeadFollowUp is already %s in the project file. This command never overwrites it; edit the project file explicitly while no work is outstanding", p.LeadFollowUp)
	}
	// Verify the binding before anything is written, including before the
	// already-configured short-circuit: a bound project with unfinished work
	// must not end up with a file its ledger refuses.
	db := os.Getenv("MW_DATABASE_URL")
	if db == "" {
		return errors.New("set MW_DATABASE_URL so lead-setup can verify whether this repository is bound before the project file is replaced")
	}
	ctx := context.Background()
	s, err := ledger.Open(ctx, db, old)
	if err != nil {
		return err
	}
	defer s.Close()
	bound, err := boundLeadPolicy(ctx, s, p.Repo)
	if err != nil {
		return err
	}
	if bound != "" && bound != old {
		return errors.New("the ledger binds this repository to a different project policy, so MW_PROJECT does not name the bound file. Restore the bound project file, then rerun mw lead-setup")
	}
	if p.Planner == planner && p.LeadFollowUp == followUp {
		fmt.Println("Lead setup is already configured with both selected paths. Nothing was written.")
		return nil
	}
	// Read the raw JSON so unknown fields survive the rewrite unchanged.
	raw, err := os.ReadFile(project)
	if err != nil {
		return err
	}
	var config map[string]any
	if err = json.Unmarshal(raw, &config); err != nil {
		return fmt.Errorf("the project file is not a JSON object: %w", err)
	}
	info, err := os.Stat(project)
	if err != nil {
		return err
	}
	mode := info.Mode().Perm()
	config["Planner"] = planner
	config["LeadFollowUp"] = followUp
	out, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	// A bound project with unfinished work must be paused with nothing
	// assigned before the file is replaced: verify it up front so an unsafe
	// edit is refused without ever touching the live file. extendPolicy
	// repeats the same checks inside its own transaction.
	if bound != "" {
		if err = s.PausedIdle(ctx, p.Repo); err != nil {
			return fmt.Errorf("%w. The Lead settings change the project policy, so the wiring is refused while the bound project is not paused and idle", err)
		}
	}
	// Stage and validate the candidate beside the live file. Nothing is
	// replaced until it validates, and next is the policy key it will carry.
	next, err := stageProject(project, out, mode)
	if err != nil {
		return err
	}
	// Rollback backup of the pre-change file, with its private mode, before
	// anything replaces it. An existing backup is preserved, never rewritten.
	wrote, err := backupProject(project, backupPath(project))
	if err != nil {
		os.Remove(project + ".lead-setup.tmp")
		return fmt.Errorf("could not create the rollback backup: %w", err)
	}
	if err = commitProject(project); err != nil {
		os.Remove(project + ".lead-setup.tmp")
		return err
	}
	if bound != "" {
		// Swap the binding transactionally while paused and idle, following
		// extend-reviewers. On any failure the exact pre-change bytes read
		// above are written back, so the file matches the binding again even
		// when the rollback backup on disk is an older one.
		if err = s.ExtendPolicy(ctx, p.Repo, old, next, "lead-setup +Planner,+LeadFollowUp"); err != nil {
			return extendFailure(project, raw, mode, wrote, err)
		}
		fmt.Printf("Wired the Lead roles in %s and extended the binding in one transaction: Planner %s, LeadFollowUp %s. The work, its histories and every proof and reviewer requirement keep their binding.\n", project, planner, followUp)
		if wrote {
			fmt.Printf("Rollback backup of the previous project file: %s\n", backupPath(project))
		} else {
			fmt.Printf("An earlier rollback backup at %s was kept unchanged; it may not hold the file this run replaced.\n", backupPath(project))
		}
		fmt.Println("Both settings are project policy. Restart every mw process for this project so they load the new file, then run mw state and mw lead-setup to verify.")
		return nil
	}
	fmt.Printf("Wired the Lead roles in %s: Planner %s, LeadFollowUp %s.\n", project, planner, followUp)
	if wrote {
		fmt.Printf("Rollback backup of the previous project file: %s\n", backupPath(project))
	} else {
		fmt.Printf("An earlier rollback backup at %s was kept unchanged.\n", backupPath(project))
	}
	fmt.Println("Both settings are project policy. Restart every mw process for this project so they load the new file, then run mw lead-setup to verify.")
	return nil
}

// extendFailure reports a failed transactional extension on a bound project.
// It first tries to restore the exact pre-change bytes this run read. Its
// recovery advice never claims that the backup on disk holds this run's
// pre-change file: an earlier run may have written it.
func extendFailure(project string, raw []byte, mode os.FileMode, wrote bool, cause error) error {
	if err := restoreProject(project, raw, mode); err != nil {
		if wrote {
			return fmt.Errorf("%w; restoring the previous project file also failed: %v. The project file now holds the new wiring while the ledger still binds the previous policy: do not start mw processes on this project. Recovery: fix the cause (often disk space or permissions), then, while the project is paused with nothing assigned, copy %s over %s and run mw lead-setup without flags to verify", cause, err, backupPath(project), project)
		}
		return fmt.Errorf("%w; restoring the previous project file also failed: %v. The project file now holds the new wiring while the ledger still binds the previous policy: do not start mw processes on this project. Recovery: fix the cause, then restore the pre-change project file by hand while the project is paused with nothing assigned (the backup at %s is from an earlier run and may not match this one), and run mw lead-setup without flags to verify", cause, err, backupPath(project))
	}
	if wrote {
		return fmt.Errorf("%w. Nothing was changed: the previous project file was restored, so the binding and the file agree again, and the rollback backup %s holds it. Fix the cause, then rerun mw lead-setup", cause, backupPath(project))
	}
	return fmt.Errorf("%w. Nothing was changed: the previous project file was restored, so the binding and the file agree again. Fix the cause, then rerun mw lead-setup", cause)
}

// flags is a thin wrapper so the command reads like the other mw commands.
func leadSetupFlags(args []string) (planner, followUp string, err error) {
	flags := flag.NewFlagSet("lead-setup", flag.ContinueOnError)
	flags.StringVar(&planner, "planner", "", "absolute planner executable")
	flags.StringVar(&followUp, "follow-up", "", "absolute LeadFollowUp executable")
	if flags.Parse(args) != nil || flags.NArg() != 0 {
		return "", "", errors.New(leadUsage)
	}
	return planner, followUp, nil
}
