package runner

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
)

const TestLanesKey = "TestLanes"

// LaneLimit resolves the default after policy hashing. An installed project
// without TestLanes keeps its binding and any explicit limit wins.
func (p Project) LaneLimit() int {
	if p.TestLanes == 0 {
		return 2
	}
	return p.TestLanes
}

// TestLaneExtension allows only a change in effective test capacity.
func TestLaneExtension(boundPath, nextPath string) (string, string, int, error) {
	bound, key, err := Load(boundPath)
	if err != nil {
		return "", "", 0, err
	}
	next, nextKey, err := Load(nextPath)
	if err != nil {
		return "", "", 0, err
	}
	if next.TestLanes < 1 || next.TestLanes == bound.LaneLimit() {
		return "", "", 0, errors.New("set TestLanes to a different count from 1 to 16")
	}
	bound.TestLanes = next.TestLanes
	// Check the effective policy and preserve unknown fields too.
	var raw [2]map[string]any
	for i, path := range []string{boundPath, nextPath} {
		b, err := os.ReadFile(path)
		if err != nil {
			return "", "", 0, err
		}
		if err = json.Unmarshal(b, &raw[i]); err != nil {
			return "", "", 0, err
		}
		delete(raw[i], TestLanesKey)
	}
	if bound.policyKey() != nextKey || !reflect.DeepEqual(raw[0], raw[1]) {
		return "", "", 0, errors.New("the new project changes more than TestLanes")
	}
	return key, nextKey, next.TestLanes, nil
}
