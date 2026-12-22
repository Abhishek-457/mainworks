package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// One operator-owned directory shared by all projects on this Coordinator.
// The trusted provider integration publishes fresh limits, never credentials.
type Account struct {
	DailyCents int64     `json:"daily_cents,omitempty"`
	MaxCents   int64     `json:"max_cents,omitempty"`
	Remaining  *int64    `json:"remaining_credits,omitempty"`
	Host       string    `json:"host,omitempty"`
	Roles      []string  `json:"roles"`
	State      string    `json:"state"`
	Slots      int       `json:"slots"`
	ValidUntil time.Time `json:"valid_until"`

	// Trusted operator metadata per registry role ("worker" or "reviewer").
	// One account can build with one model and review with another.
	Agents map[string]AgentSetup `json:"agents,omitempty"`
}

// AgentSetup names the harness and model an account uses for one role.
// Only bounded plain identifiers are ever recorded or shown.
type AgentSetup struct {
	Harness string `json:"harness,omitempty"`
	Model   string `json:"model,omitempty"`
}

// Setup returns the labels recorded for role. Missing or unsafe values are
// empty, which reads as unknown.
func (a Account) Setup(role string) (harness, model string) {
	s := a.Agents[role]
	return ledger.AgentLabel(s.Harness), ledger.AgentLabel(s.Model)
}

// stageRole maps a work stage to the registry role that dispatch reserves.
func stageRole(stage string) string {
	switch ledger.ActiveStage(stage) {
	case "building":
		return "worker"
	case "review":
		return "reviewer"
	}
	return ""
}

func (p Project) Accounts() (map[string]Account, error) {
	var accounts map[string]Account
	raw, err := os.ReadFile(p.Registry)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(raw, &accounts); err != nil {
		return nil, err
	}
	return accounts, nil
}

// AgentStatus is one configured alias as mw agents reports it.
type AgentStatus struct {
	Roles  []string
	Health *Account
	Active []int64
}

// AgentAliases lists the configured aliases in pool order, Builders first.
func (p Project) AgentAliases() []string {
	var names []string
	for _, name := range slices.Concat(p.BuilderAccounts, p.ReviewAccounts) {
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return names
}

// AgentPool is the mw agents aggregation: configured roles, registry health
// and unexpired assignments per alias. Registry entries for other aliases are
// ignored. On a registry error the pool is still returned without health.
func (p Project) AgentPool(work []ledger.Work, now time.Time) (map[string]*AgentStatus, error) {
	pool := map[string]*AgentStatus{}
	for _, group := range []struct {
		role  string
		names []string
	}{{"Builder", p.BuilderAccounts}, {"Code Reviewer", p.ReviewAccounts}} {
		for _, name := range group.names {
			if pool[name] == nil {
				pool[name] = &AgentStatus{}
			}
			if !slices.Contains(pool[name].Roles, group.role) {
				pool[name].Roles = append(pool[name].Roles, group.role)
			}
		}
	}
	var err error
	if p.Registry != "" {
		var accounts map[string]Account
		if accounts, err = p.Accounts(); err == nil {
			for name, a := range accounts {
				if entry := pool[name]; entry != nil {
					health := a
					entry.Health = &health
				}
			}
		}
	}
	for _, w := range work {
		if entry := pool[w.Account]; entry != nil && w.Expires != nil && w.Expires.After(now) {
			entry.Active = append(entry.Active, w.ID)
		}
	}
	return pool, err
}

type reservation struct {
	*os.File
	snapshot Account
}

func (p Project) reserve(w ledger.Work) (string, *reservation, string, error) {
	var pool []string
	role := "worker"
	switch ledger.ActiveStage(w.Stage) {
	case "building":
		pool = p.BuilderAccounts
	case "review":
		pool = p.ReviewAccounts
		role = "reviewer"
	}
	if len(pool) == 0 {
		return "", nil, "", nil
	}
	var accounts map[string]Account
	if p.Registry != "" {
		var err error
		accounts, err = p.Accounts()
		if err != nil {
			return "", nil, "Account status unavailable", nil
		}
	}
	host, _ := os.Hostname()
	wait := "Waiting for an independent reviewer"
	// Rotate only the independent, available reviewers. Otherwise every
	// unavailable alias gives the following reviewer an extra turn.
	if role == "reviewer" {
		var eligible []string
		for _, name := range pool {
			a := accounts[name]
			if !slices.Contains(w.Builders, name) && (p.Registry == "" || a.Admits(role, host) && a.available()) {
				eligible = append(eligible, name)
			}
		}
		// Keep the normal wait reasons when nobody qualifies.
		if len(eligible) > 0 {
			pool = eligible
		}
	}
	names, withheld := p.candidates(w, pool)
	for _, name := range names {
		// Every stage dispatch maps to the Code Reviewer role excludes the
		// item's Builders, so no account ever reviews its own work.
		if ledger.ActiveStage(w.Stage) == "review" && slices.Contains(w.Builders, name) {
			continue
		}
		if p.Registry == "" {
			return name, nil, "", nil
		}
		a := accounts[name]
		if !slices.Contains(a.Roles, role) || a.Host == "" || a.Host != host {
			if wait == "Waiting for an independent reviewer" {
				wait = "No account eligible for this role on this machine"
			}
			continue
		}
		if !a.available() {
			if wait != ledger.SessionsBusy {
				wait = "No eligible account with current credit and health information"
			}
			continue
		}
		ok, err := p.budget(name, a, false)
		if err != nil {
			return "", nil, "", err
		}
		if !ok {
			wait = "Account spending limit reached"
			continue
		}
		slot, err := p.reserveCurrent(name, a)
		if err != nil {
			return "", nil, "", err
		}
		if slot != nil {
			return name, &reservation{slot, a}, "", nil
		}
		wait = ledger.SessionsBusy
	}
	if withheld {
		wait += ". Other Builders withheld to keep the last independent reviewer"
	}
	return "", nil, wait, nil
}

// candidates orders the aliases to try. A Builder retry prefers aliases that
// already built this item. While one of them stays configured, a new alias
// that is the last independent Code Reviewer is withheld so review cannot starve.
func (p Project) candidates(w ledger.Work, pool []string) ([]string, bool) {
	rotated := make([]string, len(pool))
	for i := range pool {
		rotated[i] = pool[(w.ID+int64(w.Retries+i))%int64(len(pool))]
	}
	if ledger.ActiveStage(w.Stage) != "building" {
		return rotated, false
	}
	var prior, fresh []string
	for _, name := range rotated {
		if slices.Contains(w.Builders, name) {
			prior = append(prior, name)
		} else {
			fresh = append(fresh, name)
		}
	}
	names, withheld := prior, false
	for _, name := range fresh {
		if len(prior) > 0 && lastReviewer(p.ReviewAccounts, w.Builders, name) {
			withheld = true
			continue
		}
		names = append(names, name)
	}
	return names, withheld
}

// lastReviewer reports whether name is the only configured Code Reviewer that
// has not built this item.
func lastReviewer(reviewers, builders []string, name string) bool {
	independent := slices.DeleteFunc(slices.Clone(reviewers), func(r string) bool { return slices.Contains(builders, r) })
	return len(independent) == 1 && independent[0] == name
}

// Treat an atomic registry replacement as a new admission decision.
func (p Project) reserveCurrent(name string, snapshot Account) (*os.File, error) {
	slot, err := reserveSlot(filepath.Dir(p.Registry), name, snapshot.Slots)
	if err != nil || slot == nil {
		return slot, err
	}
	if !p.stillEligible(name, snapshot) {
		slot.Close()
		return nil, nil
	}
	return slot, nil
}

func (p Project) stillEligible(name string, snapshot Account) bool {
	latest, err := p.Accounts()
	a := latest[name]
	return err == nil && a.available() && a.Host == snapshot.Host && a.Slots >= snapshot.Slots &&
		a.MaxCents == snapshot.MaxCents && a.DailyCents == snapshot.DailyCents && slices.Equal(a.Roles, snapshot.Roles)
}

func (a Account) available() bool {
	return a.State == "available" && a.Slots > 0 && time.Now().Before(a.ValidUntil) &&
		(a.Remaining == nil || *a.Remaining > 0) && a.validBudget()
}

// Admits reports whether dispatch would consider this record for role
// ("worker" or "reviewer") on host, apart from state, slots, expiry and
// credit. The dashboard uses it to report Unavailable without details.
func (a Account) Admits(role, host string) bool {
	return slices.Contains(a.Roles, role) && a.Host != "" && a.Host == host && a.validBudget()
}

// Scan past the current limit because older reservations survive a reduction.
// Slot files are created consecutively and stay in place after release.
func reserveSlot(dir, name string, limit int) (*os.File, error) {
	var free *os.File
	busy := 0
	defer func() {
		if free != nil {
			free.Close()
		}
	}()
	for i := 0; busy < limit; i++ {
		path := filepath.Join(dir, fmt.Sprintf("mw-%s-%d.lock", name, i))
		flags := os.O_RDONLY | syscall.O_NOFOLLOW
		if free == nil {
			flags |= os.O_CREATE
		}
		f, err := os.OpenFile(path, flags, 0600)
		if free != nil && os.IsNotExist(err) {
			chosen := free
			free = nil
			return chosen, nil
		}
		if err != nil {
			return nil, err
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		switch {
		case errors.Is(err, syscall.EWOULDBLOCK):
			busy++
		case err != nil:
			f.Close()
			return nil, err
		case free == nil:
			free = f
			continue
		}
		f.Close()
	}
	return nil, nil
}

// ReviewerExtension loads the bound project and its proposed replacement with
// Load and accepts only appended Code Reviewer aliases. Removing that suffix
// must reproduce the bound policy key exactly.
func ReviewerExtension(boundPath, nextPath string) (Project, string, string, []string, error) {
	bound, key, err := Load(boundPath)
	if err != nil {
		return Project{}, "", "", nil, fmt.Errorf("bound project: %w", err)
	}
	next, nextKey, err := Load(nextPath)
	if err != nil {
		return Project{}, "", "", nil, fmt.Errorf("new project: %w", err)
	}
	n := len(bound.ReviewAccounts)
	if n == 0 {
		return Project{}, "", "", nil, errors.New("only an existing nonempty ReviewAccounts pool can be extended")
	}
	if len(next.ReviewAccounts) <= n {
		return Project{}, "", "", nil, errors.New("append at least one new alias to the end of ReviewAccounts")
	}
	added := slices.Clone(next.ReviewAccounts[n:])
	for _, name := range added {
		if slices.Contains(bound.ReviewAccounts, name) {
			return Project{}, "", "", nil, errors.New("new Code Reviewer aliases must be distinct")
		}
	}
	trimmed := next
	trimmed.ReviewAccounts = next.ReviewAccounts[:n]
	if trimmed.policyKey() != key {
		return Project{}, "", "", nil, errors.New("the new project changes more than appending ReviewAccounts")
	}
	return next, key, nextKey, added, nil
}
