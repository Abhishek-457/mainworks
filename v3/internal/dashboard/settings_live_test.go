package dashboard

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"mainworks.local/v3/internal/ledger"
)

// The adapted batch size is read for every request and published only as a
// count below the configured maximum with one of the fixed reasons.
func TestAdaptiveBatchSettings(t *testing.T) {
	current := Settings{ReleaseStrategy: "adaptive", MaxBatchSize: 4, AssignmentSeconds: 600, LeaseSeconds: 630, TestLanes: 2, SingleMergeWriter: true, TestSlots: 2}
	reads := 0
	m := http.NewServeMux()
	RegisterLiveSettings(m, func(context.Context) Settings {
		reads++
		return current
	})
	get := func() map[string]any {
		t.Helper()
		rec := httptest.NewRecorder()
		m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/settings", nil))
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); rec.Code != http.StatusOK || err != nil {
			t.Fatal(rec.Code, err, rec.Body.String())
		}
		return body
	}
	for i, c := range []struct {
		size, wantSize     int
		reason, wantReason string
	}{
		{0, 0, "", ""},
		{1, 1, ledger.BatchSplitReason, ledger.BatchSplitReason},
		{3, 3, ledger.BatchRecoveryReason, ledger.BatchRecoveryReason},
		{4, 0, ledger.BatchRecoveryReason, ""},
		{9, 0, ledger.BatchSplitReason, ""},
		{2, 2, "/srv/private/reason", ""},
	} {
		current.EffectiveBatchSize, current.BatchReason = c.size, c.reason
		body := get()
		size, _ := body["effective_batch_size"].(float64)
		reason, _ := body["batch_reason"].(string)
		if int(size) != c.wantSize || reason != c.wantReason || reads != i+1 || body["max_batch_size"] != float64(4) || body["test_lanes"] != float64(2) {
			t.Fatal(i, reads, body)
		}
	}
	// Individual releases never show an adapted size.
	current = Settings{MaxBatchSize: 4, EffectiveBatchSize: 1, BatchReason: ledger.BatchSplitReason}
	body := get()
	if _, ok := body["effective_batch_size"]; ok {
		t.Fatal(body)
	}
	if _, ok := body["batch_reason"]; ok {
		t.Fatal(body)
	}
}
