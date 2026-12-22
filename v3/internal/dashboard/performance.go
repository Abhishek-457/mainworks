package dashboard

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
)

// performanceConfig holds one project's display goals for Performance and the
// work it labels as benchmark runs. Goals describe intent. They never gate
// delivery, and benchmark work is removed from every delivery figure.
type performanceConfig struct {
	Targets struct {
		MergedPerHour      *float64 `json:"mergedPerHour,omitempty"`
		LivePerHour        *float64 `json:"livePerHour,omitempty"`
		FirstPassRate      *float64 `json:"firstPassRate,omitempty"`
		RetriesPerItem     *float64 `json:"retriesPerItem,omitempty"`
		ClaimToLiveMinutes *float64 `json:"claimToLiveMinutes,omitempty"`
		AttentionRate      *float64 `json:"attentionRate,omitempty"`
	} `json:"targets"`
	BenchmarkGoals   []string `json:"benchmarkGoals,omitempty"`
	BenchmarkWorkIDs []int64  `json:"benchmarkWorkIDs,omitempty"`
}

func (c *performanceConfig) check() error {
	if c == nil {
		return nil
	}
	t := c.Targets
	for _, v := range []*float64{t.MergedPerHour, t.LivePerHour, t.FirstPassRate, t.RetriesPerItem, t.ClaimToLiveMinutes, t.AttentionRate} {
		if v != nil && (*v < 0 || math.IsNaN(*v) || math.IsInf(*v, 0)) {
			return errors.New("performance targets must be non-negative numbers")
		}
	}
	for _, v := range []*float64{t.FirstPassRate, t.AttentionRate} {
		if v != nil && *v > 1 {
			return errors.New("rate targets are fractions from 0 to 1")
		}
	}
	for _, goal := range c.BenchmarkGoals {
		if strings.TrimSpace(goal) == "" {
			return errors.New("blank benchmark goal")
		}
	}
	for _, id := range c.BenchmarkWorkIDs {
		if id <= 0 {
			return errors.New("invalid benchmark work ID")
		}
	}
	return nil
}

// registerPerformance serves the goals read at startup. Only these numbers and
// labels are published. A project without goals reads an empty set.
func registerPerformance(m *http.ServeMux, c *performanceConfig) error {
	if c == nil {
		c = &performanceConfig{}
	}
	body, err := json.Marshal(c)
	if err != nil {
		return err
	}
	m.HandleFunc("GET /api/performance-config", func(w http.ResponseWriter, r *http.Request) {
		write(w, "application/json", body)
	})
	return nil
}
