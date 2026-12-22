package main

import (
	"crypto/sha256"
	"debug/buildinfo"
	"errors"
	"fmt"
	"io"
	"os"
)

// Require the actual V3 executable and the VCS stamp emitted by go build.
func inspect(path, rev string) (binary, error) {
	if !sha.MatchString(rev) {
		return binary{}, errors.New("invalid release revision")
	}
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0100 == 0 {
		return binary{}, errors.New("missing executable release file")
	}
	info, err := buildinfo.ReadFile(path)
	if err != nil {
		return binary{}, err
	}
	metadata := map[string]string{}
	for _, s := range info.Settings {
		metadata[s.Key] = s.Value
	}
	if info.Path != "mainworks.local/v3/cmd/mw" || metadata["vcs.revision"] != rev || metadata["vcs.modified"] != "false" {
		return binary{}, errors.New("expected a clean mw binary built at MW_REVISION with -buildvcs=true")
	}
	f, err := os.Open(path)
	if err != nil {
		return binary{}, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return binary{}, err
	}
	return binary{rev, fmt.Sprintf("%x", h.Sum(nil))}, nil
}

func (t *target) verify(want binary) error {
	got, err := inspect(t.path(want.Revision), want.Revision)
	if err != nil {
		return err
	}
	if got != want {
		return errors.New("installed binary digest changed")
	}
	return nil
}

func (t *target) stage(path, rev string) (binary, error) {
	src, err := os.Open(path)
	if err != nil {
		return binary{}, err
	}
	defer src.Close()
	f, err := os.CreateTemp(t.root, ".binary-")
	if err != nil {
		return binary{}, err
	}
	defer os.Remove(f.Name())
	if _, err = io.Copy(f, src); err == nil {
		err = f.Chmod(0500)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return binary{}, err
	}
	b, err := inspect(f.Name(), rev)
	if err != nil {
		return binary{}, err
	}
	if err = os.Link(f.Name(), t.path(rev)); os.IsExist(err) {
		err = t.verify(b)
	}
	return b, err
}
