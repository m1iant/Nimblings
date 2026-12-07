/** Narrow, explicitly authorized alternative to full ModelRequest equality.
 * Sources come from real commands, never from matching request text. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readReplayRequestExport } from "./replayRequestDiff";
import { REPLAY_REQUEST_EXPORT_FORMAT_VERSION, type ReplayRequestCoordinate } from "./replayRequestExport";

type Source = {
	action_id: string; action_kind: string; message_entry_id: string;
	client_command_id: string; command_type: string; status: string;
	input_item_id: string | null; conversation_id: string | null; item_ordinal: number | null;
};
type SourceDocument = {
	format_version: 1; scenario_id: string; input_sha256: unknown; cleanup_ok: boolean; sources: Source[];
};
type Item = { provenance?: { ref?: string }; [key: string]: unknown };
type Segment = { coordinate: ReplayRequestCoordinate; items: Item[] };
type Binding = { action_id: string; action_kind: string; message_entry_id: string;
	command_type: string; status: string; anchor: string };
export type UserMessageFinding = {
	kind: string; side: string; coordinate: ReplayRequestCoordinate | null;
	action_id?: string; message?: string;
};
export type UserMessageScenarioReport = {
	scenario_id: string; request_count: number; source_count: number; item_occurrences: number;
	empty_segments: number; input_answers: Source[]; coverage: Array<Binding & { occurrences: number }>;
	findings: UserMessageFinding[]; segment_sha256: string;
};
export type UserMessageReport = {
	verdict: "identical" | "different" | "not_comparable";
	scope: string; scenarios: UserMessageScenarioReport[]; errors: string[];
};
const scope = "Complete command-input ModelInputItems only; includes empty coordinates; excludes input.answer and all other request context. Full-request equality is NOT proved.";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function requireFact(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

/** Called after the real strict CLI finishes, before its exporter cleans artifacts. */
export function writeUserMessageSources(input: {
	artifact_directory: string; input_directory: string; out_directory: string;
	scenario_id: string; cleanup_ok: boolean;
}): void {
	requireFact(input.cleanup_ok, "Replay cleanup validation failed");
	const scenarioText = readFileSync(join(input.input_directory, "scenario.json"), "utf8");
	const conversationText = readFileSync(join(input.input_directory, "conversation.jsonl"), "utf8");
	const scenario = JSON.parse(scenarioText) as { actions: Array<{ action_id: string; kind: string; message_entry_id?: string }> };
	const directory = join(input.artifact_directory, "product-db");
	const files = readdirSync(directory).filter(name => name.endsWith(".sqlite"));
	requireFact(files.length === 1, "Expected one final product database snapshot");
	const db = new Database(join(directory, files[0]!), { readonly: true });
	try {
		const sources = scenario.actions.filter(action => action.message_entry_id).map(action => {
			const rows = db.query(`SELECT c.client_command_id,c.command_type,c.status,c.input_item_id,
			 i.conversation_id,i.item_ordinal FROM commands c
			 LEFT JOIN conversation_items i ON i.item_id=c.input_item_id WHERE c.client_command_id=?`)
				.all(`normalized_${action.action_id}`) as Omit<Source, "action_id" | "action_kind" | "message_entry_id">[];
			requireFact(rows.length === 1, `Missing or duplicate actual command: ${action.action_id}`);
			return { action_id: action.action_id, action_kind: action.kind, message_entry_id: action.message_entry_id!, ...rows[0]! };
		});
		const document: SourceDocument = { format_version: 1, scenario_id: input.scenario_id,
			input_sha256: { scenario_json: digest(scenarioText), conversation_jsonl: digest(conversationText) },
			cleanup_ok: true, sources };
		mkdirSync(input.out_directory, { recursive: true });
		writeFileSync(join(input.out_directory, "command-sources.json"), `${JSON.stringify(document, null, 2)}\n`);
	} finally { db.close(); }
}

function loadSide(directory: string) {
	const exported = readReplayRequestExport(directory);
	requireFact(exported.scenarios.size > 0, "No Scenario exports");
	return { exported, scenario(id: string) {
		const entry = exported.scenarios.get(id);
		requireFact(entry, `Missing Scenario: ${id}`);
		const m = entry.manifest;
		requireFact(m.format_version === REPLAY_REQUEST_EXPORT_FORMAT_VERSION, `${id}: unsupported export format`);
		requireFact(m.complete && m.terminal.status === "completed" && m.checkout_dirty === false, `${id}: incomplete, failed or dirty export`);
		requireFact(m.actual_commit && m.expected_commit === m.actual_commit, `${id}: commit provenance mismatch`);
		requireFact(entry.lines.length > 0 && m.request_count === entry.lines.length, `${id}: invalid request count`);
		const document = readJson(join(directory, id, "command-sources.json")) as SourceDocument;
		requireFact(document.format_version === 1 && document.scenario_id === id && document.cleanup_ok, `${id}: invalid source evidence`);
		requireFact(JSON.stringify(document.input_sha256) === JSON.stringify(m.input_sha256), `${id}: source input digest mismatch`);
		const identities = readJson(join(directory, id, "diagnostics.json")).identities as Record<string, string>;
		const bindings: Binding[] = [], answers: Source[] = [];
		const issues: Array<{ action_id: string; anchor?: string; message: string }> = [];
		const actionIds = new Set<string>();
		for (const source of document.sources) {
			requireFact(typeof source.action_id === "string" && !actionIds.has(source.action_id), `${id}: duplicate/invalid source action`);
			actionIds.add(source.action_id);
			requireFact(source.client_command_id === `normalized_${source.action_id}`, `${id}: wrong client command identity`);
			if (source.action_kind === "input.answer") {
				requireFact(source.input_item_id === null && source.command_type === "input.answer", `${id}: invalid input.answer evidence`);
				answers.push(source); continue;
			}
			requireFact(["captain.prompt.submit", "conversation.message.submit"].includes(source.action_kind), `${id}: unsupported message source ${source.action_kind}`);
			requireFact(source.input_item_id && source.conversation_id && Number.isInteger(source.item_ordinal), `${id}: missing actual input Item`);
			const anchor = identities[source.input_item_id];
			requireFact(typeof anchor === "string", `${id}: unanchored message Item ${source.action_id}`);
			const conversation = identities[source.conversation_id];
			if (conversation && anchor !== `<item:${conversation.slice(1, -1)}/${source.item_ordinal}>`) {
				issues.push({ action_id: source.action_id, anchor, message: "Item anchor disagrees with actual conversation/ordinal" });
			}
			if (bindings.some(b => b.anchor === anchor)) issues.push({ action_id: source.action_id, anchor, message: "Two commands own one Item anchor" });
			bindings.push({ action_id: source.action_id, action_kind: source.action_kind, message_entry_id: source.message_entry_id,
				command_type: source.command_type, status: source.status, anchor });
		}
		requireFact(bindings.length > 0, `${id}: no message source Items`);
		const anchors = new Map(bindings.map(b => [b.anchor, b.action_id]));
		const segments: Segment[] = [];
		const keys = new Set<string>();
		for (const line of entry.lines) {
			requireFact(line.coordinate && line.failure_code === null && line.unrouted_reason === null, `${id}: unrouted request`);
			const key = JSON.stringify(line.coordinate);
			requireFact(!keys.has(key), `${id}: duplicate coordinate ${key}`); keys.add(key);
			const items = (line.request as { input?: Item[] }).input;
			requireFact(Array.isArray(items), `${id}: request input must be an array`);
			// Only restrict scope. Do not rebuild, strip, sort or normalize selected objects.
			segments.push({ coordinate: line.coordinate, items: items.filter(item => anchors.has(item.provenance?.ref ?? "")) });
		}
		return { manifest: m, bindings, answers, issues, segments };
	} };
}

type LoadedScenario = ReturnType<ReturnType<typeof loadSide>["scenario"]>;
function compareScenario(id: string, before: LoadedScenario, after: LoadedScenario, repeat: LoadedScenario): UserMessageScenarioReport {
	const findings: UserMessageFinding[] = [];
	const add = (kind: string, side: string, coordinate: ReplayRequestCoordinate | null, rest = {}) => findings.push({ kind, side, coordinate, ...rest });
	for (const [side, current] of [["before", before], ["after", after], ["before-repeat", repeat]] as const) {
		for (const field of ["input_sha256", "global_config_sha256"] as const) requireFact(JSON.stringify(current.manifest[field]) === JSON.stringify(before.manifest[field]), `${id}: ${field} differs`);
		requireFact(JSON.stringify(current.manifest.normalization.rules) === JSON.stringify(before.manifest.normalization.rules), `${id}: normalization rules differ`);
		for (const issue of current.issues) {
			const coordinates = current.segments.filter(s => s.items.some(i => i.provenance?.ref === issue.anchor));
			if (coordinates.length === 0) add("invalid_source_binding", side, null, issue);
			for (const segment of coordinates) add("invalid_source_binding", side, segment.coordinate, issue);
		}
		if (side === "before") continue;
		const ids = new Set([...before.bindings, ...current.bindings].map(b => b.action_id));
		for (const actionId of ids) {
			const left = before.bindings.find(b => b.action_id === actionId), right = current.bindings.find(b => b.action_id === actionId);
			if (JSON.stringify(left) === JSON.stringify(right)) continue;
			const witnesses = [...before.segments, ...current.segments].filter(s => s.items.some(i => i.provenance?.ref === left?.anchor || i.provenance?.ref === right?.anchor));
			if (witnesses.length === 0) add("source_binding_different", side, null, { action_id: actionId });
			for (const segment of witnesses) add("source_binding_different", side, segment.coordinate, { action_id: actionId });
		}
		const answerIdentity = (value: LoadedScenario) => value.answers.map(a => ({ action_id: a.action_id, command_type: a.command_type, input_item_id: a.input_item_id }));
		if (JSON.stringify(answerIdentity(current)) !== JSON.stringify(answerIdentity(before))) add("input_answer_inventory_different", side, null);
		const left = new Map(before.segments.map(s => [JSON.stringify(s.coordinate), s]));
		const right = new Map(current.segments.map(s => [JSON.stringify(s.coordinate), s]));
		for (const [key, segment] of left) {
			const other = right.get(key);
			if (!other) add("missing_coordinate", side, segment.coordinate);
			else if (JSON.stringify(segment.items) !== JSON.stringify(other.items)) add("segment_different", side, segment.coordinate);
		}
		for (const [key, segment] of right) if (!left.has(key)) add("extra_coordinate", side, segment.coordinate);
		if (JSON.stringify([...left.keys()]) !== JSON.stringify([...right.keys()])) add("coordinate_order_different", side, null);
	}
	const coverage = before.bindings.map(binding => ({ ...binding,
		occurrences: before.segments.reduce((n, s) => n + s.items.filter(i => i.provenance?.ref === binding.anchor).length, 0) }));
	for (const source of coverage) if (source.occurrences === 0) add("source_not_observed", "before", null, { action_id: source.action_id });
	return { scenario_id: id, request_count: before.segments.length, source_count: coverage.length,
		item_occurrences: coverage.reduce((n, s) => n + s.occurrences, 0), empty_segments: before.segments.filter(s => s.items.length === 0).length,
		input_answers: before.answers, coverage, findings, segment_sha256: digest(JSON.stringify(before.segments)) };
}

export function compareUserMessageExports(beforeDirectory: string, afterDirectory: string, repeatDirectory: string): UserMessageReport {
	try {
		const sides = [loadSide(beforeDirectory), loadSide(afterDirectory), loadSide(repeatDirectory)] as const;
		const ids = [...sides[0].exported.scenarios.keys()];
		for (const side of sides) requireFact(JSON.stringify([...side.exported.scenarios.keys()]) === JSON.stringify(ids), "Scenario sets differ");
		const scenarios = ids.map(id => compareScenario(id, sides[0].scenario(id), sides[1].scenario(id), sides[2].scenario(id)));
		return { verdict: scenarios.some(s => s.findings.length) ? "different" : "identical", scope, scenarios, errors: [] };
	} catch (error) {
		return { verdict: "not_comparable", scope, scenarios: [], errors: [error instanceof Error ? error.message : String(error)] };
	}
}
