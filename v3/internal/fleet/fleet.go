// Package fleet samples Linux hosts only while the factory view is open.
package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// One second of busy CPU excludes idle and iowait. PSI measures elapsed
// time with at least one task stalled, independently of processor count.
const probe = `set -e
export LC_ALL=C
hostname
nproc --all
cpu(){ awk '/^cpu / {print $2+$3+$4+$7+$8+$9,$5+$6; exit}' OFMT="%.0f" /proc/stat; }
cpu
sleep 1
cpu
awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {print t,$2}' /proc/meminfo
df -Pk /home | awk 'END{print $3,$4}'
awk '/^some /{print substr($2,7),substr($3,7)}' /proc/pressure/io`

type Sample struct {
	Host                                 string
	At                                   time.Time
	CPUs                                 int
	Busy, Memory, Disk, Free, IO, Minute float64
	Offline                              bool
}

func read(target string) Sample {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", "-c", probe)
	if target != "local" {
		cmd = exec.CommandContext(ctx, "ssh", "-T", "-oBatchMode=yes", "-oConnectTimeout=3", "--", target, probe)
	}
	out, err := cmd.Output()
	if err == nil {
		if s, err := parse(string(out)); err == nil {
			return s
		}
	}
	return Sample{Host: target, Offline: true, At: time.Now()}
}
func parse(data string) (Sample, error) {
	var s Sample
	var a, b, c, d, total, available, used, free float64
	_, err := fmt.Fscan(strings.NewReader(data), &s.Host, &s.CPUs, &a, &b, &c, &d, &total, &available, &used, &free, &s.IO, &s.Minute)
	if err != nil || c < a || d < b || c+d <= a+b || total <= 0 || used+free <= 0 {
		return s, errors.New("incomplete host sample")
	}
	s.At = time.Now()
	s.Busy = 100 * (c - a) / (c + d - a - b)
	s.Memory = 100 * (total - available) / total
	s.Disk = 100 * used / (used + free)
	s.Free = free / (1024 * 1024)
	return s, nil
}

// Targets returns the trusted hosts to sample. Only an unset MW_FLEET
// defaults to the control host. An empty or blank value turns telemetry off
// and a configured list is used exactly, without adding local or discovering hosts.
func Targets(lookup func(string) (string, bool)) []string {
	value, set := lookup("MW_FLEET")
	if !set {
		return []string{"local"}
	}
	return strings.Fields(value)
}

// Share a short-lived sample between viewers. Never accept SSH targets from HTTP.
func Handler(targets []string) http.HandlerFunc {
	var mu sync.Mutex
	var last time.Time
	var samples []Sample
	return func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if time.Since(last) >= 9*time.Second {
			next := make([]Sample, len(targets))
			var wg sync.WaitGroup
			for i, h := range targets {
				wg.Add(1)
				go func() { defer wg.Done(); next[i] = read(h) }()
			}
			wg.Wait()
			samples, last = next, time.Now()
		}
		snapshot := samples
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(snapshot)
	}
}
