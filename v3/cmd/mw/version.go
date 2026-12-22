package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"strings"
	"time"
)

// version is the single application version. mw version, its JSON form,
// /api/version and the dashboard header all read it from here.
const version = "3.1.26-dev"

func writeVersion(out io.Writer, args []string) error {
	return writeVersionInfo(out, args, currentVersion())
}

func writeVersionInfo(out io.Writer, args []string, info map[string]string) error {
	if len(args) == 1 && args[0] == "--json" {
		return json.NewEncoder(out).Encode(info)
	}
	_, err := fmt.Fprintln(out, "Mainworks", info["version"])
	return err
}

// currentVersion describes this process. The server calls it once at startup.
func currentVersion() map[string]string {
	exe, err := os.Executable()
	if err != nil {
		exe = ""
	}
	return versionInfo(installUpdate(os.Args[0], exe))
}

// versionInfo keeps the original fields and adds when this binary was last
// updated. It carries a UTC time and its source, never a path.
func versionInfo(at time.Time, source string) map[string]string {
	info := map[string]string{
		"version":        version,
		"revision":       buildRevision(debug.ReadBuildInfo()),
		"go":             runtime.Version(),
		"os":             runtime.GOOS,
		"arch":           runtime.GOARCH,
		"updated_source": "unknown",
	}
	if source != "unknown" && !at.IsZero() {
		info["updated_source"] = source
		info["updated"] = at.UTC().Format(time.RFC3339)
	}
	return info
}

// releaseName matches the revision file names mw-release links current to.
var releaseName = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)

// installUpdate reports when this binary last changed. mw-release activates a
// release by renaming a fresh relative symlink named current onto a revision
// file, so that link's own modification time is the activation time. Trust it
// only for that exact layout when it resolves to the running executable. Any
// other link or alias reports the executable's modification time, or unknown.
func installUpdate(argv0, exe string) (time.Time, string) {
	if exe == "" {
		return time.Time{}, "unknown"
	}
	self, err := os.Stat(exe)
	if err != nil {
		return time.Time{}, "unknown"
	}
	if strings.ContainsRune(argv0, os.PathSeparator) && filepath.Base(argv0) == "current" {
		link, err := os.Lstat(argv0)
		if err == nil && link.Mode()&os.ModeSymlink != 0 {
			target, linkErr := os.Readlink(argv0)
			resolved, statErr := os.Stat(argv0)
			if linkErr == nil && statErr == nil && releaseName.MatchString(target) && os.SameFile(resolved, self) {
				return link.ModTime(), "activated"
			}
		}
	}
	return self.ModTime(), "binary"
}

func buildRevision(info *debug.BuildInfo, ok bool) string {
	if ok && info != nil {
		for _, setting := range info.Settings {
			if setting.Key == "vcs.revision" && setting.Value != "" {
				return setting.Value
			}
		}
	}
	return "unknown"
}
