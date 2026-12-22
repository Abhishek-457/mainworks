package dashboard

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"mainworks.local/v3/internal/ledger"
)

// Screenshots is a dedicated directory of operator-published validation
// screenshots named EVENT-WORK-REVISION.png. A file is linked and served only
// while it names a recorded Validator pass of exactly that revision.
type Screenshots string

var pngSignature = []byte("\x89PNG\r\n\x1a\n")

var errNotPublished = errors.New("not a published PNG")

func screenshotName(e ledger.Event) string {
	if e.Actor != "Validator" || e.Action != "passed" || e.Revision == "" || !verifiedLive(e) ||
		strings.Trim(e.Revision, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") != "" {
		return ""
	}
	return fmt.Sprintf("%d-%d-%s.png", e.ID, e.WorkID, e.Revision)
}

// open returns a regular file stored directly in the directory. Symlinks and
// files without the PNG signature are rejected. The opened file must be the
// entry checked by Lstat, so a swapped entry cannot escape the directory.
func (dir Screenshots) open(name string) (*os.File, os.FileInfo, error) {
	path := filepath.Join(string(dir), name)
	entry, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if !entry.Mode().IsRegular() {
		return nil, nil, errNotPublished
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err == nil && (!info.Mode().IsRegular() || !os.SameFile(entry, info)) {
		err = errNotPublished
	}
	if err == nil {
		head := make([]byte, len(pngSignature))
		if _, err = io.ReadFull(f, head); err == nil && !bytes.Equal(head, pngSignature) {
			err = errNotPublished
		}
	}
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

// Attach links published files. An activity file link takes precedence.
func (dir Screenshots) Attach(events []ledger.Event) {
	if dir == "" {
		return
	}
	for i := range events {
		e := &events[i]
		name := screenshotName(*e)
		if e.Screenshot != "" || name == "" {
			continue
		}
		if f, _, err := dir.open(name); err == nil {
			f.Close()
			e.Screenshot = "/screenshots/" + name
		}
	}
}

// Shared adds a stamp of the published files so a change refreshes the state ETag.
func (dir Screenshots) Shared(public []string) []string {
	if dir == "" {
		return public
	}
	entries, err := os.ReadDir(string(dir))
	if err != nil {
		return public
	}
	h := sha256.New()
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		fmt.Fprintln(h, entry.Name(), info.Mode(), info.Size(), info.ModTime().UnixNano())
	}
	return append(public[:len(public):len(public)], fmt.Sprintf("screenshots-%x", h.Sum(nil)))
}

// Handler serves one matching file. It never lists the directory.
func (dir Screenshots) Handler(events func(context.Context) ([]ledger.Event, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		prefix, _, _ := strings.Cut(name, "-")
		id, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		list, err := events(r.Context())
		if err != nil {
			http.Error(w, "ledger unavailable", http.StatusServiceUnavailable)
			return
		}
		for _, e := range list {
			if e.ID != id || screenshotName(e) != name {
				continue
			}
			f, info, err := dir.open(name)
			if err != nil {
				break
			}
			defer f.Close()
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "private, no-cache")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			http.ServeContent(w, r, name, info.ModTime(), f)
			return
		}
		http.NotFound(w, r)
	}
}
