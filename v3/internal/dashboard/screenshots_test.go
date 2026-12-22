package dashboard

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
)

func TestPublicScreenshots(t *testing.T) {
	dir := t.TempDir()
	write := func(path, data string) {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	png := func(name string) { write(filepath.Join(dir, name), "\x89PNG\r\n\x1a\nimage") }
	for _, name := range []string{"5-2-abc.png", "5-3-abc.png", "6-2-abc.png", "7-2-abc.png", "8-2-abc.png", "9-2-old.png", "10-2-.png", "11-2-abc.png", "13-2-abc.png"} {
		png(name)
	}
	// A symlinked name must not expose a file outside the directory, even a PNG.
	secret := filepath.Join(t.TempDir(), "private.png")
	write(secret, "\x89PNG\r\n\x1a\nprivate")
	if err := os.Symlink(secret, filepath.Join(dir, "14-2-abc.png")); err != nil {
		t.Fatal(err)
	}
	// A matching name is not enough. The bytes must start with the PNG signature.
	write(filepath.Join(dir, "15-2-abc.png"), "<html><script>alert(1)</script></html>")
	write(filepath.Join(dir, "16-2-abc.png"), "\x89PN")
	pass := ledger.Event{ID: 5, WorkID: 2, Actor: "Validator", Action: "passed", Revision: "abc"}
	failed := pass
	failed.ID, failed.Action = 6, "failed"
	unverified := pass
	unverified.ID, unverified.Stage, unverified.Environment, unverified.Observed = 7, "live", "live", "older"
	live := unverified
	live.ID, live.Observed = 8, "abc"
	stale := pass
	stale.ID = 9
	blank := pass
	blank.ID, blank.Revision = 10, ""
	kept := pass
	kept.ID, kept.Screenshot = 11, "https://example.com/11.png"
	missing := pass
	missing.ID = 12
	builder := pass
	builder.ID, builder.Actor = 13, "Builder"
	linked, page, short := pass, pass, pass
	linked.ID, page.ID, short.ID = 14, 15, 16
	recorded := []ledger.Event{pass, failed, unverified, live, stale, blank, kept, missing, builder, linked, page, short}

	shots := Screenshots(dir)
	events := slices.Clone(recorded)
	shots.Attach(events)
	want := []string{"/screenshots/5-2-abc.png", "", "", "/screenshots/8-2-abc.png", "", "", "https://example.com/11.png", "", "", "", "", ""}
	for i, e := range events {
		if e.Screenshot != want[i] {
			t.Fatal(e.ID, e.Screenshot)
		}
	}
	Screenshots("").Attach(recorded)
	if recorded[0].Screenshot != "" {
		t.Fatal("unset directory attached a link")
	}

	serve := shots.Handler(func(context.Context) ([]ledger.Event, error) { return recorded, nil })
	for name, code := range map[string]int{
		"5-2-abc.png": 200, "8-2-abc.png": 200,
		"5-3-abc.png": 404, "6-2-abc.png": 404, "7-2-abc.png": 404, "9-2-old.png": 404, "10-2-.png": 404,
		"12-2-abc.png": 404, "13-2-abc.png": 404, "14-2-abc.png": 404, "15-2-abc.png": 404, "16-2-abc.png": 404,
		"": 404, "../5-2-abc.png": 404, "5-2-abc.png.bak": 404,
	} {
		req := httptest.NewRequest("GET", "/screenshots/x", nil)
		req.SetPathValue("name", name)
		rec := httptest.NewRecorder()
		serve(rec, req)
		if rec.Code != code || code == 200 && (rec.Header().Get("Content-Type") != "image/png" || rec.Body.String() != "\x89PNG\r\n\x1a\nimage") {
			t.Fatal(name, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "private") || strings.Contains(rec.Body.String(), "<script>") {
			t.Fatal(name, "exposed content")
		}
	}

	m := http.NewServeMux()
	m.HandleFunc("GET /screenshots/{name}", serve)
	for path, code := range map[string]int{"/screenshots/": 404, "/screenshots/..%2f5-2-abc.png": 404, "/screenshots/14-2-abc.png": 404, "/screenshots/5-2-abc.png": 200} {
		rec := httptest.NewRecorder()
		m.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != code {
			t.Fatal(path, rec.Code)
		}
	}

	before := shots.Shared([]string{"a"})
	png("17-2-abc.png")
	after := shots.Shared([]string{"a"})
	if len(before) != 2 || slices.Equal(before, after) {
		t.Fatal(before, after)
	}
	if got := Screenshots("").Shared([]string{"a"}); len(got) != 1 {
		t.Fatal(got)
	}
}
