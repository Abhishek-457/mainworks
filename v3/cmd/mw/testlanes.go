package main

import (
	"context"
	"errors"
	"fmt"
	"os"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// extendTestlanes changes only TestLanes on a bound project with unfinished
// work, through the same transactional ledger.ExtendPolicy mechanism as
// extend-reviewers. MW_PROJECT names the bound file. The project must be
// paused with no active assignment. Nothing else may change, and the engine
// must bind TestLanes into the policy (#6012), or the queue the extra lanes
// should serve could never see the change.
func extendTestlanes(args []string) error {
	if len(args) != 1 {
		return errors.New("mw extend-testlanes NEW_PROJECT.json, with MW_PROJECT set to the bound project")
	}
	nextPath := args[0]
	from, to, lanes, err := runner.TestLaneExtension(os.Getenv("MW_PROJECT"), nextPath)
	if err != nil {
		return err
	}
	next, _, err := runner.Load(nextPath)
	if err != nil {
		return err
	}
	bound, _, err := runner.Load(os.Getenv("MW_PROJECT"))
	if err != nil {
		return err
	}
	had := bound.LaneLimit()
	db := os.Getenv("MW_DATABASE_URL")
	if db == "" {
		return errors.New("set MW_DATABASE_URL")
	}
	ctx := context.Background()
	s, err := ledger.Open(ctx, db, from)
	if err != nil {
		return err
	}
	defer s.Close()
	if err = s.ExtendLanes(ctx, next.Repo, from, to, fmt.Sprintf("extend-testlanes %d -> %d lanes", had, lanes), had, lanes); err != nil {
		return err
	}
	fmt.Printf("Changed test lanes from %d to %d. Point MW_PROJECT at %s for every mw process and restart them. The project stays paused; run mw resume only when you are ready for the queue to claim tests again. A fresh installation can simply set TestLanes in the project file before binding; on an upgraded installation every host must run an engine that binds TestLanes into the policy (issue #6012) before you resume - older processes ignore the new capacity.\n", had, lanes, nextPath)
	return nil
}
