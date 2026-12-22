package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"mainworks.local/v3/internal/doctor"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

const doctorUsage = "mw doctor [-workers N] [inspect] | mw doctor [-workers N] request ID | mw doctor resolve INCIDENT"

// doctorCommand is the Factory Doctor CLI. Inspection is read-only and shows
// only safe fields. A request is scoped to one work item at its current
// epoch, with no stage control. Resolve closes one stuck incident.
func doctorCommand(ctx context.Context, s *ledger.Store, p runner.Project, args []string) error {
	// Inspection and requests judge queue stalls against the running
	// loop's worker count: pass the same -workers value as mw loop.
	flags := flag.NewFlagSet("doctor", flag.ContinueOnError)
	workers := flags.Int("workers", defaultWorkers(p), "the -workers value of the running mw loop")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *workers < 1 {
		return errors.New("expected a positive worker count")
	}
	p.Workers, args = *workers, flags.Args()
	switch {
	case len(args) == 0 || (len(args) == 1 && args[0] == "inspect"):
		return doctorInspect(ctx, s, p)
	case len(args) == 2 && args[0] == "resolve":
		ok, err := p.ResolveIncident(ctx, s, args[1])
		if errors.Is(err, ledger.ErrStale) {
			return fmt.Errorf("doctor incident %s: the work moved to a new epoch; request it again at its current epoch", args[1])
		}
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("no such doctor incident " + args[1])
		}
		fmt.Println("Doctor incident", args[1], "closed; only a changed epoch or revision reopens it")
		return nil
	case len(args) != 2 || args[0] != "request":
		return errors.New(doctorUsage)
	case p.Doctor == "":
		return errors.New("no Doctor executable is configured in the project file")
	}
	id, err := strconv.ParseInt(args[1], 10, 64)
	if err != nil {
		return err
	}
	current, err := s.Preview(ctx, id)
	if err != nil {
		return err
	}
	switch err := p.RequestDoctor(ctx, s, id, current.Epoch); {
	case errors.Is(err, runner.ErrNoIncident):
		fmt.Println("Work", id, "at epoch", current.Epoch, "has no incident; the doctor was not called")
		return nil
	case errors.Is(err, runner.ErrDoctorSkip):
		fmt.Println("Work", id, "at epoch", current.Epoch, "skipped: the Lead owns it, or its incident is closed, backing off or waiting on a repair")
		return nil
	case errors.Is(err, ledger.ErrStale):
		fmt.Println("Work", id, "changed; request it again at its new epoch")
		return nil
	case err != nil:
		return err
	}
	return doctorReport(p, id, current.Epoch)
}

// doctorReport prints the latest outcome recorded for the requested item.
func doctorReport(p runner.Project, id, epoch int64) error {
	history, err := p.DoctorHistory()
	if err != nil {
		return err
	}
	var latest *doctor.Public
	for i := range history {
		if slices.Contains(history[i].Affected, id) && (latest == nil || history[i].LastSeen.After(latest.LastSeen)) {
			latest = &history[i]
		}
	}
	if latest == nil {
		fmt.Println("Work", id, "at epoch", epoch, "has no recorded doctor incident")
		return nil
	}
	fmt.Println("Doctor incident", latest.ID, "for work", id, "at epoch", epoch, "outcome", latest.Outcome)
	return nil
}

// doctorInspect prints the triggers the Coordinator would raise now and the
// safe incident view. No private reason or verdict text appears.
func doctorInspect(ctx context.Context, s *ledger.Store, p runner.Project) error {
	st, err := s.State(ctx)
	if err != nil {
		return err
	}
	type trigger struct {
		Task     int64   `json:"task"`
		Stage    string  `json:"stage"`
		Epoch    int64   `json:"epoch"`
		Actor    string  `json:"actor,omitempty"`
		Cause    string  `json:"cause,omitempty"`
		Affected []int64 `json:"affected"`
		Trigger  string  `json:"trigger"`
	}
	workers := max(p.Workers, 1)
	triggers := []trigger{}
	for _, inc := range doctor.Triage(st, time.Now(), workers) {
		triggers = append(triggers, trigger{Task: inc.Primary.ID, Stage: inc.Stage, Epoch: inc.Epoch,
			Actor: inc.Actor, Cause: doctorCause(inc.Cause), Affected: inc.Affected, Trigger: inc.Trigger})
	}
	history, err := p.DoctorHistory()
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(struct {
		Configured bool            `json:"configured"`
		Triggers   []trigger       `json:"triggers"`
		Incidents  []doctor.Public `json:"incidents"`
	}{p.Doctor != "", triggers, history})
}

// doctorCause keeps only the typed part of a cause. Normalized reason text
// after "|" and ambiguous per-item hold causes stay private; a hold's typed
// block cause is already a bounded slug and stays visible to the operator,
// as the hold note promises.
func doctorCause(cause string) string {
	if i := strings.IndexByte(cause, '|'); i >= 0 {
		cause = cause[:i]
	}
	if strings.HasPrefix(cause, "hold:") {
		return "qa-block"
	}
	return cause
}
