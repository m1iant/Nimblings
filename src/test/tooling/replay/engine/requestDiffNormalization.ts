/** Shared normalization for complete request exports and author-checkpoint comparisons.
 * Only this module owns runtime fact collection, behavioral anchors and replacement rules.
 * See docs/replay/request-diff-normalization.md.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { shellModelText } from "../../../../tools/builtins/shellTools";
import { shellProcessRefForToolInvocation } from "../../../../tools/shell/processSupervisor";
import { SEARCH_GLOB_TOOL_ID, SEARCH_GREP_TOOL_ID, SHELL_EXEC_TOOL_ID, WEB_FETCH_TOOL_ID, WEB_SEARCH_TOOL_ID } from "../../../../tools/toolIds";
import { captainShellExitNoticeId, captainScheduledReminderNoticeId } from "../../../../core";
import { formatIntrospectionValue, formatIntrospectionModelText } from "../../../../introspection/modelText";
import type { ReplayRequestCoordinate } from "./replayRequestExport";

/**
 * Written into every manifest and compared by the diff: changing any word here draws a line that
 * exports on its two sides cannot be compared across ("normalization rules differ").
 */
export const REPLAY_REQUEST_NORMALIZATION_RULES = Object.freeze([
	"grounded facts only, physical roots captured before cleanup: actual owned workspace/session/home/tmp roots and checkpoint lineage lexical/verified physical roots; exact prefixes preserve suffixes and sibling paths",
	"identity: DB/route anchored generated identities, native process/notice relationships, commands by input item or applied/target turn and type, and failed native Shell refs proven by their real result-item owner plus the production ref constructor; and exact embedded values; no request-first-occurrence numbering; Scenario-authored identities stay literal; ambiguous placeholders replace neither value",
	"time: actual DB *_at values anchored by owner record and column; native reminder and behavioral query/flow fields prove their own row/column, native query/events proves the exact event seq/type/subject/operation and occurred_at while retaining event_seq; native query/tools grep proves operation columns and query/spawns grep proves child first turn.ready, MIN running occurred_at and latest-seq terminal occurred_at; saved native YAML is authenticated before patching row fields despite sorted JSON and coincident times; other ambiguous shared values stay literal; unique-column legacy anchors use the same implementation",
	"duration: only shell.exec/search.glob/search.grep/web.fetch/web.search top-level structured.duration_ms proven by the actual invocation's saved result item, and query/tools row duration_ms equal to its operation's terminal-minus-start time; exact JSON/native shellModelText renderings use that same source; NodeResult business JSON and unknown/nested duration_ms stay literal; failed Shell error JSON must match the saved native failure rendering",
	"port: exact native ledger declared AND granted port values anchored by declaration role and number/string source type, including numeric port fields in JSON text; unrelated numbers stay literal",
	"rendering: retain original JSON whitespace/key order/untouched escapes; decode string values for exact fact lookup; preserve unknown file.write renderings with a diagnostic marker; escape literal placeholders before emitting grounded placeholders",
	"legacy: Project root, verified file.write path templates, effective actor policy and Flow-finished notice use the same facts and renderer checks",
	"content: preserve order, missing fields, text, generated content, hashes, byte counts and budgets except exact grounded substrings; diagnostics retain sources and refused values",
]);

export type Route = Readonly<Record<string, unknown>>;

export type NormalizationContext = {
	identities: Map<string, string>;
	facts: Map<string, { placeholder: string; kind: string }>;
	factPattern: RegExp | null;
	tokens: Map<string, string>;
	tokenValues: Map<string, string>;
	tokenPrefix: string;

	times: Map<string, string | null>;
	reminderTimes: readonly Record<string, unknown>[];
	records: ReadonlyMap<string, readonly Record<string, unknown>[]>;
	nativeShells: ReadonlyMap<string, Record<string, unknown>>;
	nativeDurationResults: ReadonlyMap<string, { toolId: string; structured: Record<string, unknown> }>;
	nativeFailures: ReadonlyMap<string, Record<string, unknown>>;
	nativeIntrospectionTexts: ReadonlyMap<string, string>;
	workspaces: readonly string[];
	counts: Record<string, number>;
	/** Known identities met at a listed position and not replaced, by kind. */
	unanchored: Set<string>;
	keptAsInInput: Set<string>;
	ambiguousTimes: Set<string>;
	/** Every TEXT value of a product `*_id` column, with the columns it appears in. */
	knownIdentities: ReadonlyMap<string, readonly string[]>;
	inputText: string;
	/** Workspace roots with their placeholders, longer root first. */
	workspaceRoots: readonly Readonly<{ root: string; placeholder: string }>[];
	/** tool:file.write items whose path slots were left as they are, and why. */
	keptWorkspaceSlots: string[];
	/** Placeholders two values would have shared; neither value was replaced. */
	placeholderCollisions: readonly string[];
};

const RUNTIME_NOTICE_FLOW_PREFIX = "[Runtime notice, not a user message] FlowRun ";
const PROJECT_ROOT_PREFIX = "Project root: ";
const EFFECTIVE_ACTOR_POLICY_PREFIX = "policy_effective_actor_";
const NATIVE_DURATION_TOOLS = new Set([SHELL_EXEC_TOOL_ID, SEARCH_GLOB_TOOL_ID, SEARCH_GREP_TOOL_ID, WEB_FETCH_TOOL_ID, WEB_SEARCH_TOOL_ID]);

type SnapshotFacts = Readonly<{
	records: ReadonlyMap<string, readonly Record<string, unknown>[]>;
	conversationItems: readonly Readonly<{ item_id: string; conversation_id: string; item_ordinal: number }>[];
	toolInvocations: readonly Readonly<{
		tool_invocation_id: string;
		tool_call_id: string | null;
		conversation_id: string | null;
		item_ordinal: number | null;
	}>[];
	nodeResults: readonly Readonly<{ node_result_id: string; node_run_id: string }>[];
	times: ReadonlyMap<string, readonly string[]>;
	identities: ReadonlyMap<string, readonly string[]>;
	nativeShells: ReadonlyMap<string, Record<string, unknown>>;
	nativeDurationResults: ReadonlyMap<string, { toolId: string; structured: Record<string, unknown> }>;
	nativeFailures: ReadonlyMap<string, Record<string, unknown>>;
	nativeIntrospectionTexts: ReadonlyMap<string, string>;
}>;

export function readSnapshotFacts(
	artifactDirectory: string | null,
	completeness: string[],
): SnapshotFacts | null {
	const directory = artifactDirectory ? join(artifactDirectory, "product-db") : null;
	const files = directory && existsSync(directory)
		? readdirSync(directory).filter((name) => name.endsWith(".sqlite")).sort()
		: [];
	if (files.length !== 1) {
		completeness.push(
			files.length === 0
				? "product database snapshot missing (identities and times were not normalized)"
				: `product database snapshots: expected one, found ${files.length}`,
		);
		return null;
	}
	const scratch = mkdtempSync(join(tmpdir(), "nimblings-request-export-db-"));
	try {
		const copy = join(scratch, "product.sqlite");
		copyFileSync(join(directory!, files[0]!), copy);
		const db = new Database(copy, { readonly: true });
		try {
			const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
				.map((row) => row.name);
			const times = new Map<string, string[]>();
			const identities = new Map<string, string[]>();
			const records = new Map<string, Record<string, unknown>[]>();
			for (const table of tables) {
				const columns = (db.query(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string }[])
					.map((column) => column.name);
				const factColumns = columns.filter(name => /_(?:id|ref|at)$/.test(name) || ["attempt", "item_ordinal", "event_type", "event_seq", "subject_kind", "command_type"].includes(name));
				if (factColumns.length) records.set(table, db.query(`SELECT ${factColumns.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(table)}`).all() as Record<string, unknown>[]);
				for (const [suffix, into] of [["_at", times], ["_id", identities]] as const) {
					for (const column of columns.filter((name) => name.endsWith(suffix))) {
						const rows = db.query(
							`SELECT DISTINCT ${quoteIdentifier(column)} AS value FROM ${quoteIdentifier(table)} WHERE typeof(${quoteIdentifier(column)}) = 'text'`,
						).all() as { value: string }[];
						for (const row of rows) {
							const sources = into.get(row.value) ?? [];
							sources.push(`${table}.${column}`);
							into.set(row.value, sources);
						}
					}
				}
			}
			const conversationItems = tables.includes("conversation_items")
				? (db.query("SELECT item_id, conversation_id, item_ordinal FROM conversation_items").all() as {
						item_id: string;
						conversation_id: string;
						item_ordinal: number;
					}[])
				: [];
			// A model-called ToolInvocation names the tool-call conversation item it came from; that item's
			// JSON body carries the model's tool_call_id (src/storage/sqlite/schema/schema.ts tool_invocations).
			const toolColumns = tables.includes("tool_invocations")
				? (db.query("PRAGMA table_info(tool_invocations)").all() as { name: string }[]).map((column) => column.name)
				: [];
			const toolInvocations = toolColumns.length === 0
				? []
				: toolColumns.includes("source_tool_call_item_id") && tables.includes("conversation_items")
					? (db.query(
							`SELECT invocation.tool_invocation_id AS tool_invocation_id,
							        json_extract(call_item.json_body, '$.model_tool_call_id') AS tool_call_id,
							        call_item.conversation_id AS conversation_id,
							        call_item.item_ordinal AS item_ordinal
							   FROM tool_invocations invocation
							   LEFT JOIN conversation_items call_item ON call_item.item_id = invocation.source_tool_call_item_id`,
						).all() as { tool_invocation_id: string; tool_call_id: string | null; conversation_id: string | null; item_ordinal: number | null }[])
					: (db.query("SELECT tool_invocation_id, NULL AS tool_call_id, NULL AS conversation_id, NULL AS item_ordinal FROM tool_invocations").all() as {
							tool_invocation_id: string;
							tool_call_id: string | null;
							conversation_id: string | null;
							item_ordinal: number | null;
						}[]);
			const nodeResultColumns = tables.includes("node_results")
				? (db.query("PRAGMA table_info(node_results)").all() as { name: string }[]).map((column) => column.name)
				: [];
			const nodeResults = nodeResultColumns.includes("node_result_id") && nodeResultColumns.includes("node_run_id")
				? (db.query("SELECT node_result_id, node_run_id FROM node_results").all() as {
						node_result_id: string;
						node_run_id: string;
					}[])
				: [];
			const nativeShells = new Map<string, Record<string, unknown>>();
			const nativeDurationResults = new Map<string, { toolId: string; structured: Record<string, unknown> }>();
			const nativeFailures = new Map<string, Record<string, unknown>>();
			const nativeIntrospectionTexts = new Map<string, string>();
			if (toolColumns.includes("result_item_id") && toolColumns.includes("tool_id")) {
				const shells = db.query(`SELECT t.tool_invocation_id, t.tool_id, i.item_id, i.json_body FROM tool_invocations t JOIN conversation_items i ON i.item_id=t.result_item_id WHERE t.tool_id IN (${[...NATIVE_DURATION_TOOLS].map(() => "?").join(",")}) OR t.tool_id LIKE 'tool:introspection.%'`).all(...NATIVE_DURATION_TOOLS) as { tool_invocation_id: string; tool_id: string; item_id: string; json_body: string | null }[];
				for (const row of shells) {
					const body = row.json_body ? JSON.parse(row.json_body) : null;
					if (row.tool_id === "tool:shell.exec" && body?.ok === false && body.payload_kind === "tool_result" && body.render_profile === "toolResult" &&
						body.tool_invocation_id === row.tool_invocation_id && isRecord(body.error) && isRecord(body.payload) && isRecord(body.payload.structured)) nativeFailures.set(row.item_id, body);
					if (NATIVE_DURATION_TOOLS.has(row.tool_id) && isRecord(body?.payload?.structured) &&
						(body.payload.codec === "boundedStructured" || nativeFailures.has(row.item_id)))
						nativeDurationResults.set(row.item_id, { toolId: row.tool_id, structured: body.payload.structured });
					if (body?.payload?.codec !== "boundedStructured") continue;
					if (body.payload.model_render === "shell_output" && isRecord(body.payload.structured)) nativeShells.set(row.item_id, body.payload.structured);
					if (body.payload.model_render === "introspection.result" && typeof body.payload.model_text === "string") nativeIntrospectionTexts.set(row.item_id, body.payload.model_text);
				}
			}
			return { conversationItems, toolInvocations, nodeResults, times, identities, records, nativeShells, nativeDurationResults, nativeFailures, nativeIntrospectionTexts };
		} finally {
			db.close();
		}
	} catch (error) {
		completeness.push(`product database snapshot unreadable: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function buildNormalizationContext(input: Readonly<{
	routes: readonly Route[];
	snapshot: SnapshotFacts | null;
	input_text: string;
	workspaces: readonly string[];
	owned_paths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>;
	owned_realpaths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>;
	artifact_directory?: string | null;
	raw_requests?: string;
}>): NormalizationContext {
	const identities = new Map<string, string>();
	// A placeholder names exactly one value: when a second value would get it, both lose it.
	const owners = new Map<string, string>();
	const collisions: string[] = [];
	const refused = new Set<string>();
	const assign = (value: unknown, placeholder: string) => {
		if (typeof value !== "string" || value.length === 0) return;
		if (identities.has(value) || refused.has(value)) return;
		if (input.input_text.includes(value)) return;
		const owner = owners.get(placeholder);
		if (owner !== undefined) {
			if (identities.get(owner) === placeholder) identities.delete(owner);
			refused.add(owner);
			refused.add(value);
			collisions.push(`${placeholder}: ${owner} and ${value}`);
			return;
		}
		owners.set(placeholder, value);
		identities.set(value, placeholder);
	};
	const ordered = input.routes
		.map((route) => ({ route, coordinate: routeCoordinate(route) }))
		.filter((entry): entry is { route: Route; coordinate: ReplayRequestCoordinate } => entry.coordinate !== null)
		.sort((left, right) =>
			left.coordinate.channel_id !== right.coordinate.channel_id
				? (left.coordinate.channel_id < right.coordinate.channel_id ? -1 : 1)
				: left.coordinate.turn_ordinal - right.coordinate.turn_ordinal ||
					left.coordinate.call_ordinal - right.coordinate.call_ordinal,
		);
	// One channel can own several conversations and actors (a node run again in a separate FlowRun): the
	// first new one is <kind:channel>, later ones <kind:channel#2>, ... in the order of the ledger's
	// coordinates (routes sorted by channel, Turn, call), which is the authored order and so the same
	// in every run. A value another channel already anchored keeps that anchor.
	const perChannel = new Map<string, number>();
	const assignInChannel = (kind: "conversation" | "actor", value: unknown, channel: string) => {
		if (typeof value !== "string" || value.length === 0 || identities.has(value) || refused.has(value)) return;
		if (input.input_text.includes(value)) return;
		const key = `${kind}\u0000${channel}`;
		const ordinal = (perChannel.get(key) ?? 0) + 1;
		perChannel.set(key, ordinal);
		assign(value, ordinal === 1 ? `<${kind}:${channel}>` : `<${kind}:${channel}#${ordinal}>`);
	};
	// Without the product snapshot the run's identities cannot be confirmed: keep every value.
	for (const { route, coordinate } of input.snapshot ? ordered : []) {
		const call = `${coordinate.channel_id}/${coordinate.turn_ordinal}/${coordinate.call_ordinal}`;
		assign(route.model_call_id, `<model_call:${call}>`);
		assign(route.operation_id, `<operation:${call}>`);
		assign(route.turn_id, `<turn:${coordinate.channel_id}/${coordinate.turn_ordinal}>`);
		assignInChannel("conversation", route.conversation_id, coordinate.channel_id);
		assignInChannel("actor", route.actor_id, coordinate.channel_id);
		assign(route.flow_run_id, `<flow_run:${coordinate.channel_id}/${coordinate.turn_ordinal}>`);
		assign(route.node_run_id, `<node_run:${coordinate.channel_id}/${coordinate.turn_ordinal}>`);
	}
	const conversationAnchor = (conversationId: string): string | null => {
		if (input.input_text.includes(conversationId)) return conversationId;
		const placeholder = identities.get(conversationId);
		return placeholder ? placeholder.slice(1, -1) : null;
	};
	for (const item of input.snapshot?.conversationItems ?? []) {
		const anchor = conversationAnchor(item.conversation_id);
		if (anchor) assign(item.item_id, `<item:${anchor}/${item.item_ordinal}>`);
	}
	// The model's tool_call_id need not be unique in a run; the call item's position is.
	for (const tool of input.snapshot?.toolInvocations ?? []) {
		const anchor = tool.conversation_id ? conversationAnchor(tool.conversation_id) : null;
		if (tool.tool_call_id && anchor && tool.item_ordinal !== null) {
			assign(tool.tool_invocation_id, `<tool_invocation:${anchor}/${tool.item_ordinal}:${tool.tool_call_id}>`);
		}
	}
	const rows = (table: string) => input.snapshot?.records.get(table) ?? [];
	const anchor = (value: unknown) => typeof value === "string" ? identities.get(value) : undefined;
	for (const node of rows("node_runs")) {
		const flowRun = anchor(node.flow_run_id);
		if (flowRun && typeof node.graph_node_id === "string" && typeof node.attempt === "number")
			assign(node.node_run_id, `<node_run:${flowRun.slice(1, -1)}/${node.graph_node_id}/${node.attempt}>`);
	}
	for (const tool of rows("tool_invocations")) {
		const parent = anchor(tool.direct_node_run_id) ?? anchor(tool.direct_turn_id);
		if (parent) assign(tool.tool_invocation_id, `<tool_invocation:${parent.slice(1, -1)}>`);
	}
	for (const command of rows("commands")) {
		const parent = anchor(command.input_item_id) ?? anchor(command.applied_turn_id) ?? anchor(command.target_turn_id);
		if (parent && typeof command.command_type === "string") assign(command.command_id, `<command:${parent.slice(1, -1)}/${command.command_type}>`);
	}
	for (const execution of rows("typescript_executions")) {
		const parent = anchor(execution.node_run_id);
		if (parent) assign(execution.typescript_execution_id, `<typescript_execution:${parent.slice(1, -1)}>`);
	}
	for (const process of rows("shell_processes")) {
		const parent = anchor(process.origin_tool_invocation_id);
		if (!parent) continue;
		assign(process.process_ref, `<process:${parent.slice(1, -1)}>`);
		const notice = captainShellExitNoticeId(String(process.origin_tool_invocation_id));
		if (rows("captain_runtime_notice_deliveries").some(row => row.notice_id === notice)) assign(notice, `<notice:shell:${parent.slice(1, -1)}>`);
	}
	// Failed readiness can return a real ref before any ShellProcess is persisted.
	for (const body of input.snapshot?.nativeFailures.values() ?? []) {
		const payload = isRecord(body.payload) ? body.payload : undefined;
		const shell = isRecord(payload?.structured) ? payload.structured : undefined;
		const parent = anchor(body.tool_invocation_id);
		if (parent && shell?.mode === "background" && typeof body.tool_invocation_id === "string" &&
			shell.process_ref === shellProcessRefForToolInvocation(body.tool_invocation_id)) assign(shell.process_ref, `<process:${parent.slice(1, -1)}>`);
	}
	for (const reminder of rows("reminders")) {
		const parent = anchor(reminder.reminder_id);
		if (!parent) continue;
		const notice = captainScheduledReminderNoticeId(String(reminder.reminder_id));
		if (rows("captain_runtime_notice_deliveries").some(row => row.notice_id === notice)) assign(notice, `<notice:reminder:${parent.slice(1, -1)}>`);
	}
	// A result names the NodeRun visit that produced it (node_results.node_run_id is UNIQUE).
	for (const result of input.snapshot?.nodeResults ?? []) {
		const visit = identities.get(result.node_run_id);
		if (visit?.startsWith("<node_run:")) assign(result.node_result_id, `<node_result:${visit.slice("<node_run:".length)}`);
	}
	const times = new Map<string, string | null>();
	const timeAnchors = new Map<string, Set<string>>();
	const primary: Record<string, string> = { operations: "operation_id", model_calls: "model_call_id", turns: "turn_id", conversations: "conversation_id", actors: "actor_id", flow_runs: "flow_run_id", node_runs: "node_run_id", conversation_items: "item_id", tool_invocations: "tool_invocation_id", node_results: "node_result_id", shell_processes: "process_ref", reminders: "reminder_id" };
	for (const [table, key] of Object.entries(primary)) for (const row of rows(table)) {
		const owner = anchor(row[key]);
		if (!owner) continue;
		for (const [column, value] of Object.entries(row)) if (column.endsWith("_at") && typeof value === "string") {
			const set = timeAnchors.get(value) ?? new Set<string>();
			set.add(`<time:${owner.slice(1, -1)}/${column}>`);
			timeAnchors.set(value, set);
		}
	}
	// A column-only legacy anchor is safe only when it identifies one unambiguous value.
	const uniqueColumns = new Map<string, number>();
	for (const sources of input.snapshot?.times.values() ?? []) if (sources.length === 1) uniqueColumns.set(sources[0]!, (uniqueColumns.get(sources[0]!) ?? 0) + 1);
	for (const [value, sources] of input.snapshot?.times ?? []) {
		if (input.input_text.includes(value)) continue;
		const anchors = timeAnchors.get(value);
		times.set(value, anchors?.size === 1 ? [...anchors][0]! :
			!anchors && sources.length === 1 && uniqueColumns.get(sources[0]!) === 1 ? `<time:${sources[0]}>` : null);
	}

	const workspaces = [...new Set(input.workspaces.flatMap((path) => {
		const forms = [path];
		try {
			forms.push(realpathSync(path));
		} catch {}
		return forms;
	}))];
	const facts = new Map<string, { placeholder: string; kind: string }>();
	for (const [value, placeholder] of identities) facts.set(value, { placeholder, kind: "embedded_identity" });
	for (const [value, placeholder] of times) if (placeholder) facts.set(value, { placeholder, kind: "embedded_time" });
	const roots = ownedRoots(input);
	for (const { root, placeholder } of roots) facts.set(root, { placeholder, kind: "owned_path" });
	for (const [value, placeholder] of grantedPorts(input.artifact_directory)) facts.set(value, { placeholder, kind: "allocated_port" });
	let tokenPrefix = "__NIMBLINGS_DIFF_FACT_";
	while (input.raw_requests?.includes(tokenPrefix) || input.input_text.includes(tokenPrefix)) tokenPrefix += "X";
	const factPattern = literalFactPattern([...facts.keys()]);
	return {
		facts, factPattern, tokens: new Map(), tokenValues: new Map(), tokenPrefix,
		identities,
		reminderTimes: rows("reminders"),
		records: input.snapshot?.records ?? new Map(),
		nativeShells: input.snapshot?.nativeShells ?? new Map(),
		nativeDurationResults: input.snapshot?.nativeDurationResults ?? new Map(),
		nativeFailures: input.snapshot?.nativeFailures ?? new Map(),
		nativeIntrospectionTexts: input.snapshot?.nativeIntrospectionTexts ?? new Map(),
		times,
		workspaces,
		counts: {},
		unanchored: new Set(),
		keptAsInInput: new Set(),
		ambiguousTimes: new Set(),
		knownIdentities: input.snapshot?.identities ?? new Map(),
		inputText: input.input_text,
		workspaceRoots: workspaceRoots(input.workspaces),
		keptWorkspaceSlots: [],
		placeholderCollisions: collisions,
	};
}

/** The given workspace -> <workspace>; its realpath, when different -> <workspace:realpath>. */
function workspaceRoots(paths: readonly string[]): { root: string; placeholder: string }[] {
	const given = paths[0];
	if (!given) return [];
	const roots = [{ root: given, placeholder: "<workspace>" }];
	try {
		const real = realpathSync(given);
		if (real !== given) roots.push({ root: real, placeholder: "<workspace:realpath>" });
	} catch {}
	return roots.sort((left, right) => right.root.length - left.root.length);
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Lossless escape for every workspace slot value: a `<` that starts `<workspace` or `<literal>`
 * gets `<literal>` in front, so text written by the tool never equals a placeholder written here.
 */
function escapeLiterals(text: string): string {
	return text; // Escaping is centralized after all fact replacements; emitted tokens are opaque.
}

/**
 * Applies rule f to every tool:file.write tool_result input item of a parsed request; returns the
 * request unchanged when it has none. Works on copies.
 */
function replaceFileWriteSlots(request: unknown, context: NormalizationContext): unknown {
	if (!isRecord(request) || !Array.isArray(request.input)) return request;
	let changed = false;
	const input = request.input.map((item, index) => {
		const next = replaceFileWriteItem(item, index, context);
		if (next !== item) changed = true;
		return next;
	});
	return changed ? { ...request, input } : request;
}

const SUCCESS_SENTENCE = /^Wrote (\d+) byte\(s\) to (.+)\.$/u;
/** Put in front of a rendered tool:file.write text that is not the product's rendering of its own fields. */
export const UNRECOGNIZED_RENDERING_MARKER = "<unrecognized tool result rendering, kept as written>\n";

/** The generator's whole messages naming the path (filesystem-file-tools.ts fileWriteHandler). */
function fileWriteMessages(path: string, bytes: number | undefined): string[] {
	return [
		...(bytes === undefined ? [] : [`Wrote ${bytes} byte(s) to ${path}.`]),
		`Not a regular file: ${path} (a directory or special file).`,
		`File already exists: ${path}. Pass overwrite: true to replace it, or use tool:file.update for a targeted change.`,
		`File hash mismatch for ${path}: the file changed since the hash you supplied. Read it again with tool:file.read to get the current sha256, then retry.`,
	];
}

/** The rendered tool result (prompts/text.ts toolResultFollowup), rebuilt from the item's own fields. */
function renderFileWriteResult(result: JsonRecord): string {
	const refs = Array.isArray(result.contentRefs) ? result.contentRefs as string[] : [];
	return [
		`Tool: ${String(result.toolId)}`,
		...(typeof result.toolCallId === "string" && result.toolCallId ? [`Tool call id: ${result.toolCallId}`] : []),
		`ok: ${result.ok === true ? "true" : "false"}`,
		...(typeof result.summary === "string" && result.summary ? [`Summary: ${result.summary}`] : []),
		...(result.structured !== undefined && result.structured !== null ? [`Structured: ${JSON.stringify(result.structured)}`] : []),
		...(refs.length > 0 ? [`Content refs: ${refs.join(", ")}`] : []),
		...(typeof result.modelText === "string" && result.modelText ? [`Model text:\n${result.modelText}`] : []),
	].join("\n");
}

function replaceFileWriteItem(item: unknown, index: number, context: NormalizationContext): unknown {
	if (!isRecord(item) || item.kind !== "tool_result" || !isRecord(item.tool_result)) return item;
	const result = item.tool_result;
	if (result.toolId !== "tool:file.write") return item;
	const note = (why: string) => {
		context.keptWorkspaceSlots.push(`input[${index}] ${String(result.toolCallId)}: ${why}`);
	};
	const count = () => {
		context.counts.workspace_path = (context.counts.workspace_path ?? 0) + 1;
	};
	const structured = isRecord(result.structured) ? result.structured : undefined;
	// The shortened form a large success result takes in a request: structured is exactly {"ok":true}.
	const shortened = result.ok === true && structured !== undefined &&
		Object.keys(structured).length === 1 && structured.ok === true;
	const sentence = shortened && typeof result.summary === "string" ? SUCCESS_SENTENCE.exec(result.summary) : null;
	const path = typeof structured?.path === "string" ? structured.path : sentence?.[2];

	// The confirmed path and its placeholder form, or undefined (then every slot is only escaped).
	let replaced: string | undefined;
	if (typeof path === "string") {
		const root = context.workspaceRoots.find(({ root }) => path === root || path.startsWith(`${root}/`));
		const argument = isRecord(result.toolArguments) ? result.toolArguments.path : undefined;
		if (!root) note("the path is outside this attempt's workspace");
		else if (typeof argument !== "string") note("no toolArguments.path");
		else if (!(argument.startsWith("/") ? path === argument : path === `${root.root}/${argument}`)) {
			note("the path does not match toolArguments.path under the workspace");
		} else {
			replaced = `${emit(root.placeholder, context)}${escapeLiterals(path.slice(root.root.length))}`;
		}
	} else if (result.ok === true && structured !== undefined && !shortened && typeof structured.path !== "string") {
		note("structured has no path and is not the shortened {\"ok\":true} form");
	}
	const bytes = typeof structured?.bytes_written === "number" ? structured.bytes_written : sentence ? Number(sentence[1]) : undefined;
	const messages = typeof path === "string" ? fileWriteMessages(path, bytes) : [];
	const replacedMessages = replaced === undefined ? [] : fileWriteMessages(replaced, bytes);
	/** A whole-message slot: the exact generator message with the path replaced, else escaped as written. */
	const message = (value: string, what: string): string => {
		const at = replaced === undefined ? -1 : messages.indexOf(value);
		if (at >= 0) {
			count();
			return replacedMessages[at]!;
		}
		if (replaced !== undefined) note(`${what} is not a whole generator message`);
		return escapeLiterals(value);
	};

	let nextStructured: JsonRecord | undefined;
	if (structured) {
		nextStructured = { ...structured };
		if (typeof structured.path === "string") {
			nextStructured.path = replaced !== undefined && structured.path === path ? replaced : escapeLiterals(structured.path);
			if (nextStructured.path === replaced) count();
		}
		if (typeof structured.diff_inline === "string") {
			const diff = replaceDiffHeader(structured.diff_inline, typeof structured.path === "string" ? structured.path : undefined, replaced);
			if (diff.replaced) count();
			else if (replaced !== undefined) note("diff_inline header is not the fixed four lines naming structured.path");
			nextStructured.diff_inline = diff.text;
		}
	}
	const nextResult: JsonRecord = { ...result, ...(nextStructured ? { structured: nextStructured } : {}) };
	if (typeof result.summary === "string") nextResult.summary = message(result.summary, "summary");
	if (isRecord(result.error) && typeof result.error.message === "string") {
		nextResult.error = { ...result.error, message: message(result.error.message, "error.message") };
	}
	if (typeof result.modelText === "string") {
		// Success: the message itself. Failure (tool-result-projection.ts withVisibleToolStatus): the
		// `Tool execution:` wrapper around the message and the structured JSON.
		const failurePrefix = `Tool execution: ${JSON.stringify({ ok: false })}\n`;
		const failureMessage = result.ok === false && result.modelText.startsWith(failurePrefix) && structured
			? messages.find((candidate) => result.modelText === `${failurePrefix}${candidate}\n${JSON.stringify(structured)}`)
			: undefined;
		if (replaced !== undefined && failureMessage !== undefined) {
			count();
			nextResult.modelText = `${failurePrefix}${replacedMessages[messages.indexOf(failureMessage)]}\n${JSON.stringify(nextStructured)}`;
		} else {
			nextResult.modelText = message(result.modelText, "modelText");
		}
	}
	const nextItem: JsonRecord = { ...item, tool_result: nextResult };
	if (typeof item.text === "string") {
		if (item.text === renderFileWriteResult(result)) {
			nextItem.text = renderFileWriteResult(nextResult);
			if (nextItem.text !== item.text) count();
		} else {
			// Kept word for word behind a marker line: a recognised rendering starts with `Tool: `, so the
			// two branches never write the same text, and neither is encoded twice.
			note("the rendered text is not the product's rendering of this result");
			nextItem.text = `${UNRECOGNIZED_RENDERING_MARKER}${item.text}`;
		}
	}
	return nextItem;
}

/**
 * createTwoFilesPatch (filesystem-tool-support.ts storeFileDiff) writes `Index: P`, a `=` rule,
 * `--- P\tbefore`, `+++ P\tafter`, then the hunks from the first `@@`. By position only: the three
 * file names are replaced when each is exactly the confirmed path, else escaped; anything not in
 * that shape, and every line from the first `@@`, is kept as written.
 */
function replaceDiffHeader(diff: string, path: string | undefined, replaced: string | undefined): { text: string; replaced: boolean } {
	const lines = diff.split("\n");
	const header = /^Index: (.*)$/u.exec(lines[0] ?? "");
	const names = header && lines.length >= 4 && /^=+$/u.test(lines[1]!) ? header[1]! : undefined;
	if (
		names === undefined ||
		lines[2] !== `--- ${names}\tbefore` ||
		lines[3] !== `+++ ${names}\tafter` ||
		(lines.length > 4 && !lines[4]!.startsWith("@@") && lines.slice(4).join("\n") !== "")
	) {
		return { text: diff, replaced: false };
	}
	const exact = replaced !== undefined && names === path;
	const name = exact ? replaced! : escapeLiterals(names);
	return {
		text: [`Index: ${name}`, lines[1]!, `--- ${name}\tbefore`, `+++ ${name}\tafter`, ...lines.slice(4)].join("\n"),
		replaced: exact,
	};
}

type PathPart = string | number;

function normalizeValue(value: unknown, path: readonly PathPart[], context: NormalizationContext): unknown {
	if (Array.isArray(value)) {
		return value.map((entry, index) => normalizeValue(entry, [...path, index], context));
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;

		// Own data properties only: a JSON key named "__proto__" must survive the copy.
		const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		const set = (key: string, value: unknown) => {
			Object.defineProperty(output, key, { value, enumerable: true, writable: true, configurable: true });
		};
		const projectContext = record.layer === "session_project_context";
		for (const [key, child] of Object.entries(record)) {
			const childPath = [...path, key];
			if (typeof child === "string") {
				if (isProvenancePosition(childPath)) {
					set(key, normalizeText(replaceIdentity(child, "provenance", context), context));
				} else if (isInputPolicyIdPosition(childPath)) {
					set(key, normalizeText(replaceEffectiveActorPolicyId(child, context), context));
				} else if (key.endsWith("_id")) {
					set(key, normalizeText(replaceIdentity(child, "json_id", context), context));
				} else if (key.endsWith("_at")) {
					set(key, normalizeText(replaceTime(child, context), context));
				} else if (key === "text" && projectContext) {
					set(key, normalizeText(replaceProjectRoot(child, context), context));
				} else {
					set(key, normalizeText(child, context));
				}
			} else if (key === "port" && typeof child === "number" && context.facts.get(String(child))?.kind === "allocated_port") {
				set(key, emit(typedPort(context.facts.get(String(child))!.placeholder, "number"), context));
			} else {
				set(key, normalizeValue(child, childPath, context));
			}
		}
		return output;
	}
	if (typeof value === "string") return normalizeText(value, context);
	return value;
}

function isProvenancePosition(path: readonly PathPart[]): boolean {
	// request.provenance.<field>, or input[i].provenance.ref
	if (path.length === 2 && path[0] === "provenance") return true;
	return path.length === 4 && path[0] === "input" && typeof path[1] === "number" &&
		path[2] === "provenance" && path[3] === "ref";
}

function isInputPolicyIdPosition(path: readonly PathPart[]): boolean {
	return path.length === 4 && path[0] === "input" && typeof path[1] === "number" &&
		path[2] === "provenance" && path[3] === "policy_id";
}

function replaceEffectiveActorPolicyId(value: string, context: NormalizationContext): string {
	if (!value.startsWith(EFFECTIVE_ACTOR_POLICY_PREFIX)) return value;
	const rest = value.slice(EFFECTIVE_ACTOR_POLICY_PREFIX.length);
	const split = rest.lastIndexOf("_");
	if (split <= 0) return value;
	const placeholder = context.identities.get(rest.slice(0, split));
	if (!placeholder?.startsWith("<actor:")) return value;
	context.counts.policy_id = (context.counts.policy_id ?? 0) + 1;
	return emit(`${EFFECTIVE_ACTOR_POLICY_PREFIX}${placeholder}_<hash>`, context);
}

/** JSON positions inside text: the whole string, or a `Label: <json>` line; plus the Flow notice id. */
function normalizeText(text: string, context: NormalizationContext): string {
	const whole = rewriteJsonText(text, context);
	if (whole !== undefined) return replaceEmbeddedFacts(whole, context);
	let changed = false;
	const lines = text.split("\n").map((line, index) => {
		let next = line;
		if (index === 0 && next.startsWith(RUNTIME_NOTICE_FLOW_PREFIX)) {
			const rest = next.slice(RUNTIME_NOTICE_FLOW_PREFIX.length);
			const word = rest.split(" ", 1)[0] ?? "";
			const replaced = replaceIdentity(word, "flow_notice", context);
			if (replaced !== word) next = `${RUNTIME_NOTICE_FLOW_PREFIX}${replaced}${rest.slice(word.length)}`;
		}
		const json = rewriteLabelledJsonLine(next, context);
		if (json !== undefined) next = json;
		if (next !== line) changed = true;
		return next;
	});
	return replaceEmbeddedFacts(changed ? lines.join("\n") : text, context);
}

function rewriteLabelledJsonLine(line: string, context: NormalizationContext): string | undefined {
	const direct = rewriteJsonText(line, context);
	if (direct !== undefined) return direct;
	const match = /^([A-Za-z][A-Za-z0-9 _-]{0,40}): ([[{].*)$/u.exec(line);
	if (!match) return undefined;
	const rewritten = rewriteJsonText(match[2]!, context);
	return rewritten === undefined ? undefined : `${match[1]}: ${rewritten}`;
}

/**
 * Rewrites values inside a JSON text without reformatting it: only the string
 * tokens containing grounded facts and proven numeric port fields change. Returns undefined when the text is
 * not one complete JSON object or array.
 */
function rewriteJsonText(text: string, context: NormalizationContext): string | undefined {
	const trimmed = text.trim();
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
	try {
		JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	const rewritten = text.replace(
		/"((?:[^"\\]|\\.)*)"(\s*):(\s*)"((?:[^"\\]|\\.)*)"/gu,
		(whole, rawKey: string, gapA: string, gapB: string, rawValue: string) => {
			const key = JSON.parse(`"${rawKey}"`) as string;
			const value = JSON.parse(`"${rawValue}"`) as string;
			let next = value;
			if (key.endsWith("_id")) next = replaceIdentity(value, "json_id", context);
			else if (key.endsWith("_at")) next = replaceTime(value, context);
			if (next === value) return whole;
			return `"${rawKey}"${gapA}:${gapB}${JSON.stringify(next)}`;
		},
	);
	return rewritten.replace(/"((?:[^"\\]|\\.)*)"(?:([\t\n\r ]*):([\t\n\r ]*)(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?))?/gu, (token, rawKey: string, gapA: string | undefined, gapB: string | undefined, number: string | undefined, offset: number) => {
		if (number !== undefined) {
			const fact = context.facts.get(number);
			if (JSON.parse(`"${rawKey}"`) !== "port" || fact?.kind !== "allocated_port") return token;
			context.counts.allocated_port = (context.counts.allocated_port ?? 0) + 1;
			return `"${rawKey}"${gapA}:${gapB}${JSON.stringify(emit(typedPort(fact.placeholder, "number"), context))}`;
		}
		if (/^\s*:/u.test(rewritten.slice(offset + token.length))) return token;
		return replaceJsonStringFacts(token, context);
	});
}

/** Patch matched raw spans only: unrelated escape spellings remain observable. */
function replaceJsonStringFacts(token: string, context: NormalizationContext): string {
	const value = JSON.parse(token) as string;
	const starts: number[] = [];
	let position = 1;
	while (position < token.length - 1) {
		starts.push(position);
		position += token[position] === "\\" ? token[position + 1] === "u" ? 6 : 2 : 1;
	}
	starts.push(position);
	const edits: { start: number; end: number; text: string }[] = [];
	replaceEmbeddedFacts(value, context, (offset, length, replacement) => {
		edits.push({ start: starts[offset]!, end: starts[offset + length]!, text: replacement });
	});
	let output = token;
	for (const edit of edits.reverse()) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
	return output;
}

function replaceIdentity(value: string, position: string, context: NormalizationContext): string {
	const placeholder = context.identities.get(value);
	if (placeholder) {
		context.counts[position] = (context.counts[position] ?? 0) + 1;
		return emit(placeholder, context);
	}
	if (context.knownIdentities.has(value)) {
		(context.inputText.includes(value) ? context.keptAsInInput : context.unanchored).add(value);
	}
	return value;
}

function replaceTime(value: string, context: NormalizationContext): string {
	if (!context.times.has(value)) return value;
	const placeholder = context.times.get(value);
	if (!placeholder) {
		context.ambiguousTimes.add(value);
		return value;
	}
	context.counts.json_time = (context.counts.json_time ?? 0) + 1;
	return emit(placeholder, context);
}

function replaceProjectRoot(text: string, context: NormalizationContext): string {
	let changed = false;
	const lines = text.split("\n").map((line) => {
		if (!line.startsWith(PROJECT_ROOT_PREFIX)) return line;
		const path = line.slice(PROJECT_ROOT_PREFIX.length);
		if (!context.workspaces.includes(path)) return line;
		changed = true;
		context.counts.project_root = (context.counts.project_root ?? 0) + 1;
		return `${PROJECT_ROOT_PREFIX}${emit("<workspace>", context)}`;
	});
	return changed ? lines.join("\n") : text;
}

export function routeCoordinate(route: Route): ReplayRequestCoordinate | null {
	if (
		typeof route.channel_id !== "string" ||
		!Number.isSafeInteger(route.turn_ordinal) ||
		!Number.isSafeInteger(route.call_ordinal)
	) {
		return null;
	}
	return Object.freeze({
		channel_id: route.channel_id,
		turn_ordinal: route.turn_ordinal as number,
		call_ordinal: route.call_ordinal as number,
	});
}

function quoteIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

export function normalizeReplayRequest(request: unknown, context: NormalizationContext): unknown {
	return finish(normalizeValue(replaceFileWriteSlots(replaceNativeDurations(replaceNativeIntrospectionFacts(replaceReminderTimes(request, context), context), context), context), [], context), context);
}

/** Source roots include checkpoint lineage; roles, never request appearance, choose placeholders. */
function ownedRoots(input: { workspaces: readonly string[]; owned_paths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>;
	owned_realpaths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>; artifact_directory?: string | null }) {
	const roots = new Map<string, string>();
	const add = (role: string, root: unknown) => {
		if (typeof root !== "string" || !root.startsWith("/")) return;
		if (!roots.has(root)) roots.set(root, `<${role}>`);
		try { const real = realpathSync(root); if (!roots.has(real)) roots.set(real, `<${role}:realpath>`); } catch {}
	};

	for (const [role, path] of Object.entries(input.owned_paths ?? {})) {
		add(role, path);
		const real = input.owned_realpaths?.[role as "workspace" | "session" | "home" | "tmpdir"];
		if (real && !roots.has(real)) roots.set(real, real === path ? `<${role}>` : `<${role}:realpath>`);
	}
	const lineage = input.artifact_directory ? join(input.artifact_directory, "checkpoint-lineage.json") : null;
	if (lineage && existsSync(lineage)) {
		const data = JSON.parse(readFileSync(lineage, "utf8"));
		for (const role of ["workspace", "session", "home", "tmpdir"]) {
			add(role, data.original_roots?.[role]);
			const real = data.original_realpaths?.[role];
			if (typeof real === "string" && real.startsWith("/") && !roots.has(real)) roots.set(real, real === data.original_roots?.[role] ? `<${role}>` : `<${role}:realpath>`);
		}
	}
	for (const [index, path] of input.workspaces.entries()) if (!roots.has(path)) add(index === 0 ? "workspace" : "workspace:realpath", path);
	return [...roots].map(([root, placeholder]) => ({ root, placeholder })).sort((a, b) => b.root.length - a.root.length);
}

/** Only actually granted ports also declared in the native resource ledger. */
function grantedPorts(directory?: string | null): Map<string, string> {
	const result = new Map<string, string>();
	const file = directory ? join(directory, "resource-cleanup.json") : null;
	if (!file || !existsSync(file)) return result;
	const ledger = JSON.parse(readFileSync(file, "utf8")).ledger;
	const declared: { host: string; port: number; environment_variable?: string }[] = ledger?.declared?.ports ?? [];
	const granted: { host: string; port: number }[] = ledger?.granted?.ports ?? [];
	for (const [index, port] of declared.entries()) {
		if (!Number.isInteger(port.port) || port.port < 1 || !granted.some(grant => grant.host === port.host && grant.port === port.port)) continue;
		result.set(String(port.port), `<port:${port.environment_variable ?? `listener:${index + 1}`}>`);
	}
	return result;
}

/** Factor literal prefixes without changing longest-match priority or refusal boundaries. */
function literalFactPattern(values: readonly string[]): RegExp | null {
	type Node = { terminal: boolean; children: Map<string, Node> };
	const root: Node = { terminal: false, children: new Map() };
	for (const value of values) {
		let node = root;
		for (const char of value) {
			if (!node.children.has(char)) node.children.set(char, { terminal: false, children: new Map() });
			node = node.children.get(char)!;
		}
		node.terminal = true;
	}
	const source = (node: Node): string => {
		const parts = [...node.children].map(([char, child]) => escapeRegExp(char) + source(child));
		if (node.terminal) parts.push("");
		return parts.length === 1 ? parts[0]! : `(?:${parts.join("|")})`;
	};
	return values.length ? new RegExp(source(root), "gu") : null;
}

function escapeRegExp(value: string): string {
	return Array.from(value, char => char.charCodeAt(0) === 92 || ".*+?^${}()|[]".includes(char) ? String.fromCharCode(92) + char : char).join("");
}

/** Opaque intermediate tokens distinguish generated placeholders from authored lookalikes. */
function emit(placeholder: string, context: NormalizationContext): string {
	let token = context.tokens.get(placeholder);
	if (!token) { token = `${context.tokenPrefix}${context.tokens.size}__`; context.tokens.set(placeholder, token); context.tokenValues.set(token, placeholder); }
	return token;
}

function typedPort(placeholder: string, type: "number" | "string"): string {
	return `${placeholder.slice(0, -1)}:${type}>`;
}

function replaceEmbeddedFacts(text: string, context: NormalizationContext, onReplacement?: (offset: number, length: number, replacement: string) => void): string {
	let next = context.factPattern ? text.replace(context.factPattern, (value, offset: number) => {
		const fact = context.facts.get(value)!;
		const following = text[offset + value.length];
		// A known prefix never consumes another root, longer identity or number with the same prefix.
		if (fact.kind === "owned_path" ? following && !/[\/\s"'`),:;\]}]/u.test(following) : following && /[A-Za-z0-9_]/u.test(following)) return value;
		if (offset > 0 && (fact.kind === "owned_path" ? /[A-Za-z0-9_./-]/u : /[A-Za-z0-9_]/u).test(text[offset - 1]!)) return value;
		context.counts[fact.kind] = (context.counts[fact.kind] ?? 0) + 1;
		const replacement = emit(fact.kind === "allocated_port" ? typedPort(fact.placeholder, "string") : fact.placeholder, context);
		onReplacement?.(offset, value.length, replacement);
		return replacement;
	}) : text;

	return next;
}


function finish(value: unknown, context: NormalizationContext): unknown {
	if (typeof value === "string") {
		let text = value.replace(/<(?=workspace|tmpdir|(?:session|home)(?:>|:)|literal>|(?:actor|conversation|turn|model_call|operation|flow_run|node_run|node_result|item|tool_invocation|process|notice|typescript_execution|command|time|port):|duration_ms>)/gu, "<literal><");
		text = text.replace(new RegExp(`${context.tokenPrefix}[0-9]+__`, "gu"), token => context.tokenValues.get(token) ?? token);
		return text;
	}
	if (Array.isArray(value)) return value.map(child => finish(child, context));
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, finish(child, context)]));
	return value;
}

/** Duration facts belong to native structured results, never arbitrary JSON in program output. */
function replaceNativeDurations(request: unknown, context: NormalizationContext): unknown {
	if (!isRecord(request) || !Array.isArray(request.input)) return request;
	return { ...request, input: request.input.map(item => {
		if (!isRecord(item) || !isRecord(item.tool_result) || !isRecord(item.tool_result.structured)) return item;
		const result = item.tool_result, structured = result.structured as JsonRecord;
		const source = isRecord(item.provenance) && typeof item.provenance.ref === "string"
			? context.nativeDurationResults.get(item.provenance.ref) : undefined;
		if (!source || source.toolId !== result.toolId || typeof source.structured.duration_ms !== "number" || !Number.isFinite(source.structured.duration_ms)) return item;
		const normalized = { ...structured };
		if (structured.duration_ms === source.structured.duration_ms) {
			normalized.duration_ms = emit("<duration_ms>", context);
			context.counts.duration_ms = (context.counts.duration_ms ?? 0) + 1;
		}
		const json = JSON.stringify(structured), nextJson = JSON.stringify(normalized);
		let modelText = typeof result.modelText === "string" ? result.modelText : undefined;
		if (typeof modelText === "string") {
			// The whole native JSON body is a slot; an equal substring in program
			// stdout is not. Shell output is authenticated separately below.
			const jsonPrefix = nativeToolPrefix(result, structured, modelText);
			if (modelText === json) modelText = nextJson;
			else if (jsonPrefix && modelText === jsonPrefix + json) modelText = jsonPrefix + nextJson;
			const failure = result.toolId === "tool:shell.exec" && result.ok === false && isRecord(item.provenance) && typeof item.provenance.ref === "string"
				? context.nativeFailures.get(item.provenance.ref) : undefined;
			const payload = failure && isRecord(failure.payload) ? failure.payload : undefined;
			if (payload && typeof payload.summary === "string" && payload.summary === result.summary && JSON.stringify(payload.structured) === json) {
				const prefix = nativeToolPrefix(result, structured, modelText);
				const body = (value: unknown) => `${payload.summary}\n${JSON.stringify({ summary: payload.summary, error: failure!.error, result: value }, null, 2)}`;
				if (prefix && modelText === prefix + body(structured)) modelText = prefix + body(normalized);
			}
			// Projection may omit the visible metric. Its exact result-item provenance
			// still names the stored native shell payload; never infer a duration from text.
			const stored = isRecord(item.provenance) && typeof item.provenance.ref === "string" && result.toolId === "tool:shell.exec"
				? context.nativeShells.get(item.provenance.ref) : undefined;
			const shell = result.toolId === SHELL_EXEC_TOOL_ID ? source.structured : stored;
			if (shell && typeof shell.duration_ms === "number" && typeof shell.exit_code === "number" &&
				typeof shell.stdout_bytes === "number" && typeof shell.stderr_bytes === "number") {
				const metadata: JsonRecord = { ok: result.ok };
				for (const key of ["truncated", "text_truncated", "model_text_truncated"]) if (structured[key] === true) metadata[key] = true;
				for (const key of ["status", "readiness", "process_ref", "tool_arguments_omitted", "content_refs_omitted", "model_projection"])
					if (structured[key] !== undefined) metadata[key] = structured[key];
				const nativePrefix = `Tool execution: ${JSON.stringify(metadata)}\n`;
				const prefix = modelText.startsWith(nativePrefix) ? nativePrefix : "";
				const body = modelText.slice(prefix.length), boundary = body.indexOf("\nOutput:\n");
				if (boundary >= 0) {
					const original = shellModelText({ exitCode: shell.exit_code,
						signal: typeof shell.signal === "string" ? shell.signal : null,
						durationMs: shell.duration_ms, timedOut: shell.timed_out === true,
						...(isRecord(result.toolArguments) && typeof result.toolArguments.timeout_ms === "number" ? { timeoutMs: result.toolArguments.timeout_ms } : {}),
						output: { text: body.slice(boundary + "\nOutput:\n".length),
							bytes: shell.stdout_bytes + shell.stderr_bytes,
							truncated: shell.stdout_truncated === true || shell.stderr_truncated === true } });
					if (body === original) {
						const line = `Wall time: ${(Math.round(shell.duration_ms / 100) / 10).toFixed(1)} seconds`;
						modelText = prefix + body.slice(0, boundary).replace(line, `Wall time: ${emit("<duration_ms>", context)} seconds`) + body.slice(boundary);
					}
				}
			}
		}
		const nextResult = { ...result, structured: normalized, ...(typeof modelText === "string" ? { modelText } : {}) };
		let text = typeof item.text === "string" ? item.text : undefined;
		if (typeof text === "string") {
			if (text === renderFileWriteResult(result)) text = renderFileWriteResult(nextResult);
			else {
				// These exact native rendering slots have a source in this same result. Unknown trailers stay.
				text = text.replace(`Structured: ${json}`, `Structured: ${nextJson}`);
				if (typeof result.modelText === "string" && typeof modelText === "string") text = text.replace(`Model text:\n${result.modelText}`, `Model text:\n${modelText}`);
			}
		}
		return { ...item, tool_result: nextResult, ...(typeof text === "string" ? { text } : {}) };
	}) };
}

/** Normalize typed behavioral fields only after proving their actual row and native rendering. */
function replaceNativeIntrospectionFacts(request: unknown, context: NormalizationContext): unknown {
	if (!isRecord(request) || !Array.isArray(request.input)) return request;
	return { ...request, input: request.input.map(item => {
		if (!isRecord(item) || !isRecord(item.tool_result)) return item;
		const result = item.tool_result, original = result.structured;
		if (!isRecord(original) || original.kind !== "introspection.result" || !isRecord(original.data) ||
			!((result.toolId === "tool:introspection.query" && original.domain === "query") ||
				(result.toolId === "tool:introspection.flow" && original.domain === "flow"))) return item;
		const normalized = structuredClone(original) as JsonRecord;
		const data = original.data, nextData = normalized.data as JsonRecord;
		type Edit = { column: string; source: string; replacement: string };
		type Slot = { source: JsonRecord; target: JsonRecord; prefix?: string; idLabel: string; id: string; edits: Edit[] };
		const slots: Slot[] = [];
		const add = (source: unknown, target: unknown, table: string, field: string, key: string, prefix?: string) => {
			if (!isRecord(source) || !isRecord(target) || typeof source[field] !== "string") return;
			const id = source[field] as string, owner = context.identities.get(id);
			const row = context.records.get(table)?.find(row => row[key] === id);
			const edits: Edit[] = [];
			if (row && owner) for (const [column, value] of Object.entries(source)) {
				if (!column.endsWith("_at") || typeof value !== "string" || row[column] !== value || context.inputText.includes(value)) continue;
				const replacement = emit(`<time:${owner.slice(1, -1)}/${column}>`, context);
				target[column] = replacement;
				edits.push({ column, source: value, replacement });
				context.counts.native_introspection_time = (context.counts.native_introspection_time ?? 0) + 1;
			}
			// query/tools is a native operation summary. Its metric is derived by the
			// production duration() helper; a NodeResult's value is arbitrary business JSON.
			if (table === "operations" && row && owner && typeof source.duration_ms === "number" && Number.isFinite(source.duration_ms)) {
				const start = row.started_at ?? row.created_at, end = row.terminal_at;
				if (typeof start === "string" && typeof end === "string" && source.duration_ms >= 0 && Date.parse(end) - Date.parse(start) === source.duration_ms) {
					const replacement = emit("<duration_ms>", context);
					target.duration_ms = replacement;
					edits.push({ column: "duration_ms", source: String(source.duration_ms), replacement });
					context.counts.duration_ms = (context.counts.duration_ms ?? 0) + 1;
				}
			}
			slots.push({ source, target, prefix, idLabel: field.replaceAll("_", " "), id, edits });
		};
		const rows = (source: unknown, target: unknown, table: string, field: string, key: string, indent: string) => {
			if (Array.isArray(source) && Array.isArray(target)) source.forEach((row, index) => add(row, target[index], table, field, key, `${indent}${index + 1}. `));
		};
		if (original.domain === "query" && original.view === "agents") rows(data.items, nextData.items, "actors", "actor_id", "actor_id", "  ");
		if (original.domain === "query" && original.view === "tools") rows(data.items, nextData.items, "operations", "tool_invocation_id", "operation_id", "  ");
		if (original.domain === "query" && original.view === "events" && Array.isArray(data.items) && Array.isArray(nextData.items)) {
			const targets = nextData.items;
			data.items.forEach((source, index) => {
				const target = targets[index];
				if (!isRecord(source) || !isRecord(target) || !Number.isSafeInteger(source.event_seq) || typeof source.occurred_at !== "string" || context.inputText.includes(source.occurred_at)) return;
				const id = typeof source.subject_id === "string" ? source.subject_id : source.operation_id;
				const owner = typeof id === "string" ? context.identities.get(id) : undefined;
				const actual = context.records.get("events")?.find(row => ["event_seq", "event_type", "subject_kind", "subject_id", "operation_id", "occurred_at"].every(key => row[key] === source[key]));
				if (!owner || !actual) return;
				const replacement = emit(`<time:${owner.slice(1, -1)}/event:${source.event_seq}:${source.event_type}/occurred_at>`, context);
				target.occurred_at = replacement;
				slots.push({ source, target, prefix: `  ${index + 1}. `, idLabel: "event seq", id: String(source.event_seq), edits: [{ column: "occurred_at", source: source.occurred_at, replacement }] });
				context.counts.native_introspection_time = (context.counts.native_introspection_time ?? 0) + 1;
			});
		}
		if (original.domain === "flow" && original.view === "results") rows(data.items, nextData.items, "node_results", "node_result_id", "node_result_id", "  ");
		if (original.domain === "flow" && original.view === "summary") {
			add(data, nextData, "flow_runs", "flow_run_id", "flow_run_id");
			if (isRecord(data.current_nodes) && isRecord(nextData.current_nodes)) rows(data.current_nodes.items, nextData.current_nodes.items, "node_runs", "node_run_id", "node_run_id", "    ");
		}
		const grepEdits = original.domain === "query" ? replaceGrepTimes(data, nextData, original.view, context) : [];
		if (JSON.stringify(original) === JSON.stringify(normalized)) return item;
		let modelText = typeof result.modelText === "string" ? result.modelText : undefined;
		if (modelText !== undefined) {
			const prefix = nativeToolPrefix(result, original, modelText), body = modelText.slice(prefix.length);
			const render = (value: JsonRecord) => formatIntrospectionModelText(value as Parameters<typeof formatIntrospectionModelText>[0]);
			if (body === render(original)) modelText = prefix + render(normalized);
			else if (isRecord(item.provenance) && typeof item.provenance.ref === "string" && context.nativeIntrospectionTexts.get(item.provenance.ref) === body) {
				let native = body;
				const lines = native.split("\n");
				for (const edit of grepEdits) {
					const starts = nativeSlotLines(lines, `  ${edit.index + 1}. `, "object id", edit.id);
					if (starts.length !== 1) continue;
					const start = starts[0]!;
					let end = start + 1;
					while (end < lines.length && lines[end]!.startsWith("    ")) end++;
					const render = (line: JsonRecord) => formatIntrospectionValue({ lines: [line] } as Parameters<typeof formatIntrospectionValue>[0], "      ");
					const before = render(edit.source), after = render(edit.target);
					const matches = lines.flatMap((line, index) => index > start && index < end && line === before ? [index] : []);
					if (matches.length === 1) lines[matches[0]!] = after;
				}
				for (const slot of slots) {
					if (!slot.prefix) {
						for (const edit of slot.edits) {
							const before = `${edit.column.replaceAll("_", " ")}: ${edit.source}`;
							const matches = lines.flatMap((line, index) => line === before ? [index] : []);
							if (matches.length === 1) lines[matches[0]!] = `${edit.column.replaceAll("_", " ")}: ${edit.replacement}`;
						}
						continue;
					}
					const matches = nativeSlotLines(lines, slot.prefix, slot.idLabel, slot.id);
					if (matches.length !== 1) continue;
					let line = lines[matches[0]!]!;
					for (const edit of slot.edits) {
						const at = nativeFieldOffset(line, slot.prefix, edit.column.replaceAll("_", " "), edit.source);
						if (at !== null) line = line.slice(0, at) + edit.replacement + line.slice(at + edit.source.length);
					}
					lines[matches[0]!] = line;
				}
				modelText = prefix + lines.join("\n");
			}
		}
		const text = typeof item.text === "string" && typeof result.modelText === "string" && modelText !== undefined
			? item.text.replace(`Model text:\n${result.modelText}`, `Model text:\n${modelText}`).replace(`Structured: ${JSON.stringify(original)}`, `Structured: ${JSON.stringify(normalized)}`) : item.text;
		return { ...item, tool_result: { ...result, structured: normalized, ...(modelText !== undefined ? { modelText } : {}) }, ...(text !== undefined ? { text } : {}) };
	}) };
}

/** Grep text is a native row projection, never a license to parse program text as time. */
function replaceGrepTimes(data: JsonRecord, nextData: JsonRecord, view: unknown, context: NormalizationContext) {
	const edits: { index: number; id: string; source: JsonRecord; target: JsonRecord }[] = [];
	if ((view !== "tools" && view !== "spawns") || !Array.isArray(data.matches) || !Array.isArray(nextData.matches)) return edits;
	const targets = nextData.matches;
	data.matches.forEach((match, index) => {
		const target = targets[index];
		if (!isRecord(match) || !isRecord(target) || typeof match.object_id !== "string" || !Array.isArray(match.lines) || !Array.isArray(target.lines)) return;
		const id = match.object_id, owner = context.identities.get(id);
		if (!owner) return;
		let times: Record<string, unknown> | undefined;
		if (view === "tools") times = context.records.get("operations")?.find(row => row.operation_id === id);
		else {
			const spawn = context.records.get("agent_spawns")?.find(row => row.agent_spawn_id === id);
			const events = spawn ? context.records.get("events")?.filter(row => row.subject_kind === "turn" && row.subject_id === spawn.child_turn_id) ?? [] : [];
			const ready = events.filter(row => row.event_type === "turn.ready")
				.reduce<Record<string, unknown> | undefined>((first, row) => !first || Number(row.event_seq) < Number(first.event_seq) ? row : first, undefined);
			// Same projections as the native snapshot reader: MIN running time and
			// the latest terminal event. Only the exact owned field value can match.
			const running = events.filter(row => row.event_type === "turn.running" && typeof row.occurred_at === "string")
				.reduce<Record<string, unknown> | undefined>((first, row) => !first || String(row.occurred_at) < String(first.occurred_at) ? row : first, undefined);
			const terminal = events.filter(row => row.event_type === "turn.terminal")
				.reduce<Record<string, unknown> | undefined>((last, row) => !last || Number(row.event_seq) > Number(last.event_seq) ? row : last, undefined);
			times = { created_at: ready?.occurred_at, child_started_at: running?.occurred_at, child_terminal_at: terminal?.occurred_at };
		}
		if (!times) return;
		for (let n = 0; n < match.lines.length; n++) {
			const source = match.lines[n], next = target.lines[n];
			if (!isRecord(source) || !isRecord(next)) continue;
			for (const [column, value] of Object.entries(times)) {
				if (!column.endsWith("_at") || typeof value !== "string" || context.inputText.includes(value) || source.text !== `${column.replaceAll("_", " ")}: ${value}`) continue;
				next.text = `${column.replaceAll("_", " ")}: ${emit(`<time:${owner.slice(1, -1)}/${view === "spawns" && column === "created_at" ? "spawn_admitted_at" : column}>`, context)}`;
				edits.push({ index, id, source, target: next });
				context.counts.native_introspection_time = (context.counts.native_introspection_time ?? 0) + 1;
			}
		}
	});
	return edits;
}

function nativeSlotLines(lines: readonly string[], prefix: string, label: string, value: string): number[] {
	// Scalar command/summary strings can contain newlines. The identity may be on
	// a continuation line; the authenticated saved body must contain it exactly once.
	return lines.flatMap((line, index) => nativeFieldOffset(line, prefix, label, value) !== null ? [index] : []);
}

/** A native scalar field must have one unambiguous boundary, not just occur in prose. */
function nativeFieldOffset(line: string, prefix: string, label: string, value: string): number | null {
	const text = `${label}: ${value}`, positions: number[] = [];
	for (let at = line.indexOf(text); at >= 0; at = line.indexOf(text, at + text.length)) {
		const end = at + text.length;
		if ((at === prefix.length || line.slice(at - 3, at) === " · ") && (end === line.length || line.slice(end, end + 3) === " · ")) positions.push(at + label.length + 2);
	}
	return positions.length === 1 ? positions[0]! : null;
}

/** Same metadata order as tool-result-projection.ts; unmatched text stays unchanged. */
function nativeToolPrefix(result: JsonRecord, structured: JsonRecord, text: string): string {
	const metadata: JsonRecord = { ok: result.ok };
	for (const key of ["truncated", "text_truncated", "model_text_truncated"]) if (structured[key] === true) metadata[key] = true;
	for (const key of [...(result.toolId === "tool:shell.exec" ? ["status", "readiness", "process_ref"] : []), "tool_arguments_omitted", "content_refs_omitted", "model_projection"])
		if (structured[key] !== undefined) metadata[key] = structured[key];
	const prefix = `Tool execution: ${JSON.stringify(metadata)}\n`;
	return text.startsWith(prefix) ? prefix : "";
}

/** A reminder can become due in the same millisecond as its outcome. Native renderers name
 * which column they mean; never pick one of several unrelated timestamp sources globally. */
function replaceReminderTimes(request: unknown, context: NormalizationContext): unknown {
	if (!isRecord(request) || !Array.isArray(request.input)) return request;
	const replace = (value: unknown, source: string, placeholder: string): unknown => {
		if (typeof value === "string") return value.split(source).join(emit(placeholder, context));
		if (Array.isArray(value)) return value.map(child => replace(child, source, placeholder));
		if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child, source, placeholder)]));
		return value;
	};
	return { ...request, input: request.input.map(item => {
		if (!isRecord(item)) return item;
		const result = isRecord(item.tool_result) ? item.tool_result : undefined;
		const data = isRecord(result?.structured) ? result.structured : undefined;
		if (result?.toolId === "tool:captain.reminder_set" && typeof data?.reminder_id === "string") {
			const row = context.reminderTimes.find(row => row.reminder_id === data.reminder_id);
			const owner = context.identities.get(data.reminder_id);
			if (row && owner && typeof row.due_at === "string" && data.due_at === row.due_at)
				return replace(item, row.due_at, `<time:${owner.slice(1, -1)}/due_at>`);
		}
		if (typeof item.text === "string") for (const row of context.reminderTimes) {
			const owner = typeof row.reminder_id === "string" ? context.identities.get(row.reminder_id) : undefined;
			if (owner && typeof row.created_at === "string" && item.text.startsWith(`[Runtime notice, not a user message] Reminder ${row.reminder_id} (set at ${row.created_at} for `))
				return replace(item, row.created_at, `<time:${owner.slice(1, -1)}/created_at>`);
		}
		return item;
	}) };
}
