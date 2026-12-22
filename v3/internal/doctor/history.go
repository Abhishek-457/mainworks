package doctor

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"syscall"
	"time"
)

// IncidentRecord is one investigation in the private history. Note, keys
// and repair bookkeeping stay private; Public carries only safe fields.
type IncidentRecord struct {
	ID       string     `json:"id"`
	Key      string     `json:"key"`
	Trigger  string     `json:"trigger"`
	Stage    string     `json:"stage"`
	Actor    string     `json:"actor"`
	Affected []int64    `json:"affected"`
	Task     int64      `json:"task"`
	Epoch    int64      `json:"epoch"`
	Revision string     `json:"revision,omitempty"`
	OpenedAt time.Time  `json:"opened_at"`
	LastSeen time.Time  `json:"last_seen"`
	Resolved *time.Time `json:"resolved_at,omitempty"`
	Attempts int        `json:"attempts"`
	Code     string     `json:"code,omitempty"`
	Action   string     `json:"action,omitempty"`
	Outcome  string     `json:"outcome"`
	Note     string     `json:"note,omitempty"`
	// NextAt backs off the next call for an open incident.
	NextAt *time.Time `json:"next_at,omitempty"`
	// QueueConfirm marks a first queue-stall sighting; only a sustained
	// stall is worth a paid call.
	QueueConfirm bool `json:"queue_confirm,omitempty"`
	// Repair links the one repair commissioned for this incident. The link
	// survives escalation and reopen, so one fault never buys two briefs.
	Repair      int64  `json:"repair,omitempty"`
	RepairStage string `json:"repair_stage,omitempty"`
	// RepairChecked names the repair state (id:epoch:stage) the doctor
	// already verified, so a finished repair is verified once, not on
	// every pass and not again by a competing loop.
	RepairChecked string `json:"repair_checked,omitempty"`
	// Holds binds each linked hold to its exact epoch, candidate and
	// attention at linking, so a resume rechecks only unchanged holds.
	Holds map[int64]string `json:"holds,omitempty"`
}

// Public is the safe view for UI metrics and event labels.
type Public struct {
	ID       string     `json:"id"`
	Code     string     `json:"code,omitempty"`
	Trigger  string     `json:"trigger"`
	Stage    string     `json:"stage"`
	Actor    string     `json:"actor"`
	Affected []int64    `json:"affected"`
	OpenedAt time.Time  `json:"opened_at"`
	LastSeen time.Time  `json:"last_seen"`
	Resolved *time.Time `json:"resolved_at,omitempty"`
	Attempts int        `json:"attempts"`
	Action   string     `json:"action,omitempty"`
	Outcome  string     `json:"outcome"`
}

// Public returns the safe view of one record.
func (r IncidentRecord) Public() Public {
	return Public{ID: r.ID, Code: r.Code, Trigger: r.Trigger, Stage: r.Stage, Actor: r.Actor,
		Affected: r.Affected, OpenedAt: r.OpenedAt, LastSeen: r.LastSeen, Resolved: r.Resolved,
		Attempts: r.Attempts, Action: r.Action, Outcome: r.Outcome}
}

// History is the incident record for one project.
type History struct {
	Incidents []IncidentRecord `json:"incidents"`
}

const (
	filePrivate = "doctor-history.json"
	filePublic  = "doctor-incidents.json"
)

// Outcome names, fixed for records and labels.
const (
	OutcomeInvestigating = "investigating"
	OutcomeRepairing     = "repair-commissioned"
	OutcomeResumed       = "resumed"
	OutcomeEscalated     = "escalated"
	OutcomeObserved      = "observed"
	OutcomeRefused       = "refused"
	OutcomeOperator      = "operator-resolved"
)

// closed outcomes stay closed while the occurrence is unchanged.
var closed = map[string]bool{OutcomeEscalated: true, OutcomeOperator: true}

const (
	escalatedCooldown = time.Hour
	repairCooldown    = 30 * time.Minute
)

// backoff spaces out calls for one open incident: 2 minutes, doubling, at
// most one hour.
func backoff(attempts int) time.Duration {
	d := 2 * time.Minute
	for i := 1; i < attempts && d < time.Hour; i++ {
		d *= 2
	}
	return min(d, time.Hour)
}

// Load reads the private history. A missing file starts fresh; a damaged
// file is an error so concurrent writers never silently reset it.
func Load(dir string) (*History, error) {
	var h History
	data, err := os.ReadFile(filepath.Join(dir, filePrivate))
	if errors.Is(err, os.ErrNotExist) || (err == nil && len(data) == 0) {
		return &h, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &h); err != nil {
		return nil, fmt.Errorf("damaged doctor history: %w", err)
	}
	return &h, nil
}

// Lock holds the history lock for one pass. A context deadline or drain
// wins over waiting for a competing loop.
func Lock(ctx context.Context, dir string) (*os.File, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, filePrivate+".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return f, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Open returns the record to act on for key. Occurrences share an open
// record. An escalated or operator-resolved record stays closed while the
// occurrence (task, epoch, revision) is unchanged; an escalation also waits
// out its cooldown. Only a changed occurrence opens a new record, which
// inherits a linked repair no resumed record has consumed.
func (h *History) Open(key, trigger, stage, actor string, task, epoch int64, revision string, now time.Time) *IncidentRecord {
	var latest *IncidentRecord
	var repair int64
	var repairStage string
	for i := range h.Incidents {
		r := &h.Incidents[i]
		if r.Key != key {
			continue
		}
		if r.Resolved == nil {
			return h.touch(r, trigger, now)
		}
		// A resumed record consumed its repair: that remediation belonged to
		// its occurrence and never vouches for a recurrence.
		switch {
		case r.Outcome == OutcomeResumed:
			repair, repairStage = 0, ""
		case r.Repair != 0:
			repair, repairStage = r.Repair, r.RepairStage
		}
		if latest == nil || r.LastSeen.After(latest.LastSeen) {
			latest = r
		}
	}
	if latest != nil && closed[latest.Outcome] {
		unchanged := latest.Task == task && latest.Epoch == epoch && latest.Revision == revision
		if unchanged || (latest.Outcome == OutcomeEscalated && now.Sub(*latest.Resolved) < escalatedCooldown) {
			return h.touch(latest, trigger, now)
		}
	}
	sum := sha256.Sum256([]byte(key + now.Format(time.RFC3339Nano)))
	h.Incidents = append(h.Incidents, IncidentRecord{ID: fmt.Sprintf("d-%x", sum[:4]), Key: key,
		Trigger: trigger, Stage: stage, Actor: actor, Task: task, Epoch: epoch, Revision: revision,
		OpenedAt: now, LastSeen: now, Outcome: OutcomeInvestigating, Repair: repair, RepairStage: repairStage})
	return &h.Incidents[len(h.Incidents)-1]
}

func (h *History) touch(r *IncidentRecord, trigger string, now time.Time) *IncidentRecord {
	r.LastSeen = now
	if trigger != "" && trigger != TriggerExplicit {
		r.Trigger = trigger
	}
	return r
}

// Touch adds an occurrence to an open record and deduplicates affected IDs.
func (r *IncidentRecord) Touch(affected []int64, task, epoch int64, revision string, now time.Time) {
	seen := map[int64]bool{}
	for _, id := range r.Affected {
		seen[id] = true
	}
	for _, id := range affected {
		if !seen[id] {
			seen[id] = true
			r.Affected = append(r.Affected, id)
		}
	}
	sort.Slice(r.Affected, func(i, j int) bool { return r.Affected[i] < r.Affected[j] })
	if task != 0 {
		r.Task, r.Epoch, r.Revision = task, epoch, revision
	}
	r.LastSeen = now
}

// Mark records the outcome of one pass. Every doctor call consumes an
// attempt. Resumed, escalated and operator-resolved close the record;
// anything else stays open behind a backoff. The epoch and revision of the
// occurrence never change here, so the marker keeps binding to exactly the
// state the incident was opened for.
func (r *IncidentRecord) Mark(action, code, outcome, note string, now time.Time) {
	r.Code, r.Action, r.Outcome = code, action, outcome
	if note != "" {
		r.Note = note
	}
	if action != "" {
		r.Attempts++
	}
	r.Resolved, r.NextAt = nil, nil
	switch {
	case outcome == OutcomeResumed || closed[outcome]:
		done := now
		r.Resolved = &done
	case outcome == OutcomeRepairing:
		at := now.Add(repairCooldown)
		r.NextAt = &at
	default:
		at := now.Add(backoff(r.Attempts))
		r.NextAt = &at
	}
}

// Rank returns the attempts and last-seen time of the latest record for key,
// or -1 when none exists, so passes rotate fairly.
func (h *History) Rank(key string) (int, int) {
	attempts, last := -1, time.Time{}
	for _, r := range h.Incidents {
		if r.Key == key && (attempts < 0 || r.LastSeen.After(last)) {
			attempts, last = r.Attempts, r.LastSeen
		}
	}
	if attempts < 0 {
		return -1, 0
	}
	return attempts, int(last.Unix())
}

// Find returns the incident with id without changing it, or nil.
func (h *History) Find(id string) *IncidentRecord {
	for i := range h.Incidents {
		if h.Incidents[i].ID == id {
			return &h.Incidents[i]
		}
	}
	return nil
}

// ResolveByID closes one incident on explicit operator instruction and
// returns it, or nil when no incident has that ID.
func (h *History) ResolveByID(id string, now time.Time) *IncidentRecord {
	for i := range h.Incidents {
		if h.Incidents[i].ID == id {
			h.Incidents[i].Mark("", h.Incidents[i].Code, OutcomeOperator, "closed by operator request", now)
			return &h.Incidents[i]
		}
	}
	return nil
}

// Save writes the private history and the safe public view atomically.
func (h *History) Save(dir string) error {
	private, err := json.MarshalIndent(h, "", " ")
	if err != nil {
		return err
	}
	if err := writeAtomically(filepath.Join(dir, filePrivate), private, 0600); err != nil {
		return err
	}
	public := []Public{}
	for _, r := range h.Incidents {
		public = append(public, r.Public())
	}
	data, err := json.MarshalIndent(public, "", " ")
	if err != nil {
		return err
	}
	return writeAtomically(filepath.Join(dir, filePublic), data, 0644)
}

func writeAtomically(path string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".doctor-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
