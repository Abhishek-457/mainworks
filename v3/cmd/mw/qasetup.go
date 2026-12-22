package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"mainworks.local/v3/internal/runner"
)

// qaExample is a safe starting point. It holds no credentials.
const qaExample = `{
  "QAArchive": "/var/lib/mainworks/qa-archive",
  "InteractiveQA": "/opt/mainworks/qa/interactive",
  "InteractivePaths": ["web/", "src/components/", "styles/app.css"],
  "InteractiveSteps": 20,
  "InteractiveMinutes": 10
}`

// qaSetup prints a browser QA readiness report for the project file. It reuses
// runner.Load validation, opens no database, runs no wrapper or model, prints no
// credentials and changes no file, approval, sharing setting or policy.
// share is MW_SHARE_QA in this shell, which can differ from the mw serve process.
func qaSetup(w io.Writer, project, share string) error {
	line := func(label, value string) { fmt.Fprintf(w, "%s: %s\n", label, value) }
	fmt.Fprintln(w, "Mainworks browser QA readiness (read-only, nothing is changed)")
	var todo []string
	var p runner.Project
	loaded := false
	if project == "" {
		line("Project", "not configured. MW_PROJECT is unset.")
		todo = append(todo, "Set MW_PROJECT to the project JSON file and rerun mw qa-setup.")
	} else if q, _, err := runner.Load(project); err != nil {
		line("Project", "configuration rejected: "+err.Error())
		todo = append(todo, "Fix the project file until it passes validation, then rerun mw qa-setup.")
	} else {
		p, loaded = q, true
		line("Project", project)
	}
	archiveOK, driverOK := false, false
	if loaded {
		switch info, err := os.Lstat(p.QAArchive); {
		case p.QAArchive == "":
			line("QA archive", "not configured")
			todo = append(todo, "Add QAArchive, an absolute private directory outside the repository, to the project file.")
		case err != nil:
			line("QA archive", p.QAArchive+" does not exist")
			todo = append(todo, "Create the archive as the runner user: install -d -m 0700 "+p.QAArchive)
		case !info.IsDir():
			line("QA archive", p.QAArchive+" is not a directory")
			todo = append(todo, "Point QAArchive at a private directory.")
		case info.Mode().Perm()&0o077 != 0:
			line("QA archive", p.QAArchive+" is accessible to other users")
			todo = append(todo, "Restrict the archive: chmod 0700 "+p.QAArchive)
		default:
			archiveOK = true
			line("QA archive", p.QAArchive+" (private directory)")
		}
		if p.InteractiveQA == "" {
			line("Interactive QA", "not configured. Validation runs as before.")
			todo = append(todo, "Install a trusted wrapper outside the repository (docs/qa.md, Wrapper contract) and add InteractiveQA and InteractivePaths.")
		} else if info, err := os.Stat(p.InteractiveQA); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
			line("Interactive QA", p.InteractiveQA+" is not an executable file")
			todo = append(todo, "Install the operator wrapper at "+p.InteractiveQA+" with mode 0700.")
		} else {
			driverOK = true
			line("Interactive QA", p.InteractiveQA)
		}
		if p.InteractiveQA != "" {
			if len(p.InteractivePaths) == 0 {
				line("Triggers", "only work titles containing [UX]")
			} else {
				line("Triggers", "changes under "+strings.Join(p.InteractivePaths, ", ")+" or a [UX] title")
			}
			steps, run := p.InteractiveLimits()
			line("Limits", fmt.Sprintf("%d steps and %d minutes per browser QA run. Set InteractiveSteps (1 to %d) and InteractiveMinutes (1 to %d) in the project file to change them. Factory -> Settings shows them.", steps, int(run.Minutes()), runner.MaxInteractiveSteps, runner.MaxInteractiveMinutes))
		}
		if p.QAAgent != "" {
			line("Visual QA", "configured")
		} else {
			line("Visual QA", "not configured (optional)")
		}
	}
	if share == "1" {
		line("Sharing", "MW_SHARE_QA=1 in this shell. This command cannot read the environment of the running mw serve process, so check MW_SHARE_QA in its environment file, for example dashboard.env.")
	} else {
		line("Sharing", "MW_SHARE_QA is not 1 in this shell. This command cannot read the environment of the running mw serve process, so check MW_SHARE_QA in its environment file, for example dashboard.env. Leave it unset unless every viewer may see QA evidence.")
	}
	configured := driverOK && archiveOK
	if configured {
		line("Driver", "configured. Wrapper and archive are in place.")
	} else {
		line("Driver", "not configured")
	}
	switch {
	case !configured:
		line("Real run", "not verified. Configure the driver first.")
	case interactiveEvidence(p.QAArchive):
		line("Real run", "not verified by this command. Interactive screenshots found in the archive (outcome not checked). Blocked and failed attempts keep screenshots too.")
		todo = append(todo, "Confirm a real run: open the item's evidence in Factory -> Work or read mw state, and check that its interactive QA verdict is pass with the current wrapper.")
	default:
		line("Real run", "not verified. No interactive screenshots in the archive. Configuration alone does not prove the wrapper, preview and model work.")
		todo = append(todo, "Verify a real run: add a small item whose title contains [UX], let it reach validation and confirm a pass verdict in Factory -> Work.")
	}
	fmt.Fprint(w, `
How it works
- Triggers: pre-merge validation runs InteractiveQA when the diff touches an InteractivePaths prefix (added, changed, moved or deleted) or the work title contains [UX].
- Limits: each browser QA run stops after InteractiveSteps screenshots (1 to 60, default 8) or InteractiveMinutes (1 to 30, default 10). Each step sends one screenshot to the model, so these bound spend. Keep Seconds above the run limit. A run that reaches a limit is blocked: raise InteractiveSteps in the project file and run mw qa-retry; the limits never change a check, so this works while work is unfinished. Factory -> Settings shows the effective limits.
- Archive: every attempt, including blocked and failed ones, keeps its screenshots and optional run.webm in QAArchive as interactive-* files. Back it up with the database.
- Sharing is disabled by default. Set MW_SHARE_QA=1 on the mw serve process, for example in dashboard.env, only if every viewer may see QA verdicts, screenshots and video. This command never sets it.
- Policy: InteractiveQA, InteractivePaths and QAArchive are project policy. Change them only after existing work finishes: run mw pause and wait until mw state shows nothing assigned. The Coordinator rejects policy changes while work is unfinished. The InteractiveSteps and InteractiveMinutes limits stay out of the policy key, so a held run can be retried under a raised limit.

Example project settings (copy and adapt the paths):
`)
	fmt.Fprintln(w, qaExample)
	fmt.Fprintln(w, "\nNext steps")
	for _, t := range todo {
		fmt.Fprintln(w, "- "+t)
	}
	fmt.Fprintln(w, "See docs/qa.md for the wrapper contract and recovery.")
	return nil
}

// interactiveEvidence reports whether any interactive attempt archived a screenshot.
// It does not read verdicts: blocked and failed attempts keep screenshots too.
// It only lists directories and never follows symbolic links.
func interactiveEvidence(archive string) bool {
	dirs, err := os.ReadDir(archive)
	if err != nil {
		return false
	}
	for _, d := range dirs {
		if !d.IsDir() || !strings.HasPrefix(d.Name(), "work-") {
			continue
		}
		files, err := os.ReadDir(filepath.Join(archive, d.Name()))
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.Type().IsRegular() && strings.HasPrefix(f.Name(), "interactive-") && strings.HasSuffix(f.Name(), ".png") {
				return true
			}
		}
	}
	return false
}
