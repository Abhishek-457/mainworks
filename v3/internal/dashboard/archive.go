package dashboard

import (
	"bytes"
	_ "embed"
	"html/template"
	"net/http"
)

//go:embed archive.html
var archiveHTML []byte

// The private archive listener does not serve dashboard assets.
var archivePage = bytes.Replace(archiveHTML, []byte("/*dashboard*/"), styles, 1)

func Archive(features template.HTML) http.HandlerFunc {
	body := bytes.Replace(archivePage, []byte("<!--product-->"), []byte(features), 1)
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		write(w, "text/html", body)
	}
}
