// Package dashboard serves read-only views of the coordinator's work ledger.
package dashboard

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"html/template"
	"net/http"
	"os"
)

//go:embed factory.html
var factory []byte

//go:embed pager.js
var pagerScript []byte

//go:embed product.js
var productScript []byte

//go:embed reports.html
var reports []byte

//go:embed dashboard.css
var styles []byte

//go:embed help.js
var help []byte

//go:embed dispatch.js
var dispatch []byte

//go:embed theme.js
var themeScript []byte

//go:embed agents.js
var agentsScript []byte

func Register(m *http.ServeMux, features template.HTML) {
	product := bytes.Replace(reports, []byte("<!--project-features-->"), []byte(features), 1)
	for _, path := range []string{"/product", "/product/architecture", "/product/quality", "/product/guide", "/releases"} {
		m.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) { write(w, "text/html", product) })
	}
	m.HandleFunc("GET /pager.js", func(w http.ResponseWriter, r *http.Request) { write(w, "text/javascript", pagerScript) })
	m.HandleFunc("GET /product.js", func(w http.ResponseWriter, r *http.Request) { write(w, "text/javascript", productScript) })
	m.HandleFunc("GET /help.js", func(w http.ResponseWriter, r *http.Request) {
		write(w, "text/javascript", help)
	})
	m.HandleFunc("GET /dispatch.js", func(w http.ResponseWriter, r *http.Request) {
		write(w, "text/javascript", dispatch)
	})
	for _, path := range []string{"/overview", "/performance", "/lead"} {
		m.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
			write(w, "text/html", reports)
		})
	}
	m.HandleFunc("GET /theme.js", func(w http.ResponseWriter, r *http.Request) { write(w, "text/javascript", themeScript) })
	m.HandleFunc("GET /agents.js", func(w http.ResponseWriter, r *http.Request) { write(w, "text/javascript", agentsScript) })
	m.HandleFunc("GET /dashboard.css", func(w http.ResponseWriter, r *http.Request) {
		write(w, "text/css", styles)
	})
}

func Page(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	if r.URL.Query().Has("work") {
		Factory(w, r)
		return
	}
	write(w, "text/html", reports)
}

func Factory(w http.ResponseWriter, r *http.Request) {
	write(w, "text/html", factory)
}

func write(w http.ResponseWriter, contentType string, data []byte) {
	w.Header().Set("Content-Type", contentType+"; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(data)
}

// architecturePath names an optional generated component map, reread on every request.
func RegisterProject(m *http.ServeMux, mapPath, archivePath, architecturePath, activeRepo string) error {
	config, err := readProduct(mapPath)
	if err != nil {
		return err
	}
	manual, links := len(config.ProductArchitecture) > 0, config.ArchitectureWorkIDs
	body, err := config.html()
	if err != nil {
		return err
	}
	Register(m, body)
	if err = registerPerformance(m, config.Performance); err != nil {
		return err
	}
	RegisterCases(m, archivePath, config.Repository, activeRepo)
	RegisterArchitecture(m, architecturePath, activeRepo, manual, links)
	return nil
}

// Keep the optional V2 snapshot off the live refresh path. Only expose
// report fields, never raw run documents, step inputs or logs.
func RegisterCases(m *http.ServeMux, path, repository, activeRepo string) {
	type entry struct{ Key, Title, Goal, Stage string }
	var archive struct {
		Work        json.RawMessage `json:",omitempty"`
		Repository  string
		ProjectRepo string `json:",omitempty"`
		TakenAt     string
		Window      int
		Cases       []archivedCase
	}
	var err error
	if path != "" {
		var data []byte
		data, err = os.ReadFile(path)
		if err == nil {
			err = json.Unmarshal(data, &archive)
		}
	}
	bound := activeRepo != "" && archive.ProjectRepo == activeRepo && repository != "" && archive.Repository == repository
	archive.Repository = ""
	archive.ProjectRepo = ""
	// Never pass a source block through from the archive file. Only
	// definitions read once from the bound repository are served.
	for i := range archive.Cases {
		archive.Cases[i].Source = nil
	}
	if bound {
		enrichCaseSources(activeRepo, archive.Cases)
	}
	var work []entry
	var workErr error
	if archive.Work != nil {
		workErr = json.Unmarshal(archive.Work, &work)
	}
	archive.Work = nil
	for route, payload := range map[string]any{
		"case": archive,
		"work": struct {
			TakenAt string
			Work    []entry
		}{archive.TakenAt, work},
	} {
		body, marshalErr := json.Marshal(payload)
		m.HandleFunc("GET /api/"+route+"-archive", func(w http.ResponseWriter, r *http.Request) {
			if (route == "work" && workErr != nil) || err != nil || marshalErr != nil || path != "" && (!bound || archive.Cases == nil || archive.TakenAt == "") {
				http.Error(w, "Archive unavailable", http.StatusServiceUnavailable)
				return
			}
			write(w, "application/json", body)
		})
	}
}
