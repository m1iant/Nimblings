import { describe, expect, it } from "vitest";
import { buildResponseProvenanceReport, responseEntrySha256, responseProvenanceReference, scenarioResponseProvenance, validateResponseProvenance } from "../../../tooling/replay/engine/responseProvenance";
import { loadScenarioInput, parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { expectDiagnostic, parse, captainMessage, captainResponse, strictScenario, writeScenarioDirectory } from "../../../support/replay/engine/scenarioInputHarness.support";

const path = "src/test/scenario-provenance/example-3-parallel-audit.json";
const description = `Historical recording with local authored additions. [response-provenance:${path}]`;
const origin = { commit: "a".repeat(40), conversation_path: "src/test/data/scenarios/example-3-parallel-audit/conversation.jsonl", entry_id: "original-response", sha256: "0".repeat(64) };
function fixture() {
	const input = parse(strictScenario(), [captainMessage(), captainResponse()]);
	const response = input.conversation.find(entry => entry.kind === "model_response")!;
	return { input, response, manifest: { schema_version: 1, scenario_id: input.scenario.scenario_id, responses: [{ entry_id: response.entry_id, sha256: responseEntrySha256(response), classification: "authored", reason: "Written against this fixture's actual request." }] } };
}

describe("per-response provenance outside the two-file input", () => {
	it("checks the exact current entry set and hash, not merely equal counts", () => {
		const { input, manifest } = fixture();
		expect(validateResponseProvenance(input, manifest)).toEqual(manifest);
		expect(() => validateResponseProvenance(input, { ...manifest, responses: [] })).toThrow("count");
		expect(() => validateResponseProvenance(input, { ...manifest, responses: [{ ...manifest.responses[0], sha256: "0".repeat(64) }] })).toThrow("current hash");
		expect(() => validateResponseProvenance(input, { ...manifest, responses: [{ ...manifest.responses[0], entry_id: "unknown" }] })).toThrow("unknown");
		expect(() => validateResponseProvenance(input, { ...manifest, scenario_id: "different" })).toThrow("identity");
		const two = { ...input, conversation: [...input.conversation, { ...input.conversation[1]!, entry_id: "another-response" }] };
		expect(() => validateResponseProvenance(two, { ...manifest, responses: [...manifest.responses, ...manifest.responses] })).toThrow("duplicate");
	});
	it.each(["migrated", "modified"] as const)("checks the current %s response with optional archived origin metadata", classification => {
		const { input, manifest } = fixture();
		const row = { ...manifest.responses[0], classification };
		const provenance = { ...manifest, responses: [row] };
		expect(validateResponseProvenance(input, provenance)).toEqual(provenance);
		const archived = { ...manifest, responses: [{ ...row, original: origin }] };
		expect(validateResponseProvenance(input, archived)).toEqual(archived);
		expect(() => validateResponseProvenance(input, { ...archived, responses: [{ ...archived.responses[0], sha256: "0".repeat(64) }] })).toThrow("current hash");
	});
	it("hashes full entries by behavior while keeping types and array order strict", () => {
		expect(responseEntrySha256({ a: 1, b: [2, 3] })).toBe(responseEntrySha256(Object.assign(Object.create(null), { b: [2, 3], a: 1 })));
		expect(responseEntrySha256({ a: 1 })).not.toBe(responseEntrySha256({ a: "1" }));
		expect(responseEntrySha256([2, 3])).not.toBe(responseEntrySha256([3, 2]));
	});
	it("requires the declared sidecar at admission and leaves the two-file shape unchanged", () => {
		const { manifest } = fixture(), scenario = strictScenario({ description });
		const docs = [captainMessage(), captainResponse()].map(entry => JSON.stringify(entry)).join("\n");
		expectDiagnostic(() => parseScenarioInputDocuments(JSON.stringify(scenario), docs), "RESPONSE_PROVENANCE");
		const loaded = parseScenarioInputDocuments(JSON.stringify(scenario), docs, "registered", reference => { expect(reference).toBe(path); return manifest; });
		expect(scenarioResponseProvenance(loaded)).toEqual(manifest);
		expect(Object.isFrozen(scenarioResponseProvenance(loaded)!.responses)).toBe(true);
		const directory = writeScenarioDirectory(JSON.stringify(scenario), docs);
		expect(() => loadScenarioInput(directory)).toThrow(); // Missing declared sidecar cannot silently become legacy input.
	});
	it.each([`[response-provenance:../elsewhere.json]`, `[response-provenance:${path}] [response-provenance:${path}]`, "[response-provenance:unterminated"])("rejects malformed or conflicting references: %s", value => {
		expect(() => responseProvenanceReference(value, "example-3-parallel-audit")).toThrow("fixed repository path");
	});
	it("lists authored replies separately and reports their actual consumption instead of implying PASS", () => {
		const { input, manifest, response } = fixture(), validated = validateResponseProvenance(input, manifest);
		expect(buildResponseProvenanceReport(validated, [])).toMatchObject({ counts: { total: 1, authored: 1 }, authored_responses: [{ entry_id: response.entry_id, consumption_state: "not_claimed" }] });
		expect(buildResponseProvenanceReport(validated, [{ entry_id: response.entry_id, state: "completed" }])).toMatchObject({ authored_responses: [{ consumption_state: "completed", reason: manifest.responses[0]!.reason }] });
		expect(() => validateResponseProvenance(input, { ...manifest, responses: [{ ...manifest.responses[0], original: origin }] })).toThrow();
	});
});
