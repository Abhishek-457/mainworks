package main

import (
	"context"
	"errors"
	"fmt"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
	"os"
)

// Only add checks to the bound policy. A broad suite may never be removed
// or replaced while unfinished work holds verdicts under that policy.
func extendPolicy(command string, args []string) error {
	if len(args) != 1 || os.Getenv("MW_DATABASE_URL") == "" {
		return fmt.Errorf("mw %s NEW_PROJECT.json requires MW_PROJECT and MW_DATABASE_URL", command)
	}
	current, key, err := runner.Load(os.Getenv("MW_PROJECT"))
	if err != nil {
		return err
	}
	next, newKey, err := runner.Load(args[0])
	if err != nil {
		return err
	}
	if command == "extend-follow-up" {
		if !current.AddsFollowUp(next) {
			return errors.New("only a missing LeadFollowUp may be added")
		}
		if err := validLeadExecutable("LeadFollowUp", current.Repo, next.LeadFollowUp); err != nil {
			return err
		}
	} else if !current.AddsChecks(next) {
		return errors.New("only new Preflight or PostMerge checks may be added")
	}
	ctx := context.Background()
	s, err := ledger.Open(ctx, os.Getenv("MW_DATABASE_URL"), key)
	if err != nil {
		return err
	}
	defer s.Close()
	if err = s.ExtendPolicy(ctx, next.Repo, key, newKey, command); err != nil {
		return err
	}
	fmt.Println("Policy extended. Switch every process to the new project file before resuming.")
	return nil
}
