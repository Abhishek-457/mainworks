// Package job runs a bounded process group for one trusted Linux command.
package job

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// Run takes an exec.CommandContext command. End background work even on a
// normal exit, before the caller captures edits or deletes the checkout.
func Run(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Cancel = func() error {
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	// A child can inherit stdout and keep Wait blocked after the parent exits.
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return err
	}
	err := cmd.Wait()
	if cleanup := cmd.Cancel(); cleanup != nil && !errors.Is(cleanup, os.ErrProcessDone) {
		return errors.Join(err, cleanup)
	}
	return err
}
