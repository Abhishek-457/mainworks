package runner

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"mainworks.local/v3/internal/gitops"
)

// Guidance stays small and predictable for every model-backed role.
const (
	guideFileLimit  = 64 << 10
	guideTotalLimit = 256 << 10
)

// GuideFile names one guidance path. It never holds the contents.
type GuideFile struct {
	Path   string `json:"path"`
	Bytes  int    `json:"bytes,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// GuideManifest records what a role received from one approved revision.
type GuideManifest struct {
	Revision string      `json:"revision"`
	Included []GuideFile `json:"included"`
	Omitted  []GuideFile `json:"omitted"`
}

// guidePaths is AGENTS.md followed by the configured guides. Sharing is opt-in.
func (p Project) guidePaths() []string {
	if len(p.Guidance) == 0 {
		return nil
	}
	paths := []string{"AGENTS.md"}
	for _, path := range p.Guidance {
		if !slices.Contains(paths, path) {
			paths = append(paths, path)
		}
	}
	return paths
}

// readGuidance reads committed regular files at rev. Nothing is checked out or run.
func (p Project) readGuidance(ctx context.Context, rev string) (GuideManifest, map[string][]byte, error) {
	m := GuideManifest{Revision: rev, Included: []GuideFile{}, Omitted: []GuideFile{}}
	paths := p.guidePaths()
	modes, err := gitops.TreeModes(ctx, p.Repo, rev, paths)
	if err != nil {
		return m, nil, err
	}
	files := map[string][]byte{}
	total := 0
	for _, path := range paths {
		var data []byte
		reason := ""
		switch modes[path] {
		case "":
			reason = "missing"
		case "100644", "100755":
			data, err = gitops.Blob(ctx, p.Repo, rev, path, guideFileLimit)
			switch {
			case errors.Is(err, gitops.ErrTooLarge):
				reason = "over 64 KiB"
			case err != nil:
				return m, nil, err
			case total+len(data) > guideTotalLimit:
				reason = "over the 256 KiB total"
			}
		default:
			reason = "not a regular file"
		}
		if reason != "" {
			m.Omitted = append(m.Omitted, GuideFile{Path: path, Reason: reason})
			continue
		}
		total += len(data)
		files[path] = data
		m.Included = append(m.Included, GuideFile{Path: path, Bytes: len(data), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))})
	}
	return m, files, nil
}

// GuidanceManifest lists what rev would share, without contents.
func (p Project) GuidanceManifest(ctx context.Context, rev string) (GuideManifest, error) {
	m, _, err := p.readGuidance(ctx, rev)
	return m, err
}

// GuidanceContext writes the guidance of an approved revision under parent
// and returns the adapter variables and one summary line for the private log.
// Callers pass an approved revision, never a candidate, so candidate text never
// becomes policy for its own review. Without Guidance it shares nothing.
func (p Project) GuidanceContext(ctx context.Context, rev, parent string) ([]string, string, error) {
	if len(p.Guidance) == 0 {
		return nil, "", nil
	}
	m, files, err := p.readGuidance(ctx, rev)
	if err != nil {
		return nil, "", fmt.Errorf("reading guidance at %s: %w", rev, err)
	}
	dir := filepath.Join(parent, "guidance")
	if err = os.Mkdir(dir, 0700); err != nil {
		return nil, "", err
	}
	for path, data := range files {
		target := filepath.Join(dir, filepath.FromSlash(path))
		if err = os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return nil, "", err
		}
		if err = os.WriteFile(target, data, 0600); err != nil {
			return nil, "", err
		}
	}
	manifest := filepath.Join(parent, "guidance.json")
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, "", err
	}
	if err = os.WriteFile(manifest, append(data, '\n'), 0600); err != nil {
		return nil, "", err
	}
	return []string{"MW_GUIDANCE_DIR=" + dir, "MW_GUIDANCE_MANIFEST=" + manifest, "MW_GUIDANCE_REVISION=" + rev}, m.Summary(), nil
}

// Summary names the revision, included paths and omissions, never contents.
func (m GuideManifest) Summary() string {
	var included, omitted []string
	for _, f := range m.Included {
		included = append(included, f.Path)
	}
	for _, f := range m.Omitted {
		omitted = append(omitted, f.Path+" ("+f.Reason+")")
	}
	line := "Guidance · revision " + m.Revision + " · included "
	if len(included) == 0 {
		line += "nothing"
	} else {
		line += strings.Join(included, ", ")
	}
	if len(omitted) > 0 {
		line += " · omitted " + strings.Join(omitted, ", ")
	}
	return line
}
