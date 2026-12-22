package dashboard

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Generated component maps come from scripts/export-architecture.mjs. Only plain
// component names, direct dependencies, the main revision and the generation
// time reach the page. The bound repository path stays on the server.
var (
	componentName = regexp.MustCompile(`^(?:[A-Za-z0-9@(+][A-Za-z0-9@()+ ._-]{0,62})(?:/[A-Za-z0-9@(+][A-Za-z0-9@()+ ._-]{0,62})*$`)
	commitID      = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
)

type generatedComponent struct {
	Name      string
	DependsOn []string
	WorkIDs   []int64 `json:",omitempty"`
}

// Status is manual, none, missing, unreadable, mismatch, invalid or ok.
type architectureView struct {
	Status      string
	Revision    string               `json:",omitempty"`
	GeneratedAt string               `json:",omitempty"`
	Components  []generatedComponent `json:",omitempty"`
}

func safeComponent(name string) bool {
	if !componentName.MatchString(name) || strings.Contains(name, "..") {
		return false
	}
	// A dotted last segment in a slash-separated name is a file path
	// (src/api.ts), never a component name.
	if i := strings.LastIndex(name, "/"); i >= 0 && strings.Contains(name[i+1:], ".") {
		return false
	}
	return true
}

func readArchitecture(path, activeRepo string, links map[string][]int64) architectureView {
	if path == "" {
		return architectureView{Status: "none"}
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return architectureView{Status: "missing"}
	}
	var file struct {
		ProjectRepo, Revision, GeneratedAt string
		Components                         []struct {
			Name      string
			DependsOn []string
		}
	}
	if err != nil {
		return architectureView{Status: "unreadable"}
	}
	if json.Unmarshal(data, &file) != nil {
		return architectureView{Status: "invalid"}
	}
	if activeRepo == "" || file.ProjectRepo != activeRepo {
		return architectureView{Status: "mismatch"}
	}
	if !commitID.MatchString(file.Revision) {
		return architectureView{Status: "invalid"}
	}
	view := architectureView{Status: "ok", Revision: file.Revision}
	if at, err := time.Parse(time.RFC3339, file.GeneratedAt); err == nil {
		view.GeneratedAt = at.UTC().Format(time.RFC3339)
	}
	seen := map[string]bool{}
	for _, c := range file.Components {
		if !safeComponent(c.Name) || seen[c.Name] {
			continue
		}
		seen[c.Name] = true
		node := generatedComponent{Name: c.Name, DependsOn: []string{}}
		for _, dep := range c.DependsOn {
			if safeComponent(dep) && dep != c.Name && !slices.Contains(node.DependsOn, dep) {
				node.DependsOn = append(node.DependsOn, dep)
			}
		}
		for _, id := range links[c.Name] {
			if id > 0 && !slices.Contains(node.WorkIDs, id) {
				node.WorkIDs = append(node.WorkIDs, id)
			}
		}
		view.Components = append(view.Components, node)
	}
	return view
}

// RegisterArchitecture rereads the generated map on every request, so a new
// main appears on the next Product refresh without restarting. A configured
// productArchitecture stays authoritative and the file is then ignored.
func RegisterArchitecture(m *http.ServeMux, path, activeRepo string, manual bool, links map[string][]int64) {
	m.HandleFunc("GET /api/architecture", func(w http.ResponseWriter, r *http.Request) {
		view := architectureView{Status: "manual"}
		if !manual {
			view = readArchitecture(path, activeRepo, links)
		}
		body, err := json.Marshal(view)
		if err != nil {
			http.Error(w, "Architecture unavailable", http.StatusInternalServerError)
			return
		}
		write(w, "application/json", body)
	})
}
