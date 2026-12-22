package dashboard

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCaseArchiveDisplayFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cases.json")
	if err := os.WriteFile(path, []byte(`{"projectRepo":"/private/repo","repository":"org/app","takenAt":"2026-12-13T22:19:36Z","work":[{"key":"GY-8","title":"Example","goal":"Search","stage":"done","note":"private"}],"cases":[{"id":"inbox","target":"uat","passRate":0,"command":"private","steps":[{"input":"private"}]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	m := http.NewServeMux()
	RegisterCases(m, path, "org/app", "/private/repo")
	w := httptest.NewRecorder()
	m.ServeHTTP(w, httptest.NewRequest("GET", "/api/case-archive", nil))
	body := w.Body.String()
	if w.Code != 200 || strings.Contains(body, "org/app") || strings.Contains(body, "private") || !strings.Contains(body, `"ID":"inbox"`) || !strings.Contains(body, `"PassRate":0`) {
		t.Fatal(body)
	}
	if strings.Contains(body, "GY-8") {
		t.Fatal("case response includes work")
	}
	w = httptest.NewRecorder()
	m.ServeHTTP(w, httptest.NewRequest("GET", "/api/work-archive", nil))
	body = w.Body.String()
	if w.Code != 200 || strings.Contains(body, "private") || strings.Contains(body, "org/app") || strings.Contains(body, "inbox") || !strings.Contains(body, "GY-8") || !strings.Contains(body, "Search") {
		t.Fatal(body)
	}
	other := http.NewServeMux()
	RegisterCases(other, path, "org/other", "/private/repo")
	w = httptest.NewRecorder()
	other.ServeHTTP(w, httptest.NewRequest("GET", "/api/case-archive", nil))
	if w.Code != 503 || strings.Contains(w.Body.String(), "inbox") {
		t.Fatal(w.Body.String())
	}
	{
		w = httptest.NewRecorder()
		other.ServeHTTP(w, httptest.NewRequest("GET", "/api/work-archive", nil))
		if w.Code != 503 || strings.Contains(w.Body.String(), "GY-8") {
			t.Fatal(w.Body.String())
		}
	}
	mapPath := filepath.Join(t.TempDir(), "map.json")
	if err := os.WriteFile(mapPath, []byte(`{"repository":"org/app"}`), 0600); err != nil {
		t.Fatal(err)
	}
	active := http.NewServeMux()
	if err := RegisterProject(active, mapPath, path, "", "/private/repo"); err != nil {
		t.Fatal(err)
	}
	for _, url := range []string{"/product/quality", "/api/case-archive", "/api/work-archive"} {
		out := httptest.NewRecorder()
		active.ServeHTTP(out, httptest.NewRequest("GET", url, nil))
		if out.Code != 200 || strings.Contains(out.Body.String(), "org/app") || strings.Contains(out.Body.String(), "/private/repo") {
			t.Fatal(url)
		}
	}
	switched := http.NewServeMux()
	if err := RegisterProject(switched, mapPath, path, "", "/other/repo"); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	switched.ServeHTTP(w, httptest.NewRequest("GET", "/api/work-archive", nil))
	if w.Code != 503 || strings.Contains(w.Body.String(), "GY-8") {
		t.Fatal(w.Body.String())
	}
	w = httptest.NewRecorder()
	switched.ServeHTTP(w, httptest.NewRequest("GET", "/api/case-archive", nil))
	if w.Code != 503 || strings.Contains(w.Body.String(), "inbox") {
		t.Fatal(w.Body.String())
	}

}

func TestBrokenArchiveOnlyAffectsCaseEndpoint(t *testing.T) {
	m := http.NewServeMux()
	Register(m, "")
	RegisterCases(m, filepath.Join(t.TempDir(), "absent"), "org/app", "/private/repo")
	for path, code := range map[string]int{"/product/quality": 200, "/api/case-archive": 503} {
		w := httptest.NewRecorder()
		m.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != code {
			t.Fatal(path, w.Code)
		}
	}
}

func TestInvalidWorkKeepsQualityAvailable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cases.json")
	if err := os.WriteFile(path, []byte(`{"projectRepo":"/repo","repository":"org/app","takenAt":"2026-12-13T22:19:36Z","work":{},"cases":[{"id":"inbox"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	m := http.NewServeMux()
	RegisterCases(m, path, "org/app", "/repo")
	for url, code := range map[string]int{"/api/case-archive": 200, "/api/work-archive": 503} {
		w := httptest.NewRecorder()
		m.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		if w.Code != code || (code == 200 && !strings.Contains(w.Body.String(), "inbox")) {
			t.Fatal(url, w.Code, w.Body.String())
		}
	}
}
