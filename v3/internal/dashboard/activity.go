package dashboard

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"mainworks.local/v3/internal/ledger"
)

// Public notes are published separately from private command logs. A receipt
// belongs to exactly one recorded attempt, even on a repeated revision.
type Activity map[int64]struct {
	WorkID                                       int64 `json:"work_id"`
	Actor, Action, Revision, Summary, Screenshot string
}

func ReadActivity(path string) (Activity, string, error) {
	if path == "" {
		return nil, "", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, "", err
	}
	var notes Activity
	if err = json.Unmarshal(data, &notes); err != nil {
		return nil, "", err
	}
	return notes, fmt.Sprintf("activity-%x", sha256.Sum256(data)), nil
}

func (notes Activity) Attach(events []ledger.Event) {
	for i := range events {
		e := &events[i]
		note, ok := notes[e.ID]
		if !ok || note.WorkID != e.WorkID || note.Action != e.Action || note.Actor != e.Actor || note.Revision != e.Revision {
			continue
		}
		// An explicit note wins. Otherwise keep the ledger's fixed diagnosis.
		if note.Summary != "" {
			e.Summary = note.Summary
		}
		if e.Revision != "" && verifiedLive(*e) {
			link := publicURL(note.Screenshot)
			if strings.HasPrefix(link, "/") || strings.HasPrefix(link, "https://") || strings.HasPrefix(link, "http://") {
				e.Screenshot = link
			}
		}
	}
}

// The candidate is only an expectation until the Live command
// confirms the served revision. Named evidence must also agree.
func verifiedLive(e ledger.Event) bool {
	if e.Environment != "live" && e.Stage != "released" && e.Stage != "live" {
		return true
	}
	observed := e.Observed
	// Older successful runs verified deployment before recording a named receipt.
	if observed == "" && e.Evidence != nil {
		observed = e.Evidence.Revision
	}
	return e.Actor == "Validator" && e.Action == "passed" && observed == e.Revision && (e.Evidence == nil || (e.Evidence.Environment == "live" && e.Evidence.Revision == e.Revision))
}
