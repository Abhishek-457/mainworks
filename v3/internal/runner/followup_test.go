package runner

// End-to-end test for Lead repair plans on parked Builder rework. It runs
// real Coordinator passes against a disposable PostgreSQL database and Git
// repository with fake Builder, Test Runner and Code Reviewer commands, the
// shipped scripts/lead-follow-up adapter and a fake local Lead. Run it with:
//   MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run TestLeadFollowUpPlan -v

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// The fake local Lead records each brief and answers with the first line of
// a scripted queue, with REV replaced by the revision named in the brief.
const followUpLead = `#!/bin/sh -e
d="$(dirname "$0")"
test "$MW_PLANNER_MODE" = follow-up
brief="$(cat)"
printf '%s\n' "$brief" >> "$d/briefs"
rev="$(printf '%s' "$brief" | grep -o '"revision":"[0-9a-f]*"' | head -n1 | cut -d'"' -f4)"
answer="$(head -n1 "$d/answers")"
sed -i '1d' "$d/answers"
printf '%s' "$answer" | sed "s/REV/$rev/"
`

// The Builder guesses: count.sh gives up after 0.5s and prints 0. With a
// Lead plan it waits for the result and adds the regression check it names.
const followUpBuilder = `printf '%s' "$MW_REASON" > "LOGDIR/$MW_ID.reason"
if [ -n "${MW_LEAD_PLAN:-}" ]; then
cp "$MW_LEAD_PLAN" "LOGDIR/$MW_ID.plan.json"
grep -q 'beyond the old timeout' "$MW_LEAD_PLAN"
cat > count.sh <<'EOF'
out=$(mktemp "${HOME:-/tmp}/count.XXXXXX")
"$@" >"$out" &
wait $!
cat "$out"
EOF
cat > regression.sh <<'EOF'
test "$(sh count.sh sh -c 'sleep 1; echo 7')" = 7
EOF
git add regression.sh
echo plan >> "LOGDIR/$MW_ID.builds"
else
cat > count.sh <<'EOF'
out=$(mktemp "${HOME:-/tmp}/count.XXXXXX")
"$@" >"$out" &
i=0
while [ "$i" -lt 5 ] && [ ! -s "$out" ]; do sleep 0.1; i=$((i+1)); done
if [ -s "$out" ]; then cat "$out"; else echo 0; fi
EOF
echo guess >> "LOGDIR/$MW_ID.builds"
fi
cat > fast.sh <<'EOF'
test "$(sh count.sh echo 7)" = 7
EOF
git add count.sh fast.sh
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"
`

// The independent Code Reviewer probes a result that arrives after 1s.
const followUpReview = `echo "${MW_LEAD_PLAN:-none}" >> "LOGDIR/$MW_ID.reviews"
got=$(sh count.sh sh -c 'sleep 1; echo 7')
if [ "$got" != 7 ]; then
echo "Review finding: count.sh reported $got for a result that arrived after 1s, beyond its 0.5s wait. A slow asynchronous result must not read as zero."
exit 1
fi
`

const followUpPlan = `{"action":"retry","diagnosis":"count.sh stops waiting after 0.5s and prints 0, so a result that arrives later reads as zero.","correction":"Wait for the background source to finish and print its result instead of defaulting to 0.","regression":"Add regression.sh: a source that answers after 1s, beyond the old timeout, must report 7.","revision":"REV"}`

type followUpPrompt struct {
	ID        int64                `json:"id"`
	Revision  string               `json:"revision"`
	Reason    string               `json:"reason"`
	Failure   string               `json:"failure"`
	Plannable bool                 `json:"plannable"`
	Next      string               `json:"next"`
	Attempts  []ledger.LeadAttempt `json:"attempts"`
}

func TestLeadFollowUpPlan(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	logs := filepath.Join(dir, "logs")
	must(os.Mkdir(logs, 0o700))
	// The shipped adapter and a wrapper that names the local Lead explicitly.
	script, err := os.ReadFile(filepath.Join("..", "..", "scripts", "lead-follow-up"))
	must(err)
	adapter, lead, wrapper := filepath.Join(dir, "lead-follow-up"), filepath.Join(dir, "lead"), filepath.Join(dir, "follow-up")
	must(os.WriteFile(adapter, script, 0o700))
	must(os.WriteFile(lead, []byte(followUpLead), 0o700))
	must(os.WriteFile(wrapper, []byte("#!/bin/sh\nexec "+adapter+" "+lead+"\n"), 0o700))
	p.LeadFollowUp = wrapper
	honoring := strings.ReplaceAll(followUpBuilder, "LOGDIR", logs)
	ignoring := "[ -z \"${MW_LEAD_PLAN:-}\" ] || echo ignored >> \"" + logs + "/$MW_ID.builds\"\nunset MW_LEAD_PLAN\n" + honoring
	p.Builder = honoring
	p.TestRunner = "sh fast.sh\nif [ -f regression.sh ]; then sh regression.sh; fi"
	p.Review = strings.ReplaceAll(followUpReview, "LOGDIR", logs)
	p.Validate, p.Deploy, p.Live = "true", "true", "true"
	s, err := ledger.Open(ctx, url, key)
	must(err)
	defer s.Close()
	restarted, err := ledger.Open(ctx, url, key)
	must(err)
	defer restarted.Close()

	answers := func(lines ...string) {
		t.Helper()
		must(os.WriteFile(filepath.Join(dir, "answers"), []byte(strings.Join(lines, "\n")+"\n"), 0o600))
	}
	prompts := func() []followUpPrompt {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(dir, "briefs"))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		must(err)
		var got []followUpPrompt
		for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
			var q followUpPrompt
			if err := json.Unmarshal([]byte(line), &q); err != nil {
				t.Fatal(err, line)
			}
			got = append(got, q)
		}
		return got
	}
	logLines := func(id int64, kind string) []string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(logs, fmt.Sprintf("%d.%s", id, kind)))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		must(err)
		return strings.Fields(string(data))
	}
	preview := func(id int64) ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	events := func(id int64, action string) []ledger.Event {
		t.Helper()
		st, err := s.State(ctx)
		must(err)
		var got []ledger.Event
		for _, e := range st.Events {
			if e.WorkID == id && e.Action == action {
				got = append(got, e)
			}
		}
		return got
	}
	supervise := func(loops ...*ledger.Store) {
		t.Helper()
		done := make(chan error, len(loops))
		for _, loop := range loops {
			go func() { done <- p.Supervise(ctx, loop) }()
		}
		for range loops {
			must(<-done)
		}
	}
	park := func(title string) ledger.Work {
		t.Helper()
		w, err := s.Create(ctx, title, "count.sh reports every result, also one that arrives after its wait", 1, 0)
		must(err)
		for range 3 {
			for _, want := range []string{"passed", "passed", "failed"} {
				if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != want {
					t.Fatalf("%s: want %s, got %+v %v", title, want, r, err)
				}
			}
		}
		parked := preview(w.ID)
		if !parked.Parked() || !parked.Plannable() || parked.Head == "" || !strings.Contains(parked.Reason, "arrived after 1s") {
			t.Fatalf("%s did not park as Builder rework: %+v", title, parked)
		}
		return parked
	}
	retry := ledger.FollowUpAnswer{Action: "retry", Diagnosis: "d", Correction: "c", Regression: "r"}

	// An invalid answer, a retry without a regression check, stays escalated.
	invalid := park("Invalid answer")
	answers(`{"action":"retry","diagnosis":"count.sh drops slow results","correction":"Wait for the result","revision":"REV"}`)
	supervise(s)
	if n := len(prompts()); n != 1 {
		t.Fatalf("prompted %d times", n)
	}
	after := preview(invalid.ID)
	if !after.Parked() || !after.LeadReviewed || after.LeadPlan != nil || after.Failures != 3 {
		t.Fatalf("an invalid answer changed the item: %+v", after)
	}
	if e := events(invalid.ID, "escalated"); len(e) != 1 || !strings.Contains(e[0].Detail, "regression check") || len(events(invalid.ID, "retry-authorized")) != 0 {
		t.Fatalf("an invalid answer was not escalated with a fixed reason: %+v", e)
	}

	// A bare retry through the shipped adapter escalates: a model Lead must
	// send a structured plan, never an unexplained retry.
	bare := park("Bare retry")
	answers("retry")
	supervise(s)
	if n := len(prompts()); n != 2 {
		t.Fatalf("prompted %d times for the bare retry", n)
	}
	after = preview(bare.ID)
	if !after.Parked() || after.LeadPlan != nil || after.Failures != 3 || after.LeadReviewed == false {
		t.Fatalf("a bare retry was granted: %+v", after)
	}
	if e := events(bare.ID, "escalated"); len(e) != 1 || !strings.Contains(e[0].Detail, "structured plan") || len(events(bare.ID, "retry-authorized")) != 0 {
		t.Fatalf("the bare retry was not refused with a fixed reason: %+v", e)
	}

	// An infrastructure stall is no Builder rework, so a plan is refused.
	p.Builder = "exit 75"
	stuck, err := s.Create(ctx, "Infrastructure stall", "Runs once the account is back", 1, 0)
	must(err)
	for range 3 {
		if r, err := p.Step(ctx, s, stuck.ID); err != nil || r.Outcome != "retry" {
			t.Fatalf("infrastructure stall: %+v %v", r, err)
		}
	}
	p.Builder = honoring
	answers(followUpPlan)
	supervise(s)
	got := prompts()
	if len(got) != 3 || got[2].ID != stuck.ID || got[2].Plannable {
		t.Fatalf("infrastructure stall prompt: %+v", got)
	}
	after = preview(stuck.ID)
	if !after.Parked() || after.Retries != 3 || after.LeadPlan != nil {
		t.Fatalf("a plan retried an infrastructure stall: %+v", after)
	}
	if e := events(stuck.ID, "escalated"); len(e) != 1 || !strings.Contains(e[0].Detail, "stay with the operator") {
		t.Fatalf("an infrastructure stall was not escalated: %+v", e)
	}

	// The slow asynchronous result reported as zero. A stale epoch is refused.
	item := park("Count slow results")
	stale := item
	stale.Epoch--
	retry.Revision = item.Head
	if _, err = s.LeadFollowUp(ctx, stale, retry); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("a stale epoch was accepted", err)
	}
	// Concurrent loops and a restarted Coordinator ask the Lead once.
	answers(followUpPlan, followUpPlan, followUpPlan)
	supervise(s, restarted, restarted)
	got = prompts()
	if len(got) != 4 {
		t.Fatalf("duplicate follow-up calls: %d prompts", len(got))
	}
	q := got[3]
	if q.ID != item.ID || q.Revision != item.Head || !q.Plannable || q.Failure != ledger.FailureKey(item) || !strings.Contains(q.Reason, "arrived after 1s") ||
		len(q.Reason) > reasonLimit || !strings.Contains(q.Next, "regression") || len(q.Attempts) != 3 {
		t.Fatalf("incomplete follow-up brief: %+v", q)
	}
	for _, a := range q.Attempts {
		if a.Actor != "Code Reviewer" || a.Action != "failed" || a.Revision == "" {
			t.Fatalf("attempt not summarized: %+v", a)
		}
	}
	planned := preview(item.ID)
	if planned.LeadPlan == nil || planned.LeadPlan.Revision != item.Head || !strings.Contains(planned.LeadPlan.Regression, "beyond the old timeout") ||
		planned.Failures != 2 || !planned.LeadReviewed || planned.Parked() || planned.Reason != item.Reason {
		t.Fatalf("the plan was not recorded with the failure kept: %+v", planned)
	}
	if len(events(item.ID, "retry-authorized")) != 1 || len(events(item.ID, "failed")) != 3 {
		t.Fatal("the decision or the original failures are missing")
	}
	// A duplicate answer for a decided item changes nothing.
	answers(followUpPlan)
	supervise(s, restarted)
	if n := len(prompts()); n != 4 {
		t.Fatalf("a decided item was asked again: %d prompts", n)
	}
	if _, err = s.LeadFollowUp(ctx, planned, retry); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("a duplicate decision was accepted", err)
	}

	// The next Builder follows the plan, the Test Runner runs the regression
	// check beyond the old timeout and the independent reviewer passes it.
	for _, want := range []string{"passed", "passed", "passed"} {
		if r, err := p.Automatic(ctx, s, item.ID); err != nil || r.Outcome != want {
			t.Fatalf("repair: want %s, got %+v %v", want, r, err)
		}
	}
	if done := preview(item.ID); done.Stage != "validation" {
		t.Fatalf("the repair did not pass independent review: %+v", done)
	}
	if builds := logLines(item.ID, "builds"); len(builds) != 4 || builds[3] != "plan" {
		t.Fatalf("the Builder did not follow the plan: %v", builds)
	}
	for _, seen := range logLines(item.ID, "reviews") {
		if seen != "none" {
			t.Fatal("the Code Reviewer received the Lead plan")
		}
	}
	reason, err := os.ReadFile(filepath.Join(logs, fmt.Sprintf("%d.reason", item.ID)))
	must(err)
	// The plan reaches the Builder beside the original failure: the concrete
	// correction and the diagnosis it names stay in MW_REASON.
	if !strings.Contains(string(reason), "arrived after 1s") || !strings.Contains(string(reason), "Correction: Wait for the background source") {
		t.Fatalf("MW_REASON lacks the plan or the original failure: %.200q", reason)
	}
	data, err := os.ReadFile(filepath.Join(logs, fmt.Sprintf("%d.plan.json", item.ID)))
	must(err)
	var plan ledger.LeadPlan
	must(json.Unmarshal(data, &plan))
	if plan.Revision != item.Head || plan.Correction == "" || plan.Epoch != planned.Epoch {
		t.Fatalf("the Builder received %+v", plan)
	}

	// A second stall after the plan stays parked and is not asked about again.
	stalled := park("Second stall")
	answers(followUpPlan)
	supervise(s)
	if n := len(prompts()); n != 5 || len(events(stalled.ID, "retry-authorized")) != 1 {
		t.Fatalf("the second item was not sent back: %d prompts", n)
	}
	p.Builder = ignoring
	for _, want := range []string{"passed", "passed", "failed"} {
		if r, err := p.Step(ctx, s, stalled.ID); err != nil || r.Outcome != want {
			t.Fatalf("second stall: want %s, got %+v %v", want, r, err)
		}
	}
	p.Builder = honoring
	again := preview(stalled.ID)
	if !again.Parked() || again.Failures != 3 || !again.LeadReviewed || again.LeadPlan == nil {
		t.Fatalf("the second stall is not parked: %+v", again)
	}
	answers(followUpPlan)
	supervise(s, restarted)
	if n := len(prompts()); n != 5 || len(events(stalled.ID, "retry-authorized")) != 1 {
		t.Fatalf("a second stall was sent back again: %d prompts", n)
	}
	if next, err := s.Next(ctx, item.ID); err != nil || next != 0 {
		t.Fatalf("parked work is dispatched: %d %v", next, err)
	}
	if builds := logLines(stalled.ID, "builds"); len(builds) != 5 || builds[3] != "ignored" {
		t.Fatalf("builds %v", builds)
	}

	// The plan, the brief and the failure output stay private.
	shared, _, err := s.Dashboard(ctx, false, "")
	must(err)
	data, err = json.Marshal(shared)
	must(err)
	for _, private := range []string{"lead_plan", "beyond the old timeout", "arrived after 1s"} {
		if strings.Contains(string(data), private) {
			t.Fatal("the shared dashboard leaks", private)
		}
	}
}

func TestAddFollowUpOnly(t *testing.T) {
	current := Project{TestRunner: "/test", Preflight: "/early", PostMerge: "/after"}
	next := current
	next.LeadFollowUp = "/trusted/lead"
	if !current.AddsFollowUp(next) || current.AddsFollowUp(current) || next.AddsFollowUp(current) || next.AddsFollowUp(next) {
		t.Fatal("expected only first installation")
	}
	for _, mutate := range []func(*Project){func(p *Project) { p.TestRunner = "/other" }, func(p *Project) { p.Preflight = "" }, func(p *Project) { p.PostMerge = "" }, func(p *Project) { p.BuilderAccounts = []string{"other"} }} {
		changed := next
		mutate(&changed)
		if current.AddsFollowUp(changed) {
			t.Fatal("unrelated policy change admitted")
		}
	}
}
