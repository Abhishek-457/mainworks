// Package doctor investigates stalled work at any stage. An
// operator-configured executable receives a bounded private JSON request on
// stdin and answers one structured verdict. The Coordinator calls it only for
// detected incidents, outside ledger transactions, with a timeout. Verdicts
// are never executed and only the fixed actions below are accepted.
package doctor

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"mainworks.local/v3/internal/job"
)

// Actions a doctor verdict may take. Anything else is refused.
const (
	None     = "none"
	Feedback = "feedback"
	Resume   = "resume"
	Repair   = "repair"
	Escalate = "escalate"
)

const (
	// MaxAttempts bounds the doctor calls per incident.
	MaxAttempts = 3
	// MaxResumes bounds verified resumes per incident key across epochs;
	// past it a recurrence escalates instead of resuming again.
	MaxResumes = 2
	// Timeout bounds one doctor call.
	Timeout = 60 * time.Second
	// MaxText bounds every private verdict string.
	MaxText = 512
	// MaxRepairTitle keeps a clamped title inside the 200-byte hold limit,
	// including the ellipsis.
	MaxRepairTitle = 196
	// MaxCriteria bounds repair and feedback criteria well inside the
	// ledger's 4000-byte repair limit.
	MaxCriteria = 1200
	outLimit    = 64 << 10
)

// Request is the private JSON the doctor reads on stdin: identity, counts,
// the deterministic failure summary, a typed cause and evidence references,
// never raw logs.
type Request struct {
	Task     int64  `json:"task"`
	Stage    string `json:"stage"`
	Epoch    int64  `json:"epoch"`
	Revision string `json:"revision"`
	Attempts int    `json:"attempts"`
	Failures int    `json:"failures"`
	Retries  int    `json:"retries"`

	Recoveries int      `json:"recoveries"`
	Trigger    string   `json:"trigger"`
	Incident   string   `json:"incident"`
	Actor      string   `json:"actor,omitempty"`
	Host       string   `json:"host,omitempty"`
	Cause      string   `json:"cause,omitempty"`
	Related    []int64  `json:"related,omitempty"`
	Summary    string   `json:"summary"`
	Evidence   []string `json:"evidence,omitempty"`
	Prior      []string `json:"prior,omitempty"`
	Repair     int64    `json:"repair,omitempty"`

	RepairStage string `json:"repair_stage,omitempty"`
}

// Verdict is the structured answer. Only Code reaches shared views.
type Verdict struct {
	Code            string `json:"code"`
	Diagnosis       string `json:"diagnosis"`
	SuggestedFix    string `json:"suggested_fix,omitempty"`
	RegressionCheck string `json:"regression_check,omitempty"`
	Action          string `json:"action"`
	RepairTitle     string `json:"repair_title,omitempty"`
	RepairCriteria  string `json:"repair_criteria,omitempty"`
	Verified        bool   `json:"verified,omitempty"`
}

var codeRE = regexp.MustCompile(`^[a-z][a-z0-9-]{2,39}$`)

// DecodeVerdict accepts exactly one JSON object with known fields and a
// permitted action.
func DecodeVerdict(data []byte) (Verdict, error) {
	var v Verdict
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&v); err != nil || dec.More() {
		return v, errors.New("the doctor must print exactly one JSON object with code, diagnosis and action")
	}
	v.Code = strings.TrimSpace(v.Code)
	v.Diagnosis = clamp(v.Diagnosis, MaxText)
	v.SuggestedFix = clamp(v.SuggestedFix, MaxText)
	v.RegressionCheck = clamp(v.RegressionCheck, MaxText)
	v.RepairTitle = clamp(v.RepairTitle, MaxRepairTitle)
	v.RepairCriteria = clamp(v.RepairCriteria, MaxCriteria)
	switch v.Action {
	case None:
		if !codeRE.MatchString(v.Code) {
			v.Code = ""
		}
		return v, nil
	case Feedback, Resume, Repair, Escalate:
	default:
		return v, fmt.Errorf("the doctor action %q is not permitted", v.Action)
	}
	switch {
	case !codeRE.MatchString(v.Code):
		return v, errors.New("the doctor answer needs a lowercase hyphenated diagnosis code")
	case v.Diagnosis == "":
		return v, errors.New("the doctor answer needs a diagnosis")
	case v.Action == Resume && !v.Verified:
		return v, errors.New("a doctor may resume only after it verified the remediation")
	case v.Action == Repair && (v.RepairTitle == "" || v.RepairCriteria == ""):
		return v, errors.New("a repair verdict needs repair_title and repair_criteria")
	}
	return v, nil
}

// clamp bounds one private string to n bytes plus an ellipsis without
// splitting a character.
func clamp(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n] + "…"
}

// ClampLine bounds one private line.
func ClampLine(s string, n int) string { return clamp(s, n) }

// IncidentCode reduces a private incident key to a fixed-size safe code for
// the ledger's cross-host marker. It carries no private text.
func IncidentCode(key string) string {
	sum := sha256.Sum256([]byte(key))
	return "di-" + hex.EncodeToString(sum[:6])
}

// outBuffer bounds the doctor's stdout in memory.
type outBuffer struct {
	buf     bytes.Buffer
	dropped int64
}

func (b *outBuffer) Write(data []byte) (int, error) {
	k := min(max(outLimit-b.buf.Len(), 0), len(data))
	b.buf.Write(data[:k])
	b.dropped += int64(len(data) - k)
	return len(data), nil
}

// Call runs the configured doctor with the private request on stdin,
// outside any ledger transaction, and returns the verdict. The environment
// carries no credentials: only a fixed PATH and the identity of the one
// item being asked about. The caller's HOME is never forwarded, so
// credential files stay out of reach. A silent doctor is killed at the
// timeout and a caller cancellation is returned as the context error, not
// a doctor fault.
func Call(ctx context.Context, execPath string, req Request) (Verdict, error) {
	if !filepath.IsAbs(execPath) {
		return Verdict{}, errors.New("Doctor must name an absolute executable path")
	}
	data, err := json.Marshal(req)
	if err != nil {
		return Verdict{}, err
	}
	run, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	cmd := exec.CommandContext(run, execPath)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin",
		fmt.Sprintf("MW_DOCTOR_TASK=%d", req.Task), fmt.Sprintf("MW_DOCTOR_EPOCH=%d", req.Epoch),
		"MW_DOCTOR_STAGE=" + req.Stage, "MW_DOCTOR_INCIDENT=" + req.Incident}
	cmd.Stdin = bytes.NewReader(data)
	out := &outBuffer{}
	cmd.Stdout = out
	cmd.WaitDelay = 2 * time.Second
	if err := job.Run(cmd); err != nil {
		if ctx.Err() != nil {
			return Verdict{}, ctx.Err()
		}
		if errors.Is(run.Err(), context.DeadlineExceeded) {
			return Verdict{}, errors.New("the doctor did not answer within 60 seconds")
		}
		return Verdict{}, err
	}
	if ctx.Err() != nil {
		return Verdict{}, ctx.Err()
	}
	if out.dropped > 0 {
		return Verdict{}, fmt.Errorf("the doctor printed %d bytes beyond the output bound", out.dropped)
	}
	return DecodeVerdict(out.buf.Bytes())
}
