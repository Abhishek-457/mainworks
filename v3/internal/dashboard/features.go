package dashboard

import (
	"bytes"
	"encoding/json"
	"errors"
	"html/template"
	"net/url"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
)

// Only publish display fields. Project commands and credentials stay private.
type productMap struct {
	Repository        string
	BrowserSuites     []struct{ Name, Description string }
	ProofNames        map[string]string
	PublicRouteValues []string `json:",omitempty"`
	FeatureMap        []struct {
		Name, URL string
		// Kind is omitted for user features. "operational" lists a service check apart from user journeys.
		Kind                   string `json:",omitempty"`
		Traps                  []string
		WorkIDs                []int64
		ArchiveKeys, CaseIDs   []string
		DemoURL, ScreenshotURL string
		Flows                  []productFlow
	}
	ProductArchitecture []struct {
		Name, Description string
		DependsOn         []string
		WorkIDs           []int64
	}
	// Optional V3 work links for generated components, keyed by component name.
	ArchitectureWorkIDs map[string][]int64 `json:",omitempty"`
	// Optional public links on Product → Project guide.
	ProductSpecURL, StyleGuideURL string

	// Optional Performance goals and benchmark labels, served separately.
	Performance *performanceConfig `json:",omitempty"`
}

// A user flow lists ordered actions, the observable result and the exact
// proof names one validator receipt must record before the flow passes.
type productFlow struct {
	Name, Expected string
	Steps, Proofs  []string
	CaseIDs        []string
	// Declared tests stay optional, but an explicit empty array is invalid,
	// matching the coverage planner.
	Tests *[]productFlowTest `json:"Tests,omitempty"`
}

// A declared test names an expected automated check in the repository. These
// are display fields for Product → Quality; they never record a result.
type productFlowTest struct{ Level, Path, Scenario string }

// Generic readiness checks show a deployment answers, not that a flow works.
var readinessProofs = map[string]bool{"dashboard-http": true, "e2e:served-head": true}

// Resource links are public to viewers. Exclude credentials, signed queries
// and ambiguous browser URLs before the configuration reaches the page.
func publicURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if strings.ContainsAny(raw, "\\?#") || strings.HasPrefix(raw, "//") {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return ""
	}
	if u.IsAbs() && (u.Hostname() == "" || u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return raw
}

// Routes are plain display text. Keep in-page anchors and navigation tabs,
// but never publish arbitrary query parameters from a project file.
func routeLabel(raw string, public []string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || strings.Contains(raw, "\\") || strings.HasPrefix(raw, "//") {
		return "Route withheld"
	}
	base, _, _ := strings.Cut(raw, "?")
	base, _, _ = strings.Cut(base, "#")
	if (base != "" && publicURL(base) == "") || strings.ContainsAny(u.Fragment, "=&?") {
		return "Route withheld"
	}
	if u.RawQuery != "" {
		redacted := "Route withheld"
		if base != "" {
			redacted = base + " · Query withheld"
		}
		q, err := url.ParseQuery(u.RawQuery)
		if err != nil {
			return redacted
		}
		for key := range q {
			if (key != "tab" && key != "view") || len(q[key]) != 1 || !slices.Contains(public, q.Get(key)) {
				return redacted
			}
		}
		u.RawQuery = q.Encode()
		if u.String() == "" {
			return "Route withheld"
		}
		return u.String()
	}
	return raw
}

// Archive keys name imported V2 records explicitly. Nothing is inferred.
var archiveKey = regexp.MustCompile(`^GY-[0-9]+$`)

// Flow tests join declared repository tests to a journey. Levels match the
// coverage planner; paths stay canonical repository-relative display text.
var flowTestLevels = map[string]bool{"unit": true, "integration": true, "e2e": true}

// checkCaseIDs rejects blank or padded IDs and duplicates. A case keeps every
// journey it is explicitly named in; joins never use titles.
func checkCaseIDs(where string, ids []string) error {
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || id != strings.TrimSpace(id) || strings.ContainsAny(id, "\"\\") || seen[id] {
			return errors.New("invalid case ID in " + where)
		}
		seen[id] = true
	}
	return nil
}

func checkFlowTests(flow string, tests *[]productFlowTest) error {
	if tests == nil {
		return nil
	}
	if len(*tests) == 0 {
		return errors.New("flow tests must be a nonempty array in flow " + flow)
	}
	for _, t := range *tests {
		if !flowTestLevels[t.Level] {
			return errors.New("flow test level must be unit, integration or e2e in flow " + flow)
		}
		// Same limits as the coverage planner's safeTestPath.
		if len(t.Path) > 512 || t.Path == "" || t.Path != strings.TrimSpace(t.Path) || strings.Contains(t.Path, "\\") || path.IsAbs(t.Path) || path.Clean(t.Path) != t.Path {
			return errors.New("invalid flow test path in flow " + flow)
		}
		for _, part := range strings.Split(t.Path, "/") {
			if part == "" || part == "." || part == ".." || strings.EqualFold(part, ".git") {
				return errors.New("invalid flow test path in flow " + flow)
			}
			for _, r := range part {
				if r < 0x20 || r == 0x7f {
					return errors.New("invalid flow test path in flow " + flow)
				}
			}
		}
		if strings.TrimSpace(t.Scenario) == "" || strings.ContainsRune(t.Scenario, 0) {
			return errors.New("missing flow test scenario in flow " + flow)
		}
	}
	return nil
}

func readProduct(path string) (productMap, error) {
	var config productMap
	if path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return productMap{}, err
		}
		if err = json.Unmarshal(data, &config); err != nil {
			return productMap{}, err
		}

		for i := range config.FeatureMap {
			f := &config.FeatureMap[i]
			f.URL = routeLabel(f.URL, config.PublicRouteValues)
			f.DemoURL = publicURL(f.DemoURL)
			f.ScreenshotURL = publicURL(f.ScreenshotURL)
			if strings.TrimSpace(f.Name) == "" {
				return productMap{}, errors.New("missing feature name")
			}
			if f.Kind != "" && f.Kind != "operational" {
				return productMap{}, errors.New(`feature kind must be "operational" or omitted`)
			}
			for _, key := range f.ArchiveKeys {
				if !archiveKey.MatchString(key) {
					return productMap{}, errors.New("invalid archive key")
				}
			}
			if err := checkCaseIDs("feature "+f.Name, f.CaseIDs); err != nil {
				return productMap{}, err
			}
			if err := checkFlows(f.Flows); err != nil {
				return productMap{}, err
			}
		}
		config.PublicRouteValues = nil
		config.ProductSpecURL = publicURL(config.ProductSpecURL)
		config.StyleGuideURL = publicURL(config.StyleGuideURL)
		if err := config.Performance.check(); err != nil {
			return productMap{}, err
		}
		names := map[string]bool{}
		for _, node := range config.ProductArchitecture {
			if strings.TrimSpace(node.Name) == "" || names[node.Name] {
				return productMap{}, errors.New("missing or duplicate product component")
			}
			names[node.Name] = true
		}
	}
	return config, nil
}

// Flow names, steps and proofs are display text. Proof names must match the
// validator receipt exactly, so surrounding spaces are rejected.
func checkFlows(flows []productFlow) error {
	seen := map[string]bool{}
	for _, flow := range flows {
		if strings.TrimSpace(flow.Name) == "" || seen[flow.Name] {
			return errors.New("missing or duplicate flow name")
		}
		seen[flow.Name] = true
		for _, step := range flow.Steps {
			if strings.TrimSpace(step) == "" {
				return errors.New("empty flow step")
			}
		}
		for _, proof := range flow.Proofs {
			if proof == "" || proof != strings.TrimSpace(proof) {
				return errors.New("invalid flow proof name")
			}
			if readinessProofs[proof] {
				return errors.New("flow proofs must name flow observations, not readiness checks")
			}
		}
		if err := checkCaseIDs("flow "+flow.Name, flow.CaseIDs); err != nil {
			return err
		}
		if err := checkFlowTests(flow.Name, flow.Tests); err != nil {
			return err
		}
	}
	return nil
}

var products = template.Must(template.New("features").Parse(`<details class="panel" open>
<summary>Project features · {{len .}}</summary>
<p>Routes and testing notes from the project configuration. Availability and test results are tracked separately.</p>
<div class="grid">{{range .}}<section><h3>{{.Name}}</h3><code>{{.URL}}</code>
{{range .Traps}}<p>{{.}}</p>{{end}}</section>{{end}}</div></details>`))

// ProjectFeatures keeps the standalone migration archive independent of the dashboard.
func ProjectFeatures(path string) (template.HTML, error) {
	if path == "" {
		return "", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var config struct {
		FeatureMap []struct {
			Name, URL string
			Traps     []string
		}
	}
	if err = json.Unmarshal(data, &config); err != nil {
		return "", err
	}
	for _, f := range config.FeatureMap {
		if strings.TrimSpace(f.Name) == "" {
			return "", errors.New("missing feature name")
		}
	}
	if len(config.FeatureMap) == 0 {
		return "", nil
	}
	var body bytes.Buffer
	if err = products.Execute(&body, config.FeatureMap); err != nil {
		return "", err
	}
	return template.HTML(body.String()), nil
}

func ProductData(path string) (template.HTML, error) {
	config, err := readProduct(path)
	if err != nil {
		return "", err
	}
	return config.html()
}

func (config productMap) html() (template.HTML, error) {
	// encoding/json escapes HTML delimiters, including closing script tags.
	config.Repository = ""
	config.ArchitectureWorkIDs = nil
	config.Performance = nil
	data, err := json.Marshal(config)
	if err != nil {
		return "", err
	}
	return template.HTML(`<nav id="product-tabs" aria-label="Product"><a href="/product">Features</a><a href="/product/architecture">Architecture</a><a href="/product/quality">Quality</a><a href="/releases">Releases</a><a href="/product/guide">Project guide</a></nav>
<script type="application/json" id="project-map">` + string(data) + `</script>
<script src="/product.js"></script>`), nil
}
