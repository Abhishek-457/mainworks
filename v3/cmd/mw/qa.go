package main

import (
	"mainworks.local/v3/internal/ledger"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func qaFile(s *ledger.Store, archive string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, err := strconv.ParseInt(r.PathValue("event"), 10, 64)
		name := r.PathValue("file")
		if err != nil || !filepath.IsLocal(name) || filepath.Base(name) != name {
			http.NotFound(w, r)
			return
		}
		dir, err := s.QAPath(r.Context(), id, name)
		if err != nil || !filepath.IsLocal(dir) {
			http.NotFound(w, r)
			return
		}
		f, err := os.OpenInRoot(archive, filepath.Join(dir, name))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", "image/png")
		if strings.HasSuffix(name, ".webm") {
			w.Header().Set("Content-Type", "video/webm")
		}
		http.ServeContent(w, r, name, info.ModTime(), f)
	}
}
