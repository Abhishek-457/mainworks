package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"mainworks.local/v3/internal/ledger"
)

func operatorAction(s *ledger.Store) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		refuse := func() {
			w.WriteHeader(400)
			io.WriteString(w, `{"error":"Expected pause, resume or a complete work brief."}`)
		}
		if r.Header.Get("Content-Type") != "application/json" {
			refuse()
			return
		}
		var input struct {
			Action string `json:"action"`
			ledger.Brief
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
		dec.DisallowUnknownFields()
		if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF {
			refuse()
			return
		}
		var err error
		var work ledger.Work
		switch input.Action {
		case "pause", "resume":
			err = s.Pause(r.Context(), input.Action == "pause")
		case "add":
			if input.Needs != nil || len(input.Proofs) > 0 || strings.TrimSpace(input.Title) == "" || strings.TrimSpace(input.Criteria) == "" || input.Priority < 0 || input.Priority > 2 || input.Feature < 0 || input.Feature > 20 {
				refuse()
				return
			}
			work, err = s.Create(r.Context(), input.Title, input.Criteria, input.Feature, input.Priority)
		default:
			refuse()
			return
		}
		if err != nil {
			w.WriteHeader(503)
			io.WriteString(w, `{"error":"Unable to confirm change. Refresh before retrying."}`)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "id": work.ID})
	}
}
