package dashboard

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Case definitions come from the bound bare repository at the revision
// recorded for the historical run. Only read-only git plumbing runs, with
// local-only configuration. Product code, hooks and tests never run. Only
// allowlisted display fields survive: description, and each step's name,
// kind, HTTP method and numeric status. Everything else is never decoded.
const (
	maxDefinitionBytes  = 128 << 10
	maxDefinitionSteps  = 64
	maxDescriptionRunes = 4000
	maxStepNameRunes    = 300
	gitTimeout          = 10 * time.Second
)

var (
	caseIDPattern         = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	caseRevisionCheck     = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)
	stepKindPattern       = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,31}$`)
	httpMethodPattern     = regexp.MustCompile(`^[A-Z]{3,10}$`)
	errDefinitionTooLarge = errors.New("case definition exceeds the size cap")
)

// caseStep is the allowlisted view of one ordered action.
type caseStep struct {
	Name   string `json:",omitempty"`
	Kind   string `json:",omitempty"`
	Method string `json:",omitempty"`
	Status *int   `json:",omitempty"`
}

// caseSource is the allowlisted view of a case definition. Unavailable marks
// an E2E case whose definition could not be read at its recorded revision.
type caseSource struct {
	Revision    string     `json:",omitempty"`
	Description string     `json:",omitempty"`
	Steps       []caseStep `json:",omitempty"`
	Unavailable bool       `json:",omitempty"`
}

// archivedCase is one row of the exported case snapshot. Source is only
// ever set by enrichCaseSources, never taken from the archive file.
type archivedCase struct {
	ID, Title, Category, Target, Result, At, SHA, Environment, LastFailure string
	Runs                                                                   int
	Required, Flaky, Stale                                                 bool
	PassRate                                                               *float64
	Source                                                                 *caseSource `json:",omitempty"`
}

func unavailableSource() *caseSource {
	return &caseSource{Unavailable: true}
}

func clampText(text string, limit int) string {
	text = strings.TrimSpace(text)
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return strings.TrimSpace(string([]rune(text)[:limit]))
}

// jsonText returns a JSON string value, or nothing for any other type.
func jsonText(raw json.RawMessage) string {
	var text string
	if len(raw) == 0 || json.Unmarshal(raw, &text) != nil {
		return ""
	}
	return text
}

// definitionDescription accepts a string or an array of paragraph strings.
func definitionDescription(raw json.RawMessage) string {
	if text := jsonText(raw); text != "" {
		return clampText(text, maxDescriptionRunes)
	}
	var parts []json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var paragraphs []string
	for _, part := range parts {
		if text := strings.TrimSpace(jsonText(part)); text != "" {
			paragraphs = append(paragraphs, text)
		}
	}
	return clampText(strings.Join(paragraphs, "\n\n"), maxDescriptionRunes)
}

// definitionStatus keeps only an integral HTTP status code.
func definitionStatus(raw json.RawMessage) *int {
	var n float64
	if len(raw) == 0 || json.Unmarshal(raw, &n) != nil || n != math.Trunc(n) || n < 100 || n > 599 {
		return nil
	}
	status := int(n)
	return &status
}

// limitedBuffer bounds git output instead of buffering an arbitrarily
// large blob in memory.
type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.buf.Len()+len(p) > l.max {
		return 0, errDefinitionTooLarge
	}
	return l.buf.Write(p)
}

// hardenedGit runs a read-only git plumbing command against the bare
// repository with local-only configuration: no replace refs, no lazy
// fetch, no hooks, no system or global config and no protocols.
func hardenedGit(ctx context.Context, repo string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{
		"--git-dir=.", "--no-replace-objects", "-c", "core.hooksPath=/dev/null",
	}, args...)...)
	cmd.Dir = repo
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1",
		"GIT_ALLOW_PROTOCOL=", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "LC_ALL=C",
	}
	out := &limitedBuffer{max: maxDefinitionBytes}
	cmd.Stdout = out
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s: %w", args[0], err)
	}
	return out.buf.Bytes(), nil
}

// readCaseDefinition reads e2e/cases/<id>.json at the recorded commit via
// git cat-file and reduces it to allowlisted fields. The tree entry is
// checked first so only a regular file within the size cap is read.
func readCaseDefinition(repo, id, revision string) *caseSource {
	if repo == "" || !caseIDPattern.MatchString(id) || !caseRevisionCheck.MatchString(revision) {
		return unavailableSource()
	}
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
	defer cancel()
	entry, err := hardenedGit(ctx, repo, "ls-tree", "-l", revision+"^{commit}", "--", "e2e/cases/"+id+".json")
	if err != nil {
		return unavailableSource()
	}
	meta, _, found := strings.Cut(string(entry), "\t")
	fields := strings.Fields(meta)
	// Git stores symlink targets as blobs too. Only read a regular file.
	if !found || len(fields) != 4 || (fields[0] != "100644" && fields[0] != "100755") || fields[1] != "blob" || !caseRevisionCheck.MatchString(fields[2]) {
		return unavailableSource()
	}
	size, err := strconv.Atoi(fields[3])
	if err != nil || size <= 0 || size > maxDefinitionBytes {
		return unavailableSource()
	}
	blob, err := hardenedGit(ctx, repo, "cat-file", "blob", fields[2])
	if err != nil || len(blob) == 0 {
		return unavailableSource()
	}
	// Decode only allowlisted keys, each as raw JSON, so a discarded field
	// of any type (an argv array, an object path) cannot fail the parse.
	var raw struct {
		ID, Description, Steps json.RawMessage
	}
	if err := json.Unmarshal(blob, &raw); err != nil || (raw.ID != nil && jsonText(raw.ID) != id) {
		return unavailableSource()
	}
	source := &caseSource{Revision: revision, Description: definitionDescription(raw.Description)}
	var steps []json.RawMessage
	if len(raw.Steps) > 0 && json.Unmarshal(raw.Steps, &steps) != nil {
		steps = nil
	}
	for _, rawStep := range steps {
		if len(source.Steps) >= maxDefinitionSteps {
			break
		}
		var item struct {
			Name, Kind, Method, Status json.RawMessage
		}
		if json.Unmarshal(rawStep, &item) != nil {
			continue
		}
		step := caseStep{
			Name:   clampText(jsonText(item.Name), maxStepNameRunes),
			Kind:   strings.TrimSpace(jsonText(item.Kind)),
			Method: strings.ToUpper(strings.TrimSpace(jsonText(item.Method))),
			Status: definitionStatus(item.Status),
		}
		if !stepKindPattern.MatchString(step.Kind) {
			step.Kind = ""
		}
		if !httpMethodPattern.MatchString(step.Method) {
			step.Method = ""
		}
		if step.Name == "" && step.Kind == "" && step.Method == "" && step.Status == nil {
			continue
		}
		source.Steps = append(source.Steps, step)
	}
	if source.Description == "" && len(source.Steps) == 0 {
		return unavailableSource()
	}
	return source
}

// enrichCaseSources attaches allowlisted definitions to E2E cases and
// clears any source block on every other case. E2E cases without a
// readable definition report it as unavailable and keep their statistics.
// It runs once on archive load; the served body caches the result.
func enrichCaseSources(repo string, cases []archivedCase) {
	for i := range cases {
		cases[i].Source = nil
		if cases[i].Target != "" {
			cases[i].Source = readCaseDefinition(repo, cases[i].ID, cases[i].SHA)
		}
	}
}
