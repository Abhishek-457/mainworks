package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"mainworks.local/v3/internal/dashboard"
	"mainworks.local/v3/internal/fleet"
	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/guide"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/migrate"
	"mainworks.local/v3/internal/runner"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run(args []string) error {
	usage := errors.New("mw archive import|import-new|inspect|rollback ARG | archive export DIGEST NEW_FILE | adopt import|status|show|rollback DIGEST [KEY] | inspect DIGEST | add -title TITLE -criteria CRITERIA [-feature N -priority N] | goal DESCRIPTION | plan GOAL | flow-audit [-apply] | coverage [-apply] | pause | resume | drain | loop | step ID | run ID | agents | attention | doctor [-workers N] [inspect] | doctor [-workers N] request ID | doctor resolve INCIDENT | state | serve|operator [-port N] | reconcile DIGEST | continuity DIGEST BARE_REPO | handoff check | handoff compare | handoff switch DIGEST BARE_REPO [PROJECT.json] | handoff rollback DIGEST BARE_REPO | handoff revalidate DIGEST BARE_REPO OLD_POLICY | cutover DIGEST BARE_REPO [PLAN.json] | rehearsal-mirror SOURCE NEW_DIRECTORY | rehearse-item DIGEST PLAN.json KEY | resume-item DIGEST PLAN.json KEY|--all | migrate BACKUP NEW_DIR | extend-testlanes NEW_PROJECT.json | extend-follow-up NEW_PROJECT.json | extend-checks NEW_PROJECT.json | extend-reviewers NEW_PROJECT.json | qa-setup | lead-setup [-planner PLANNER -follow-up FOLLOWUP] | guidance | guide-apply DRAFT CHECKOUT [BASE_BLOB|-] | release-drift [-commission] VERIFIED_VERSION VERIFIED_REVISION PUBLISHED_VERSION PUBLISHED_REVISION | version")
	if len(args) == 0 {
		return usage
	}
	switch args[0] {
	case "rehearsal-mirror":
		if len(args) != 3 {
			return usage
		}
		return runner.NewMirror(args[1], args[2])
	case "guide-apply":
		// Packaged consumer for an approved guide proposal. Copies the
		// operator's private digest-named draft over AGENTS.md in the
		// checkout after checking the digest and, when given, the base blob.
		if len(args) < 3 || len(args) > 4 {
			return usage
		}
		base := ""
		if len(args) == 4 {
			base = args[3]
		}
		return gitops.ApplyGuide(args[1], args[2], base)
	case "reconcile":
		return reconcile(args[1:])
	case "handoff":
		return handoff(args[1:])
	case "extend-testlanes":
		return extendTestlanes(args[1:])
	case "extend-checks", "extend-follow-up":
		return extendPolicy(args[0], args[1:])
	case "extend-reviewers":
		return extendReviewers(args[1:])
	case "cutover":
		return cutover(args[1:])
	case "continuity":
		return continuity(args[1:])
	case "inspect":
		return inspect(args[1:])
	case "adopt":
		return adopt(args[1:])
	case "archive":
		return archive(args[1:])
	case "version":
		return writeVersion(os.Stdout, args[1:])
	case "qa-setup":
		// Read-only readiness report. No database, wrapper or model is started.
		if len(args) != 1 {
			return usage
		}
		return qaSetup(os.Stdout, os.Getenv("MW_PROJECT"), os.Getenv("MW_SHARE_QA"))
	case "lead-setup":
		// Read-only report, or wire both Lead roles together. The report form
		// opens no database and starts no planner or follow-up. The write form
		// talks to the ledger only to verify the binding: on a bound project it
		// then extends the binding transactionally, following extend-reviewers.
		planner, followUp, err := leadSetupFlags(args[1:])
		if err != nil {
			return err
		}
		return leadSetup(os.Stdout, os.Getenv("MW_PROJECT"), planner, followUp)
	case "guidance":
		// Manifest of what main shares with model-backed roles, never contents. Reading main refreshes the mirror like every command. Nothing else changes.
		if len(args) != 1 {
			return usage
		}
		p, _, err := runner.Load(os.Getenv("MW_PROJECT"))
		if err != nil {
			return err
		}
		ctx := context.Background()
		base, err := p.Base(ctx)
		if err != nil {
			return err
		}
		m, err := p.GuidanceManifest(ctx, base)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(m)
	case "migrate":
		if len(args) != 3 {
			return usage
		}
		return migrate.Rehearse(args[1], args[2])
	}
	ctx := context.Background()
	p, key, err := runner.Load(os.Getenv("MW_PROJECT"))
	if err != nil {
		return err
	}
	// The private Lead conversation lives beside the project file. Its shared
	// decisions reach the planner and the follow-up. It is not project policy.
	p.LeadDir = leadHome(os.Getenv("MW_PROJECT"))
	p.DoctorDir = runner.DoctorHome(os.Getenv("MW_PROJECT"))
	db := os.Getenv("MW_DATABASE_URL")
	if db == "" {
		return errors.New("set MW_DATABASE_URL")
	}
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		return err
	}
	defer s.Close()
	s.RequiredProofs = p.RequiredProofs
	s.RepairLive = p.RepairLive
	s.PostMerge = p.PostMerge != ""
	s.SetLanes(p.LaneLimit())
	if err = s.Bind(ctx, p.Repo); err != nil {
		return err
	}
	switch args[0] {
	case "resume-item":
		if len(args) != 4 || len(p.MigrationChecks) == 0 {
			return errors.New("mw resume-item DIGEST PLAN.json KEY|--all requires a MigrationChecks project")
		}
		return intakeItem(ctx, db, s, p.MigrationChecks, args[1:], true)
	case "rehearse-item":
		if len(args) != 4 || len(p.RehearsalChecks) == 0 {
			return errors.New("mw rehearse-item DIGEST PLAN.json KEY requires an isolated RehearsalChecks project")
		}
		return intakeItem(ctx, db, s, p.RehearsalChecks, args[1:], false)
	case "supersede":
		if len(args) != 6 || len(args[4]) != 40 {
			return errors.New("mw supersede ID EPOCH HEAD MAIN_REVISION NOTE")
		}
		if _, err := hex.DecodeString(args[4]); err != nil {
			return err
		}
		id, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil {
			return err
		}
		epoch, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil {
			return err
		}
		tip, err := p.Base(ctx)
		if err != nil {
			return err
		}
		ok, err := gitops.Ancestor(ctx, p.Repo, args[4], tip)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("replacement must already be on main")
		}
		return s.Supersede(ctx, id, epoch, args[3], args[4], args[5])
	case "qa-retry":
		// Private recovery after human attention. It reruns the held checks and never approves.
		if len(args) != 4 {
			return errors.New("mw qa-retry ID EPOCH NOTE")
		}
		id, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil {
			return err
		}
		epoch, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil {
			return err
		}
		if err = s.ResolveAttention(ctx, id, epoch, args[3]); err == nil {
			fmt.Println("Work", id, "will rerun its held checks on the next assignment")
		}
		return err
	case "goal", "pause", "resume", "plan", "loop", "drain":
		return dispatch(ctx, s, p, args)
	case "lead":
		// Private interactive Lead. It starts no loop and creates work only from
		// an explicit goal, through the same path as mw goal.
		return leadCommand(ctx, s, p, args[1:], os.Stdin, os.Stdout)
	case "release-drift":
		return releaseDrift(ctx, s, os.Stdout, args[1:])
	case "flow-audit":
		return flowAuditCommand(ctx, s, p, os.Stdout, args[1:])
	case "discover":
		// Private Lead proposals for the feature map. Accepting edits only MW_FEATURE_MAP.
		return discoverCommand(ctx, s, p, os.Stdout, args[1:])
	case "add":
		flags := flag.NewFlagSet("add", flag.ContinueOnError)
		title := flags.String("title", "", "one outcome")
		criteria := flags.String("criteria", "", "required evidence")
		feature := flags.Int("feature", 0, "spec number")
		priority := flags.Int("priority", 1, "0 first")
		solo := flags.Bool("solo", false, "never share a combined candidate")
		if err = flags.Parse(args[1:]); err != nil {
			return err
		}
		w, err := s.CreateBrief(ctx, ledger.Brief{Title: *title, Criteria: *criteria, Feature: *feature, Priority: *priority, Solo: *solo})
		if err == nil {
			fmt.Println(w.ID)
		}
		return err
	case "agents", "attention":
		work, err := s.FollowUp(ctx)
		if err != nil {
			return err
		}
		if args[0] == "attention" {
			pending := []ledger.Work{}
			for _, w := range work {
				if w.Waiting != "" || w.Parked() || w.Attention != "" {
					// Where a QA hold stands and what acts next. Private output.
					switch {
					case w.Attention == "":
					case p.LeadQA == "" && p.Doctor == "":
						w.HoldNote = fmt.Sprintf("Automatic Lead investigation is not configured. Missing setup: set LeadQA in the project file to an absolute Lead QA adapter path, see docs/qa.md, and restart mw loop. Next: fix the cause and run mw qa-retry %d %d 'what changed'.", w.ID, w.Epoch)
					case p.LeadQA == "":
						w.HoldNote = fmt.Sprintf("The Factory Doctor investigates this hold on the next mw loop pass; the reported block stays private and visible with mw doctor inspect. Next: run mw doctor request %d for an explicit diagnosis, or fix the cause and run mw qa-retry %d %d 'what changed'.", w.ID, w.ID, w.Epoch)
					default:
						w.HoldNote = s.NoteHold(ctx, w)
					}
					pending = append(pending, w)
				}
			}
			return json.NewEncoder(os.Stdout).Encode(pending)
		}
		pool, err := p.AgentPool(work, time.Now())
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(pool)
	case "coverage":
		// Read-only JSON by default. -apply plans test-writing work for missing files.
		return runCoverage(ctx, s, args[1:])
	case "state":
		st, err := s.State(ctx)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(st)
	case "doctor":
		return doctorCommand(ctx, s, p, args[1:])
	case "step", "run":
		if len(args) != 2 {
			return usage
		}
		id, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil {
			return err
		}
		// Like dispatch: stop accepting progress on SIGTERM or interrupt. The
		// runner stops and reaps the assignment's process group, saves Builder
		// edits and releases the interrupted pre-publication assignment through
		// the normal Finish path instead of leaving the epoch owned until expiry.
		runCtx, stopSignals := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stopSignals()
		for i := 0; i < 12; i++ {
			r, err := p.Step(runCtx, s, id)
			if err != nil {
				return err
			}
			fmt.Println(r.Outcome, r.Detail)
			if r.Outcome == "base-moved" && args[0] == "run" {
				continue
			}
			if r.Outcome != "passed" && r.Outcome != "checked" {
				return errors.New("stopped at " + r.Outcome)
			}
			if args[0] == "step" {
				return nil
			}
			st, err := s.State(ctx)
			if err != nil {
				return err
			}
			for _, w := range st.Work {
				if w.ID == id && w.Stage == "live" {
					return nil
				}
			}
		}
		return errors.New("step budget reached")
	case "serve", "operator":
		flags := flag.NewFlagSet("serve", flag.ContinueOnError)
		defaultPort := uint(18749)
		if args[0] == "operator" {
			defaultPort = 18752
		}
		port := flags.Uint("port", defaultPort, "loopback TCP port")
		if err = flags.Parse(args[1:]); err != nil {
			return err
		}
		if *port == 0 || *port > 65535 {
			return usage
		}
		notes, stamp, err := dashboard.ReadActivity(os.Getenv("MW_ACTIVITY_FILE"))
		if err != nil {
			return err
		}
		public := strings.Fields(os.Getenv("MW_SHARED_OBSERVATIONS"))
		if stamp != "" {
			public = append(public, stamp)
		}
		shots := dashboard.Screenshots("")
		if args[0] == "serve" {
			shots = dashboard.Screenshots(os.Getenv("MW_PUBLIC_SCREENSHOTS"))
		}
		m := http.NewServeMux()
		if shots != "" {
			m.HandleFunc("GET /screenshots/{name}", shots.Handler(func(ctx context.Context) ([]ledger.Event, error) {
				st, _, err := s.Dashboard(ctx, false, "", public...)
				return st.Events, err
			}))
		}
		s.ShareQA = os.Getenv("MW_SHARE_QA") == "1"
		if p.QAArchive != "" && (args[0] == "operator" || s.ShareQA) {
			m.HandleFunc("GET /api/qa/{event}/{file}", qaFile(s, p.QAArchive))
		}
		// Read install metadata once at startup. The header shows what this process runs.
		engine := currentVersion()
		m.HandleFunc("GET /factory", dashboard.Factory)
		m.HandleFunc("GET /api/version", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_ = writeVersionInfo(w, []string{"--json"}, engine)
		})
		m.HandleFunc("GET /api/fleet", fleet.Handler(fleet.Targets(os.LookupEnv)))
		m.HandleFunc("GET /", dashboard.Page)
		if err := dashboard.RegisterProject(m, os.Getenv("MW_FEATURE_MAP"), os.Getenv("MW_CASE_ARCHIVE"), os.Getenv("MW_ARCHITECTURE_MAP"), s.BoundRepo()); err != nil {
			return err
		}
		// Product → Project guide: AGENTS.md at main. The text reaches the operator listener,
		// and the read-only dashboard only for reviewed blobs in MW_SHARED_GUIDE.
		projectGuide := dashboard.GuideService{Repo: s.BoundRepo(), Shared: strings.Fields(os.Getenv("MW_SHARED_GUIDE"))}
		if args[0] == "operator" {
			projectGuide.Operator, projectGuide.Drafts = true, os.Getenv("MW_GUIDE_DRAFTS")
			projectGuide.Create = func(ctx context.Context, title, criteria string) (int64, error) {
				w, err := s.Create(ctx, title, criteria, 0, 1)
				return w.ID, err
			}
		}
		dashboard.RegisterGuide(m, projectGuide)
		// Public header label and configured pool sizes only. Aliases and registry data stay in mw agents.
		dashboard.RegisterAgents(m, dashboard.Agents{Name: dashboard.ProjectLabel(os.Getenv("MW_PROJECT_NAME"), p.Repo), Builders: len(p.BuilderAccounts), Reviewers: len(p.ReviewAccounts), Registry: p.Registry != ""})
		// Agents tab: the mw agents aggregation reduced to sanitized rows for configured aliases.
		dashboard.RegisterAgentList(m, func(ctx context.Context) (dashboard.AgentSnapshot, error) {
			work, err := s.FollowUp(ctx)
			if err != nil {
				return dashboard.AgentSnapshot{}, err
			}
			return agentSnapshot(p, work, time.Now()), nil
		})
		// Settings tab: effective delivery limits from the trusted project file,
		// with the adapted batch size read from the ledger per request.
		dashboard.RegisterLiveSettings(m, func(ctx context.Context) dashboard.Settings {
			st := projectSettings(p)
			if configured := p.BatchLimit(); configured > 1 {
				if size, reason, err := s.BatchLimit(ctx, configured); err == nil {
					st.EffectiveBatchSize, st.BatchReason = size, reason
				}
			}
			return st
		})
		m.HandleFunc("GET /help", guide.Page)
		m.HandleFunc("GET /help/deck/", guide.Deck)
		m.HandleFunc("GET /map", guide.Page)
		m.HandleFunc("GET /architecture", guide.Page)
		m.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) {
			var st ledger.State
			var err error
			if args[0] == "operator" {
				st, err = s.State(r.Context())
				w.Header().Set("Cache-Control", "no-store")
			} else {
				known := r.Header.Get("If-None-Match")
				var tag string
				st, tag, err = s.Dashboard(r.Context(), r.URL.Query().Has("overview"), known, shots.Shared(public)...)
				if err == nil {
					w.Header().Set("Cache-Control", "private, no-cache")
					w.Header().Set("ETag", tag)
					if known == tag {
						w.WriteHeader(http.StatusNotModified)
						return
					}
				}
			}
			if err != nil {
				http.Error(w, "ledger unavailable", 503)
				return
			}
			w.Header().Set("Content-Type", "application/json")

			st.QAEnabled = p.QAAgent != "" || p.InteractiveQA != ""
			notes.Attach(st.Events)
			shots.Attach(st.Events)
			json.NewEncoder(w).Encode(st)
		})
		if args[0] == "operator" {

			m.HandleFunc("GET /api/operator", func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"enabled":true}`)
			})
			m.HandleFunc("POST /api/operator", operatorAction(s))
			// Private Lead conversation. Never registered on the shared mw serve.
			m.HandleFunc("GET /lead/conversation", leadPageHandler)
			m.HandleFunc("GET /api/lead", leadState(s, p))
			m.HandleFunc("POST /api/lead", leadAction(s, p))
			return servePrivate(fmt.Sprintf("127.0.0.1:%d", *port), m)
		}
		server := http.Server{Addr: fmt.Sprintf("127.0.0.1:%d", *port), Handler: m, ReadHeaderTimeout: 5 * time.Second}
		return server.ListenAndServe()
	}
	return usage
}
