package dashboard

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGeneratedArchitecture(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "architecture.json")
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	open := func(mapPath, architecture, repo string) func(string) string {
		t.Helper()
		m := http.NewServeMux()
		if err := RegisterProject(m, mapPath, "", architecture, repo); err != nil {
			t.Fatal(err)
		}
		return func(url string) string {
			w := httptest.NewRecorder()
			m.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
			if w.Code != 200 {
				t.Fatal(url, w.Code)
			}
			return w.Body.String()
		}
	}
	// Realistic extractor names: workspace packages, scoped packages and root modules.
	mapFile := func(repo, revision string) string {
		return `{"projectRepo":"` + repo + `","revision":"` + revision + `","generatedAt":"2026-12-18T08:00:00Z","components":[` +
			`{"name":"server/campaigns","description":"secret from code","evidence":["src/web.ts"],"dependsOn":["server/db","@duckdb/node-api","server/db","server/campaigns"]},` +
			`{"name":"server/db"},{"name":"@duckdb/node-api"},{"name":"socket.io"},{"name":"server (root modules)"},{"name":"(root modules)"},{"name":"server/db"}]}`
	}
	const api = "/api/architecture"

	// Missing map: an actionable state, not an error page.
	get := open("", generated, "/srv/repo.git")
	if body := get(api); body != `{"Status":"missing"}` {
		t.Fatal(body)
	}
	first, second := strings.Repeat("a", 40), strings.Repeat("b", 40)
	write(generated, mapFile("/srv/repo.git", first))
	body := get(api)
	if !strings.Contains(body, `"Status":"ok"`) || !strings.Contains(body, `"Revision":"`+first+`"`) || !strings.Contains(body, `"GeneratedAt":"2026-12-18T08:00:00Z"`) ||
		!strings.Contains(body, `{"Name":"@duckdb/node-api","DependsOn":[]}`) ||
		!strings.Contains(body, `{"Name":"socket.io","DependsOn":[]},{"Name":"server (root modules)","DependsOn":[]}`) ||
		!strings.Contains(body, `{"Name":"server/campaigns","DependsOn":["server/db","@duckdb/node-api"]}`) ||
		!strings.Contains(body, `{"Name":"(root modules)","DependsOn":[]}]`) {
		t.Fatal(body)
	}
	for _, leak := range []string{"secret", "evidence", "src/web.ts", "passwd", "../etc", "/srv/repo.git"} {
		if strings.Contains(body, leak) {
			t.Fatal("leaked", leak, body)
		}
	}
	// A new commit rewrites the file. The running dashboard serves it on the next read.
	write(generated, mapFile("/srv/repo.git", second))
	if body = get(api); !strings.Contains(body, second) || strings.Contains(body, first) {
		t.Fatal(body)
	}
	// A map generated for another project is withheld.
	if body = open("", generated, "/srv/other.git")(api); body != `{"Status":"mismatch"}` {
		t.Fatal(body)
	}
	write(generated, "not json")
	if body = get(api); body != `{"Status":"invalid"}` {
		t.Fatal(body)
	}
	write(generated, mapFile("/srv/repo.git", "nothex"))
	if body = get(api); body != `{"Status":"invalid"}` {
		t.Fatal(body)
	}
	if body = open("", "", "/srv/repo.git")(api); body != `{"Status":"none"}` {
		t.Fatal(body)
	}

	// A configured productArchitecture wins. The feature map and its links stay as configured.
	write(generated, mapFile("/srv/repo.git", second))
	manual := filepath.Join(dir, "manual.json")
	write(manual, `{"featureMap":[{"name":"Inbox","workIDs":[7]}],"productArchitecture":[{"name":"Site","workIDs":[9]}]}`)
	get = open(manual, generated, "/srv/repo.git")
	if body = get(api); body != `{"Status":"manual"}` {
		t.Fatal(body)
	}
	if page := get("/product/architecture"); !strings.Contains(page, `"Name":"Site"`) || !strings.Contains(page, `"Name":"Inbox"`) {
		t.Fatal(page)
	}

	// Explicit V3 work links attach to generated components by name.
	linked := filepath.Join(dir, "linked.json")
	write(linked, `{"featureMap":[{"name":"Inbox"}],"architectureWorkIDs":{"server/campaigns":[42,42,0]}}`)
	get = open(linked, generated, "/srv/repo.git")
	if body = get(api); !strings.Contains(body, `{"Name":"server/campaigns","DependsOn":["server/db","@duckdb/node-api"],"WorkIDs":[42]}`) {
		t.Fatal(body)
	}
	if page := get("/product"); strings.Contains(page, "ArchitectureWorkIDs") {
		t.Fatal(page)
	}
}
