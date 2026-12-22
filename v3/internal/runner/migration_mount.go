package runner

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// MigrationSandbox provides the same offline inputs to each legacy check.
type MigrationSandbox struct {
	ScratchRoot  string `json:",omitempty"`
	Dependencies string
	SHA256       string
	TempMiB      int
}

func (s *MigrationSandbox) validate() error {
	if s == nil {
		return nil
	}
	if s.ScratchRoot != "" && !filepath.IsAbs(s.ScratchRoot) {
		return errors.New("MigrationSandbox.ScratchRoot must be absolute")
	}
	if s.TempMiB < 0 || s.TempMiB > 8192 {
		return errors.New("MigrationSandbox.TempMiB must be between 0 and 8192")
	}
	if s.Dependencies == "" && s.SHA256 == "" {
		return nil
	}
	hash, err := hex.DecodeString(s.SHA256)
	if !filepath.IsAbs(s.Dependencies) || err != nil || len(hash) != sha256.Size || s.SHA256 != hex.EncodeToString(hash) {
		return errors.New("MigrationSandbox requires an absolute Dependencies file and its lowercase SHA256")
	}
	return nil
}

// Snapshot once in the private job directory. Replacing the operator's file
// after verification cannot change what a later check sees.
func (s *MigrationSandbox) mount(home string) ([]string, error) {
	size := 512
	if s != nil && s.TempMiB != 0 {
		size = s.TempMiB
	}
	args := []string{"--size", fmt.Sprint(int64(size) << 20), "--tmpfs", "/tmp", "--dir", "/tmp/home"}
	if s == nil || s.Dependencies == "" {
		return args, nil
	}
	// Embedded PostgreSQL needs an identity. Never expose host accounts.
	passwd := filepath.Join(home, "passwd")
	entry := fmt.Sprintf("runner:x:%d:%d::/tmp/home:/bin/sh\n", os.Getuid(), os.Getgid())
	if err := os.WriteFile(passwd, []byte(entry), 0600); err != nil {
		return nil, err
	}
	args = append(args, "--ro-bind", passwd, "/etc/passwd", "--symlink", "/tmp", "/var/tmp")
	src, err := os.Open(s.Dependencies)
	if err != nil {
		return nil, err
	}
	defer src.Close()
	dst, err := os.CreateTemp(home, "deps-")
	if err != nil {
		return nil, err
	}
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(dst, hash), src)
	closeErr := dst.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if hex.EncodeToString(hash.Sum(nil)) != s.SHA256 {
		return nil, errors.New("migration dependency SHA256 mismatch")
	}
	return append(args, "--ro-bind", dst.Name(), "/dependencies"), nil
}
