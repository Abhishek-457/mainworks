// mw-release installs one V3 executable on a trusted Linux host. The ledger
// decides what may ship. This adapter owns one executable pointer and its journal.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

type binary struct{ Revision, Digest string }
type change struct{ From, To binary }
type journal struct {
	Active, Previous binary
	Verified         bool   // active copy passed the independent Live command
	Highest          string // never reduced by a rollback
	Pending          *change
	RetryActivation  bool // automatic recovery only, never an explicit rollback
}

type target struct {
	root, probe string
	timeout     time.Duration
	dir         *os.File
	journal
}

var sha = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)

var errLiveFailed = errors.New("live probe failed")

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if errors.Is(err, errLiveFailed) {
			os.Exit(1)
		}
		os.Exit(75)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("mw-release deploy|live|recover|rollback -root DIR -probe EXECUTABLE")
	}
	var t target
	f := flag.NewFlagSet(args[0], flag.ContinueOnError)
	f.StringVar(&t.root, "root", "", "private installation directory")
	f.StringVar(&t.probe, "probe", "", "absolute path to trusted health check")
	f.DurationVar(&t.timeout, "timeout", 30*time.Second, "deadline per probe")
	src := f.String("binary", "", "clean executable built for this checkout")
	from := f.String("from", "", "current full revision to roll back")
	to := f.String("to", "", "prior verified revision to restore")
	if err := f.Parse(args[1:]); err != nil {
		return err
	}
	if f.NArg() != 0 || !filepath.IsAbs(t.root) || !filepath.IsAbs(t.probe) || t.timeout <= 0 {
		return errors.New("expected absolute root and probe paths and positive timeout")
	}
	info, err := os.Lstat(t.root)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("create a private installation directory (mode 0700)")
	}
	if info, err = os.Stat(t.probe); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		return errors.New("probe must be executable")
	}
	t.dir, err = os.Open(t.root)
	if err != nil {
		return err
	}
	defer t.dir.Close()
	if err = syscall.Flock(int(t.dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return err
	}
	data, err := os.ReadFile(t.path("journal.json"))
	if err == nil {
		err = json.Unmarshal(data, &t.journal)
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}

	rev, receipt := os.Getenv("MW_REVISION"), os.Getenv("MW_OBSERVED_REVISION")
	switch args[0] {
	case "deploy", "live":
		if !sha.MatchString(rev) || !filepath.IsAbs(receipt) {
			return errors.New("expected MW_REVISION and MW_OBSERVED_REVISION")
		}
		if args[0] == "deploy" {
			// In managed runs only a committed Live verdict can qualify the
			// previous release. The enclosing command can fail after this probe.
			if last, managed := os.LookupEnv("MW_LEDGER_LIVE"); managed && last != "" && last == t.Active.Revision {
				t.Verified = true
			}
			err = t.deploy(*src, rev)
		} else {
			if t.Pending != nil || t.Active.Revision != rev {
				return errors.New("requested revision is not active or a switch needs recovery")
			}
			err = t.observe(t.Active, true)
			if _, managed := os.LookupEnv("MW_LEDGER_LIVE"); err == nil && !managed {
				t.Verified = true
				err = t.save()
			}
		}
		if err != nil {
			return err
		}
		return os.WriteFile(receipt, []byte(t.Active.Revision+"\n"), 0600)
	case "rollback":
		if t.Pending != nil || !sha.MatchString(*from) || !sha.MatchString(*to) || t.Active.Revision != *from || t.Previous.Revision != *to {
			return errors.New("rollback requires exact active -from and previous live-verified -to revisions without a pending switch")
		}
		if err = t.verify(t.Previous); err != nil {
			return err
		}
		t.RetryActivation = false
		return t.begin(t.Active, t.Previous)
	case "recover":
		if t.Pending == nil {
			return errors.New("no pending switch")
		}
		return t.finish()
	default:
		return errors.New("unknown release operation")
	}
}

func (t *target) path(name string) string { return filepath.Join(t.root, name) }

func (t *target) save() error {
	f, err := os.CreateTemp(t.root, ".journal-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = json.NewEncoder(f).Encode(t.journal); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), t.path("journal.json")); err != nil {
		return err
	}
	return t.dir.Sync()
}

func (t *target) current() (string, error) {
	link, err := os.Readlink(t.path("current"))
	if os.IsNotExist(err) {
		return "", nil
	}
	return link, err
}

func (t *target) deploy(src, rev string) error {
	head, err := exec.Command("git", "--no-replace-objects", "rev-parse", "--verify", "HEAD").Output()
	if err != nil || strings.TrimSpace(string(head)) != rev {
		return errors.New("checkout HEAD must match MW_REVISION")
	}
	if t.Pending != nil {
		if t.Highest != rev || t.Pending.To.Revision != rev {
			return errors.New("recover the pending switch first")
		}
		return t.finish()
	}
	if t.Active.Revision == rev && t.Highest == rev {
		if err = t.observe(t.Active, false); err != nil {
			return t.compensate(t.Active, err)
		}
		return nil
	}
	if t.Active.Revision != "" {
		if err = t.verify(t.Active); err != nil {
			return err
		}
	}
	if t.Highest != "" && ((rev == t.Highest && !t.RetryActivation) || exec.Command("git", "--no-replace-objects", "merge-base", "--is-ancestor", t.Highest, rev).Run() != nil) {
		return errors.New("refusing a stale or rolled-back revision")
	}
	next, err := t.stage(src, rev)
	if err != nil {
		return err
	}
	t.Highest = rev
	t.RetryActivation = false
	return t.begin(t.Active, next)
}

func (t *target) begin(from, to binary) error {
	if actual, err := t.current(); err != nil || actual != from.Revision {
		return errors.New("active link differs from the recorded deployment")
	}
	t.Pending = &change{from, to}
	if err := t.save(); err != nil {
		return err
	}
	return t.finish()
}

// Resume on either side of the atomic rename. Persist the compensating
// switch before restoring a previous version, so recovery cannot flip back.
func (t *target) finish() error {
	from, to := t.Pending.From, t.Pending.To
	actual, err := t.current()
	if err != nil || (actual != from.Revision && actual != to.Revision) {
		return errors.New("unexpected active link during recovery")
	}
	if to.Revision != "" {
		if err = t.verify(to); err != nil {
			return err
		}
	}
	if actual != to.Revision {
		if to.Revision == "" {
			err = os.Remove(t.path("current"))
		} else {
			link := t.path(".next")
			if err = os.Remove(link); err != nil && !os.IsNotExist(err) {
				return err
			}
			if err = os.Symlink(to.Revision, link); err == nil {
				err = os.Rename(link, t.path("current"))
			}
		}
		if err != nil {
			return err
		}
		if err = t.dir.Sync(); err != nil {
			return err
		}
	}
	forward := to.Revision == t.Highest
	if to.Revision == "" {
		// The supervisor may still be serving the rejected binary.
		ctx, cancel := context.WithTimeout(context.Background(), t.timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, t.probe)
		cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "MW_DEACTIVATE=1", "MW_ACTIVE_BINARY=" + t.path("current")}
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		if err = job.Run(cmd); err != nil {
			return fmt.Errorf("deactivation pending: %w", err)
		}
	} else {
		if err = t.observe(to, false); err != nil {
			if !forward {
				return fmt.Errorf("restored copy failed its probe, recovery pending: %w", err)
			}
			return t.compensate(to, err)
		}
	}
	if forward {
		if t.Verified {
			t.Previous = t.Active
		}
		t.Verified = false
	} else if to != t.Active {
		t.Previous = binary{}
		t.Verified = to.Revision != ""
	}
	t.Active, t.Pending = to, nil
	if err = t.save(); err != nil {
		return err
	}
	fmt.Printf("Active revision %q, highest attempted %s\n", to.Revision, t.Highest)
	return nil
}

func (t *target) observe(b binary, live bool) error {
	if actual, err := t.current(); err != nil || actual != b.Revision {
		return errors.New("unexpected active link")
	}
	if err := t.verify(b); err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "mw-probe-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	receipt := filepath.Join(dir, "observed")
	ctx, cancel := context.WithTimeout(context.Background(), t.timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, t.probe)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir, "MW_ACTIVE_BINARY=" + t.path("current"), "MW_OBSERVED_REVISION=" + receipt}
	if live {
		for _, key := range []string{"MW_PROOFS", "MW_EVIDENCE", "MW_ENVIRONMENT"} {
			if value, ok := os.LookupEnv(key); ok {
				cmd.Env = append(cmd.Env, key+"="+value)
			}
		}
	}
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err = job.Run(cmd); err != nil {
		var ex *exec.ExitError
		if live && ctx.Err() == nil && errors.As(err, &ex) && ex.ExitCode() == 1 {
			return fmt.Errorf("%w: %v", errLiveFailed, err)
		}
		return err
	}
	out, err := job.ReadRegular(receipt, 128)
	if err != nil {
		return err
	}
	observed := strings.TrimSpace(string(out))
	if observed != b.Revision {
		if live && sha.MatchString(observed) {
			return fmt.Errorf("%w: observed %s, expected %s", errLiveFailed, observed, b.Revision)
		}
		return errors.New("probe did not observe the expected binary revision")
	}
	if actual, err := t.current(); err != nil || actual != b.Revision {
		return errors.New("active link changed during probe")
	}
	if live && os.Getenv("MW_PROOFS") != "" {
		// Managed Live checks with a separate producer collect evidence after
		// the command. Only the subsequent ledger verdict can promote this revision.
		if _, managed := os.LookupEnv("MW_LEDGER_LIVE"); managed && os.Getenv("MW_EVIDENCE") == "" {
			return nil
		}
		work := ledger.Work{Candidate: b.Revision, Stage: "released"}
		var result ledger.Evidence
		data, err := job.ReadRegular(os.Getenv("MW_EVIDENCE"), 65536)
		if err != nil || json.Unmarshal([]byte(os.Getenv("MW_PROOFS")), &work.Proofs) != nil || json.Unmarshal(data, &result) != nil {
			return errors.New("missing or invalid live evidence")
		}
		return work.CheckEvidence(&result)
	}
	return nil
}

func (t *target) compensate(rejected binary, cause error) error {
	fallback := t.Previous
	if t.Verified && t.Active != rejected {
		fallback = t.Active
	}
	t.RetryActivation = true
	return errors.Join(fmt.Errorf("new release failed its probe: %w", cause), t.begin(rejected, fallback))
}
