package dashboard

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

// The theme script must load from <head> on every dashboard page, including
// the Help route served by the guide package, so the saved choice applies
// before first paint.
func TestThemeScript(t *testing.T) {
	m := http.NewServeMux()
	Register(m, "")
	rec := httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/theme.js", nil))
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("mainworks.theme")) {
		t.Fatal(rec.Code, rec.Body.String())
	}
	guide, err := os.ReadFile("../guide/page.html")
	if err != nil {
		t.Fatal(err)
	}
	for name, page := range map[string][]byte{"reports": reports, "factory": factory, "guide": guide} {
		head, _, _ := bytes.Cut(page, []byte("</head>"))
		if !bytes.Contains(head, []byte(`<script src="/theme.js"></script>`)) {
			t.Fatal(name, "loads the theme script late")
		}
	}
	// Light paragraphs and warning buttons keep their status colors over the generic light rules.
	for _, rule := range []string{"[data-theme=light] p.warn{color:var(--b)}", "[data-theme=light] p.prompt{color:var(--a)}", "[data-theme=light] p:is(.meta,.quiet){color:var(--muted)}", "[data-theme=light] button.warn{color:var(--b)}"} {
		if !bytes.Contains(styles, []byte(rule)) {
			t.Fatal("missing light override", rule)
		}
	}
}
