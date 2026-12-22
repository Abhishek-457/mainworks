package main

import (
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

func TestQAHistory(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := exec.Command("python3", "../../demo/setup.py", project).Run(); err != nil {
		t.Fatal(err)
	}
	p, key, err := runner.Load(filepath.Join(project, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) string {
		path := filepath.Join(root, name)
		if err := os.WriteFile(path, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	pic, err := os.Create(filepath.Join(root, "screen.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(pic, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	pic.Close()
	p.QAArchive = filepath.Join(root, "archive")
	p.QACapture = write("capture", `#!/bin/sh -e
cp "$(dirname "$0")/screen.png" "$MW_QA_DIR/1.png"
printf '\032\105\337\243fixture' > "$MW_QA_DIR/run.webm"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
`)
	p.QAAgent = write("review", `#!/bin/sh -e
test -z "$MW_EVIDENCE$MW_OBSERVED_REVISION$MW_SCENARIO_TREE"
test -f 1.png && test "$MW_QA_COUNT" = 1 && test ! -f run.webm || exit 75
cat "$(dirname "$0")/answer"
`)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Invoice", "Check the download button", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	step := func(want string) ledger.Result {
		r, err := p.Step(ctx, s, w.ID)
		if err != nil || r.Outcome != want {
			t.Fatalf("%s: %+v %v", want, r, err)
		}
		return r
	}
	build := func() { step("passed"); step("passed"); step("passed") }
	build()
	if r := step("failed"); r.QA != nil {
		t.Fatal("automated rejection reached QA")
	}
	build()
	write("answer", "not a verdict")
	step("retry")
	write("answer", `{"verdict":"blocked","reason":"Missing view"}`)
	step("retry")
	write("answer", `{"verdict":"fail","reason":"Button clipped"}`)
	if r := step("failed"); !strings.Contains(r.Detail, "Button clipped") {
		t.Fatal(r)
	}
	build()
	write("answer", `{"verdict":"pass","reason":"Button visible"}`)
	step("passed")
	step("passed")
	step("passed")
	step("passed")
	st, tag, err := s.Dashboard(ctx, false, "")
	if err != nil || st.Work[0].Stage != "live" {
		t.Fatal(err, st.Work)
	}
	for _, e := range st.Events {
		if len(e.Files) > 0 || e.Verdict != "" || e.Reason != "" {
			t.Fatal("private QA disclosed")
		}
	}
	s.ShareQA = true
	st, _, err = s.Dashboard(ctx, false, tag)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/qa/{event}/{file}", qaFile(s, p.QAArchive))
	var verdicts []string
	for _, e := range st.Events {
		if len(e.Files) == 0 {
			continue
		}
		verdicts = append(verdicts, e.Environment+"/"+e.Verdict)
		for _, file := range []string{"1.png", "run.webm", "answer"} {
			res := httptest.NewRecorder()
			req := httptest.NewRequest("GET", fmt.Sprintf("/api/qa/%d/%s", e.ID, file), nil)
			req.Header.Set("Range", "bytes=0-3")
			mux.ServeHTTP(res, req)
			if file == "answer" {
				if res.Code != 404 {
					t.Fatal("unlisted file served")
				}
			} else if res.Code != 206 || res.Body.Len() != 4 {
				t.Fatal(file, res.Code)
			}
		}
	}
	if got := strings.Join(verdicts, ","); got != "candidate/,candidate/blocked,candidate/fail,candidate/pass,live/pass" {
		t.Fatal(got)
	}
}
