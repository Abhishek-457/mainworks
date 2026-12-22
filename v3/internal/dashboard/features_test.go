package dashboard

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProductRoutes(t *testing.T) {
	file := filepath.Join(t.TempDir(), "mainworks.json")
	if err := os.WriteFile(file, []byte(`{"delivery":{"command":"private"},"featureMap":[{"name":"Inbox","url":"/mail","traps":["<script>"]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	body, err := ProjectFeatures(file)
	if err != nil || strings.Contains(string(body), "<script>") || strings.Contains(string(body), "private") || !strings.Contains(string(body), "/mail") {
		t.Fatal(err, body)
	}
}

func TestProductData(t *testing.T) {
	file := filepath.Join(t.TempDir(), "project.json")
	if err := os.WriteFile(file, []byte(`{"featureMap":[{"name":"</script><script>","workIDs":[17],"command":"private"}],"productArchitecture":[{"name":"Site","dependsOn":["API"]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	body, err := ProductData(file)
	if err != nil || strings.Contains(string(body), "</script><script>") || strings.Contains(string(body), "private") || !strings.Contains(string(body), `"DependsOn":["API"]`) {
		t.Fatal(err, body)
	}
}

func TestEmptyProductMap(t *testing.T) {
	file := filepath.Join(t.TempDir(), "empty.json")
	if err := os.WriteFile(file, []byte(`{"featureMap":[],"productArchitecture":[]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ProductData(file); err != nil {
		t.Fatal(err)
	}
}

func TestProductResourceFields(t *testing.T) {
	file := filepath.Join(t.TempDir(), "map.json")
	for _, raw := range []string{"https://alice:private@example.org/a", "//x:private@site", "/demo?key=private", "javascript:private"} {
		if err := os.WriteFile(file, []byte(`{"featureMap":[{"name":"Home","demoURL":"`+raw+`","screenshotURL":"`+raw+`"}]}`), 0600); err != nil {
			t.Fatal(err)
		}
		body, err := ProductData(file)
		if err != nil || strings.Contains(string(body), "private") {
			t.Fatal(err, "resource leaked")
		}
	}
	if err := os.WriteFile(file, []byte(`{"featureMap":[{"name":"Home"}],"productArchitecture":[{}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if body, err := ProjectFeatures(file); err != nil || !strings.Contains(string(body), "Home") {
		t.Fatal(err, body)
	}
}

func TestIncompleteRoute(t *testing.T) {
	if got := routeLabel("/search?tab=all", nil); got != "/search · Query withheld" {
		t.Fatal(got)
	}
}

func TestProductArchiveKeys(t *testing.T) {
	file := filepath.Join(t.TempDir(), "map.json")
	if err := os.WriteFile(file, []byte(`{"featureMap":[{"name":"Inbox","archiveKeys":["GY-8","GY-12"]},{"name":"Plain"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	body, err := ProductData(file)
	if err != nil || !strings.Contains(string(body), `"ArchiveKeys":["GY-8","GY-12"]`) {
		t.Fatal(err, body)
	}
	for _, key := range []string{"8", "gy-8", "GY-8 ", "GY-", "</script>"} {
		if err := os.WriteFile(file, []byte(`{"featureMap":[{"name":"Inbox","archiveKeys":["`+key+`"]}]}`), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := ProductData(file); err == nil {
			t.Fatal("accepted archive key", key)
		}
	}
}

func TestProductFlows(t *testing.T) {
	file := filepath.Join(t.TempDir(), "flows.json")
	write := func(features string) {
		if err := os.WriteFile(file, []byte(`{"featureMap":[`+features+`]}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"name":"Billing","workIDs":[7],"flows":[{"name":"Pay </script><script>","steps":["Open billing","Pay"],"expected":"Receipt shown","proofs":["receipt","receipt-email"],"command":"private"}]},{"name":"Plain"}`)
	body, err := ProductData(file)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"Steps":["Open billing","Pay"]`, `"Proofs":["receipt","receipt-email"]`, `"Expected":"Receipt shown"`, `"Flows":null`} {
		if !strings.Contains(string(body), want) {
			t.Fatal("missing", want, body)
		}
	}
	if strings.Contains(string(body), "</script><script>") || strings.Contains(string(body), "private") {
		t.Fatal("flow leaked", body)
	}
	for _, flows := range []string{
		`{"name":""}`,
		`{"name":"Pay"},{"name":"Pay"}`,
		`{"name":"Pay","steps":[" "]}`,
		`{"name":"Pay","proofs":[""]}`,
		`{"name":"Pay","proofs":["receipt "]}`,
		`{"name":"Pay","proofs":["dashboard-http"]}`,
		`{"name":"Pay","proofs":["e2e:served-head"]}`,
	} {
		write(`{"name":"Billing","flows":[` + flows + `]}`)
		if _, err := ProductData(file); err == nil {
			t.Fatal("accepted flow", flows)
		}
	}
	write(`{"name":"Billing","flows":[{"name":"Pay"}]}`)
	if _, err := ProductData(file); err != nil {
		t.Fatal("rejected a flow without proofs", err)
	}
}

func TestProductCaseIDsAndFlowTests(t *testing.T) {
	file := filepath.Join(t.TempDir(), "map.json")
	write := func(features string) error {
		if err := os.WriteFile(file, []byte(`{"featureMap":[`+features+`]}`), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := ProductData(file)
		return err
	}
	if err := write(`{"name":"Inbox","caseIDs":["download-mail","read"],"flows":[{"name":"Send","caseIDs":["download-mail"],"command":"rm -rf /","tests":[{"level":"e2e","path":"e2e/mail.spec.ts","scenario":"A receipt downloads"},{"level":"unit","path":"internal/mail/receipt_test.go","scenario":"Renders a receipt"}]}]}`); err != nil {
		t.Fatal(err)
	}
	if body, err := ProductData(file); err != nil ||
		!strings.Contains(string(body), `"CaseIDs":["download-mail","read"]`) ||
		!strings.Contains(string(body), `"Tests":[{"Level":"e2e","Path":"e2e/mail.spec.ts","Scenario":"A receipt downloads"}`) ||
		strings.Contains(string(body), "Command") {
		t.Fatal(err, body)
	}
	for _, bad := range []string{
		`{"name":"Inbox","caseIDs":["download-mail","download-mail"]}`,
		`{"name":"Inbox","caseIDs":[" padded"]}`,
		`{"name":"Inbox","caseIDs":["quote\"case"]}`,
		`{"name":"Inbox","caseIDs":["back\\slash"]}`,
		`{"name":"Inbox","flows":[{"name":"Send","caseIDs":[""]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","caseIDs":["a","a"]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"e2e/a\u0000b.spec.ts","scenario":"s"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"acceptance","path":"e2e/x.spec.ts","scenario":"s"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"/abs/x.spec.ts","scenario":"s"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"../x.spec.ts","scenario":"s"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"a\\b.spec.ts","scenario":"s"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"e2e/x.spec.ts","scenario":" "}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"e2e/x.spec.ts","scenario":"a\u0000b"}]}]}`,
		`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":".git/x.spec.ts","scenario":"s"}]}]}`,
	} {
		if err := write(bad); err == nil {
			t.Fatal("accepted invalid caseIDs/tests", bad)
		}
	}
	// A 513-character path exceeds the planner's cap.
	if err := write(`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"e2e/` + strings.Repeat("x", 513) + `","scenario":"s"}]}]}`); err == nil {
		t.Fatal("accepted a 513-character flow test path")
	}
	// Duplicate IDs across a feature and its flows are a journey overlap, not an error.
	if err := write(`{"name":"Inbox","caseIDs":["shared"],"flows":[{"name":"A","caseIDs":["shared"]}]}`); err != nil {
		t.Fatal(err)
	}
	// A 512-character path is the planner's cap and stays valid.
	long := strings.Repeat("x", 512-len("e2e/x.spec.ts"))
	if err := write(`{"name":"Inbox","flows":[{"name":"Send","tests":[{"level":"e2e","path":"e2e/` + long + `.spec.ts","scenario":"s"}]}]}`); err != nil {
		t.Fatal(err)
	}
}

// Operational checks only group the display. Maps without kind publish exactly as before.
func TestProductKinds(t *testing.T) {
	file := filepath.Join(t.TempDir(), "kinds.json")
	write := func(features string) {
		if err := os.WriteFile(file, []byte(`{"featureMap":[`+features+`]}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"name":"Billing","workIDs":[7],"flows":[{"name":"Pay","proofs":["receipt"]}]},{"name":"Health","kind":"operational","url":"/healthz","workIDs":[9],"archiveKeys":["GY-3"],"demoURL":"/status"},{"name":"Plain"}`)
	body, err := ProductData(file)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"Name":"Health","URL":"/healthz","Kind":"operational","Traps":null,"WorkIDs":[9],"ArchiveKeys":["GY-3"],"CaseIDs":null,"DemoURL":"/status"`,
		`"Name":"Billing","URL":"","Traps":null,"WorkIDs":[7]`,
		`"Name":"Plain","URL":"","Traps":null`,
	} {
		if !strings.Contains(string(body), want) {
			t.Fatal("missing", want, body)
		}
	}
	if strings.Count(string(body), `"Kind"`) != 1 {
		t.Fatal("kind added to user features", body)
	}
	write(`{"name":"Inbox","url":"/mail","workIDs":[3],"flows":[{"name":"Read"}]},{"name":"API"}`)
	if body, err := ProductData(file); err != nil || strings.Contains(string(body), `"Kind"`) {
		t.Fatal("existing map changed", err, body)
	}
	write(`{"name":"Health","kind":"operational","url":"/healthz"}`)
	if body, err := ProjectFeatures(file); err != nil || !strings.Contains(string(body), "/healthz") {
		t.Fatal("archive view rejected an operational check", err, body)
	}
	for _, kind := range []string{"Operational", "user", " operational", "operational ", "</script>"} {
		write(`{"name":"Health","kind":"` + kind + `"}`)
		if _, err := ProductData(file); err == nil {
			t.Fatal("accepted kind", kind)
		}
	}
}
