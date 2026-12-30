import type { JsonValue } from "../../core";
import { safeStringPrefix } from "../../core";
import { FLOW_ATTENTION_EVENT_TEXT } from "../../prompts";
import { captainGraphInputFailure } from "./captainGraphReads";
import {
	findEnclosingSubgraphEnterNodeRun,
	type FlowRunAttentionFact, type SessionDbHandle,
	flowRunEndInTurnEligibleSync, isRuntimeNoticeCommand, listOwedFlowRunTerminalNotices,
	materializeToolResult, parseGraphSnapshot, readNormalizedToolResultItemSync,
	readFlowRunAttentionFactsSync, readFlowRunStartRefusalSync, readNoticeCommandInterruptBlockSync,
	readCaptainConversationIdSync, readCaptainFlowRunWatchSync, readToolMoveStateSync,
	readUndeliveredAgentSpawnNoticesForTurnSync, readUndeliveredRuntimeNoticesForTurnSync,
	subscribeCommandProgress, readConversationLatestAssistantOutputSync,
	type StorageReader,
} from "../../storage";
import type { ToolCancellationToken, ToolResult } from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readFlowRunReachedEnd } from "../flowRuns/flowReachedEnd";
import { normalizeNodeFailure } from "../flowRuns/nodeFailure";

type RunState = {
	command_status: string;
	graph_id: string;
	graph_snapshot_id: string | null;
	flow_run_id: string | null;
	flow_status: string | null;
	failure_code: string | null;
	failure_json: string | null;
	captain_status: string;
};
const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
type WaitScope = { closed: boolean; waiting: Set<() => void> };
const waitScopes = new WeakMap<AppServerContext, WaitScope>();

/** Host disposal yields only in-memory work; startup recovery owns durable facts. */
export function disposeCaptainFlowRunWaiters(context: AppServerContext): void {
	const scope = waitScope(context);
	scope.closed = true;
	for (const yieldWaiter of [...scope.waiting]) yieldWaiter();
}

function waitScope(context: AppServerContext): WaitScope {
	let scope = waitScopes.get(context);
	if (!scope) { scope = { closed: false, waiting: new Set() }; waitScopes.set(context, scope); }
	return scope;
}

type WaitInput = {
	context: AppServerContext;
	commandId: string;
	graphId: string;
	turnId: string;
	cancellation?: ToolCancellationToken;
	/**
	 * The graph.run call this waits for. When the user moves it to the background (a row in tool_invocation_detachments, read at every
	 * check, so a restart finds it too) the wait returns the background-style result at once and the Flow keeps running.
	 */
	toolInvocationId?: string;
};

/**
 * Returns at the Flow's terminal result, or when a runtime notice wakes it while the Flow still runs.
 * Events in the middle of a Flow (a node failed, an AINode asks, a
 * slow check) no longer end the wait. Nothing calls a model meanwhile: progress notifications and a
 * bounded 100 ms fallback re-read the database.
 */
export function waitForCaptainFlowRun(input: WaitInput): Promise<ToolResult> {
	return new Promise((resolve, reject) => {
		const scope = waitScope(input.context);
		let finished = false;
		let unsubscribe = () => {};
		let timer: ReturnType<typeof setTimeout> | undefined;
		let boundFlowRunId: string | undefined;
		let cursor: number | undefined;
		const finish = (result: ToolResult | Error) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			unsubscribe();
			scope.waiting.delete(yieldWaiter);
			if (result instanceof Error) reject(result); else resolve(result);
		};
		// A thrown handler error would be persisted as a failed ToolResult. The
		// normalized deferred result instead releases this process without settling
		// the operation; the owning Turn propagates its intentional host yield.
		const yieldWaiter = () => finish({ ok: false, summary: "Captain FlowRun wait yielded while the Session runtime closes.", completion: "deferred" });
		const detached = () => finish({ ok: false, summary: "Captain stopped waiting for this FlowRun. The Flow has not been stopped by this action.",
			error: { code: "interrupted", message: "The owning Captain Turn stopped waiting.", retryable: false } });
		const check = () => {
			if (finished) return;
			try {
				// The user's click wins over everything else the wait is looking for.
				if (input.toolInvocationId && readToolMoveStateSync(input.context.db, input.toolInvocationId)?.moved_at !== undefined) {
					return finish(backgroundRunResult(input.context, input.commandId, input.graphId, { moved: true }));
				}
				if (input.cancellation?.aborted) return detached();
				const flowRun = readRunTarget(input.context, input, input.turnId);
				if ("result" in flowRun) return flowRun.result === "pending" ? undefined : flowRun.result === "detached" ? detached() : finish(flowRun.result);
				if (boundFlowRunId && boundFlowRunId !== flowRun.flow_run_id) return finish(new Error("The graph.run command changed its execution identity."));
				boundFlowRunId = flowRun.flow_run_id;
				cursor ??= readCaptainFlowRunWatchSync(input.context.db, flowRun.flow_run_id).cursor;
				if (terminalStatuses.has(flowRun.flow_status)) {
					// The end wins over events that arrived with it; those not reported yet are listed in it.
					const facts = readFlowRunAttentionFactsSync(input.context.db, flowRun.flow_run_id, { after: cursor })
						.filter((fact) => fact.kind !== "user_question");
					return finish(flowRunTerminalResult(input.context, {
						flowRunId: flowRun.flow_run_id, status: flowRun.flow_status, graphId: flowRun.graph_id,
						graphSnapshotId: flowRun.graph_snapshot_id, facts,
						commandId: input.commandId,
					}));
				}
				if (["completed", "failed"].includes(flowRun.captain_status)) return detached();
				// A runtime notice needs Captain (an Agent it started has finished, or a command it asked about has ended): the call
				// returns, the Flow keeps running and its end reaches Captain as a notice.
				const noticeWake = readNoticeWakeForGraphWait(input.context.db, input.turnId);
				if (noticeWake) {
					return finish(runtimeNoticeResult(flowRun, noticeWake.wake.delivery_target ?? "turn", [...noticeWake.reported], input.commandId));
				}
			} catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
		};
		if (scope.closed) return yieldWaiter();
		scope.waiting.add(yieldWaiter);
		unsubscribe = subscribeCommandProgress(input.context.db, check);
		input.cancellation?.onAbort?.(detached);
		check(); // Subscribe before reading; cross-process/missing notifications use the bounded fallback.
		const poll = () => { check(); if (!finished) timer = setTimeout(poll, 100); };
		if (!finished) timer = setTimeout(poll, 100);
	});
}

/**
 * graph.run returned early because a runtime notice needs Captain; the Flow still runs (execution_phase "execution", the
 * same as a background start) and its end reaches Captain as a notice, so Captain does not have to wait again.
 */
function runtimeNoticeResult(flowRun: BoundFlowRun, deliveryTarget: "turn" | "captain_queue", reportedNoticeCommands: string[], commandId?: string): ToolResult {
	const where = deliveryTarget === "turn"
		? "The notice reaches you before your next model request."
		: "The notice is queued for Captain and starts its own Turn after this one: end this Turn to handle it first, or carry on.";
	const summary = "Graph wait returned early: a runtime notice needs you. The Flow is still running and its end will be reported to you.";
	const structured = { execution_phase: "execution", status: flowRun.flow_status, ...(commandId ? { command_id: commandId } : {}),
		graph_id: flowRun.graph_id, graph_version_id: flowRun.graph_snapshot_id, flow_run_id: flowRun.flow_run_id,
		wake_reason: "runtime_notice", delivery_target: deliveryTarget, reported_notice_commands: reportedNoticeCommands };
	return { ok: true, summary, structured,
		modelText: `${JSON.stringify({ ...structured, summary })}\n\n${where} The Flow has not been stopped and keeps running; you do not need to wait for it again: when it ends you are told, with its result.` };
}

type BoundFlowRun = { flow_run_id: string; flow_status: string; graph_id: string; graph_snapshot_id: string | null; captain_status: string };
type TargetRead = BoundFlowRun | { result: ToolResult | Error | "pending" | "detached" };

function readRunTarget(context: AppServerContext, target: { commandId: string; graphId: string }, turnId: string): TargetRead {
	const row = context.db.sqlite.prepare(`
		SELECT command.status AS command_status, command.target_graph_id AS graph_id,
		  COALESCE(flow.graph_snapshot_id, command.target_graph_snapshot_id) AS graph_snapshot_id,
		  command.applied_flow_run_id AS flow_run_id, flow.status AS flow_status,
		  command.failure_code, command.failure_json, captain_turn.status AS captain_status
		FROM commands command JOIN turns captain_turn ON captain_turn.turn_id=?
		LEFT JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
		WHERE command.command_id=? AND command.command_type='graph.run'
	`).get(turnId, target.commandId) as RunState | undefined;
	if (!row || row.graph_id !== target.graphId) return { result: new Error("The exact Captain graph.run command is unavailable.") };
	if (["cancelled", "interrupted"].includes(row.captain_status)) return { result: "detached" };
	if (row.command_status === "failed" || row.command_status === "cancelled") {
		const error = row.failure_json ? JSON.parse(row.failure_json) as { message?: string } : undefined;
		const message = row.command_status === "cancelled" ? "The queued FlowRun was cancelled before execution." : error?.message ?? "The queued FlowRun could not be admitted.";
		const structured = { execution_phase: "admission", status: row.command_status, graph_id: target.graphId, command_id: target.commandId, flow_run_id: null };
		return { result: { ok: false, summary: message, structured, modelText: JSON.stringify(structured),
			error: { code: `graph_run_${row.command_status}`, message, retryable: false } } };
	}
	if (row.command_status !== "applied") return { result: ["completed", "failed"].includes(row.captain_status) ? "detached" : "pending" };
	if (!row.flow_run_id || !row.flow_status) return { result: new Error("Applied FlowRun is missing its exact Flow.") };
	return { flow_run_id: row.flow_run_id, flow_status: row.flow_status, graph_id: target.graphId, graph_snapshot_id: row.graph_snapshot_id, captain_status: row.captain_status };
}

/** The terminal result of a Flow, as graph.run and the Flow end notice give it to Captain. */
export function flowRunTerminalResult(context: AppServerContext, input: {
	flowRunId: string;
	status: string;
	graphId: string;
	graphSnapshotId: string | null;
	commandId?: string;
	/** Attention events not reported before the end. */
	facts?: readonly FlowRunAttentionFact[];
}): ToolResult {
	const diagnostic = input.status === "failed" ? failedNode(context, input.flowRunId) : undefined;
	// A Run refused before its first node has no failed node, only a recorded reason.
	const refusal = input.status === "failed" && !diagnostic ? readFlowRunStartRefusalSync(context.db, input.flowRunId) : undefined;
	const refusalReason = refusal ? normalizeNodeFailure(refusal.message)?.message ?? refusal.code : undefined;
	const reached = input.status === "succeeded" ? reachedEnd(context, input.flowRunId, input.graphSnapshotId) : undefined;
	const summary = input.status === "succeeded" ? reached?.summary ?? "Graph execution succeeded."
		: input.status === "failed" ? `Graph execution failed. ${diagnostic?.reason ?? (refusalReason ? `It was refused before its first node: ${refusalReason}` : "Read the Flow details for the recorded cause.")}`
		: input.status === "cancelled" ? "Graph execution was cancelled. Do not restart or repair it unless the user asks."
		: "Graph execution was interrupted. It did not complete; recovery requires an explicit new Run.";
	// The node that ended the Flow is already the failed_node.
	const facts = (input.facts ?? []).filter((fact) => fact.node_run_id !== diagnostic?.node_run_id);
	const attention = facts.length > 0
		? describeFlowRunAttention(context, input.flowRunId, facts)
		: undefined;
	const structured = { execution_phase: "terminal", status: input.status, ...(input.commandId ? { command_id: input.commandId } : {}),
		graph_id: input.graphId, graph_version_id: input.graphSnapshotId, flow_run_id: input.flowRunId,
		...(reached ? { reached_end: reached.end, ...(reached.result ? { result: reached.result } : {}) } : {}),
		...(diagnostic ? { failed_node: diagnostic } : {}),
		...(refusal && refusalReason ? { refused: { code: refusal.code, reason: refusalReason } } : {}),
		...(attention ? { attention } : {}) };
	return { ok: input.status === "succeeded", summary, structured, modelText: flowRunModelText(structured, summary),
		...(input.status === "succeeded" ? {} : { error: { code: `graph_run_${input.status}`, message: summary, retryable: false } }) };
}

const REACHED_END_RESULT_CHARS = 4_000;

/** Where a succeeded run ended and what the step before that EndNode handed over, bounded for the model. */
function reachedEnd(context: AppServerContext, flowRunId: string, graphSnapshotId: string | null) {
	if (!graphSnapshotId) return undefined;
	const snapshot = context.db.sqlite.prepare(`SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?`)
		.get(graphSnapshotId) as { graph_json: string } | undefined;
	if (!snapshot) return undefined;
	const graph = parseGraphSnapshot(JSON.parse(snapshot.graph_json)).graph;
	const reached = readFlowRunReachedEnd(context.db, flowRunId, graph);
	if (!reached) return undefined;
	const text = reached.result ? safeStringPrefix(reached.result.text, REACHED_END_RESULT_CHARS) : undefined;
	const omitted = reached.result && text !== undefined ? reached.result.text.length - text.length : 0;
	const end = { graph_node_id: reached.graph_node_id, label: reached.label };
	const result = reached.result && text !== undefined
		? { from_node_id: reached.result.graph_node_id, from_label: reached.result.label, text, ...(omitted > 0 ? { omitted_chars: omitted, full_result: "Read the whole result on this FlowRun with introspection.flow." } : {}) }
		: undefined;
	const summary = reached.of_several
		? `Graph execution ended at EndNode "${reached.label}" (${reached.graph_node_id}).`
		: "Graph execution succeeded.";
	return { end, result, summary };
}

function failedNode(context: AppServerContext, flowRunId: string) {
	const row = context.db.sqlite.prepare(`
		SELECT node.node_run_id, node.graph_node_id, node.ready_event_seq, node.error_json, snapshot.graph_json
		FROM events terminal
		JOIN events cause ON cause.event_seq=terminal.caused_by_event_seq
		JOIN node_runs node ON node.node_run_id=cause.subject_id AND node.flow_run_id=terminal.subject_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		WHERE terminal.subject_kind='flow_run' AND terminal.subject_id=? AND terminal.event_type='flow_run.terminal'
		  AND json_extract(terminal.payload_json, '$.status')='failed'
		ORDER BY terminal.event_seq LIMIT 1
	`).get(flowRunId) as { node_run_id: string; graph_node_id: string; ready_event_seq: number | null; error_json: string | null; graph_json: string } | undefined;
	if (!row) return undefined;
	const failure = row.error_json ? normalizeNodeFailure(JSON.parse(row.error_json) as JsonValue) : undefined;
	let origin: ReturnType<typeof parseGraphSnapshot>["graph"]["nodes"][number]["subgraph_origin"];
	let recommendedSubgraphEnterNodeRunId: string | undefined;
	try {
		const graph = parseGraphSnapshot(JSON.parse(row.graph_json)).graph;
		origin = graph.nodes.find((candidate) => candidate.graph_node_id === row.graph_node_id)?.subgraph_origin;
		if (origin) {
			recommendedSubgraphEnterNodeRunId = findEnclosingSubgraphEnterNodeRun(
				context.db,
				flowRunId,
				graph,
				row.graph_node_id,
				row.ready_event_seq ?? undefined,
			)?.node_run_id;
		}
	} catch {
		// Fall back to base diagnostic if snapshot JSON cannot be parsed.
	}
	const baseReason = failure?.message ?? "The node failed without a recorded exception message.";
	const reason = origin
		? `${baseReason} [subgraph ${origin.source_graph_name} (${origin.source_graph_id}) node ${origin.source_node_id} via ${origin.call_path.join(" > ")}]`
		: baseReason;
	return {
		node_run_id: row.node_run_id,
		graph_node_id: row.graph_node_id,
		reason,
		...(origin ? { subgraph_origin: origin } : {}),
		...(recommendedSubgraphEnterNodeRunId ? { recommended_subgraph_enter_node_run_id: recommendedSubgraphEnterNodeRunId } : {}),
	};
}

/**
 * The run's facts as JSON once, and the result handed to the EndNode after it as its own
 * section, so the quotes and newlines of that text reach the model as written.
 */
export function flowRunModelText(structured: Record<string, JsonValue | undefined>, summary: string): string {
	const result = structured.result;
	const text = result && typeof result === "object" && !Array.isArray(result) && typeof result.text === "string" ? result.text : undefined;
	if (text === undefined) return JSON.stringify({ ...structured, summary });
	const facts = { ...structured, result: { ...(result as Record<string, JsonValue>), text: "<below>" }, summary };
	return `${JSON.stringify(facts)}\n\n--- result text ---\n${text}`;
}

type Wake = { reason: "runtime_notice"; delivery_target?: "turn" | "captain_queue" };

/**
 * A Flow ended and Captain has not been told (a Flow end notice is owed), and no graph.run of Captain waits on that Flow (its
 * call returns the end itself): the notice is put into this Turn before its next request, so the wait only reports it. Nothing is
 * remembered: once the notice is in the Turn the end is no longer owed, so the same end never wakes a later wait.
 */
function readOwedFlowRunEndWake(db: StorageReader): Wake | undefined {
	const captainConversationId = readCaptainConversationIdSync(db);
	for (const owed of listOwedFlowRunTerminalNotices(db)) {
		// An end a Session Stop or Kill holds back is not handed to the Turn, so it is no reason to wake the wait either.
		if (!flowRunEndInTurnEligibleSync(db, captainConversationId, owed.flow_run_id)) continue;
		return { reason: "runtime_notice", delivery_target: "turn" };
	}
	return undefined;
}

/**
 * Only runtime notices, for a Captain graph.run wait: one for this Turn that is delivered before its next
 * request, or a notice command queued for Captain's Conversation. A user message does not end that wait. What an earlier reply of the
 * Turn reported (`told`) does not wake again; the ids returned are added to `reportedNow`.
 */
export function readNoticeWake(db: StorageReader, turnId: string, told: ReadonlySet<string>, reportedNow: Set<string>): Wake | undefined {
	if (readUndeliveredAgentSpawnNoticesForTurnSync(db, turnId).length > 0 || readUndeliveredRuntimeNoticesForTurnSync(db, turnId).length > 0)
		return { reason: "runtime_notice", delivery_target: "turn" };
	const endWake = readOwedFlowRunEndWake(db);
	if (endWake) return endWake;
	const turn = db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string } | undefined;
	if (!turn) return undefined;
	const queued = db.sqlite.prepare(`
		SELECT command_id, client_command_id, input_item_id FROM commands
		WHERE status='queued' AND queue_scope=? AND command_type='captain.send_message'
		ORDER BY queue_seq, command_id
	`).all(`conversation:${turn.conversation_id}`) as Array<{ command_id: string; client_command_id: string; input_item_id: string | null }>;
	const fresh = queued.filter((command) => !told.has(command.command_id) && isRuntimeNoticeCommand(db, command)
		&& !readNoticeCommandInterruptBlockSync(db, command));
	if (fresh.length === 0) return undefined;
	for (const command of fresh) reportedNow.add(command.command_id);
	return { reason: "runtime_notice", delivery_target: "captain_queue" };
}

/**
 * Queued notice commands this Turn was already told about by an earlier wait: read from the settled results of its graph.run calls (`reported_notice_commands`), so the fact is the stored result's, not memory's, and a re-attached
 * Turn knows the same set. Results of `exceptModelCallId` (the sibling waits of one reply) do not count.
 */
export function toldFromWaitResults(db: StorageReader, turnId: string, exceptModelCallId?: string): Set<string> {
	const rows = db.sqlite.prepare(`
		SELECT tool.result_item_id, result.json_body
		FROM tool_invocations tool
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE call.turn_id=? AND tool.tool_id='tool:graph.run'
		  AND (? IS NULL OR call.model_call_id <> ?)
	`).all(turnId, exceptModelCallId ?? null, exceptModelCallId ?? null) as Array<{ result_item_id: string; json_body: string | null }>;
	const told = new Set<string>();
	for (const row of rows) {
		let structured: unknown;
		if (row.json_body) {
			try { structured = (JSON.parse(row.json_body) as { payload?: { structured?: unknown } }).payload?.structured; } catch { continue; }
		} else {
			// A result too large to be inline is stored as an Artifact: read it through the result reader.
			try { structured = materializeToolResult(db as never, readNormalizedToolResultItemSync(db as never, row.result_item_id)).structured; } catch { continue; }
		}
		const ids = structured && typeof structured === "object" ? (structured as { reported_notice_commands?: unknown }).reported_notice_commands : undefined;
		if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") told.add(id);
	}
	return told;
}

/** The notice facts a graph.run of this Turn has not been told yet. */
export function readNoticeWakeForGraphWait(db: StorageReader, turnId: string): { wake: Wake; reported: Set<string> } | undefined {
	const reported = new Set<string>();
	const wake = readNoticeWake(db, turnId, toldFromWaitResults(db, turnId), reported);
	return wake ? { wake, reported } : undefined;
}

/**
 * What the events recorded in the middle of a Flow (a node failed, an AINode asks the user; see
 * src/storage/flowRuns/flowAttentionFactOwner.ts) say in words: what the terminal result of a graph.run lists for the events not reported
 * before the end, and what the page shows for them.
 */

const DETAIL_CHARS = 600;

/** One event as Captain and the page read it. */
type FlowAttentionEvent = {
	event_seq: number;
	kind: FlowRunAttentionFact["kind"];
	graph_node_id: string;
	node_label: string;
	node_run_id: string;
	question_style?: "questionnaire" | "text";
	detail: string;
};

type GraphNodeFacts = Map<string, { label: string; kind: string }>;

function graphNodeFacts(context: AppServerContext, flowRunId: string): GraphNodeFacts {
	const rows = context.db.sqlite.prepare(`
		SELECT snapshot.graph_id, snapshot.graph_snapshot_id,
		       json_extract(node.value, '$.graph_node_id') AS graph_node_id,
		       json_extract(node.value, '$.label') AS label, json_extract(node.value, '$.kind') AS kind
		FROM flow_runs flow
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id,
		     json_each(snapshot.graph_json, '$.graph.nodes') node
		WHERE flow.flow_run_id=?
	`).all(flowRunId) as Array<{ graph_id: string; graph_snapshot_id: string; graph_node_id: string | null; label: string | null; kind: string | null }>;
	return new Map(rows.flatMap((row) => row.graph_node_id
		? [[row.graph_node_id, { label: row.label ?? row.graph_node_id, kind: row.kind ?? "Node" }] as const] : []));
}

function bounded(text: string | undefined): string | undefined {
	const trimmed = text?.trim().replace(/\s+/gu, " ");
	if (!trimmed) return undefined;
	const prefix = safeStringPrefix(trimmed, DETAIL_CHARS);
	return prefix.length < trimmed.length ? `${prefix}…` : prefix;
}

function questionnaireText(context: AppServerContext, inputRequestId: string): string | undefined {
	const row = context.db.sqlite.prepare(`
		SELECT source.json_body FROM tool_invocations tool
		JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
		WHERE tool.tool_invocation_id=?
	`).get(inputRequestId) as { json_body: string | null } | null | undefined;
	if (!row?.json_body) return undefined;
	try {
		const args = (JSON.parse(row.json_body) as { arguments_json?: { questions?: Array<{ question?: unknown }>; prompt?: unknown } }).arguments_json;
		const questions = (args?.questions ?? []).flatMap((question) => (typeof question.question === "string" ? [question.question] : []));
		return questions.length > 0 ? questions.join(" / ") : typeof args?.prompt === "string" ? args.prompt : undefined;
	} catch { return undefined; }
}

/** Readable events, in event order. */
function describeFlowRunAttention(
	context: AppServerContext,
	flowRunId: string,
	facts: readonly FlowRunAttentionFact[],
): FlowAttentionEvent[] {
	const graph = graphNodeFacts(context, flowRunId);
	const events = facts.map((fact): FlowAttentionEvent => {
		const node = graph.get(fact.graph_node_id);
		const label = node?.label ?? fact.graph_node_id;
		let reason: string | undefined;
		let question: string | undefined;
		if (fact.kind === "node_failed") {
			let error: JsonValue | undefined;
			try { error = fact.error_json ? JSON.parse(fact.error_json) as JsonValue : undefined; } catch { /* generic reason */ }
			reason = bounded(normalizeNodeFailure(error)?.message);
		}
		if (fact.kind === "user_question") {
			question = bounded(fact.question_style === "questionnaire" && fact.input_request_id
				? questionnaireText(context, fact.input_request_id)
				: fact.conversation_id && fact.turn_id
					? context.db.transaction((tx) => readConversationLatestAssistantOutputSync(tx, fact.conversation_id as string, fact.turn_id as string))?.text_body ?? undefined
					: undefined);
		}
		const detail = FLOW_ATTENTION_EVENT_TEXT({
			kind: fact.kind, nodeKind: node?.kind, label, graphNodeId: fact.graph_node_id,
			...(fact.question_style ? { questionStyle: fact.question_style } : {}),
			...(reason ? { reason } : {}), ...(question ? { question } : {}),
			flowStillRuns: false,
		});
		return {
			event_seq: fact.event_seq, kind: fact.kind, graph_node_id: fact.graph_node_id, node_label: label,
			node_run_id: fact.node_run_id,
			...(fact.question_style ? { question_style: fact.question_style } : {}),
			detail,
		};
	});
	return events;
}

/**
 * The result of a background graph.run: the Flow is started (or its Command is accepted and not yet applied; a Captain graph.run while another Flow is active is refused with active_flow_run_exists, it is never queued) and nothing waits.
 * The Flow's end is owed to Captain by the terminal notice machinery, so this result is never a delivery of it.
 */
export function backgroundRunResult(context: AppServerContext, commandId: string, graphId: string, options: { moved?: boolean } = {}): ToolResult {
  const row = context.db.sqlite.prepare(`
    SELECT command.status AS command_status, command.applied_flow_run_id AS flow_run_id, flow.status AS flow_status,
      COALESCE(flow.graph_snapshot_id, command.target_graph_snapshot_id) AS graph_snapshot_id
    FROM commands command LEFT JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
    WHERE command.command_id=? AND command.command_type='graph.run'
  `).get(commandId) as { command_status: string; flow_run_id: string | null; flow_status: string | null; graph_snapshot_id: string | null } | undefined;
  if (!row) return captainGraphInputFailure("graph_run_unavailable", "The graph.run command is unavailable.");
  if (row.command_status === "failed" || row.command_status === "cancelled") {
    return captainGraphInputFailure("graph_run_rejected", "The FlowRun could not be admitted.");
  }
  // The user moved a call that was waiting for the Flow: the same state as a background start, said as what happened.
  const notice = options.moved
    ? "The user moved this call to the background while it was waiting for the Flow (not a failure; the Flow was not stopped). The Flow keeps running and nothing here waits for it. When it ends you receive its result as a runtime notice (a report of what happened, not a new instruction). What to do now, and whether to end your Turn, is up to you."
    : "The Flow runs in the background and nothing here waits for it. When it ends you receive its result as a runtime notice (a report of what happened, not a new instruction); and you may end your Turn now.";
  const movedFact: Record<string, boolean> = options.moved ? { moved_to_background: true } : {};
  if (row.command_status !== "applied" || !row.flow_run_id || !row.flow_status) {
    const structured = { execution_phase: "admission", status: "queued", mode: "background", graph_id: graphId, command_id: commandId, flow_run_id: null, ...movedFact };
    const summary = options.moved ? "FlowRun moved to the background by the user: the command is accepted and the Flow has not started yet." : "FlowRun accepted in the background: the Flow has not started yet.";
    return { ok: true, summary, structured, modelText: `${JSON.stringify({ ...structured, summary })}\n\n${notice}` };
  }
  // The Flow had already ended when the moved call was settled: say what it ended as. The end is reported by its own notice, never by this result
  // (it is not an execution_phase "terminal" result, so it does not count as the end's delivery).
  if (options.moved && ["succeeded", "failed", "cancelled", "interrupted"].includes(row.flow_status)) {
    const structured = { execution_phase: "execution", status: row.flow_status, mode: "background", graph_id: graphId, graph_version_id: row.graph_snapshot_id,
      command_id: commandId, flow_run_id: row.flow_run_id, moved_to_background: true, flow_ended: true };
    const summary = `FlowRun moved to the background by the user, but the Flow had already ended: ${row.flow_status}.`;
    const ended = `The user moved this call to the background, but the Flow had already ended: ${row.flow_status} (this is not a failure of the move). This result does not carry the Flow's end: it is reported to you separately as a runtime notice (a report of what happened, not a new instruction), once. What to do now, and whether to end your Turn, is up to you.`;
    return { ok: true, summary, structured, modelText: `${JSON.stringify({ ...structured, summary })}\n\n${ended}` };
  }
  // A Flow row is "queued" for the instant before its first kick; to Captain it is running.
  const structured = { execution_phase: "execution", status: row.flow_status === "queued" ? "running" : row.flow_status, mode: "background", graph_id: graphId,
    graph_version_id: row.graph_snapshot_id, command_id: commandId, flow_run_id: row.flow_run_id, ...movedFact };
  const summary = options.moved ? `FlowRun moved to the background by the user: ${row.flow_run_id} keeps running.` : `FlowRun started in the background as ${row.flow_run_id}.`;
  return { ok: true, summary, structured, modelText: `${JSON.stringify({ ...structured, summary })}\n\n${notice}` };
}
