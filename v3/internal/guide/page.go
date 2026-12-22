// Package guide renders the versioned feature register and architecture.
package guide

import (
	"embed"
	"html/template"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

//go:embed SPEC.md page.html
var files embed.FS
var page = template.Must(template.ParseFS(files, "page.html"))

type feature struct{ ID, Question, Name, Component, Decision, Check, Scope string }

func register() []feature {
	b, _ := files.ReadFile("SPEC.md")
	var rows []feature
	for _, line := range strings.Split(string(b), "\n") {
		c := strings.Split(strings.Trim(line, "| "), " | ")
		if len(c) == 7 && c[0] != "#" {
			rows = append(rows, feature{c[0], c[1], c[2], c[3], c[4], c[5], c[6]})
		}
	}
	return rows
}
func Page(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	arch, dir := r.URL.Path == "/architecture", deckDir()
	page.Execute(w, struct {
		Arch, Overview, Deck, Film bool
		Rows                       []feature
	}{arch, r.URL.Path == "/help", dir != "", arch && film(dir), register()})
}

// deckTypes lists the only files served from MW_HELP_DECK and their types.
var deckTypes = map[string]string{
	"index.html":     "text/html; charset=utf-8",
	"manual.jpg":     "image/jpeg",
	"poster.jpg":     "image/jpeg",
	"story.mp4":      "video/mp4",
	"story.vtt":      "text/vtt; charset=utf-8",
	"story.txt":      "text/plain; charset=utf-8",
	"Mainworks.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

// filmTypes lists the optional architecture film files. Older decks omit them.
var filmTypes = map[string]string{
	"architecture.mp4": "video/mp4",
	"architecture.vtt": "text/vtt; charset=utf-8",
	"architecture.txt": "text/plain; charset=utf-8",
}

// film reports whether a complete deck directory also holds every film file
// as a regular file.
func film(dir string) bool {
	if dir == "" {
		return false
	}
	for name := range filmTypes {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	return true
}

// deckDir returns the configured slide deck directory only when it is an
// absolute, real directory holding every expected regular file.
func deckDir() string {
	dir := os.Getenv("MW_HELP_DECK")
	if dir == "" || !filepath.IsAbs(dir) {
		return ""
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return ""
	}
	for name := range deckTypes {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() {
			return ""
		}
	}
	return dir
}

// Deck serves the standalone presentation under /help/deck/. It never lists
// directories and refuses symlinks, unknown names and incomplete decks.
func Deck(w http.ResponseWriter, r *http.Request) {
	name, ok := strings.CutPrefix(r.URL.Path, "/help/deck/")
	if name == "" {
		name = "index.html"
	}
	kind, known := deckTypes[name]
	if !known {
		kind, known = filmTypes[name]
	}
	dir := deckDir()
	if !ok || !known || dir == "" {
		http.NotFound(w, r)
		return
	}
	path := filepath.Join(dir, name)
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	link, linkErr := os.Lstat(path)
	if err != nil || linkErr != nil || !info.Mode().IsRegular() || !os.SameFile(info, link) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", kind)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-cache")
	// ServeContent answers byte ranges so the film can seek.
	http.ServeContent(w, r, name, info.ModTime(), f)
}
