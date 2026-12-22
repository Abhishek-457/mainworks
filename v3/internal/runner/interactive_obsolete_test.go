package runner

import (
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// A validation running the interactive wrapper (candidate QA) must stop and
// requeue as base-moved when supervision conclusively obsoletes it, without
// recording a human attention hold, a strike, or an orphan descendant. This
// is the #6048 race: a merge on main during a running candidate QA. The
// wrapper is a real operator script: main moves while it is mid-flight, and
// the killed process group must leave no descendants behind.
func TestInteractiveQAObsoleteStopsWithoutHold(t *testing.T) {
	fastLease(t)
	p, s, dir, ids := batchProject(t, "individual", "solo [UX]")
	ctx := t.Context()
	id := ids[0]
	driveObsoleteStage(t, p, s, id, "review", "validation")
	// A real wrapper executable outside the repository, with one valid
	// screenshot to hand out if it ever gets that far.
	wrapDir := t.TempDir()
	screen := filepath.Join(wrapDir, "screen.png")
	pic, err := os.Create(screen)
	if err != nil {
		t.Fatal(err)
	}
	if err = png.Encode(pic, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	if err = pic.Close(); err != nil {
		t.Fatal(err)
	}
	p.InteractiveQA = filepath.Join(wrapDir, "wrapper")
	p.QAArchive = filepath.Join(dir, "qa-archive")
	started, release, pids := filepath.Join(dir, "qastarted"), filepath.Join(dir, "qarelease"), filepath.Join(dir, "qapids")
	if err = os.WriteFile(p.InteractiveQA, []byte(`#!/bin/sh
echo $$ > '`+pids+`'
(sleep 300) >/dev/null 2>&1 & echo $! >> '`+pids+`'
touch '`+started+`'
while [ ! -f '`+release+`' ]; do sleep 0.05; done
cp '`+screen+`' "$MW_QA_DIR/1.png"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"
printf '{"revision":"%s","verdict":"pass","reason":"clean"}' "$MW_REVISION" > "$MW_QA_RESULT"
`), 0700); err != nil {
		t.Fatal(err)
	}
	slow := make(chan ledger.Result, 1)
	errs := make(chan error, 1)
	go func() {
		r, err := p.Automatic(ctx, s, id)
		slow <- r
		errs <- err
	}()
	// The interactive wrapper itself is running when main moves.
	obsWaitFor(t, started)
	moveMain(t, p.Repo, "interactive")
	select {
	case r := <-slow:
		if err := <-errs; err != nil || r.Outcome != "base-moved" {
			t.Fatal(r, err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("obsolete interactive QA kept running after main moved")
	}
	if !gone(t, pids) {
		t.Fatal("stopped interactive QA left orphan descendants")
	}
	w, err := s.Preview(ctx, id)
	if err != nil || w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 || w.Retries != 0 || w.Attention != "" {
		t.Fatal("stale interactive QA kept its candidate, a strike or a hold", w, err)
	}
	if n := countEvents(t, s, id, "base-moved", "queued"); n != 1 {
		t.Fatal("requeued the obsolete interactive QA more than once", n)
	}
	if w.Attention != "" {
		t.Fatal("the stopped attempt recorded a human attention hold", w.Attention)
	}
	// The item still ships once on the new base, with no interactive hold.
	// Release the wrapper so the final validation completes and passes QA.
	if err = os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	batchDrain(t, p, s)
	if w, err = s.Preview(ctx, id); err != nil || w.Stage != "live" || w.Failures != 0 || w.Retries != 0 {
		t.Fatal(w, err)
	}
}
