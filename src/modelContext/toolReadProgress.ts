import { renderBoundedToolResultFollowup } from "./toolResultProjection";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { sortedJson, type JsonValue } from "../core";
import { TOOL_READ_PROGRESS_PROMPT } from "../prompts";
import { contextToolResultSource, markToolResultBatch, markRequiredContextItem, toolResultBatch, toolResultSettledAt } from "./historyCompactionMetadata";
import type { ModelInputItem, ModelRequest, ToolResultFollowupSnapshot } from "./types";

const READ_TOOLS = new Set([
	"tool:file.read", "tool:search.glob", "tool:search.grep",
	"tool:introspection.graph", "tool:introspection.flow", "tool:introspection.query", "tool:introspection.overview",
]);
const WINDOW = 12;
const THRESHOLD = 5;
const PENDING_INTERVAL_MS = 1_000;
const PENDING_STATES = new Set(["starting", "queued", "running", "waiting", "waiting_agent", "waiting_input", "waiting_tool", "pausing", "paused", "needs_recovery"]);
type Observation = {
	key: string; target: string; version?: string; fingerprint: string;
	toolId: string; source: ToolResultFollowupSnapshot; pending: boolean;
};
type Counter = Observation & { count: number; time?: number };

/** Caller supplies ONLY the current logical task's actual settled followups.
 * No global state, new DB facts, provider output, cached execution or admission changes.
 * Batch identity and settlement time come from runtime metadata, never tool arguments.
 */
export function renderToolReadProgressWarning(results: readonly ToolResultFollowupSnapshot[], alreadyProjected = false): ModelInputItem[] {
	const batches = recentBatches(results);
	const counts = new Map<string, Counter>();
	const versions = new Map<string, string>();
	let candidates: Counter[] = [];
	for (const batch of batches) {
		candidates = [];
		const observed = new Map<string, Observation>();
		for (const source of batch) {
			invalidateWrites(source, counts, versions);
			if (!READ_TOOLS.has(source.toolId)) continue; // Shell is never inspected.
			if (!source.ok) {
				// Existing failure protection owns errors. Do not bridge a failed read.
				invalidateFailure(source, counts);
				continue;
			}
			const observation = observe(source, alreadyProjected);
			if (observation) observed.set(observation.key, observation);
		}
		for (const value of observed.values()) {
			if (value.version && versions.get(value.target) !== value.version) {
				for (const [key, prior] of counts) if (prior.target === value.target) counts.delete(key);
				versions.set(value.target, value.version);
			}
			const prior = counts.get(value.key);
			const time = toolResultSettledAt(value.source);
			const gap = time !== undefined && prior?.time !== undefined ? time - prior.time : undefined;
			// Slow model responses are not evidence of progress. Only an actual pending
			// status permits spaced polling; arbitrary File/Graph reads get no time exemption.
			const spaced = value.pending && gap !== undefined && gap >= PENDING_INTERVAL_MS;
			// Unknown timestamps on a pending status are insufficient evidence of excessive polling.
			const uncertainWait = value.pending && gap === undefined;
			const count = prior?.fingerprint === value.fingerprint && !spaced && !uncertainWait ? prior.count + 1 : 1;
			const current = { ...value, count, time };
			counts.set(value.key, current);
			if (count >= THRESHOLD) candidates.push(current);
		}
	}
	// Only warn if the latest decision still repeats. One instruction per request;
	// it is rebuilt, not appended to Conversation history or the input queue. It is a
	// trailing user message, not part of the instructions: its text changes between
	// calls, and inside the instructions it would break the provider prompt cache for
	// everything that follows. Builders place it after the history and tool results.
	const repeat = candidates.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))[0];
	if (!repeat) return [];
	return [markRequiredContextItem({
		kind: "instruction", role_hint: "user", layer: "actor_definition", priority: 2,
		...TOOL_READ_PROGRESS_PROMPT(repeat.toolId, repeat.count >= 10 ? 10 : THRESHOLD),
		provenance: { component: "llm-context", ref: "runtime-tool-read-progress" },
	})];
}

function recentBatches(results: readonly ToolResultFollowupSnapshot[]): ToolResultFollowupSnapshot[][] {
	const selected = new Map<string, ToolResultFollowupSnapshot[]>();
	for (let index = results.length - 1; index >= 0; index--) {
		const source = results[index];
		if (!source) continue;
		const batch = toolResultBatch(source);
		// Old fixtures/history without producing ModelCall lineage cannot establish distinct decisions.
		if (!batch) continue;
		if (!selected.has(batch)) {
			if (selected.size === WINDOW) break;
			selected.set(batch, []);
		}
		selected.get(batch)?.push(source);
	}
	return [...selected.values()].reverse().map(batch => batch.reverse());
}

function observe(source: ToolResultFollowupSnapshot, alreadyProjected: boolean): Observation | undefined {
	const args = object(source.toolArguments);
	const result = object((alreadyProjected ? source : renderBoundedToolResultFollowup(source).followup).structured);
	let selection: JsonValue, payload: JsonValue, target: string, version: string | undefined;
	let pending = false;
	if (source.toolId === "tool:file.read") {
		if (typeof result.path !== "string" || !isAbsolute(result.path) || typeof result.sha256 !== "string" || !result.range) return;
		target = `file:${resolve(result.path)}`;
		version = result.sha256;
		selection = { path: target, range: result.range };
		payload = { sha256: version, range: result.range, preview: result.preview ?? "", size_bytes: result.size_bytes ?? null };
	} else if (source.toolId.startsWith("tool:search.")) {
		if (typeof result.effective_cwd !== "string" || !isAbsolute(result.effective_cwd)) return;
		target = `search:${resolve(result.effective_cwd)}`;
		selection = { ...omit(args, ["reason", "cwd"]), cwd: target };
		payload = omit(result, ["duration_ms", "search_backend"]);
	} else {
		if (result.kind !== "introspection.result" || result.domain !== source.toolId.slice("tool:introspection.".length)) return;
		const data = object(result.data);
		target = `inspect:${source.toolId}:${String(data.graph_id ?? data.flow_run_id ?? args.graph_id ?? args.flow_run_id ?? "")}`;
		selection = omit(args, ["reason", "max_output_tokens"]);
		if (result.domain === "graph" && typeof data.graph_id === "string") {
			const revision = data.graph_preview_id ?? data.graph_version_id;
			// Each immutable Graph revision keeps its own selection counter. Switching
			// between already-read historical revisions must not erase an A/B/A loop.
			selection = { ...omit(args, ["reason", "max_output_tokens", "graph_preview_id", "graph_version_id"]), graph_id: data.graph_id, revision: revision ?? null };
		}
		if (result.domain === "flow" && typeof data.flow_run_id === "string") {
			selection = { ...omit(args, ["reason", "max_output_tokens", "current"]), flow_run_id: data.flow_run_id };
		}
		// Only the declared transport clock is omitted. Never recursively strip timestamps,
		// IDs or fields from user JSON, variable values or recorded tool results.
		payload = omit(result, ["snapshot_event_seq", "output", "model_projection"]);
		if (args.grep) {
			selection = {...object(selection),grep:omit(object(args.grep),["max_matches","context_lines"])};
		}
		if (hasReturnedCoordinates(data)) {
			const selectors = object(selection);
			const read = object(selectors.read);
			// Requested range/budget is not progress when the actual returned span is identical.
			const retainedRead = omit(read,["start_line","max_lines","start_char","max_chars"]);
			selection = {...omit(selectors,["read"]), ...(Object.keys(retainedRead).length ? {read:retainedRead}:{})};
		}
		pending = statusReadPending(result);
	}
	return { key: digest([source.toolId, selection]), target, version, fingerprint: digest(payload), toolId: source.toolId, source, pending };
}

function statusReadPending(result: Record<string, JsonValue>): boolean {
	const domain = result.domain, view = result.view, data = object(result.data);
	if (!((domain === "flow" && ["summary", "nodes"].includes(String(view))) ||
		(domain === "query" && ["agents", "turns", "operations"].includes(String(view))))) return false;
	const rows = Array.isArray(data.items) ? data.items.map(object) : [object(data.operation ?? data.turn ?? data.agent ?? result.data)];
	return rows.some(row => PENDING_STATES.has(String(row.status ?? row.operation_status ?? row.turn_status)) ||
		(domain === "query" && view === "agents" && typeof row.active_turn_id === "string"));
}

function invalidateFailure(source: ToolResultFollowupSnapshot, counts: Map<string, Counter>): void {
	const result = object(source.structured), args = object(source.toolArguments);
	const path = result.path ?? args.path;
	const cwd = result.effective_cwd ?? result.cwd ?? args.cwd;
	const graph = args.graph_id;
	for (const [key, prior] of counts) {
		if (prior.toolId !== source.toolId) continue;
		const priorArgs = object(prior.source.toolArguments);
		const exactArguments = digest(omit(priorArgs, ["reason"])) === digest(omit(args, ["reason"]));
		const sameTarget = source.toolId === "tool:file.read" && typeof path === "string" && isAbsolute(path) && prior.target === `file:${resolve(path)}` ||
			source.toolId.startsWith("tool:search.") && typeof cwd === "string" && isAbsolute(cwd) && prior.target === `search:${resolve(cwd)}` &&
				digest(omit(priorArgs, ["reason", "cwd"])) === digest(omit(args, ["reason", "cwd"])) ||
			source.toolId === "tool:introspection.graph" && typeof graph === "string" && prior.target === `inspect:tool:introspection.graph:${graph}`;
		if (exactArguments || sameTarget) counts.delete(key);
	}
}

function invalidateWrites(source: ToolResultFollowupSnapshot, counts: Map<string, Counter>, versions: Map<string, string>): void {
	if (!source.ok || !["tool:file.write", "tool:file.update", "tool:graph.update", "tool:graph.restore"].includes(source.toolId)) return;
	const result = object(source.structured), args = object(source.toolArguments);
	const paths: string[] = [];
	if (["tool:file.write", "tool:file.update"].includes(source.toolId) && typeof result.path === "string") paths.push(resolve(result.path));
	// A graph.update that repairs a rejected candidate names no graph_id; the saved result does.
	const graph = ["tool:graph.update", "tool:graph.restore"].includes(source.toolId) ? args.graph_id ?? result.graph_id : undefined;
	for (const [key, prior] of counts) {
		const affected = paths.some(path => prior.target === `file:${path}` ||
			(prior.target.startsWith("search:") && within(prior.target.slice(7), path))) ||
			(typeof graph === "string" && prior.target === `inspect:tool:introspection.graph:${graph}`);
		if (affected) { counts.delete(key); versions.delete(prior.target); }
	}
}

function within(root: string, path: string): boolean { const part = relative(root, path); return part === "" || (!part.startsWith("..") && !isAbsolute(part)); }
function object(value: JsonValue | undefined): Record<string, JsonValue> { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function omit(value: Record<string, JsonValue>, keys: string[]): Record<string, JsonValue> { return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))); }
function digest(value: JsonValue): string { return createHash("sha256").update(sortedJson(value)).digest("hex"); }

function hasReturnedCoordinates(value: JsonValue): boolean {
	if (Array.isArray(value)) return value.some(hasReturnedCoordinates);
	if (!value || typeof value !== "object") return false;
	if (value.available === true) return typeof value.start_char === "number" || Array.isArray(value.lines);
	return Object.values(value).some(hasReturnedCoordinates);
}

const readProgressScopes = new WeakMap<ModelInputItem, readonly ToolResultFollowupSnapshot[]>();
/** Scope stays on an existing fixed input item through model selection and compaction. */
export function registerReadProgressScope(request:ModelRequest, sources:readonly ToolResultFollowupSnapshot[]):void {
	const anchor = request.input.find((item)=>item.layer === "base_instructions") ?? request.input[0];
	if (anchor) readProgressScopes.set(anchor,sources);
}
export function refreshProjectedReadProgress(request:ModelRequest):ModelRequest {
	const scope = request.input.map((item)=>readProgressScopes.get(item)).find((value)=>value !== undefined);
	if (!scope) return request;
	const visible = new Map<ToolResultFollowupSnapshot,ToolResultFollowupSnapshot>();
	for (const unit of request.input) {
		const source = contextToolResultSource(unit);
		if (source && unit.tool_result) visible.set(source,unit.tool_result);
	}
	const results = scope.flatMap((source)=> {
		const projection = visible.get(source);
		return projection ? [markToolResultBatch({...projection},toolResultBatch(source),toolResultSettledAt(source))] : [];
	});
	const next = renderToolReadProgressWarning(results,true);
	const input = request.input.filter((item)=>item.provenance?.ref !== "runtime-tool-read-progress");
	// Re-rendered after projection, still as the last item so the cached prefix stays intact.
	input.push(...next);
	return {...request,input};
}
