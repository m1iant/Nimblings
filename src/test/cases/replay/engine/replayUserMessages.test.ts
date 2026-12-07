import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runReplayUserMessagesCli } from "../../../tooling/replay/commands/replayUserMessages";
import { REPLAY_REQUEST_EXPORT_FORMAT_VERSION } from "../../../tooling/replay/engine/replayRequestExport";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const coordinate = (channel: string, call = 1) => ({ channel_id: channel, turn_ordinal: 1, call_ordinal: call });
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-user-message-test-")); roots.push(root);
	for (const side of ["before", "after", "repeat"]) {
		const dir = join(root, side, "fixture"); mkdirSync(dir, { recursive: true });
		const sources = ["captain", "teammate", "node", "guide"].map((name, n) => ({
			action_id: name, action_kind: name === "captain" ? "captain.prompt.submit" : "conversation.message.submit",
			message_entry_id: "message-" + name, client_command_id: "normalized_" + name,
			command_type: name === "captain" ? "captain.send_message" : name === "guide" ? "turn.steer" : "ainode.send_message",
			status: "applied", input_item_id: "item-" + name, conversation_id: "conversation-" + name, item_ordinal: 1,
		}));
		sources.push({ ...sources[0]!, action_id: "answer", action_kind: "input.answer", message_entry_id: "message-answer",
			client_command_id: "normalized_answer", command_type: "input.answer", input_item_id: null!, conversation_id: null!, item_ordinal: null! });
		const identities = Object.fromEntries(sources.filter(s => s.input_item_id).flatMap(s => [
			[s.conversation_id, `<conversation:${s.action_id}>`], [s.input_item_id, `<item:conversation:${s.action_id}/1>`],
		]));
		const item = (name: string) => ({ kind: "history", role_hint: "user", text: "  " + name + "\n", priority: 7,
			provenance: { component: "messages", ref: identities["item-" + name] } });
		const lines = [["captain", [item("captain")]], ["teammate", [item("teammate"), item("guide")]], ["node", [item("node")]], ["empty", []]].map(([channel, input]) => ({
			coordinate: coordinate(channel as string), route_status: "matched", failure_code: null, unrouted_reason: null,
			request: { input, tools: [{ description: "outside comparison" }] },
		}));
		const inputSha256 = { scenario_json: "same-scenario", conversation_jsonl: "same-conversation" };
		writeFileSync(join(dir, "manifest.json"), JSON.stringify({ format_version: REPLAY_REQUEST_EXPORT_FORMAT_VERSION, scenario_id: "fixture",
			input_sha256: inputSha256, global_config_sha256: "same-config", expected_commit: side === "after" ? "after" : "before",
			actual_commit: side === "after" ? "after" : "before", checkout_dirty: false, runtime: { arch: "arm64", bun: "test" },
			terminal: { status: "completed", phase: "completed", failure_code: null }, request_count: lines.length, complete: true, completeness: [],
			normalization: { rules: ["existing exporter rules"], replacements: {}, unanchored_identities_in_requests: 0, identities_kept_as_in_scenario_input: 0, ambiguous_times_in_requests: 0 } }));
		writeFileSync(join(dir, "requests.jsonl"), lines.map(l => JSON.stringify(l)).join("\n") + "\n");
		writeFileSync(join(dir, "diagnostics.json"), JSON.stringify({ identities }));
		writeFileSync(join(dir, "command-sources.json"), JSON.stringify({ format_version: 1, scenario_id: "fixture", input_sha256: inputSha256, cleanup_ok: true, sources }));
	}
	return root;
}
async function compare(root: string) {
	return runReplayUserMessagesCli(["compare", "--before", join(root, "before"), "--after", join(root, "after"),
		"--before-repeat", join(root, "repeat"), "--out", join(root, "report")]);
}
function changeLines(root: string, mutate: (lines: any[]) => void, side = "after") {
	const file = join(root, side, "fixture", "requests.jsonl");
	const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)); mutate(rows);
	writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}
it("accepts all three identical complete user-message segments, including empty coordinates and Guide", async () => {
	const result = await compare(fixture());
	expect(result.exit_code).toBe(0);
	expect(result.report).toMatchObject({ verdict: "identical", scenarios: [{ request_count: 4, source_count: 4, item_occurrences: 4, empty_segments: 1, findings: [], input_answers: [expect.objectContaining({ action_id: "answer" })] }] });
});
it("rejects an extra content field on the complete Captain user item and locates its coordinate", async () => {
	const root = fixture(); changeLines(root, rows => { rows[0].request.input[0].content = [{ type: "text", text: "captain" }]; });
	const result = await compare(root);
	expect(result.exit_code).toBe(1);
	expect(result.report).toMatchObject({ verdict: "different", scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "segment_different", coordinate: coordinate("captain"), side: "after" }),
	]) }] });
});
it("rejects one missing message at a coordinate, even when the coordinate still exists", async () => {
	const root = fixture(); changeLines(root, rows => { rows[1].request.input.pop(); });
	const result = await compare(root);
	expect(result.exit_code).toBe(1);
	expect(result.report).toMatchObject({ scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "segment_different", coordinate: coordinate("teammate") }),
	]) }] });
});
it("rejects swapped command-to-Item ownership even if the projected item union stays identical", async () => {
	const root = fixture(), file = join(root, "after", "fixture", "command-sources.json");
	const data = JSON.parse(readFileSync(file, "utf8"));
	for (const field of ["input_item_id", "conversation_id", "item_ordinal"]) {
		[data.sources[0][field], data.sources[1][field]] = [data.sources[1][field], data.sources[0][field]];
	}
	writeFileSync(file, JSON.stringify(data));
	const result = await compare(root);
	expect(result.exit_code).toBe(1);
	expect(result.report).toMatchObject({ scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "source_binding_different", coordinate: coordinate("captain") }),
	]) }] });
});

it("checks before-repeat as strictly as after", async () => {
	const root = fixture(); changeLines(root, rows => { rows[2].request.input[0].text += "changed"; }, "repeat");
	const result = await compare(root);
	expect(result.report).toMatchObject({ verdict: "different", scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "segment_different", side: "before-repeat", coordinate: coordinate("node") }),
	]) }] });
});
it("retains object key order in a complete user item", async () => {
	const root = fixture(); changeLines(root, rows => {
		const item = rows[0].request.input[0]; rows[0].request.input[0] = { provenance: item.provenance, ...item };
	});
	expect((await compare(root)).exit_code).toBe(1);
});
it("compares empty segments instead of dropping them", async () => {
	const root = fixture(); changeLines(root, rows => { rows[3].request.input.push(rows[0].request.input[0]); });
	expect((await compare(root)).report).toMatchObject({ verdict: "different", scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "segment_different", coordinate: coordinate("empty") }),
	]) }] });
});
it("reports a missing coordinate even when the remaining request count is internally consistent", async () => {
	const root = fixture(); changeLines(root, rows => { rows.pop(); });
	const file = join(root, "after", "fixture", "manifest.json"), data = JSON.parse(readFileSync(file, "utf8"));
	data.request_count = 3; writeFileSync(file, JSON.stringify(data));
	expect((await compare(root)).report).toMatchObject({ verdict: "different", scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "missing_coordinate", coordinate: coordinate("empty") }),
	]) }] });
});
it("rejects a redirected exporter Item anchor against its independent conversation and ordinal", async () => {
	const root = fixture(), file = join(root, "after", "fixture", "diagnostics.json"), data = JSON.parse(readFileSync(file, "utf8"));
	data.identities["item-captain"] = data.identities["item-teammate"]; writeFileSync(file, JSON.stringify(data));
	expect((await compare(root)).report).toMatchObject({ verdict: "different", scenarios: [{ findings: expect.arrayContaining([
		expect.objectContaining({ kind: "invalid_source_binding", coordinate: coordinate("teammate") }),
	]) }] });
});
it("does not claim equality of tool definitions outside the selected message scope", async () => {
	const root = fixture(); changeLines(root, rows => { rows[0].request.tools[0].description += "different"; });
	const result = await compare(root);
	expect(result.exit_code).toBe(0); expect(result.report?.scope).toContain("Full-request equality is NOT proved");
});
it("fails closed on incomplete exports", async () => {
	const root = fixture(), file = join(root, "after", "fixture", "manifest.json"), data = JSON.parse(readFileSync(file, "utf8"));
	data.complete = false; writeFileSync(file, JSON.stringify(data));
	expect((await compare(root)).exit_code).toBe(2);
});
it("requires an explicit Scenario for export and all three directories for compare", async () => {
	expect((await runReplayUserMessagesCli(["export", "--out", "/unused"])).exit_code).toBe(2);
	expect((await runReplayUserMessagesCli(["compare", "--before", "/unused"])).exit_code).toBe(2);
});
