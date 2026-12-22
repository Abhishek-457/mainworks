package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

// Only trusted capture code sees the candidate. The model receives a fresh
// directory with screenshots and the brief, never the checkout or proof paths.
func (p Project) visualQA(ctx context.Context, a ledger.Assignment, r *ledger.Result) error {
	root, err := os.MkdirTemp("", "mw-qa-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)
	shots := filepath.Join(root, "capture")
	review := filepath.Join(root, "review")
	for _, d := range []string{shots, review} {
		if err := os.Mkdir(d, 0700); err != nil {
			return err
		}
	}
	command := func(path, dir string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, path)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir, "MW_TITLE=" + a.Title, "MW_CRITERIA=" + a.Criteria, "MW_REVISION=" + a.Candidate, "MW_ENVIRONMENT=" + scenarioEnvironment(a), fmt.Sprintf("MW_ID=%d", a.ID)}
		return cmd
	}
	observed := filepath.Join(root, "observed")
	capture := command(p.QACapture, root)
	capture.Env = append(capture.Env, "MW_QA_DIR="+shots, "MW_OBSERVED_REVISION="+observed)
	if a.Stage == "validation" {
		tree := filepath.Join(root, "candidate")
		if err := gitops.Checkout(ctx, p.Repo, a.Candidate, tree); err != nil {
			return err
		}
		capture.Env = append(capture.Env, "MW_SCENARIO_TREE="+tree)
	}
	if err := job.Run(capture); err != nil {
		return fmt.Errorf("QA screenshot capture: %w", err)
	}
	sha, err := job.ReadRegular(observed, 128)
	if err != nil || strings.TrimSpace(string(sha)) != a.Candidate {
		return errors.New("QA capture did not confirm the assigned revision")
	}
	files, err := os.ReadDir(shots)
	if err != nil {
		return err
	}
	count := len(files)
	video := count > 0 && files[count-1].Name() == "run.webm"
	if video {
		count--
	}
	if count < 1 || count > 8 {
		return errors.New("QA capture requires 1 to 8 numbered screenshots")
	}
	if err := os.MkdirAll(p.QAArchive, 0700); err != nil {
		return err
	}
	archive, err := os.MkdirTemp(p.QAArchive, fmt.Sprintf("work-%d-", a.ID))
	if err != nil {
		return err
	}
	defer func() {
		if r.QA == nil {
			os.RemoveAll(archive)
		}
	}()
	var names []string
	for i := 1; i <= count; i++ {
		name := fmt.Sprintf("%d.png", i)
		data, err := job.ReadRegular(filepath.Join(shots, name), 8<<20)
		if err != nil {
			return fmt.Errorf("QA screenshot %s: %w", name, err)
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil || int64(cfg.Width)*int64(cfg.Height) > 32000000 {
			return fmt.Errorf("invalid or oversized QA screenshot %s", name)
		}
		if _, err := png.Decode(bytes.NewReader(data)); err != nil {
			return fmt.Errorf("invalid QA screenshot %s", name)
		}
		if err := os.WriteFile(filepath.Join(archive, name), data, 0600); err != nil {
			return err
		}
		names = append(names, name)
		if err := os.WriteFile(filepath.Join(review, name), data, 0600); err != nil {
			return err
		}
	}
	if video {
		data, err := job.ReadRegular(filepath.Join(shots, "run.webm"), 128<<20)
		if err != nil || !bytes.HasPrefix(data, []byte{0x1a, 0x45, 0xdf, 0xa3}) {
			return errors.New("invalid or oversized QA video")
		}
		if err := os.WriteFile(filepath.Join(archive, "run.webm"), data, 0600); err != nil {
			return err
		}
		names = append(names, "run.webm")
	}
	r.QAPath = filepath.Base(archive)
	r.QA = &ledger.QARecord{Files: names}
	agent := command(p.QAAgent, review)
	agent.Env = append(agent.Env, fmt.Sprintf("MW_QA_COUNT=%d", count))
	// The agent reads approved guidance: the tested base before merge and the
	// released revision, already on main, on the live check.
	guideRev := a.Base
	if a.Stage == "released" {
		guideRev = a.Candidate
	}
	guide, summary, err := p.GuidanceContext(ctx, guideRev, root)
	if err != nil {
		return err
	}
	agent.Env = append(agent.Env, guide...)
	if summary != "" {
		r.Detail += "\n" + summary
	}
	var output logBuffer
	agent.Stdout = &output
	if err := job.Run(agent); err != nil {
		return fmt.Errorf("QA agent unavailable: %w", err)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var answer struct{ Verdict, Reason string }
	if output.Len() >= 65536 || json.Unmarshal([]byte(output.String()), &answer) != nil || strings.TrimSpace(answer.Reason) == "" || len(answer.Reason) > 4096 {
		return errors.New("QA agent returned an incomplete verdict")
	}
	switch answer.Verdict {
	case "pass", "fail", "blocked":
		r.QA.Verdict, r.QA.Reason = answer.Verdict, answer.Reason
		r.Detail = fmt.Sprintf("QA agent · %s · %d screenshots · %s\n%s", answer.Verdict, count, answer.Reason, r.Detail)
	default:
		return errors.New("QA agent returned an unknown verdict")
	}
	if answer.Verdict == "fail" {
		r.Outcome = "failed"
		return errors.New("QA agent found a defect")
	}
	if answer.Verdict == "blocked" {
		return errors.New("QA agent needs more evidence")
	}
	return nil
}
