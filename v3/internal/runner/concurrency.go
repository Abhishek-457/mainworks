package runner

import (
	"context"
	"errors"
	"strconv"
	"sync"
)

// SuiteIsolation names one suite and the shared state key it needs, such as a
// port, a database or a browser profile. Suites with different keys are
// independent and may run at the same time; suites with the same key run in
// order in the given sequence. An empty key means the suite shares nothing,
// so every empty-key suite gets its own group and may run concurrently.
type SuiteIsolation struct {
	ID    string
	State string
}

// RunIndependentSuites runs suites concurrently where safe: at most slots at
// a time, never two suites that share a state key at once, and each shared
// group in its given order. Suites without a state key share nothing and each
// runs in its own group. It stops early per group on the first error and
// returns all group errors joined. Mainworks reads only the receipt, so the
// order and concurrency inside an adapter never change a verdict. See
// docs/premerge.md#running-independent-suites-concurrently.
func RunIndependentSuites(ctx context.Context, slots int, suites []SuiteIsolation, run func(context.Context, SuiteIsolation) error) error {
	if slots < 1 {
		slots = 1
	}
	groups := map[string][]SuiteIsolation{}
	order := []string{}
	for i, s := range suites {
		key := s.State
		if key == "" {
			// An empty key shares nothing: a group of its own per suite.
			key = "\x00independent-" + strconv.Itoa(i)
		}
		if _, seen := groups[key]; !seen {
			order = append(order, key)
		}
		groups[key] = append(groups[key], s)
	}
	errs := make([]error, len(order))
	sem := make(chan struct{}, slots)
	var wg sync.WaitGroup
	for i, key := range order {
		wg.Add(1)
		go func(i int, key string, group []SuiteIsolation) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			for _, s := range group {
				if err := run(ctx, s); err != nil {
					errs[i] = err
					return
				}
			}
		}(i, key, groups[key])
	}
	wg.Wait()
	return errors.Join(errs...)
}
