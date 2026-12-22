package docchecks

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"unicode"
)

var (
	headingRe = regexp.MustCompile(`^#{1,6}[ \t]+(.+?)[ \t]*$`)
	codeRe    = regexp.MustCompile("`[^`]*`")
	linkRe    = regexp.MustCompile(`\]\(([^()\s]+)\)`)
)

// slug converts a heading to its GitHub anchor: lowercase letters and
// digits in any script, hyphens and underscores stay, spaces become
// hyphens and every other character is dropped.
func slug(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' || r == '_':
			b.WriteRune(r)
		case r == ' ':
			b.WriteByte('-')
		}
	}
	return b.String()
}

type doc struct {
	anchors map[string]bool
	links   []string
}

// parse collects heading anchors, with GitHub's -1, -2 suffixes for repeated
// headings, and link targets outside fenced code and inline code.
func parse(body string) doc {
	d := doc{anchors: map[string]bool{}}
	seen := map[string]int{}
	fence := ""
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if fence != "" {
			if strings.HasPrefix(trimmed, fence) {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			fence = trimmed[:3]
			continue
		}
		if m := headingRe.FindStringSubmatch(line); m != nil {
			a := slug(m[1])
			if n := seen[a]; n > 0 {
				d.anchors[a+"-"+strconv.Itoa(n)] = true
			} else {
				d.anchors[a] = true
			}
			seen[a]++
		}
		for _, m := range linkRe.FindAllStringSubmatch(codeRe.ReplaceAllString(line, ""), -1) {
			d.links = append(d.links, m[1])
		}
	}
	return d
}

// TestDocsLinks checks every relative link in the planning guide and every
// link to it from README.md and docs/*.md: the file must exist and an anchor
// must name a heading in it. The README and the related guides must link it.
func TestDocsLinks(t *testing.T) {
	root := filepath.Join("..", "..")
	docs := filepath.Join(root, "docs")
	guide := filepath.Join(docs, "testing.md")
	cache := map[string]doc{}
	load := func(path string) (doc, bool) {
		if d, ok := cache[path]; ok {
			return d, true
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return doc{}, false
		}
		d := parse(string(data))
		cache[path] = d
		return d, true
	}
	// resolve returns the file a relative link names, or "" for other links.
	resolve := func(from, link string) string {
		target, _, _ := strings.Cut(link, "#")
		switch {
		case strings.Contains(target, ":") || strings.HasPrefix(target, "/"):
			return ""
		case target == "":
			return from
		}
		return filepath.Join(filepath.Dir(from), target)
	}
	check := func(from, link string) {
		path := resolve(from, link)
		if path == "" {
			return
		}
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s: unresolved link %q", from, link)
			return
		}
		_, frag, _ := strings.Cut(link, "#")
		if frag == "" || !strings.HasSuffix(path, ".md") {
			return
		}
		if d, ok := load(path); !ok || !d.anchors[frag] {
			t.Errorf("%s: %q has no heading for #%s", from, link, frag)
		}
	}
	d, ok := load(guide)
	if !ok {
		t.Fatal("docs/testing.md is missing")
	}
	if len(d.links) == 0 {
		t.Error("docs/testing.md has no links")
	}
	for _, link := range d.links {
		check(guide, link)
	}
	files, err := filepath.Glob(filepath.Join(docs, "*.md"))
	if err != nil {
		t.Fatal(err)
	}
	files = append(files, filepath.Join(root, "README.md"))
	linked := map[string]bool{}
	for _, file := range files {
		if file == guide {
			continue
		}
		d, ok := load(file)
		if !ok {
			t.Errorf("cannot read %s", file)
			continue
		}
		for _, link := range d.links {
			if resolve(file, link) == guide {
				linked[file] = true
				check(file, link)
			}
		}
	}
	for _, name := range []string{"README.md", "docs/factory.md", "docs/migration.md", "docs/operations.md", "docs/premerge.md", "docs/qa.md", "docs/quality.md"} {
		if !linked[filepath.Join(root, filepath.FromSlash(name))] {
			t.Errorf("%s does not link docs/testing.md", name)
		}
	}
}

// TestSlug pins the anchor rules the link check relies on.
func TestSlug(t *testing.T) {
	for heading, want := range map[string]string{
		"5. Require specific observations": "5-require-specific-observations",
		"MW_FEATURE_MAP and the V2 map":    "mw_feature_map-and-the-v2-map",
		"Example: a clipped campaign card": "example-a-clipped-campaign-card",
		"Reading Product → Quality":        "reading-product--quality",
	} {
		if got := slug(heading); got != want {
			t.Errorf("slug(%q) = %q, want %q", heading, got, want)
		}
	}
	d := parse("# Setup\n```sh\n# not a heading\n[x](skipped.md)\n```\n## Setup\nSee `[y](code.md)` and [z](z.md#setup-1).\n")
	if !d.anchors["setup"] || !d.anchors["setup-1"] || d.anchors["not-a-heading"] {
		t.Errorf("anchors %v", d.anchors)
	}
	if len(d.links) != 1 || d.links[0] != "z.md#setup-1" {
		t.Errorf("links %v", d.links)
	}
}
