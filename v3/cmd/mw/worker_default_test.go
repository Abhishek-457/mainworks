package main

import (
	"testing"

	"mainworks.local/v3/internal/runner"
)

// Parallel testing is the default on fresh and upgraded installations:
// loop and drain start ten workers without a flag, or one worker per test
// lane when the project configures more than ten lanes. An explicit
// -workers value is the override; -workers 1 stays the serial behavior.
func TestWorkerDefaultParallel(t *testing.T) {
	for _, test := range []struct {
		lanes int
		want  int
	}{
		{lanes: 0, want: 10},  // omitted TestLanes resolves to two lanes: ten workers
		{lanes: 2, want: 10},  // the shipped default lane width
		{lanes: 10, want: 10}, // exactly ten lanes: still ten workers
		{lanes: 12, want: 12}, // one worker per lane above ten
		{lanes: 16, want: 16},
		{lanes: 1, want: 10}, // a serial pipeline still gets ten builders
	} {
		p := runner.Project{}
		if test.lanes > 0 {
			p.TestLanes = test.lanes
		}
		if got := defaultWorkers(p); got != test.want {
			t.Fatalf("TestLanes %d: default workers %d, want %d", test.lanes, got, test.want)
		}
	}
}
