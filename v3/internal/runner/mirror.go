package runner

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
)

// Make the private publication target ourselves. Never mark an existing repo.
func NewMirror(source, dest string) error {
	if !filepath.IsAbs(source) || !filepath.IsAbs(dest) {
		return errors.New("use absolute source and destination paths")
	}
	if err := os.Mkdir(dest, 0700); err != nil {
		return err
	}
	if err := exec.Command("git", "clone", "--mirror", "--no-local", "--", source, dest).Run(); err != nil {
		return err
	}
	if err := exec.Command("git", "-C", dest, "config", "--remove-section", "remote.origin").Run(); err != nil {
		return err
	}
	path, err := filepath.EvalSymlinks(dest)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(path, "mw-rehearsal"), []byte(path), 0600)
}

func checkMirror(repo string) error {
	path, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return err
	}
	marker, err := os.ReadFile(filepath.Join(path, "mw-rehearsal"))
	if err != nil || string(marker) != path {
		return errors.New("use mw rehearsal-mirror SOURCE NEW_DIRECTORY to create a separate rehearsal repository")
	}
	return nil
}
