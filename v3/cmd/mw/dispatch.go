package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

func dispatch(ctx context.Context, s *ledger.Store, p runner.Project, args []string) error {
	switch args[0] {
	case "pause", "resume":
		return s.Pause(ctx, args[0] == "pause")
	case "goal":
		if len(args) != 2 {
			return errors.New("mw goal DESCRIPTION")
		}
		return planGoal(ctx, s, p, args[1])
	case "plan":
		if len(args) != 2 {
			return errors.New("mw plan 'goal' < outcomes.json")
		}
		steps, err := readBriefs(os.Stdin)
		if err != nil {
			return err
		}
		ids, err := s.Plan(ctx, args[1], steps)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(ids)
	}
	// Stop accepting assignments on shutdown. The active step can finish.
	stop, cancel := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer cancel()
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	workers := flags.Int("workers", defaultWorkers(p), "maximum simultaneous assignments")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if *workers < 1 || flags.NArg() != 0 {
		return errors.New("expected a positive worker count")
	}
	// Worker occupancy is process state for the Factory Doctor, not policy.
	p.Workers = *workers
	var wg sync.WaitGroup
	errorsCh := make(chan error, *workers)
	// One refresher per loop process, independent of workers, so idle time
	// and long builds keep the shared registry current. Drain is unchanged.
	if args[0] == "loop" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			refreshAccounts(stop, p, time.Minute)
		}()
	}
	// Feature discovery runs only when the map enables it. It asks the Lead at
	// most once per approved main revision and never publishes proposals.
	if args[0] == "loop" && os.Getenv("MW_FEATURE_MAP") != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			discoverLoop(stop, s, p, time.Minute)
		}()
	}
	// A drain is finished when all workers are idle at once. A single
	// empty poll can mean another worker is still preparing a candidate.
	var idle atomic.Int64
	var waitForPeers func()
	if args[0] == "drain" {
		waitForPeers = func() {
			if idle.Add(1) == int64(*workers) {
				cancel()
			}
			defer idle.Add(-1)
			select {
			case <-stop.Done():
			case <-s.Prepared:
			case <-time.After(250 * time.Millisecond):
			}
		}
	}
	// A long-running first assignment must not delay the Lead. Drain
	// retains its synchronous pass so it cannot exit before that decision.
	if args[0] == "loop" && p.LeadFollowUp != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for stop.Err() == nil {
				if err := p.SuperviseParked(stop, s); err != nil && stop.Err() == nil {
					fmt.Fprintln(os.Stderr, "Lead follow-up:", err)
				}
				select {
				case <-stop.Done():
					return
				case <-time.After(time.Minute):
				}
			}
		}()
	}
	for i := range *workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := worker(ctx, stop, s, p, waitForPeers, args[0] == "drain" && i == 0 && p.LeadFollowUp != ""); err != nil {
				errorsCh <- err
				cancel()
			}
		}()
	}
	// Blocked QA holds go to the Lead on a dedicated loop beside the workers.
	// It stops when they finish, so drain still exits.
	// Early conflict checks run beside the workers too, like the account
	// refresher. The goroutine starts before superviseWhile blocks on
	// wg.Wait, so queued work is inspected while the workers still run, and
	// it is joined afterwards, so drain still exits. It observes queued work
	// only and never dispatches, so no second scheduler runs.
	scanDone := make(chan struct{})
	var stopScan context.CancelFunc
	if args[0] == "loop" || args[0] == "drain" {
		var scanCtx context.Context
		scanCtx, stopScan = context.WithCancel(stop)
		go func() {
			defer close(scanDone)
			scanConflicts(scanCtx, p, s, conflictEvery)
		}()
	}
	superviseWhile(stop, p, s, 10*time.Second, args[0] == "drain", wg.Wait)
	if stopScan != nil {
		stopScan()
		<-scanDone
	}
	close(errorsCh)
	return <-errorsCh
}

// conflictEvery bounds how often the dispatch loop checks queued
// submissions for merge conflicts with current main.
const conflictEvery = 30 * time.Second

// defaultWorkers is the parallel-by-default worker count: ten, or one per
// test lane when the project configures more than ten lanes, so loop and
// drain dispatch in parallel on fresh and upgraded installations without a
// flag. An explicit -workers value always overrides it.
func defaultWorkers(p runner.Project) int {
	return max(10, p.LaneLimit())
}

// scanConflicts runs the early conflict check now and then every interval
// until stop, beside the workers. It observes only and never dispatches, so
// it is not a second scheduler. Errors are infrastructure faults for the
// Coordinator's stderr and never reach a Builder.
func scanConflicts(stop context.Context, p runner.Project, s *ledger.Store, every time.Duration) {
	next := time.Time{}
	for stop.Err() == nil {
		if !next.IsZero() {
			if wait := time.Until(next); wait > 0 {
				select {
				case <-stop.Done():
					return
				case <-time.After(wait):
				}
			}
		}
		if err := p.ScanConflicts(stop, s); err != nil && stop.Err() == nil {
			fmt.Fprintln(os.Stderr, "Early conflict check:", err)
		}
		next = time.Now().Add(every)
	}
}

func worker(ctx, stop context.Context, s *ledger.Store, p runner.Project, waitForPeers func(), supervise bool) error {
	var nextReview time.Time
	var skipped []int64
	for stop.Err() == nil {
		if supervise && time.Now().After(nextReview) {
			if err := p.Supervise(stop, s); err != nil && stop.Err() == nil {
				fmt.Fprintln(os.Stderr, "Lead follow-up:", err)
			}
			nextReview = time.Now().Add(time.Minute)
		}
		id, err := s.Next(ctx, skipped...)
		if err != nil {
			return err
		}
		if id != 0 {
			r, err := p.Automatic(ctx, s, id)
			if err == nil {
				skipped = nil
				fmt.Printf("%d %s\n", id, r.Outcome)
				continue
			}
			if !errors.Is(err, ledger.ErrStale) && !errors.Is(err, ledger.ErrBusy) && !errors.Is(err, syscall.EWOULDBLOCK) {
				return err
			}
		}
		if id != 0 {
			skipped = append(skipped, id)
			continue
		}
		wait := 5 * time.Second
		if waitForPeers != nil {
			waitForPeers()
			skipped = nil
			continue
		}
		if len(skipped) > 0 {
			skipped = nil
			wait = time.Second
		}
		select {
		case <-stop.Done():
			return nil
		case <-s.Prepared:
		case <-time.After(wait):
		}
	}
	return nil
}

// superviseHolds asks the Lead QA adapter about blocked QA holds every
// interval until stop, independent of the workers. Claim, epoch and candidate
// checks make restarts and concurrent loops ask about one hold only once.
func superviseHolds(stop context.Context, p runner.Project, s *ledger.Store, every time.Duration) {
	for stop.Err() == nil {
		if err := p.InvestigateHolds(stop, s); err != nil && stop.Err() == nil {
			fmt.Fprintln(os.Stderr, "Lead QA investigation:", err)
		}
		select {
		case <-stop.Done():
			return
		case <-time.After(every):
		}
	}
}

// superviseWhile runs the hold loop and the Factory Doctor loop while run
// executes and stops both once run returns, so mw drain still exits. The
// doctor loop probes independently of the Lead configuration. With final
// set, one last pass covers holds and incidents the workers created.
func superviseWhile(stop context.Context, p runner.Project, s *ledger.Store, every time.Duration, final bool, run func()) {
	if p.LeadQA == "" && p.Doctor == "" {
		run()
		return
	}
	bg, cancel := context.WithCancel(stop)
	var loops sync.WaitGroup
	if p.LeadQA != "" {
		loops.Add(1)
		go func() {
			defer loops.Done()
			superviseHolds(bg, p, s, every)
		}()
	}
	if p.Doctor != "" {
		loops.Add(1)
		go func() {
			defer loops.Done()
			superviseDoctor(bg, p, s, time.Minute)
		}()
	}
	run()
	cancel()
	loops.Wait()
	if final && stop.Err() == nil {
		if p.LeadQA != "" {
			if err := p.InvestigateHolds(stop, s); err != nil && stop.Err() == nil {
				fmt.Fprintln(os.Stderr, "Lead QA investigation:", err)
			}
		}
		if p.Doctor != "" {
			if err := p.SuperviseIncidents(stop, s); err != nil && stop.Err() == nil {
				fmt.Fprintln(os.Stderr, "Factory Doctor:", err)
			}
		}
	}
}

// superviseDoctor runs one Factory Doctor pass every interval until stop.
// The shared history lock and the ledger marker deduplicate across loops.
func superviseDoctor(stop context.Context, p runner.Project, s *ledger.Store, every time.Duration) {
	for stop.Err() == nil {
		if err := p.SuperviseIncidents(stop, s); err != nil && stop.Err() == nil {
			fmt.Fprintln(os.Stderr, "Factory Doctor:", err)
		}
		select {
		case <-stop.Done():
			return
		case <-time.After(every):
		}
	}
}

// refreshAccounts runs the AccountProbe refresh at start and then every
// interval until stop. Each run is bounded by the probe timeout and keeps the
// previous registry on failure, so readings still expire on schedule.
func refreshAccounts(stop context.Context, p runner.Project, every time.Duration) {
	if p.AccountProbe == "" {
		return
	}
	for stop.Err() == nil {
		if err := p.RefreshAccounts(stop); err != nil && stop.Err() == nil {
			fmt.Fprintln(os.Stderr, "Account refresh failed, using unexpired observations only")
		}
		select {
		case <-stop.Done():
			return
		case <-time.After(every):
		}
	}
}
