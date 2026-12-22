package migrate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// Cutover compares the adopted work with the verified inventory in one
// read-only statement. A successful dry run never confers execution authority.
func Cutover(ctx context.Context, db *pgx.Conn, digest, repo string, proposal []byte) (any, error) {
	report, err := verifiedReport(ctx, db, digest, repo)
	if err != nil {
		return nil, err
	}
	plan := draft(*report)
	if proposal == nil {
		return plan, nil
	}
	return plan.audit(proposal)
}

func verifiedReport(ctx context.Context, db *pgx.Conn, digest, repo string) (*continuityReport, error) {
	var raw []byte
	var checksum string
	var matched, total int
	err := db.QueryRow(ctx, `WITH copies AS (
 SELECT body,principal,expires FROM mw3_work WHERE project='archive:'||$1
 ) SELECT s.inventory::text,a.checksum,(SELECT count(*) FROM copies),
 (SELECT count(DISTINCT w.id) FROM mw_archive.work w
   JOIN copies c ON c.body->'legacy'->>'id'=w.id
   WHERE w.digest=$1 AND ((SELECT inventory->>'projection' FROM mw_archive.snapshots WHERE digest=$1) IS NULL OR c.body->>'goal' IS NOT DISTINCT FROM to_jsonb(w)->>'goal')
   AND (c.body->'legacy'=to_jsonb(w) OR
     (to_jsonb(w)->>'goal' IS NULL AND c.body->'legacy'=to_jsonb(w)-'goal'))
   AND c.principal IS NULL AND c.expires IS NULL
   AND c.body->>'stage'=CASE WHEN w.stage='done' THEN 'archived' ELSE 'held' END)
 FROM mw_archive.snapshots s JOIN mw_archive.adoptions a USING(digest) WHERE s.digest=$1`, digest).Scan(&raw, &checksum, &total, &matched)
	if err != nil {
		return nil, err
	}
	if total == 0 || matched != total || inventoryHash(raw) != checksum {
		return nil, errors.New("adopted work differs from the verified archive")
	}
	path, err := filepath.Abs(repo)
	if err != nil {
		return nil, err
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	report, err := reconcile(ctx, raw, digest, path)
	if err != nil {
		return nil, err
	}
	if report.Totals["work_items"] != matched {
		return nil, errors.New("incomplete adoption")
	}
	// Identical Git histories can back different installations. Keep the
	// local path private while binding the reviewed plan to its target.
	report.target = inventoryHash([]byte(path))
	// Some V2 cases first appear in the submission itself. Keep these
	// separate from registered V2 pins. Only the trusted producer can attest them.
	for i, item := range report.Unfinished {
		if item.Head == "" || item.source.ScenarioPins == nil || item.source.InvalidScenarioPins {
			continue
		}
		for _, criterion := range item.source.Criteria {
			for _, name := range criterion.Proofs {
				if !strings.HasPrefix(name, "e2e:") || slices.ContainsFunc(item.source.ScenarioPins, func(pin scenarioPin) bool { return pin.Proof == name }) {
					continue
				}
				proof := gitops.CaseProof(ctx, path, item.Head, name)
				if proof == "" {
					continue
				}
				if report.Unfinished[i].cases == nil {
					report.Unfinished[i].cases = map[string]string{}
				}
				report.Unfinished[i].cases[name] = proof
			}
		}
	}
	return &report, nil
}

// Rehearse copies one verified brief into a separate project. The original
// stays held. Only the operator's configured commands can satisfy checks.
func RehearseItem(ctx context.Context, db *pgx.Conn, s *ledger.Store, digest, key string, proposal []byte, checks map[string]string) ([]int64, error) {
	report, err := verifiedReport(ctx, db, digest, s.BoundRepo())
	if err != nil {
		return nil, err
	}
	return enqueue(ctx, s, *report, key, proposal, checks)
}
func enqueue(ctx context.Context, s *ledger.Store, report continuityReport, key string, proposal []byte, checks map[string]string) ([]int64, error) {
	goal := "Rehearsal " + key + " " + report.Digest
	commands, err := json.Marshal(checks)
	if err != nil {
		return nil, err
	}
	intake := inventoryHash(append(append(commands, 0), proposal...))
	if ids, err := s.RehearsalReplay(ctx, goal, intake); err != nil || len(ids) > 0 {
		return ids, err
	}
	b, head, err := intakeBrief(report, key, proposal, checks, false)
	if err != nil {
		return nil, err
	}
	return s.Rehearse(ctx, goal, b, head, report.Main, intake)
}

// ResumeItem repeats the source audit against the production mirror. A retry
// reads the recorded ID even if a later publication has since advanced main.
func ResumeItem(ctx context.Context, db *pgx.Conn, s *ledger.Store, digest, key string, proposal []byte, checks map[string]string) ([]int64, error) {
	report, err := verifiedReport(ctx, db, digest, s.BoundRepo())
	if err != nil {
		return nil, err
	}
	keys := []string{key}
	result, auditErr := draft(*report).audit(proposal)
	if key == "--all" {
		// Read the selection even for a replay after main advanced. Existing IDs
		// require an identical saved plan. New rows always require the full audit.
		var plan cutoverPlan
		if err := json.Unmarshal(proposal, &plan); err != nil {
			return nil, err
		}
		keys = nil
		for _, item := range plan.Items {
			if item.Action == "resume" {
				keys = append(keys, item.Key)
			}
		}
		if len(keys) == 0 {
			return nil, errors.New("no items selected for resume")
		}
		slices.Sort(keys)
	}
	return s.ResumeLegacy(ctx, digest, keys, proposal, func(key string) (ledger.Brief, string, error) {
		if auditErr != nil {
			return ledger.Brief{}, "", auditErr
		}
		return approvedBrief(*report, key, result.(cutoverResult), checks, true)
	})
}

func intakeBrief(report continuityReport, key string, proposal []byte, checks map[string]string, resume bool) (ledger.Brief, string, error) {
	result, err := draft(report).audit(proposal)
	if err != nil {
		return ledger.Brief{}, "", err
	}
	return approvedBrief(report, key, result.(cutoverResult), checks, resume)
}
func approvedBrief(report continuityReport, key string, audit cutoverResult, checks map[string]string, resume bool) (ledger.Brief, string, error) {
	eligible, proofs := audit.Rehearsable, audit.RehearsalProofs
	if resume {
		eligible, proofs = audit.Resumable, audit.ResumeProofs
	}
	if !slices.Contains(eligible, key) {
		return ledger.Brief{}, "", errors.New("item is not approved in the plan for this operation")
	}
	for _, item := range report.Unfinished {
		if item.Key != key {
			continue
		}
		w := item.source
		for _, check := range w.Policy.Checks {
			if strings.TrimSpace(checks[check]) == "" {
				return ledger.Brief{}, "", errors.New("missing configured source check: " + check)
			}
		}
		var criteria []string
		for _, c := range w.Criteria {
			criteria = append(criteria, c.ID+" · "+c.Text)
		}
		return ledger.Brief{Title: w.Title, Criteria: strings.Join(criteria, "\n"), Proofs: proofs[key]}, item.Head, nil
	}
	return ledger.Brief{}, "", errors.New("unknown source item")
}

type cutoverPlan struct {
	Target          string         `json:"target"`
	Digest          string         `json:"digest"`
	Main            string         `json:"main"`
	AvailableProofs []string       `json:"available_proofs"`
	AvailableChecks []string       `json:"available_checks"`
	Items           []proposalItem `json:"items"`
}

type scenarioPin struct {
	Proof       string `json:"proof"`
	Revision    int    `json:"revision"`
	Hash        string `json:"hash"`
	Environment string `json:"environment"`
}

type scenarioMapping struct {
	V2      scenarioPin `json:"v2"`
	V3Proof string      `json:"v3_proof"`
}

func (m *scenarioMapping) UnmarshalJSON(raw []byte) error {
	var fields struct {
		V2 *struct {
			Proof       *string `json:"proof"`
			Revision    *int    `json:"revision"`
			Hash        *string `json:"hash"`
			Environment *string `json:"environment"`
		} `json:"v2"`
		V3Proof *string `json:"v3_proof"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&fields); err != nil {
		return err
	}
	if fields.V2 == nil || fields.V3Proof == nil {
		return errors.New("scenario mapping requires a v2 object and a v3_proof string")
	}
	pin := fields.V2
	if pin.Proof == nil || pin.Revision == nil || pin.Hash == nil || pin.Environment == nil {
		return errors.New("scenario mapping v2 requires proof, revision, hash and environment")
	}
	*m = scenarioMapping{
		V2:      scenarioPin{Proof: *pin.Proof, Revision: *pin.Revision, Hash: *pin.Hash, Environment: *pin.Environment},
		V3Proof: *fields.V3Proof,
	}
	return nil
}

type scenarioMappingGap struct {
	V2                     scenarioPin `json:"v2"`
	Reason                 string      `json:"reason"`
	SubmittedDestinations  []string    `json:"submitted_destinations,omitempty"`
	InvalidDestinationName bool        `json:"invalid_destination_name,omitempty"`
}

type proposalItem struct {
	SubmittedCases   map[string]string `json:"submitted_cases,omitempty"`
	Key              string            `json:"key"`
	Action           string            `json:"action"`
	Workspace        string            `json:"workspace"`
	Head             string            `json:"head,omitempty"`
	Proofs           []string          `json:"required_proofs"`
	Checks           []string          `json:"required_checks"`
	Blockers         []string          `json:"blockers"`
	ScenarioPins     []scenarioPin     `json:"scenario_pins,omitempty"`
	ScenarioMappings []scenarioMapping `json:"scenario_mappings,omitempty"`
}

func draft(r continuityReport) cutoverPlan {
	p := cutoverPlan{Target: r.target, Digest: r.Digest, Main: r.Main, AvailableProofs: []string{}, AvailableChecks: []string{}, Items: []proposalItem{}}
	suspect := map[string]bool{}
	for _, c := range r.DoneExceptions {
		suspect[c.Key], suspect[c.source.ID] = true, true
	}
	for _, c := range r.Unfinished {
		w := c.source
		item := proposalItem{SubmittedCases: c.cases, Key: c.Key, Action: "hold", Head: c.Head, Proofs: []string{}, Checks: w.Policy.Checks, Blockers: slices.Clone(c.Blockers)}
		add := func(condition bool, code string) {
			if condition {
				item.Blockers = append(item.Blockers, code)
			}
		}
		add(r.Shallow, "shallow_mirror")
		add(!w.Ready || w.Stage == "backlog", "not_released")
		add(slices.ContainsFunc(w.Dependencies, func(id string) bool { return suspect[id] }), "dependency_needs_review")
		add(len(w.Policy.Checks) == 0, "missing_check_policy")
		add(w.Policy.DeploySmoke, "deploy_smoke_policy")
		add(w.Policy.ReviewProvider != "", "review_provider_policy")
		bootstrap := false
		for _, criterion := range w.Criteria {
			bootstrap = bootstrap || criterion.Bootstrap != nil
			for _, proof := range criterion.Proofs {
				if !slices.Contains(item.Proofs, proof) {
					item.Proofs = append(item.Proofs, proof)
				}
			}
		}
		add(bootstrap, "bootstrap_contract")
		item.ScenarioPins = w.ScenarioPins
		add(w.InvalidScenarioPins, "invalid_scenario_pins")
		add(slices.ContainsFunc(w.ScenarioPins, func(pin scenarioPin) bool {
			return !slices.Contains(item.Proofs, pin.Proof)
		}), "scenario_pin_without_requirement")
		p.Items = append(p.Items, item)
	}
	return p
}

type cutoverResult struct {
	Resumable                  []string                        `json:"resumable,omitempty"`
	ResumeProofs               map[string][]string             `json:"resume_proofs,omitempty"`
	Target                     string                          `json:"target"`
	DryRun                     bool                            `json:"dry_run"`
	Digest                     string                          `json:"digest"`
	Main                       string                          `json:"main"`
	Held                       int                             `json:"held"`
	Rehearsable                []string                        `json:"rehearsable"`
	Rejected                   map[string][]string             `json:"rejected"`
	MissingProofs              map[string][]string             `json:"missing_proofs,omitempty"`
	InvalidProofNames          map[string][]string             `json:"invalid_proof_names,omitempty"`
	MissingChecks              map[string][]string             `json:"missing_checks,omitempty"`
	UndeclaredProofs           map[string][]string             `json:"undeclared_proofs,omitempty"`
	RehearsalProofs            map[string][]string             `json:"rehearsal_proofs,omitempty"`
	ScenarioMappingGaps        map[string][]scenarioMappingGap `json:"scenario_mapping_gaps,omitempty"`
	UnpinnedScenarioProofs     map[string][]string             `json:"unpinned_scenario_proofs,omitempty"`
	UnexpectedScenarioMappings map[string][]scenarioMapping    `json:"unexpected_scenario_mappings,omitempty"`
}

func (p cutoverPlan) audit(raw []byte) (any, error) {
	// The JSON decoder replaces malformed UTF-8, which can change exact proof names.
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid UTF-8 in cutover plan JSON")
	}
	var submitted cutoverPlan
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&submitted) != nil || dec.Decode(new(any)) != io.EOF {
		return nil, errors.New("invalid cutover plan JSON")
	}
	if !pairedProposalSurrogates(raw) {
		return nil, errors.New("unpaired UTF-16 surrogate in cutover plan JSON")
	}
	if !uniqueProposalFields(json.NewDecoder(bytes.NewReader(raw))) {
		return nil, errors.New("duplicate field in cutover plan JSON")
	}
	if p.Target != submitted.Target {
		return nil, errors.New("different or missing target mirror, regenerate the cutover plan for this destination")
	}
	if p.Digest != submitted.Digest || p.Main != submitted.Main {
		return nil, errors.New("archive or main changed, regenerate the cutover plan")
	}
	if len(submitted.Items) != len(p.Items) {
		return nil, errors.New("account for every unfinished item exactly once")
	}
	byKey := map[string]proposalItem{}
	for _, item := range submitted.Items {
		byKey[item.Key] = item
	}
	result := cutoverResult{Target: p.Target, DryRun: true, Digest: p.Digest, Main: p.Main, Rehearsable: []string{}, Rejected: map[string][]string{}}
	for _, w := range p.Items {
		chosen, ok := byKey[w.Key]
		if !ok || !maps.Equal(chosen.SubmittedCases, w.SubmittedCases) || chosen.Head != w.Head || !slices.Equal(w.Blockers, chosen.Blockers) || !slices.Equal(w.Proofs, chosen.Proofs) || !slices.Equal(w.Checks, chosen.Checks) || !slices.Equal(w.ScenarioPins, chosen.ScenarioPins) {
			return nil, errors.New("unfinished items or source requirements changed, regenerate the cutover plan")
		}
		switch chosen.Action {
		case "hold":
			result.Held++
			continue
		case "rehearse", "resume":
		default:
			return nil, errors.New("each action must be hold, rehearse or resume")
		}
		reasons := slices.Clone(w.Blockers)
		if w.Head == "" && chosen.Workspace != "clean" || w.Head != "" && chosen.Workspace != w.Head {
			reasons = append(reasons, "workspace_unreconciled")
		}
		mapped := map[scenarioPin][]string{}
		var unexpectedMappings []scenarioMapping
		for _, mapping := range chosen.ScenarioMappings {
			if !slices.Contains(w.ScenarioPins, mapping.V2) {
				unexpectedMappings = append(unexpectedMappings, mapping)
				continue
			}
			mapped[mapping.V2] = append(mapped[mapping.V2], mapping.V3Proof)
		}
		if len(unexpectedMappings) > 0 {
			reasons = append(reasons, "unexpected_scenario_mapping")
			if result.UnexpectedScenarioMappings == nil {
				result.UnexpectedScenarioMappings = map[string][]scenarioMapping{}
			}
			result.UnexpectedScenarioMappings[w.Key] = unexpectedMappings
		}
		var missingProofs, rehearsalProofs, unpinnedScenarioProofs, undeclaredProofs, invalidProofNames []string
		var mappingGaps []scenarioMappingGap
		seenPins := map[scenarioPin]bool{}
		for _, name := range w.Proofs {
			pinned, mappedExactly := false, true
			for _, pin := range w.ScenarioPins {
				if pin.Proof == name && !seenPins[pin] {
					seenPins[pin] = true
					pinned = true
					destinations := mapped[pin]
					switch {
					case len(destinations) == 0:
						mappingGaps = append(mappingGaps, scenarioMappingGap{V2: pin, Reason: "missing_mapping"})
					case len(destinations) > 1:
						mappingGaps = append(mappingGaps, scenarioMappingGap{V2: pin, Reason: "ambiguous_mapping", SubmittedDestinations: destinations})
					case !ledger.ValidProofName(destinations[0]):
						mappingGaps = append(mappingGaps, scenarioMappingGap{
							V2: pin, Reason: "unavailable_destination", SubmittedDestinations: destinations, InvalidDestinationName: true,
						})
					case !slices.Contains(submitted.AvailableProofs, destinations[0]):
						mappingGaps = append(mappingGaps, scenarioMappingGap{V2: pin, Reason: "unavailable_destination", SubmittedDestinations: destinations})
					default:
						rehearsalProofs = append(rehearsalProofs, destinations[0])
						continue
					}
					mappedExactly = false
				}
			}
			unpinnedScenario := !pinned && strings.HasPrefix(name, "e2e:")
			if receipt := w.SubmittedCases[name]; unpinnedScenario && receipt != "" && slices.Contains(submitted.AvailableProofs, receipt) && slices.Contains(submitted.AvailableProofs, name) {
				rehearsalProofs = append(rehearsalProofs, name, receipt)
				continue
			}
			if unpinnedScenario {
				unpinnedScenarioProofs = append(unpinnedScenarioProofs, name)
			}
			ordinaryProof := !pinned && !unpinnedScenario
			invalidProofName := ordinaryProof && !ledger.ValidProofName(name)
			if invalidProofName {
				invalidProofNames = append(invalidProofNames, name)
			}
			undeclaredProof := ordinaryProof && !invalidProofName && !slices.Contains(submitted.AvailableProofs, name)
			if undeclaredProof {
				undeclaredProofs = append(undeclaredProofs, name)
			}
			if !mappedExactly || unpinnedScenario || undeclaredProof || invalidProofName {
				missingProofs = append(missingProofs, name)
			} else if !pinned {
				rehearsalProofs = append(rehearsalProofs, name)
			}
		}
		if len(invalidProofNames) > 0 {
			if result.InvalidProofNames == nil {
				result.InvalidProofNames = map[string][]string{}
			}
			result.InvalidProofNames[w.Key] = invalidProofNames
		}
		if len(undeclaredProofs) > 0 {
			if result.UndeclaredProofs == nil {
				result.UndeclaredProofs = map[string][]string{}
			}
			result.UndeclaredProofs[w.Key] = undeclaredProofs
		}
		if len(unpinnedScenarioProofs) > 0 {
			if result.UnpinnedScenarioProofs == nil {
				result.UnpinnedScenarioProofs = map[string][]string{}
			}
			result.UnpinnedScenarioProofs[w.Key] = unpinnedScenarioProofs
		}
		for _, pin := range w.ScenarioPins {
			if !seenPins[pin] {
				seenPins[pin] = true
				mappingGaps = append(mappingGaps, scenarioMappingGap{V2: pin, Reason: "pin_without_requirement"})
			}
		}
		if len(mappingGaps) > 0 {
			if result.ScenarioMappingGaps == nil {
				result.ScenarioMappingGaps = map[string][]scenarioMappingGap{}
			}
			result.ScenarioMappingGaps[w.Key] = mappingGaps
		}
		if len(missingProofs) > 0 {
			reasons = append(reasons, "unmapped_proof")
			if result.MissingProofs == nil {
				result.MissingProofs = map[string][]string{}
			}
			result.MissingProofs[w.Key] = missingProofs
		}
		var missingChecks []string
		for _, check := range w.Checks {
			if !slices.Contains(submitted.AvailableChecks, check) && !slices.Contains(missingChecks, check) {
				missingChecks = append(missingChecks, check)
			}
		}
		if len(missingChecks) > 0 {
			reasons = append(reasons, "unmapped_check")
			if result.MissingChecks == nil {
				result.MissingChecks = map[string][]string{}
			}
			result.MissingChecks[w.Key] = missingChecks
		}
		// Independent source pins require independent receipts in production.
		if chosen.Action == "resume" {
			seen := map[string]bool{}
			for _, proof := range rehearsalProofs {
				if seen[proof] {
					reasons = append(reasons, "shared_proof_destination")
					break
				}
				seen[proof] = true
			}
		}
		if len(reasons) > 0 {
			result.Rejected[w.Key] = reasons
		} else if chosen.Action == "resume" {
			result.Resumable = append(result.Resumable, w.Key)
			if result.ResumeProofs == nil {
				result.ResumeProofs = map[string][]string{}
			}
			result.ResumeProofs[w.Key] = rehearsalProofs
		} else {
			result.Rehearsable = append(result.Rehearsable, w.Key)
			if len(rehearsalProofs) > 0 {
				if result.RehearsalProofs == nil {
					result.RehearsalProofs = map[string][]string{}
				}
				unique := make([]string, 0, len(rehearsalProofs))
				for _, proof := range rehearsalProofs {
					if !slices.Contains(unique, proof) {
						unique = append(unique, proof)
					}
				}
				result.RehearsalProofs[w.Key] = unique
			}
		}
	}
	if len(result.Rejected) > 0 {
		return result, errors.New("cutover plan blocked, no changes made")
	}
	return result, nil
}

// The caller has checked JSON syntax, so every backslash starts an escape in
// a string and each Unicode escape has four hexadecimal digits.
func pairedProposalSurrogates(raw []byte) bool {
	for {
		i := bytes.IndexByte(raw, '\\')
		if i < 0 {
			return true
		}
		if raw[i+1] != 'u' {
			raw = raw[i+2:]
			continue
		}
		unit, _ := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		raw = raw[i+6:]
		switch {
		case unit >= 0xdc00 && unit <= 0xdfff:
			return false
		case unit >= 0xd800 && unit <= 0xdbff:
			if len(raw) < 6 || raw[0] != '\\' || raw[1] != 'u' {
				return false
			}
			low, _ := strconv.ParseUint(string(raw[2:6]), 16, 16)
			if low < 0xdc00 || low > 0xdfff {
				return false
			}
			raw = raw[6:]
		}
	}
}

// The typed decoder accepts repeated keys and matches struct fields case-insensitively.
// Walk the already validated JSON so a later member cannot override an earlier one.
func uniqueProposalFields(dec *json.Decoder) bool {
	token, err := dec.Token()
	if err != nil {
		return false
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return true
	}
	var fields []string
	for dec.More() {
		if delim == '{' {
			key, err := dec.Token()
			name, ok := key.(string)
			if err != nil || !ok || slices.ContainsFunc(fields, func(field string) bool {
				return strings.EqualFold(field, name)
			}) {
				return false
			}
			fields = append(fields, name)
		}
		if !uniqueProposalFields(dec) {
			return false
		}
	}
	_, err = dec.Token()
	return err == nil
}
