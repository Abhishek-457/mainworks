package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// The project Lead conversation is private. The terminal, Herdr and the
// loopback operator console reach it, the shared dashboard never does. The
// Lead answers through the configured planner wrapper and its own account, so
// account, spend, evidence and delivery controls stay as configured. A
// question never creates work. Only an explicit goal reaches the Coordinator,
// through the same deduplicated path as mw goal.

const (
	leadHistoryLimit = 20
	leadTextLimit    = 8192
	leadAnswerLimit  = 16 << 10
)

const leadUsageText = "mw lead [ask QUESTION | decide TEXT | goal GOAL | status | history]"

const leadHelp = `Plain text asks the Lead a question. A question never creates work.
/status     readiness, work and blockers
/work       open work
/blockers   waiting, parked or held work
/decide T   record a decision shared with the planner and follow-up
/decisions  shared decisions and handed goals
/goal G     hand one explicit goal to the Coordinator
/history    the whole conversation
/quit       close, the conversation is kept`

const leadInstruction = "You are the project Lead in a private conversation with the project owner. Answer the question from the work summary, blockers, decisions, handed goals and earlier turns, and read the checkout of main when useful. Do not modify files, create accounts, buy access or raise limits. You cannot create, change or approve work. When the owner wants work done, suggest the exact goal to hand over with /goal."

const leadOutput = `Print exactly one JSON object and nothing else: {"answer":"plain text"}`

var (
	errLeadBusy    = errors.New("another Lead session is open for this project. Continue there or close it first, so one conversation hands goals to the one Coordinator")
	errLeadPlanner = errors.New("the Lead has no usable model access because no usable planner is configured. Run mw lead-setup for the report, then mw lead-setup -planner PATH -follow-up PATH. Nothing was created")
	errLeadQuit    = errors.New("quit")
)

type leadTurn struct {
	At   time.Time `json:"at"`
	Role string    `json:"role"`
	Kind string    `json:"kind"`
	Text string    `json:"text"`
	Work []int64   `json:"work,omitempty"`
}

type leadDecision struct {
	At   time.Time `json:"at"`
	Text string    `json:"text"`
}

type leadGoal struct {
	At   time.Time `json:"at"`
	Text string    `json:"text"`
	Work []int64   `json:"work"`
}

// leadShared is decisions.json, the context shared with the planner and follow-up.
type leadShared struct {
	Decisions []leadDecision `json:"decisions"`
	Goals     []leadGoal     `json:"goals"`
}

type leadWork struct {
	ID        int64  `json:"id"`
	Title     string `json:"title"`
	Stage     string `json:"stage"`
	Goal      string `json:"goal,omitempty"`
	Waiting   string `json:"waiting,omitempty"`
	Attention string `json:"attention,omitempty"`
	Parked    bool   `json:"parked,omitempty"`
}

type leadSnapshot struct {
	Paused   bool       `json:"paused"`
	Open     []leadWork `json:"open"`
	Blockers []leadWork `json:"blockers"`
	Live     int        `json:"live"`
}

type leadRequest struct {
	Mode        string         `json:"mode"`
	Question    string         `json:"question"`
	History     []leadTurn     `json:"history"`
	Decisions   []leadDecision `json:"decisions"`
	Goals       []leadGoal     `json:"goals"`
	Work        leadSnapshot   `json:"work"`
	Instruction string         `json:"instruction"`
	Output      string         `json:"output"`
}

type leadView struct {
	Ready     bool           `json:"ready"`
	FollowUp  bool           `json:"follow_up"`
	Problems  []string       `json:"problems"`
	Paused    bool           `json:"paused"`
	Open      []leadWork     `json:"open"`
	Blockers  []leadWork     `json:"blockers"`
	Live      int            `json:"live"`
	Decisions []leadDecision `json:"decisions"`
	Goals     []leadGoal     `json:"goals"`
	Turns     []leadTurn     `json:"turns"`
}

type leadSession struct {
	ctx  context.Context
	s    *ledger.Store
	p    runner.Project
	lock *os.File
}

// leadHome is the private conversation directory: MW_LEAD_DIR, or the project
// file name with .lead appended.
func leadHome(project string) string {
	dir := os.Getenv("MW_LEAD_DIR")
	if dir == "" && project != "" {
		dir = project + ".lead"
	}
	if dir == "" {
		return ""
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	return abs
}

// openLead takes the one-session lock. A second session is refused instead
// of waiting, so two conversations never hand goals over at the same time.
func openLead(ctx context.Context, s *ledger.Store, p runner.Project) (*leadSession, error) {
	if p.LeadDir == "" {
		return nil, errors.New("set MW_PROJECT or MW_LEAD_DIR so the Lead conversation has a private home")
	}
	if err := os.MkdirAll(p.LeadDir, 0o700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(p.LeadDir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("the Lead conversation directory %s must be a private directory (chmod 700)", p.LeadDir)
	}
	f, err := os.OpenFile(filepath.Join(p.LeadDir, "lead.lock"), os.O_CREATE|os.O_RDONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errLeadBusy
	}
	return &leadSession{ctx: ctx, s: s, p: p, lock: f}, nil
}

func (l *leadSession) Close() {
	if l.lock != nil {
		l.lock.Close()
	}
}

func (l *leadSession) path(name string) string { return filepath.Join(l.p.LeadDir, name) }

// turns reads the private conversation, oldest first.
func (l *leadSession) turns() ([]leadTurn, error) {
	if l.p.LeadDir == "" {
		return nil, nil
	}
	f, err := os.Open(l.path("conversation.jsonl"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var turns []leadTurn
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		if len(bytes.TrimSpace(sc.Bytes())) == 0 {
			continue
		}
		var t leadTurn
		if err := json.Unmarshal(sc.Bytes(), &t); err != nil {
			return nil, fmt.Errorf("the Lead conversation file is damaged: %w", err)
		}
		turns = append(turns, t)
	}
	return turns, sc.Err()
}

func (l *leadSession) record(turns ...leadTurn) error {
	f, err := os.OpenFile(l.path("conversation.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	for _, t := range turns {
		if t.At.IsZero() {
			t.At = time.Now().UTC()
		}
		data, err := json.Marshal(t)
		if err == nil {
			_, err = f.Write(append(data, '\n'))
		}
		if err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

func (l *leadSession) shared() (leadShared, error) {
	sh := leadShared{}
	if path := l.p.LeadDecisionsFile(); path != "" {
		data, err := os.ReadFile(path)
		if err != nil && !os.IsNotExist(err) {
			return sh, err
		}
		if err == nil && json.Unmarshal(data, &sh) != nil {
			return sh, errors.New("the shared Lead decisions file is damaged")
		}
	}
	if sh.Decisions == nil {
		sh.Decisions = []leadDecision{}
	}
	if sh.Goals == nil {
		sh.Goals = []leadGoal{}
	}
	return sh, nil
}

func (l *leadSession) saveShared(sh leadShared) error {
	data, err := json.MarshalIndent(sh, "", "  ")
	if err != nil {
		return err
	}
	path := l.p.LeadDecisionsFile()
	tmp := path + ".tmp"
	if err = os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err = os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// snapshot summarizes current work and blockers for the owner and the Lead.
func (l *leadSession) snapshot() (leadSnapshot, error) {
	st, err := l.s.State(l.ctx)
	if err != nil {
		return leadSnapshot{}, err
	}
	snap := leadSnapshot{Paused: st.Paused, Open: []leadWork{}, Blockers: []leadWork{}}
	for _, w := range st.Work {
		if w.Stage == "live" {
			snap.Live++
			continue
		}
		item := leadWork{ID: w.ID, Title: w.Title, Stage: w.Stage, Goal: w.Goal, Waiting: flowClip(w.Waiting, 500), Attention: flowClip(w.Attention, 500), Parked: w.Parked()}
		if len(snap.Open) < 100 {
			snap.Open = append(snap.Open, item)
		}
		if item.Waiting != "" || item.Attention != "" || item.Parked {
			snap.Blockers = append(snap.Blockers, item)
		}
	}
	return snap, nil
}

// leadReadiness reports what the Lead can do, without starting anything.
func leadReadiness(p runner.Project) (planner, followUp bool, problems []string) {
	problems = []string{}
	switch path := p.PlannerPath(os.Getenv("MW_PLANNER")); {
	case path == "":
		problems = append(problems, "No planner is configured, so the Lead cannot answer questions or plan goals. Run mw lead-setup.")
	case validLeadExecutable("Planner", p.Repo, path) != nil:
		problems = append(problems, "The configured planner is not a usable executable outside the repository. Run mw lead-setup for details.")
	default:
		planner = true
	}
	switch {
	case p.LeadFollowUp == "":
		problems = append(problems, "No LeadFollowUp is configured, so stalled work waits for an operator. Run mw lead-setup.")
	case validLeadExecutable("LeadFollowUp", p.Repo, p.LeadFollowUp) != nil:
		problems = append(problems, "The configured LeadFollowUp is not a usable executable outside the repository. Run mw lead-setup for details.")
	default:
		followUp = true
	}
	if p.LeadDir == "" {
		problems = append(problems, "The conversation has no private home. Set MW_PROJECT or MW_LEAD_DIR.")
	}
	return planner, followUp, problems
}

// Ask sends one question to the Lead. It never creates or changes work.
func (l *leadSession) Ask(question string) (string, error) {
	question = strings.TrimSpace(question)
	if question == "" || len(question) > leadTextLimit || !utf8.ValidString(question) {
		return "", errors.New("ask one question of up to 8 KiB")
	}
	if ready, _, _ := leadReadiness(l.p); !ready {
		return "", errLeadPlanner
	}
	history, err := l.turns()
	if err != nil {
		return "", err
	}
	history = history[max(0, len(history)-leadHistoryLimit):]
	if history == nil {
		history = []leadTurn{}
	}
	sh, err := l.shared()
	if err != nil {
		return "", err
	}
	snap, err := l.snapshot()
	if err != nil {
		return "", err
	}
	input, err := json.Marshal(leadRequest{Mode: "conversation", Question: question, History: history, Decisions: sh.Decisions,
		Goals: sh.Goals, Work: snap, Instruction: leadInstruction, Output: leadOutput})
	if err != nil {
		return "", err
	}
	out, _, err := launchPlanner(l.ctx, l.p, "", bytes.NewReader(input), "MW_PLANNER_MODE=conversation")
	if err != nil {
		return "", err
	}
	answer, err := readLeadAnswer(out)
	if err != nil {
		return "", err
	}
	err = l.record(leadTurn{Role: "owner", Kind: "question", Text: question}, leadTurn{Role: "lead", Kind: "answer", Text: answer})
	return answer, err
}

// readLeadAnswer accepts exactly one JSON object with a plain text answer.
func readLeadAnswer(r io.Reader) (string, error) {
	var reply struct {
		Answer string `json:"answer"`
	}
	dec := json.NewDecoder(io.LimitReader(r, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&reply); err != nil {
		return "", fmt.Errorf("the Lead reply was not one JSON object with an answer: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return "", errors.New("the Lead reply had extra output after the answer")
	}
	answer := strings.TrimSpace(leadClean(reply.Answer))
	if answer == "" || len(answer) > leadAnswerLimit {
		return "", errors.New("the Lead reply needs a nonempty answer of at most 16 KiB")
	}
	return answer, nil
}

// leadClean keeps model and ledger text from driving the terminal.
func leadClean(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' || !unicode.IsControl(r) {
			return r
		}
		return ' '
	}, strings.ToValidUTF8(s, "?"))
}

// Decide records a decision that the planner and follow-up receive.
func (l *leadSession) Decide(text string) error {
	text = strings.TrimSpace(text)
	if text == "" || len(text) > leadTextLimit || !utf8.ValidString(text) {
		return errors.New("record one decision of up to 8 KiB")
	}
	sh, err := l.shared()
	if err != nil {
		return err
	}
	sh.Decisions = append(sh.Decisions, leadDecision{At: time.Now().UTC(), Text: text})
	if err = l.saveShared(sh); err != nil {
		return err
	}
	return l.record(leadTurn{Role: "owner", Kind: "decision", Text: text})
}

// Goal hands one explicit goal to the Coordinator through the mw goal path.
// A goal that already exists returns its work and creates nothing.
func (l *leadSession) Goal(goal string) ([]int64, bool, error) {
	goal = strings.TrimSpace(goal)
	if goal == "" || len(goal) > leadTextLimit || !utf8.ValidString(goal) {
		return nil, false, errors.New("hand over one goal of up to 8 KiB")
	}
	ids, existed, err := planGoalIDs(l.ctx, l.s, l.p, goal)
	if err != nil {
		return nil, false, err
	}
	sh, err := l.shared()
	if err != nil {
		return nil, false, err
	}
	if !slices.ContainsFunc(sh.Goals, func(g leadGoal) bool { return g.Text == goal }) {
		sh.Goals = append(sh.Goals, leadGoal{At: time.Now().UTC(), Text: goal, Work: ids})
		if err = l.saveShared(sh); err != nil {
			return nil, false, err
		}
	}
	kind, text := "handed", "Handed to the Coordinator as "+workList(ids)
	if existed {
		kind, text = "already-planned", "Already planned as "+workList(ids)+". Nothing new was created"
	}
	err = l.record(leadTurn{Role: "owner", Kind: "goal", Text: goal}, leadTurn{Role: "lead", Kind: kind, Text: text, Work: ids})
	return ids, existed, err
}

func workList(ids []int64) string {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = fmt.Sprintf("#%d", id)
	}
	return strings.Join(parts, ", ")
}

// Report prints readiness, current work and blockers. It starts nothing.
func (l *leadSession) Report(w io.Writer) error {
	planner, followUp, problems := leadReadiness(l.p)
	fmt.Fprintln(w, "Mainworks Lead (private)")
	if planner {
		fmt.Fprintln(w, "Lead model access: ready, through the configured planner and its own account")
	} else {
		fmt.Fprintln(w, "Lead model access: not ready")
	}
	if followUp {
		fmt.Fprintln(w, "Follow-up: configured")
	} else {
		fmt.Fprintln(w, "Follow-up: not configured")
	}
	for _, problem := range problems {
		fmt.Fprintln(w, "- "+problem)
	}
	snap, err := l.snapshot()
	if err != nil {
		return err
	}
	if snap.Paused {
		fmt.Fprintln(w, "Dispatch: paused")
	} else {
		fmt.Fprintln(w, "Dispatch: running")
	}
	fmt.Fprintf(w, "Open work: %d · live: %d · blockers: %d\n", len(snap.Open), snap.Live, len(snap.Blockers))
	printLeadWork(w, snap.Blockers)
	sh, err := l.shared()
	if err != nil {
		return err
	}
	turns, err := l.turns()
	if err != nil {
		return err
	}
	fmt.Fprintf(w, "Decisions: %d · handed goals: %d · conversation turns: %d\n", len(sh.Decisions), len(sh.Goals), len(turns))
	if l.p.LeadDir != "" {
		fmt.Fprintln(w, "Conversation: private, kept in "+l.p.LeadDir)
	}
	return nil
}

func printLeadWork(w io.Writer, items []leadWork) {
	if len(items) == 0 {
		fmt.Fprintln(w, "  none")
		return
	}
	for _, it := range items {
		line := fmt.Sprintf("  #%d %s · %s", it.ID, it.Title, it.Stage)
		switch {
		case it.Attention != "":
			line += " · needs attention: " + it.Attention
		case it.Waiting != "":
			line += " · waiting: " + it.Waiting
		case it.Parked:
			line += " · parked"
		}
		fmt.Fprintln(w, leadClean(line))
	}
}

func printLeadTurn(w io.Writer, t leadTurn) {
	who := "Lead"
	if t.Role == "owner" {
		who = "You"
	}
	fmt.Fprintf(w, "%s · %s · %s: %s\n", t.At.Local().Format("2006-01-02 15:04"), who, t.Kind, leadClean(t.Text))
}

// History prints the whole private conversation.
func (l *leadSession) History(w io.Writer) error {
	turns, err := l.turns()
	if err != nil {
		return err
	}
	if len(turns) == 0 {
		fmt.Fprintln(w, "No conversation yet.")
	}
	for _, t := range turns {
		printLeadTurn(w, t)
	}
	return nil
}

// Run is the interactive terminal conversation. It resumes the saved turns.
func (l *leadSession) Run(in io.Reader, out io.Writer) error {
	turns, err := l.turns()
	if err != nil {
		return err
	}
	if len(turns) == 0 {
		fmt.Fprintln(out, "New Lead conversation.")
	} else {
		fmt.Fprintf(out, "Resuming the conversation: %d earlier turns. The latest:\n", len(turns))
		for _, t := range turns[max(0, len(turns)-6):] {
			printLeadTurn(out, t)
		}
	}
	_, _, problems := leadReadiness(l.p)
	for _, problem := range problems {
		fmt.Fprintln(out, "Setup: "+problem)
	}
	fmt.Fprintln(out, leadHelp)
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for {
		fmt.Fprint(out, "lead> ")
		if !sc.Scan() {
			fmt.Fprintln(out)
			return sc.Err()
		}
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		err := l.handle(line, out)
		if errors.Is(err, errLeadQuit) {
			return nil
		}
		if err != nil {
			fmt.Fprintln(out, "Lead could not do that: "+leadClean(err.Error()))
		}
	}
}

func (l *leadSession) handle(line string, out io.Writer) error {
	if !strings.HasPrefix(line, "/") {
		answer, err := l.Ask(line)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, "Lead: "+answer)
		return nil
	}
	command, rest, _ := strings.Cut(line, " ")
	rest = strings.TrimSpace(rest)
	switch command {
	case "/quit", "/exit":
		return errLeadQuit
	case "/help":
		fmt.Fprintln(out, leadHelp)
	case "/status":
		return l.Report(out)
	case "/work", "/blockers":
		snap, err := l.snapshot()
		if err != nil {
			return err
		}
		if command == "/work" {
			printLeadWork(out, snap.Open)
		} else {
			printLeadWork(out, snap.Blockers)
		}
	case "/decide":
		if err := l.Decide(rest); err != nil {
			return err
		}
		fmt.Fprintln(out, "Decision recorded. The planner and follow-up receive it from now on.")
	case "/decisions":
		sh, err := l.shared()
		if err != nil {
			return err
		}
		if len(sh.Decisions)+len(sh.Goals) == 0 {
			fmt.Fprintln(out, "No decisions or handed goals yet.")
		}
		for _, d := range sh.Decisions {
			fmt.Fprintln(out, leadClean("Decision · "+d.Text))
		}
		for _, g := range sh.Goals {
			fmt.Fprintln(out, leadClean("Goal · "+g.Text+" · "+workList(g.Work)))
		}
	case "/goal":
		ids, existed, err := l.Goal(rest)
		if err != nil {
			return err
		}
		if existed {
			fmt.Fprintln(out, "Already planned as "+workList(ids)+". Nothing new was created.")
		} else {
			fmt.Fprintln(out, "Handed to the Coordinator as "+workList(ids)+". Each item passes every usual gate.")
		}
	case "/history":
		return l.History(out)
	default:
		return fmt.Errorf("unknown command %s, type /help", command)
	}
	return nil
}

// leadCommand is mw lead. It never starts a loop or a second Coordinator.
func leadCommand(ctx context.Context, s *ledger.Store, p runner.Project, args []string, in io.Reader, out io.Writer) error {
	sub, text := "", ""
	if len(args) > 0 {
		sub, text = args[0], strings.TrimSpace(strings.Join(args[1:], " "))
	}
	switch {
	case (sub == "status" || sub == "history") && len(args) == 1:
		l := &leadSession{ctx: ctx, s: s, p: p}
		if sub == "history" {
			return l.History(out)
		}
		if err := l.Report(out); err != nil {
			return err
		}
		if ready, _, _ := leadReadiness(p); !ready {
			return errors.New("the Lead is not ready. Follow the steps above, then rerun mw lead status")
		}
		return nil
	case sub == "":
	case (sub == "ask" || sub == "decide" || sub == "goal") && text != "":
	default:
		return errors.New(leadUsageText)
	}
	l, err := openLead(ctx, s, p)
	if err != nil {
		return err
	}
	defer l.Close()
	switch sub {
	case "ask":
		answer, err := l.Ask(text)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, answer)
		return nil
	case "decide", "goal":
		return l.handle("/"+sub+" "+text, out)
	}
	return l.Run(in, out)
}

func (l *leadSession) view() (leadView, error) {
	planner, followUp, problems := leadReadiness(l.p)
	snap, err := l.snapshot()
	if err != nil {
		return leadView{}, err
	}
	sh, err := l.shared()
	if err != nil {
		return leadView{}, err
	}
	turns, err := l.turns()
	if err != nil {
		return leadView{}, err
	}
	turns = turns[max(0, len(turns)-50):]
	if turns == nil {
		turns = []leadTurn{}
	}
	return leadView{Ready: planner, FollowUp: followUp, Problems: problems, Paused: snap.Paused, Open: snap.Open, Blockers: snap.Blockers,
		Live: snap.Live, Decisions: sh.Decisions, Goals: sh.Goals, Turns: turns}, nil
}

// leadState is GET /api/lead on the private operator console only.
func leadState(s *ledger.Store, p runner.Project) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		v, err := (&leadSession{ctx: r.Context(), s: s, p: p}).view()
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			json.NewEncoder(w).Encode(map[string]string{"error": "Lead status unavailable: " + err.Error()})
			return
		}
		json.NewEncoder(w).Encode(v)
	}
}

// leadAction is POST /api/lead on the private operator console only.
func leadAction(s *ledger.Store, p runner.Project) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		reply := func(code int, v any) {
			w.WriteHeader(code)
			json.NewEncoder(w).Encode(v)
		}
		refuse := map[string]string{"error": "Expected ask, decide or goal with text."}
		var input struct {
			Action string `json:"action"`
			Text   string `json:"text"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
		dec.DisallowUnknownFields()
		if r.Header.Get("Content-Type") != "application/json" || dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF ||
			strings.TrimSpace(input.Text) == "" || (input.Action != "ask" && input.Action != "decide" && input.Action != "goal") {
			reply(http.StatusBadRequest, refuse)
			return
		}
		l, err := openLead(r.Context(), s, p)
		if errors.Is(err, errLeadBusy) {
			reply(http.StatusConflict, map[string]string{"error": "Another Lead session is open. Continue there or close it first."})
			return
		}
		if err != nil {
			reply(http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
			return
		}
		defer l.Close()
		switch input.Action {
		case "ask":
			var answer string
			if answer, err = l.Ask(input.Text); err == nil {
				reply(http.StatusOK, map[string]any{"ok": true, "answer": answer})
				return
			}
		case "decide":
			if err = l.Decide(input.Text); err == nil {
				reply(http.StatusOK, map[string]any{"ok": true})
				return
			}
		case "goal":
			var ids []int64
			var existed bool
			if ids, existed, err = l.Goal(input.Text); err == nil {
				reply(http.StatusOK, map[string]any{"ok": true, "work": ids, "existing": existed})
				return
			}
		}
		reply(http.StatusBadGateway, map[string]string{"error": err.Error()})
	}
}

func leadPageHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'")
	io.WriteString(w, leadPage)
}

const leadPage = `<!doctype html>
<meta charset="utf-8">
<title>Lead conversation · Mainworks operator</title>
<style>body{font:15px system-ui,sans-serif;max-width:54rem;margin:2rem auto;padding:0 1rem}li{margin:.6rem 0;white-space:pre-wrap}li.owner{color:#333}li.lead{color:#0b4f6c}textarea{width:100%;box-sizing:border-box}</style>
<h1>Lead conversation</h1>
<p>Private to this operator console. A question never creates work. Only <b>Hand over goal</b> reaches the Coordinator.</p>
<p id="status">Loading the Lead status.</p>
<ol id="turns"></ol>
<form id="ask">
<textarea id="text" rows="4" required></textarea>
<button name="action" value="ask">Ask</button>
<button name="action" value="decide">Record decision</button>
<button name="action" value="goal">Hand over goal</button>
<span id="busy" role="status"></span>
</form>
<script>
const $ = id => document.getElementById(id);
async function show() {
  const r = await fetch('/api/lead', {cache: 'no-store'});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { $('status').textContent = d.error || 'Lead status unavailable.'; return; }
  $('status').textContent = (d.ready ? 'Lead ready. ' : 'Lead not ready. ') + d.problems.join(' ') + ' Open work ' + d.open.length + ', blockers ' + d.blockers.length + ', decisions ' + d.decisions.length + (d.paused ? ', dispatch paused.' : '.');
  const list = $('turns');
  list.replaceChildren();
  for (const t of d.turns) {
    const li = document.createElement('li');
    li.className = t.role;
    li.textContent = (t.role === 'owner' ? 'You' : 'Lead') + ' - ' + t.kind + ': ' + t.text;
    list.append(li);
  }
}
$('ask').addEventListener('submit', async event => {
  event.preventDefault();
  const action = event.submitter ? event.submitter.value : 'ask';
  $('busy').textContent = 'Working.';
  const r = await fetch('/api/lead', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, text: $('text').value})});
  const d = await r.json().catch(() => ({}));
  $('busy').textContent = r.ok ? '' : (d.error || 'Refused.');
  if (r.ok) $('text').value = '';
  show();
});
show();
</script>
`
