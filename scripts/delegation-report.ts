#!/usr/bin/env bun
/**
 * Read-only Tier-1 objective delegation telemetry report from a Nimblings Session SQLite database.
 *
 * Reports verifiable runtime facts without subjective scoring weights:
 *   - Spawn counts, modes (foreground/background), targets (teammate/nimbling), and refusals
 *   - True wall-clock concurrency across child Turns (sweep-line overlap and peak concurrency)
 *   - Cross-actor file write conflicts
 *   - Pre-spawn parent reads, same-version read overlaps, and post-child parent reinspection
 *   - Per-child substantive tool work and handoff compression ratio (raw tool bytes / reply bytes)
 *   - Total input/cached/output tokens, real provider prompt-cache hit rate, and wall-clock time
 *   - Optional --compare mode against a baseline or direct-execution (spawns=0) session DB
 *
 * Usage:
 *   bun scripts/delegation-report.ts <session.sqlite> [options]
 *
 * Options:
 *   --compare <baseline.sqlite>        Compare candidate DB against a baseline/direct DB
 *   --exclude-turns <id1,id2,...>      Exclude turn IDs (e.g. pre-checkpoint setup turns)
 *   --after-turn <turn_id>             Include only turns created strictly after <turn_id>
 *   --shared-read-ignore <p1,p2,...>   Exclude known shared contract/type files from overlap totals
 *   --json                             Emit structured JSON instead of human-readable text
 *   --help                             Show this help message
 */

import { Database } from "bun:sqlite";
import { win32 } from "node:path";

export type SpawnTelemetry = {
	agent_spawn_id: string | null;
	tool_invocation_id: string;
	admitted: boolean;
	error_code: string | null;
	mode: "foreground" | "background";
	target_kind: string;
	target_teammate_id: string | null;
	prompt_chars: number;
	child_turn_id: string | null;
	child_actor_id: string | null;
	child_actor_kind: string | null;
	child_teammate_id: string | null;
	child_status: string | null;
	child_model_calls: number;
	child_tool_calls: number;
	child_substantive_tool_calls: number;
	child_shell_exec_calls: number;
	child_read_files: string[];
	child_read_bytes: number;
	child_write_files: string[];
	child_raw_tool_output_bytes: number;
	child_result_chars: number;
	handoff_compression_ratio: number | null;
	child_input_tokens: number;
	child_cached_tokens: number;
	child_output_tokens: number;
	child_started_ms: number | null;
	child_terminal_ms: number | null;
	child_wall_ms: number;
	spawn_called_ms: number | null;
};

export type AnomalyHint =
	| "SERIALIZED_MULTI_SPAWN"
	| "WRITE_CONFLICT"
	| "HIGH_OVERLAP_READ"
	| "PARENT_REINSPECTION"
	| "LOW_WORK_CHILD"
	| "LOW_COMPRESSION_HANDOFF";

export type DelegationReport = {
	evaluated_turn_count: number;
	root_turn_ids: string[];
	spawns_attempted: number;
	spawns_admitted: number;
	spawns_refused: number;
	teammate_spawns_admitted: number;
	nimbling_spawns_admitted: number;
	background_spawns_admitted: number;
	// True wall-clock concurrency
	parallel_overlap_ms: number;
	child_union_wall_ms: number;
	parallel_overlap_ratio: number;
	max_child_concurrency: number;
	parent_work_during_background_calls: number;
	// File write conflicts & read overlap
	write_conflict_files: string[];
	parent_read_bytes: number;
	child_read_bytes: number;
	pre_spawn_target_read_bytes: number;
	parent_child_overlap_bytes: number;
	sibling_overlap_bytes: number;
	overlapping_read_bytes: number;
	overlapping_read_files: string[];
	ignored_shared_read_files: string[];
	parent_reinspection_files: string[];
	// Granularity & handoff compression
	min_child_substantive_calls: number | null;
	avg_child_substantive_calls: number | null;
	median_handoff_compression_ratio: number | null;
	max_spawn_prompt_chars: number;
	max_child_result_chars: number;
	children_with_shell_exec: number;
	// Cost & provider cache
	total_model_calls: number;
	missing_usage_calls: number;
	total_input_tokens: number;
	total_cached_input_tokens: number;
	total_uncached_input_tokens: number;
	total_output_tokens: number;
	cache_hit_ratio: number;
	wall_time_ms: number;
	// Non-normative review triggers
	anomaly_hints: AnomalyHint[];
	spawns: SpawnTelemetry[];
};

export type DelegationComparison = {
	baseline: DelegationReport;
	candidate: DelegationReport;
	wall_speedup: number | null;
	token_ratio: number | null;
	input_tokens_delta: number;
	input_tokens_delta_pct: number | null;
	wall_time_delta_ms: number;
	wall_time_delta_pct: number | null;
	cache_hit_delta_pp: number;
	overlapping_read_bytes_delta: number;
	write_conflict_delta: number;
	parallel_overlap_delta_ms: number;
	unfavorable_counterfactual: boolean;
};

export type ExtractOptions = {
	excludeTurnIds?: ReadonlySet<string>;
	afterTurnId?: string;
	sharedReadIgnore?: ReadonlySet<string>;
};

type FileOp = {
	turn_id: string;
	actor_id: string;
	actor_kind: string;
	tool_id: string;
	path: string;
	bytes: number;
	ts_ms: number;
};

type TurnRow = {
	turn_id: string;
	conversation_id: string;
	actor_id: string;
	parent_turn_id: string | null;
	node_run_id: string | null;
	execution_teammate_id: string | null;
	status: string;
	created_at: string;
	started_at: string | null;
	terminal_at: string | null;
	actor_kind: string | null;
	actor_teammate_id: string | null;
};

type ModelCallRow = {
	model_call_id: string;
	turn_id: string;
	usage_json: string | null;
	stop_reason: string | null;
	started_at: string | null;
	terminal_at: string | null;
};

type ToolRow = {
	tool_invocation_id: string;
	tool_id: string;
	source_model_call_id: string;
	error_json: string | null;
	turn_id: string;
	call_json: string | null;
	call_created_at: string | null;
	result_json_body: string | null;
	result_text_body: string | null;
	result_created_at: string | null;
	agent_spawn_id: string | null;
	child_turn_id: string | null;
	spawn_mode: string | null;
};

const SUBSTANTIVE_TOOLS = new Set([
	"tool:file.read",
	"tool:file.update",
	"tool:file.write",
	"tool:file.delete",
	"tool:search.grep",
	"tool:search.glob",
	"tool:shell.exec",
	"tool:image.read",
	"tool:web.fetch",
	"tool:web.search",
]);

const WRITE_TOOLS = new Set([
	"tool:file.update",
	"tool:file.write",
	"tool:file.delete",
]);

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function normPath(value: unknown): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	return value.trim().replace(/^\.\//, "");
}

function parseIsoMs(iso: string | null | undefined): number | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function parseToolArgs(callJson: string | null): Record<string, unknown> {
	const callObj = safeJsonParse(callJson);
	if (!callObj) return {};
	if (typeof callObj.arguments_json === "string") {
		return safeJsonParse(callObj.arguments_json) ?? {};
	}
	const candidate = callObj.arguments_json ?? callObj.arguments ?? callObj.input;
	return candidate && typeof candidate === "object"
		? (candidate as Record<string, unknown>)
		: {};
}

function parseTokenUsage(usageJson: string | null): {
	hasUsage: boolean;
	input: number;
	cached: number;
	output: number;
} {
	const u = safeJsonParse(usageJson);
	if (!u) return { hasUsage: false, input: 0, cached: 0, output: 0 };
	const rawInput = u.input_tokens ?? u.prompt_tokens;
	if (rawInput === undefined || rawInput === null) {
		return { hasUsage: false, input: 0, cached: 0, output: 0 };
	}
	const inputDetails =
		u.input_tokens_details && typeof u.input_tokens_details === "object"
			? (u.input_tokens_details as Record<string, unknown>)
			: null;
	const cached = Number(
		u.cached_input_tokens ??
			u.cache_read_input_tokens ??
			inputDetails?.cached_tokens ??
			0,
	);
	const output = Number(u.output_tokens ?? u.completion_tokens ?? 0);
	return {
		hasUsage: true,
		input: Number(rawInput) || 0,
		cached: Number.isFinite(cached) ? cached : 0,
		output: Number.isFinite(output) ? output : 0,
	};
}

/**
 * Exact sweep-line computation over [start, end] intervals:
 * returns total time with >= 1 active interval (union), total time with >= 2 active
 * intervals (parallel overlap), and peak simultaneous concurrency.
 */
export function computeIntervalConcurrency(
	intervals: readonly { start: number; end: number }[],
): { unionMs: number; overlapMs: number; maxConcurrency: number } {
	const events: { ts: number; delta: number }[] = [];
	for (const iv of intervals) {
		if (iv.end <= iv.start) continue;
		events.push({ ts: iv.start, delta: 1 });
		events.push({ ts: iv.end, delta: -1 });
	}
	if (events.length === 0) {
		return { unionMs: 0, overlapMs: 0, maxConcurrency: 0 };
	}
	events.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.delta - b.delta));

	let active = 0;
	let maxConcurrency = 0;
	let unionMs = 0;
	let overlapMs = 0;
	const firstEvent = events[0];
	if (!firstEvent) {
		return { unionMs: 0, overlapMs: 0, maxConcurrency: 0 };
	}
	let prevTs = firstEvent.ts;

	for (const ev of events) {
		const dt = ev.ts - prevTs;
		if (dt > 0) {
			if (active >= 1) unionMs += dt;
			if (active >= 2) overlapMs += dt;
		}
		active += ev.delta;
		if (active > maxConcurrency) maxConcurrency = active;
		prevTs = ev.ts;
	}
	return { unionMs, overlapMs, maxConcurrency };
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const midVal = sorted[mid];
	if (midVal === undefined) return null;
	if (sorted.length % 2 === 1) return midVal;
	const prevVal = sorted[mid - 1];
	return prevVal === undefined ? midVal : (prevVal + midVal) / 2;
}

export function extractDelegationReport(
	dbPath: string,
	options: ExtractOptions = {},
): DelegationReport {
	// Keep comparisons on the original paths. Only the report gets per-run aliases.
	const aliases = new Map<string, string>();
	function reportPath(path: string): string {
		if (!win32.isAbsolute(path) && !path.startsWith("~/")) return path;
		if (!aliases.has(path)) aliases.set(path, `<file-${aliases.size + 1}>`);
		return aliases.get(path)!;
	}
	const db = new Database(dbPath, { readonly: true });
	try {
		const allTurns = db
			.query(
				`SELECT t.turn_id, t.conversation_id, t.actor_id, t.parent_turn_id, t.node_run_id,
				        t.execution_teammate_id, t.status, t.created_at, t.started_at, t.terminal_at,
				        a.actor_kind, a.teammate_id AS actor_teammate_id
				 FROM turns t
				 LEFT JOIN actors a ON a.actor_id = t.actor_id
				 ORDER BY t.created_at ASC, t.rowid ASC`,
			)
			.all() as TurnRow[];

		const exclude = new Set(options.excludeTurnIds ?? []);
		if (options.afterTurnId) {
			const idx = allTurns.findIndex((t) => t.turn_id === options.afterTurnId);
			if (idx === -1) {
				throw new Error(`--after-turn ID not found in database: ${options.afterTurnId}`);
			}
			for (let i = 0; i <= idx; i++) {
				const turn = allTurns[i];
				if (turn) exclude.add(turn.turn_id);
			}
		}

		const sharedIgnore = new Set(
			[...(options.sharedReadIgnore ?? [])]
				.map((p) => normPath(p))
				.filter((p): p is string => Boolean(p)),
		);

		const turns = allTurns.filter((t) => !exclude.has(t.turn_id));
		const turnSet = new Set(turns.map((t) => t.turn_id));
		const turnById = new Map(turns.map((t) => [t.turn_id, t]));
		const rootTurns = turns.filter((t) => !t.parent_turn_id || !turnSet.has(t.parent_turn_id));
		const rootTurnIds = new Set(rootTurns.map((t) => t.turn_id));

		const modelCalls = (
			db
				.query(
					`SELECT mc.model_call_id, mc.turn_id, mc.usage_json, mc.stop_reason,
					        o.started_at, o.terminal_at
					 FROM model_calls mc
					 LEFT JOIN operations o ON o.operation_id = mc.model_call_id`,
				)
				.all() as ModelCallRow[]
		).filter((mc) => turnSet.has(mc.turn_id));

		const modelCallsByTurn = new Map<string, ModelCallRow[]>();
		let totalInput = 0;
		let totalCached = 0;
		let totalOutput = 0;
		let missingUsageCalls = 0;

		for (const mc of modelCalls) {
			const list = modelCallsByTurn.get(mc.turn_id) ?? [];
			list.push(mc);
			modelCallsByTurn.set(mc.turn_id, list);
			const usage = parseTokenUsage(mc.usage_json);
			if (!usage.hasUsage) {
				missingUsageCalls += 1;
			} else {
				totalInput += usage.input;
				totalCached += usage.cached;
				totalOutput += usage.output;
			}
		}

		const toolRows = (
			db
				.query(
					`SELECT ti.tool_invocation_id, ti.tool_id, ti.source_model_call_id, ti.error_json,
					        mc.turn_id,
					        ci_call.json_body AS call_json, ci_call.created_at AS call_created_at,
					        ci_res.json_body AS result_json_body, ci_res.text_body AS result_text_body,
					        ci_res.created_at AS result_created_at,
					        asp.agent_spawn_id, asp.child_turn_id, asp.mode AS spawn_mode
					 FROM tool_invocations ti
					 JOIN model_calls mc ON mc.model_call_id = ti.source_model_call_id
					 LEFT JOIN conversation_items ci_call ON ci_call.item_id = ti.source_tool_call_item_id
					 LEFT JOIN conversation_items ci_res ON ci_res.item_id = ti.result_item_id
					 LEFT JOIN agent_spawns asp ON asp.agent_spawn_id = ti.tool_invocation_id
					 ORDER BY ci_call.created_at ASC, ti.rowid ASC`,
				)
				.all() as ToolRow[]
		).filter((r) => turnSet.has(r.turn_id));

		const toolsByTurn = new Map<string, ToolRow[]>();
		const fileReads: FileOp[] = [];
		const fileWrites: FileOp[] = [];

		for (const row of toolRows) {
			const list = toolsByTurn.get(row.turn_id) ?? [];
			list.push(row);
			toolsByTurn.set(row.turn_id, list);

			const turn = turnById.get(row.turn_id);
			const args = parseToolArgs(row.call_json);
			const resBytes =
				Buffer.byteLength(row.result_text_body ?? "", "utf8") +
				Buffer.byteLength(row.result_json_body ?? "", "utf8");
			const tsMs = parseIsoMs(row.call_created_at) ?? 0;

			if (row.tool_id === "tool:file.read") {
				const p = normPath(args.path ?? args.file_path);
				if (p) {
					fileReads.push({
						turn_id: row.turn_id,
						actor_id: turn?.actor_id ?? "unknown",
						actor_kind: turn?.actor_kind ?? "unknown",
						tool_id: row.tool_id,
						path: p,
						bytes: resBytes,
						ts_ms: tsMs,
					});
				}
			} else if (WRITE_TOOLS.has(row.tool_id)) {
				const p = normPath(args.path ?? args.file_path);
				if (p) {
					fileWrites.push({
						turn_id: row.turn_id,
						actor_id: turn?.actor_id ?? "unknown",
						actor_kind: turn?.actor_kind ?? "unknown",
						tool_id: row.tool_id,
						path: p,
						bytes: resBytes,
						ts_ms: tsMs,
					});
				}
			}
		}

		const assistantTextByTurn = new Map<string, string>();
		const assistantRows = db
			.query(
				`SELECT producer_turn_id, text_body, json_body
				 FROM conversation_items
				 WHERE item_kind = 'assistant_output'
				 ORDER BY item_ordinal ASC`,
			)
			.all() as { producer_turn_id: string; text_body: string | null; json_body: string | null }[];
		for (const ar of assistantRows) {
			if (!turnSet.has(ar.producer_turn_id)) continue;
			const parsed = safeJsonParse(ar.json_body);
			const txt =
				ar.text_body ?? (typeof parsed?.text === "string" ? parsed.text : "");
			if (txt) assistantTextByTurn.set(ar.producer_turn_id, txt);
		}

		// Spawns
		const spawnRows = toolRows.filter((r) => r.tool_id === "tool:agent.spawn");
		const spawns: SpawnTelemetry[] = [];
		for (const sr of spawnRows) {
			const args = parseToolArgs(sr.call_json);
			const targetObj =
				args.target && typeof args.target === "object"
					? (args.target as Record<string, unknown>)
					: null;
			const errObj = safeJsonParse(sr.error_json);
			const resObj = safeJsonParse(sr.result_json_body);
			const resErrObj =
				resObj?.error && typeof resObj.error === "object"
					? (resObj.error as Record<string, unknown>)
					: null;
			const admitted = Boolean(sr.agent_spawn_id && sr.child_turn_id);
			const errorCode =
				(typeof errObj?.code === "string" ? errObj.code : null) ??
				(typeof resErrObj?.code === "string" ? resErrObj.code : null) ??
				(resObj?.ok === false
					? String(resObj.code ?? "refused")
					: null);

			const childTurn = sr.child_turn_id ? turnById.get(sr.child_turn_id) : null;
			const childTools = sr.child_turn_id ? toolsByTurn.get(sr.child_turn_id) ?? [] : [];
			const childMcs = sr.child_turn_id ? modelCallsByTurn.get(sr.child_turn_id) ?? [] : [];

			let childIn = 0;
			let childCached = 0;
			let childOut = 0;
			for (const mc of childMcs) {
				const u = parseTokenUsage(mc.usage_json);
				if (u.hasUsage) {
					childIn += u.input;
					childCached += u.cached;
					childOut += u.output;
				}
			}

			const childReads = fileReads.filter((op) => op.turn_id === sr.child_turn_id);
			const childWrites = fileWrites.filter((op) => op.turn_id === sr.child_turn_id);
			const childRawToolOutputBytes = childTools.reduce(
				(sum, t) =>
					sum +
					Buffer.byteLength(t.result_text_body ?? "", "utf8") +
					Buffer.byteLength(t.result_json_body ?? "", "utf8"),
				0,
			);
			const childResultText = sr.child_turn_id
				? assistantTextByTurn.get(sr.child_turn_id) ?? ""
				: "";
			const childResultBytes = Buffer.byteLength(childResultText, "utf8");
			const handoffCompressionRatio =
				admitted && childResultBytes > 0
					? Number((childRawToolOutputBytes / childResultBytes).toFixed(2))
					: null;

			const cStart = parseIsoMs(childTurn?.started_at ?? childTurn?.created_at);
			const cEnd = parseIsoMs(childTurn?.terminal_at);
			const mode =
				(sr.spawn_mode ?? args.mode ?? "foreground") === "background"
					? "background"
					: "foreground";

			spawns.push({
				agent_spawn_id: sr.agent_spawn_id ?? null,
				tool_invocation_id: sr.tool_invocation_id,
				admitted,
				error_code: admitted ? null : errorCode ?? "refused",
				mode,
				target_kind: typeof targetObj?.kind === "string" ? targetObj.kind : "new",
				target_teammate_id:
					typeof targetObj?.teammate_id === "string" ? targetObj.teammate_id : null,
				prompt_chars: typeof args.prompt === "string" ? args.prompt.length : 0,
				child_turn_id: sr.child_turn_id ?? null,
				child_actor_id: childTurn?.actor_id ?? null,
				child_actor_kind: childTurn?.actor_kind ?? null,
				child_teammate_id:
					childTurn?.actor_teammate_id ??
					childTurn?.execution_teammate_id ??
					(typeof targetObj?.teammate_id === "string" ? targetObj.teammate_id : null),
				child_status: childTurn?.status ?? null,
				child_model_calls: childMcs.length,
				child_tool_calls: childTools.length,
				child_substantive_tool_calls: childTools.filter((t) =>
					SUBSTANTIVE_TOOLS.has(t.tool_id),
				).length,
				child_shell_exec_calls: childTools.filter((t) => t.tool_id === "tool:shell.exec")
					.length,
				child_read_files: [...new Set(childReads.map((r) => r.path))],
				child_read_bytes: childReads.reduce((sum, r) => sum + r.bytes, 0),
				child_write_files: [...new Set(childWrites.map((w) => w.path))],
				child_raw_tool_output_bytes: childRawToolOutputBytes,
				child_result_chars: childResultText.length,
				handoff_compression_ratio: handoffCompressionRatio,
				child_input_tokens: childIn,
				child_cached_tokens: childCached,
				child_output_tokens: childOut,
				child_started_ms: cStart,
				child_terminal_ms: cEnd,
				child_wall_ms: cStart !== null && cEnd !== null && cEnd >= cStart ? cEnd - cStart : 0,
				spawn_called_ms: parseIsoMs(sr.call_created_at),
			});
		}

		const admittedSpawns = spawns.filter((s) => s.admitted);

		// Concurrency via exact sweep-line over admitted child intervals
		const childIntervals: { start: number; end: number }[] = [];
		const bgIntervals: { start: number; end: number }[] = [];
		let firstSpawnMs = Infinity;
		for (const s of admittedSpawns) {
			if (s.spawn_called_ms !== null && s.spawn_called_ms < firstSpawnMs) {
				firstSpawnMs = s.spawn_called_ms;
			}
			if (s.child_started_ms !== null && s.child_terminal_ms !== null) {
				const iv = { start: s.child_started_ms, end: s.child_terminal_ms };
				childIntervals.push(iv);
				if (s.mode === "background") bgIntervals.push(iv);
			}
		}
		const concurrency = computeIntervalConcurrency(childIntervals);

		// Parent substantive tool calls executed while at least one background child was running
		let parentWorkDuringBg = 0;
		for (const row of toolRows) {
			if (!rootTurnIds.has(row.turn_id)) continue;
			if (!SUBSTANTIVE_TOOLS.has(row.tool_id)) continue;
			const ts = parseIsoMs(row.call_created_at);
			if (ts === null) continue;
			if (bgIntervals.some((iv) => ts >= iv.start && ts <= iv.end)) {
				parentWorkDuringBg += 1;
			}
		}

		// File write conflicts across distinct actors
		const writersByFile = new Map<string, Set<string>>();
		for (const w of fileWrites) {
			const actors = writersByFile.get(w.path) ?? new Set<string>();
			actors.add(w.actor_id);
			writersByFile.set(w.path, actors);
		}
		const writeConflictFiles = [...writersByFile.entries()]
			.filter(([, actors]) => actors.size > 1)
			.map(([path]) => path)
			.sort();

		// Parent & child read overlap
		const parentReads = fileReads.filter((op) => rootTurnIds.has(op.turn_id));
		const childReads = fileReads.filter((op) => !rootTurnIds.has(op.turn_id));
		const childTouchedFiles = new Set([
			...childReads.map((r) => r.path),
			...fileWrites.filter((w) => !rootTurnIds.has(w.turn_id)).map((w) => w.path),
		]);

		let preSpawnTargetReadBytes = 0;
		for (const pr of parentReads) {
			if (childTouchedFiles.has(pr.path) && pr.ts_ms < firstSpawnMs) {
				preSpawnTargetReadBytes += pr.bytes;
			}
		}

		const hasInterveningWrite = (path: string, tsA: number, tsB: number): boolean => {
			const lo = Math.min(tsA, tsB);
			const hi = Math.max(tsA, tsB);
			return fileWrites.some((w) => w.path === path && w.ts_ms >= lo && w.ts_ms <= hi);
		};

		const overlapFiles = new Set<string>();
		const ignoredSharedReadFiles = new Set<string>();
		let parentChildOverlapBytes = 0;
		for (const cr of childReads) {
			const matchingParent = parentReads.find(
				(pr) => pr.path === cr.path && !hasInterveningWrite(cr.path, pr.ts_ms, cr.ts_ms),
			);
			if (matchingParent) {
				if (sharedIgnore.has(cr.path)) {
					ignoredSharedReadFiles.add(cr.path);
				} else {
					overlapFiles.add(cr.path);
					parentChildOverlapBytes += Math.min(cr.bytes, matchingParent.bytes);
				}
			}
		}

		// Sibling-to-sibling same-version read overlap across distinct child actors
		let siblingOverlapBytes = 0;
		const seenSiblingPairs = new Set<string>();
		for (let i = 0; i < childReads.length; i++) {
			const a = childReads[i];
			if (!a) continue;
			for (let j = i + 1; j < childReads.length; j++) {
				const b = childReads[j];
				if (!b) continue;
				if (a.path !== b.path || a.actor_id === b.actor_id) continue;
				if (hasInterveningWrite(a.path, a.ts_ms, b.ts_ms)) continue;
				const pairKey = [a.path, ...[a.actor_id, b.actor_id].sort()].join("::");
				if (seenSiblingPairs.has(pairKey)) continue;
				seenSiblingPairs.add(pairKey);
				if (sharedIgnore.has(a.path)) {
					ignoredSharedReadFiles.add(a.path);
				} else {
					overlapFiles.add(a.path);
					siblingOverlapBytes += Math.min(a.bytes, b.bytes);
				}
			}
		}

		// Parent reinspection: parent reads a child's file after that child ended without parent editing it
		const parentWrittenFiles = new Set(
			fileWrites.filter((w) => rootTurnIds.has(w.turn_id)).map((w) => w.path),
		);
		const reinspectionFiles = new Set<string>();
		for (const s of admittedSpawns) {
			const childEndMs = s.child_terminal_ms;
			if (childEndMs === null) continue;
			const childFiles = new Set([...s.child_read_files, ...s.child_write_files]);
			for (const path of childFiles) {
				if (parentWrittenFiles.has(path) || sharedIgnore.has(path)) continue;
				if (parentReads.some((pr) => pr.path === path && pr.ts_ms >= childEndMs)) {
					reinspectionFiles.add(path);
				}
			}
		}

		// Wall clock across evaluated turns
		const startCandidates = turns
			.map((t) => parseIsoMs(t.started_at ?? t.created_at))
			.filter((n): n is number => n !== null);
		const endCandidates = turns
			.map((t) => parseIsoMs(t.terminal_at))
			.filter((n): n is number => n !== null);
		const wallTimeMs =
			startCandidates.length > 0 && endCandidates.length > 0
				? Math.max(0, Math.max(...endCandidates) - Math.min(...startCandidates))
				: 0;

		const substantiveCounts = admittedSpawns.map((s) => s.child_substantive_tool_calls);
		const compressionRatios = admittedSpawns
			.map((s) => s.handoff_compression_ratio)
			.filter((n): n is number => n !== null);

		const overlappingReadBytes = parentChildOverlapBytes + siblingOverlapBytes;

		const anomalyHints: AnomalyHint[] = [];
		if (admittedSpawns.length >= 2 && concurrency.overlapMs === 0) {
			anomalyHints.push("SERIALIZED_MULTI_SPAWN");
		}
		if (writeConflictFiles.length > 0) {
			anomalyHints.push("WRITE_CONFLICT");
		}
		if (overlappingReadBytes >= 2000) {
			anomalyHints.push("HIGH_OVERLAP_READ");
		}
		if (reinspectionFiles.size > 0) {
			anomalyHints.push("PARENT_REINSPECTION");
		}
		if (admittedSpawns.some((s) => s.child_substantive_tool_calls <= 2)) {
			anomalyHints.push("LOW_WORK_CHILD");
		}
		if (
			admittedSpawns.some(
				(s) =>
					s.child_write_files.length === 0 &&
					s.child_shell_exec_calls === 0 &&
					s.child_result_chars >= 1500 &&
					s.handoff_compression_ratio !== null &&
					s.handoff_compression_ratio < 1.5,
			)
		) {
			anomalyHints.push("LOW_COMPRESSION_HANDOFF");
		}

		return {
			evaluated_turn_count: turns.length,
			root_turn_ids: [...rootTurnIds],
			spawns_attempted: spawns.length,
			spawns_admitted: admittedSpawns.length,
			spawns_refused: spawns.length - admittedSpawns.length,
			teammate_spawns_admitted: admittedSpawns.filter(
				(s) => s.child_actor_kind === "teammate" || s.target_kind === "teammate",
			).length,
			nimbling_spawns_admitted: admittedSpawns.filter(
				(s) => s.child_actor_kind === "nimbling" || s.target_kind === "new",
			).length,
			background_spawns_admitted: admittedSpawns.filter((s) => s.mode === "background")
				.length,
			parallel_overlap_ms: concurrency.overlapMs,
			child_union_wall_ms: concurrency.unionMs,
			parallel_overlap_ratio:
				concurrency.unionMs > 0
					? Number((concurrency.overlapMs / concurrency.unionMs).toFixed(3))
					: 0,
			max_child_concurrency: concurrency.maxConcurrency,
			parent_work_during_background_calls: parentWorkDuringBg,
			write_conflict_files: writeConflictFiles.map(reportPath),
			parent_read_bytes: parentReads.reduce((sum, r) => sum + r.bytes, 0),
			child_read_bytes: childReads.reduce((sum, r) => sum + r.bytes, 0),
			pre_spawn_target_read_bytes: preSpawnTargetReadBytes,
			parent_child_overlap_bytes: parentChildOverlapBytes,
			sibling_overlap_bytes: siblingOverlapBytes,
			overlapping_read_bytes: overlappingReadBytes,
			overlapping_read_files: [...overlapFiles].sort().map(reportPath),
			ignored_shared_read_files: [...ignoredSharedReadFiles].sort().map(reportPath),
			parent_reinspection_files: [...reinspectionFiles].sort().map(reportPath),
			min_child_substantive_calls:
				substantiveCounts.length > 0 ? Math.min(...substantiveCounts) : null,
			avg_child_substantive_calls:
				substantiveCounts.length > 0
					? Number(
							(
								substantiveCounts.reduce((a, b) => a + b, 0) /
								substantiveCounts.length
							).toFixed(2),
						)
					: null,
			median_handoff_compression_ratio:
				compressionRatios.length > 0
					? Number((median(compressionRatios) ?? 0).toFixed(2))
					: null,
			max_spawn_prompt_chars: spawns.reduce(
				(max, s) => Math.max(max, s.prompt_chars),
				0,
			),
			max_child_result_chars: admittedSpawns.reduce(
				(max, s) => Math.max(max, s.child_result_chars),
				0,
			),
			children_with_shell_exec: admittedSpawns.filter((s) => s.child_shell_exec_calls > 0)
				.length,
			total_model_calls: modelCalls.length,
			missing_usage_calls: missingUsageCalls,
			total_input_tokens: totalInput,
			total_cached_input_tokens: totalCached,
			total_uncached_input_tokens: Math.max(0, totalInput - totalCached),
			total_output_tokens: totalOutput,
			cache_hit_ratio:
				totalInput > 0 ? Number((totalCached / totalInput).toFixed(4)) : 0,
			wall_time_ms: wallTimeMs,
			anomaly_hints: anomalyHints,
			spawns: spawns.map((spawn) => ({
				...spawn,
				child_read_files: spawn.child_read_files.map(reportPath),
				child_write_files: spawn.child_write_files.map(reportPath),
			})),
		};
	} finally {
		db.close();
	}
}

export function compareDelegationReports(
	baseline: DelegationReport,
	candidate: DelegationReport,
): DelegationComparison {
	const wallSpeedup =
		baseline.wall_time_ms > 0 && candidate.wall_time_ms > 0
			? Number((baseline.wall_time_ms / candidate.wall_time_ms).toFixed(3))
			: null;
	const tokenRatio =
		baseline.total_input_tokens > 0
			? Number((candidate.total_input_tokens / baseline.total_input_tokens).toFixed(3))
			: null;
	const inputDelta = candidate.total_input_tokens - baseline.total_input_tokens;
	const inputDeltaPct =
		baseline.total_input_tokens > 0
			? Number(((inputDelta / baseline.total_input_tokens) * 100).toFixed(1))
			: null;
	const wallDeltaMs = candidate.wall_time_ms - baseline.wall_time_ms;
	const wallDeltaPct =
		baseline.wall_time_ms > 0
			? Number(((wallDeltaMs / baseline.wall_time_ms) * 100).toFixed(1))
			: null;
	const cacheHitDeltaPp = Number(
		((candidate.cache_hit_ratio - baseline.cache_hit_ratio) * 100).toFixed(2),
	);

	return {
		baseline,
		candidate,
		wall_speedup: wallSpeedup,
		token_ratio: tokenRatio,
		input_tokens_delta: inputDelta,
		input_tokens_delta_pct: inputDeltaPct,
		wall_time_delta_ms: wallDeltaMs,
		wall_time_delta_pct: wallDeltaPct,
		cache_hit_delta_pp: cacheHitDeltaPp,
		overlapping_read_bytes_delta:
			candidate.overlapping_read_bytes - baseline.overlapping_read_bytes,
		write_conflict_delta:
			candidate.write_conflict_files.length - baseline.write_conflict_files.length,
		parallel_overlap_delta_ms:
			candidate.parallel_overlap_ms - baseline.parallel_overlap_ms,
		unfavorable_counterfactual:
			tokenRatio !== null &&
			wallSpeedup !== null &&
			tokenRatio > 1.5 &&
			wallSpeedup < 1.1,
	};
}

function fmtSeconds(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

function fmtPct(ratio: number): string {
	return `${(ratio * 100).toFixed(1)}%`;
}

export function formatDelegationReport(r: DelegationReport): string {
	const lines: string[] = [];
	lines.push("Delegation Telemetry Report");
	lines.push(
		`Turns: ${r.evaluated_turn_count} (${r.root_turn_ids.length} root) | Wall: ${fmtSeconds(r.wall_time_ms)} | Model calls: ${r.total_model_calls}${r.missing_usage_calls ? ` (${r.missing_usage_calls} missing usage)` : ""}`,
	);
	lines.push(
		`Tokens: input=${r.total_input_tokens.toLocaleString()} cached=${r.total_cached_input_tokens.toLocaleString()} (${fmtPct(r.cache_hit_ratio)}) uncached=${r.total_uncached_input_tokens.toLocaleString()} output=${r.total_output_tokens.toLocaleString()}`,
	);
	lines.push(
		`Spawns: admitted=${r.spawns_admitted}/${r.spawns_attempted} (teammate=${r.teammate_spawns_admitted}, nimbling=${r.nimbling_spawns_admitted}, background=${r.background_spawns_admitted}, refused=${r.spawns_refused})`,
	);
	lines.push(
		`Parallelism: overlap=${fmtSeconds(r.parallel_overlap_ms)} / child_union=${fmtSeconds(r.child_union_wall_ms)} (${fmtPct(r.parallel_overlap_ratio)}) | peak_concurrency=${r.max_child_concurrency} | parent_bg_work_calls=${r.parent_work_during_background_calls}`,
	);
	lines.push(
		`Conflicts & Overlap: write_conflicts=${r.write_conflict_files.length}${r.write_conflict_files.length ? ` [${r.write_conflict_files.join(", ")}]` : ""} | overlap_read=${r.overlapping_read_bytes.toLocaleString()}B (parent-child=${r.parent_child_overlap_bytes.toLocaleString()}B, sibling=${r.sibling_overlap_bytes.toLocaleString()}B) | pre_spawn_read=${r.pre_spawn_target_read_bytes.toLocaleString()}B | reinspection=${r.parent_reinspection_files.length}${r.parent_reinspection_files.length ? ` [${r.parent_reinspection_files.join(", ")}]` : ""}`,
	);
	if (r.ignored_shared_read_files.length > 0) {
		lines.push(
			`Ignored shared-read files: [${r.ignored_shared_read_files.join(", ")}]`,
		);
	}
	lines.push(
		`Granularity & Handoff: min_child_steps=${r.min_child_substantive_calls ?? "-"} avg_child_steps=${r.avg_child_substantive_calls ?? "-"} | median_compression=${r.median_handoff_compression_ratio !== null ? `${r.median_handoff_compression_ratio}x` : "-"} | max_prompt=${r.max_spawn_prompt_chars}c max_reply=${r.max_child_result_chars}c | shell_children=${r.children_with_shell_exec}`,
	);
	lines.push(
		`Review hints: ${r.anomaly_hints.length ? r.anomaly_hints.join(", ") : "none"}`,
	);

	if (r.spawns.length > 0) {
		lines.push("");
		lines.push(
			`${"target".padEnd(20)}${"mode".padEnd(11)}${"status".padEnd(11)}${"wall".padStart(8)}${"steps".padStart(7)}${"reads".padStart(7)}${"writes".padStart(8)}${"shell".padStart(7)}${"comp".padStart(8)}${"input_tok".padStart(11)}`,
		);
		for (const s of r.spawns) {
			const label = s.admitted
				? s.child_teammate_id ?? s.child_actor_kind ?? s.target_kind
				: `REFUSED:${s.error_code}`;
			const comp =
				s.handoff_compression_ratio !== null
					? `${s.handoff_compression_ratio}x`
					: "-";
			lines.push(
				`${label.slice(0, 19).padEnd(20)}${s.mode.padEnd(11)}${(s.child_status ?? (s.admitted ? "unknown" : "refused")).slice(0, 10).padEnd(11)}${fmtSeconds(s.child_wall_ms).padStart(8)}${String(s.child_substantive_tool_calls).padStart(7)}${String(s.child_read_files.length).padStart(7)}${String(s.child_write_files.length).padStart(8)}${String(s.child_shell_exec_calls).padStart(7)}${comp.padStart(8)}${s.child_input_tokens.toLocaleString().padStart(11)}`,
			);
		}
	}
	return lines.join("\n");
}

export function formatComparisonReport(c: DelegationComparison): string {
	const lines: string[] = [];
	lines.push("=== A/B Comparison (Baseline -> Candidate) ===");
	lines.push(
		`Wall time      : ${fmtSeconds(c.baseline.wall_time_ms)} -> ${fmtSeconds(c.candidate.wall_time_ms)} (${c.wall_time_delta_pct !== null ? `${c.wall_time_delta_pct >= 0 ? "+" : ""}${c.wall_time_delta_pct}%` : "-"}, speedup S=${c.wall_speedup !== null ? `${c.wall_speedup}x` : "-"})`,
	);
	lines.push(
		`Input tokens   : ${c.baseline.total_input_tokens.toLocaleString()} -> ${c.candidate.total_input_tokens.toLocaleString()} (${c.input_tokens_delta_pct !== null ? `${c.input_tokens_delta_pct >= 0 ? "+" : ""}${c.input_tokens_delta_pct}%` : "-"}, ratio E=${c.token_ratio !== null ? `${c.token_ratio}x` : "-"})`,
	);
	lines.push(
		`Cache hit rate : ${fmtPct(c.baseline.cache_hit_ratio)} -> ${fmtPct(c.candidate.cache_hit_ratio)} (${c.cache_hit_delta_pp >= 0 ? "+" : ""}${c.cache_hit_delta_pp} pp)`,
	);
	lines.push(
		`Parallelism    : ${fmtSeconds(c.baseline.parallel_overlap_ms)} -> ${fmtSeconds(c.candidate.parallel_overlap_ms)} (${c.parallel_overlap_delta_ms >= 0 ? "+" : ""}${fmtSeconds(c.parallel_overlap_delta_ms)})`,
	);
	lines.push(
		`Overlap reads  : ${c.baseline.overlapping_read_bytes.toLocaleString()}B -> ${c.candidate.overlapping_read_bytes.toLocaleString()}B (${c.overlapping_read_bytes_delta >= 0 ? "+" : ""}${c.overlapping_read_bytes_delta.toLocaleString()}B)`,
	);
	lines.push(
		`Write conflicts: ${c.baseline.write_conflict_files.length} -> ${c.candidate.write_conflict_files.length} (${c.write_conflict_delta >= 0 ? "+" : ""}${c.write_conflict_delta})`,
	);
	if (c.unfavorable_counterfactual) {
		lines.push(
			"Counterfactual flag: UNFAVORABLE (token_ratio > 1.5x without wall_speedup >= 1.1x — inspect semantic value manually)",
		);
	}
	return lines.join("\n");
}

function parseCliArgs(argv: string[]): {
	dbPath: string | null;
	comparePath: string | null;
	excludeTurnIds: Set<string>;
	afterTurnId?: string;
	sharedReadIgnore: Set<string>;
	json: boolean;
	help: boolean;
} {
	let dbPath: string | null = null;
	let comparePath: string | null = null;
	const excludeTurnIds = new Set<string>();
	let afterTurnId: string | undefined;
	const sharedReadIgnore = new Set<string>();
	let json = false;
	let help = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) continue;
		if (arg === "--help" || arg === "-h") {
			help = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--compare") {
			comparePath = argv[++i] ?? null;
		} else if (arg === "--exclude-turns") {
			const raw = argv[++i] ?? "";
			for (const id of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
				excludeTurnIds.add(id);
			}
		} else if (arg === "--after-turn") {
			afterTurnId = argv[++i];
		} else if (arg === "--shared-read-ignore") {
			const raw = argv[++i] ?? "";
			for (const p of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
				sharedReadIgnore.add(p);
			}
		} else if (!arg.startsWith("-") && dbPath === null) {
			dbPath = arg;
		} else {
			throw new Error(`Unknown or unexpected argument: ${arg}`);
		}
	}
	return { dbPath, comparePath, excludeTurnIds, afterTurnId, sharedReadIgnore, json, help };
}

function printHelp(): void {
	console.log(`Usage: bun scripts/delegation-report.ts <session.sqlite> [options]

Read-only Tier-1 objective delegation telemetry from a Nimblings Session database.

Options:
  --compare <baseline.sqlite>        Compare candidate DB against a baseline/direct DB
  --exclude-turns <id1,id2,...>      Exclude setup turn IDs (e.g. before a checkpoint)
  --after-turn <turn_id>             Include only turns created strictly after <turn_id>
  --shared-read-ignore <p1,p2,...>   Exclude known shared contract/type files from overlap totals
  --json                             Emit machine-readable JSON output
  --help                             Show this help message`);
}

if (import.meta.main) {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (parsed.help || !parsed.dbPath) {
		printHelp();
		process.exit(parsed.help ? 0 : 1);
	}
	const opts: ExtractOptions = {
		excludeTurnIds: parsed.excludeTurnIds,
		afterTurnId: parsed.afterTurnId,
		sharedReadIgnore: parsed.sharedReadIgnore,
	};
	const candidate = extractDelegationReport(parsed.dbPath, opts);
	if (parsed.comparePath) {
		const baseline = extractDelegationReport(parsed.comparePath, opts);
		const comparison = compareDelegationReports(baseline, candidate);
		if (parsed.json) {
			console.log(JSON.stringify(comparison, null, 2));
		} else {
			console.log(formatComparisonReport(comparison));
			console.log("");
			console.log(formatDelegationReport(candidate));
		}
	} else if (parsed.json) {
		console.log(JSON.stringify(candidate, null, 2));
	} else {
		console.log(formatDelegationReport(candidate));
	}
}
