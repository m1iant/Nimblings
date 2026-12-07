import { REMINDER_NOTICE_ID_PREFIX, SHELL_EXIT_NOTICE_ID_PREFIX } from "../../core";
import { AI_NODE_VISIT_FRAME_KIND, CONTEXT_CHECKPOINT_KIND } from "../conversations/historyKindConstants";
import { userOpeningTurnSql } from "../conversations/conversationUserOpening";
import { parseGraphSnapshot } from "../graphs/graphSnapshotCodec";
import {
	carrierTurns, type Carried, expectedFolds, expectedHeadAndForeign, expectedRounds, nested, parse, readSummaryItem, type SummaryReading,
} from "./asyncInvariantSummary";
import type { SessionDbHandle } from "../types";

/**
 * A read-only check of the five async invariants described in docs/dev/async-runtime.md.
 * It reads the stored facts and event history for tests and writes nothing.
 *
 * Who is told, held back or stopped and whether a delivery counts are read independently from the tables. User-opening consent
 * uses the shared command-enumeration SQL; this check still supplies its own historical ready-event interval. Notice id prefixes
 * (`runtime-notice-ids.ts`), history kind names (`history-kind-constants.ts`) and graph snapshot decoding are also shared;
 * binding and event-prefix state rules are independent.
 *
 * Whether a Turn keeps its history (and so whether an Item it carries still reaches the model) is judged from the event prefix up
 * to a point, never from today's row: its status at that point is open (queued, running, pausing, paused, waiting_*) or completed,
 * or by that point one of its model calls ended with success (an `operation.terminal` event with outcome success) and was not a
 * context compaction call, or it was a node visit replaced by "Send now" (an `interrupt.transitioned` event naming it, a
 * replacement Turn of the same NodeRun, and its visit frame Item).
 *
 * The caller picks the moment: after the action it tests has settled (its promises awaited, the runtime drained, a Kill's
 * `complete` step written). The check judges what the store says; whether a process is still alive on the machine is for the
 * test to look at (pid), never inferred here.
 *
 * Known limits: a context compaction call is told apart by its id containing `_context_compaction` (and by the checkpoint that
 * names it); whoever changes how compaction calls are named changes what this check counts as a model answer. "Ended on record"
 * (a row in an end state) and "the process really stopped" (a Kill's process step done or already_ended; failed or
 * unknown_after_restart means not confirmed) are two questions; only the first is an invariant here.
 *
 * Two lists come back. `violations`: the store breaks an invariant. `undecidable`: the facts needed to judge are missing or their
 * order cannot be told; such a case is listed with what is missing and never dropped or counted as a pass.
 */

export type AsyncInvariantId = 1 | 2 | 3 | 4 | 5;

export type AsyncInvariantSubjectKind =
	| "turn" | "operation" | "input_request" | "node_run" | "flow_run" | "agent_spawn" | "shell_process" | "reminder" | "delivery" | "stop_action";

export type AsyncInvariantFinding = {
	invariant: AsyncInvariantId;
	/** A stable code: what is wrong (violation) or what is missing (undecidable). */
	code: string;
	subject_kind: AsyncInvariantSubjectKind;
	subject_id: string;
	recipient_conversation_id: string | null;
	stop_action_id: string | null;
	command_id: string | null;
	client_command_id: string | null;
	/** The events that place the finding, ascending. */
	event_seqs: number[];
	reason: string;
	evidence: Record<string, unknown>;
};

export type AsyncInvariantReport = {
	checkpoint: string | null;
	violations: AsyncInvariantFinding[];
	undecidable: AsyncInvariantFinding[];
};

type Db = Pick<SessionDbHandle, "sqlite">;

const TURN_END = ["completed", "failed", "cancelled", "interrupted"];
const RUN_END = ["succeeded", "failed", "cancelled", "interrupted"];
const OPERATION_END = ["finished", "crashed"];
const MAX_DELIVERIES = 3;
/** The cleanup reasons with which the runtime ends a background command as a side effect of ending something larger. */
const SIDE_EFFECT_CLEANUP = ["flow_terminal", "turn_interrupted", "recovery_cancel"];
const sqlList = (values: readonly string[]) => `(${values.map((value) => `'${value}'`).join(",")})`;
/**
 * "This shell.exec call asked for a background command or was moved to the background", over the call Item and the tool row:
 * the mode the model wrote in the call's arguments, or, for a direct call without arguments, the mode in the row's own input.
 * No mode at all is foreground. The expression is never NULL, so it may be negated.
 */
const backgroundShellSql = (callItem: string, tool: string) => `(COALESCE(json_extract(${callItem}.json_body,'$.arguments_json.mode'), json_extract(${tool}.direct_input_json,'$.mode'), 'foreground')='background'
	OR EXISTS (SELECT 1 FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=${tool}.tool_invocation_id))`;

export function checkAsyncInvariants(db: Db, options: { checkpoint?: string } = {}): AsyncInvariantReport {
	const facts = new Facts(db);
	const report: AsyncInvariantReport = { checkpoint: options.checkpoint ?? null, violations: [], undecidable: [] };
	checkParentEndsChildren(facts, report);
	const sources = readSessionSources(facts, report);
	checkEndedSourcesTold(facts, sources, report);
	checkSummariesCarryInFull(facts, sources, report);
	checkHeldBackDeliveries(facts, sources, report);
	checkInterruptNoticeStarts(facts, sources, report);
	checkStopAndKillSettled(facts, report);
	checkSessionOwners(facts, sources, report);
	checkReminderFlowRunBindings(facts, sources, report);
	report.violations.sort(compareFindings);
	report.undecidable.sort(compareFindings);
	return report;
}

function finding(
	invariant: AsyncInvariantId, code: string, subjectKind: AsyncInvariantSubjectKind, subjectId: string, reason: string,
	extra: Partial<Omit<AsyncInvariantFinding, "invariant" | "code" | "subject_kind" | "subject_id" | "reason">> = {},
): AsyncInvariantFinding {
	return {
		invariant, code, subject_kind: subjectKind, subject_id: subjectId,
		recipient_conversation_id: extra.recipient_conversation_id ?? null,
		stop_action_id: extra.stop_action_id ?? null,
		command_id: extra.command_id ?? null,
		client_command_id: extra.client_command_id ?? null,
		event_seqs: [...(extra.event_seqs ?? [])].filter((seq) => Number.isFinite(seq)).sort((a, b) => a - b),
		reason,
		evidence: extra.evidence ?? {},
	};
}

function compareFindings(a: AsyncInvariantFinding, b: AsyncInvariantFinding): number {
	const keys: Array<keyof AsyncInvariantFinding> = ["invariant", "code", "subject_kind", "subject_id", "recipient_conversation_id", "stop_action_id"];
	for (const key of keys) {
		const left = String(a[key] ?? "");
		const right = String(b[key] ?? "");
		if (left !== right) return left < right ? -1 : 1;
	}
	return 0;
}

/** Independent event-prefix check: do not use the production binding, admission, or delivery readers. */
function checkReminderFlowRunBindings(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	const flowRuns = facts.all<{ flow_run_id: string; graph_json: string }>(`
		SELECT flow.flow_run_id, snapshot.graph_json FROM flow_runs flow
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id ORDER BY flow.created_at,flow.flow_run_id`)
		.map(row => ({ ...row, graph: parseGraphSnapshot(JSON.parse(row.graph_json)).graph,
			events: facts.subjectEvents("flow_run", row.flow_run_id) }));
	const stateAt = (events: EventRow[], at: number): string | null => {
		let status: string | null = null;
		for (const event of events) {
			if (event.event_seq > at) break;
			if (event.event_type === "flow_run.created") status = "queued";
			else if (event.event_type === "flow_run.terminal") status = "terminal";
			else if (event.event_type === "flow_run.paused") status = "paused";
			else if (event.event_type === "flow_run.pausing") status = "pausing";
			else if (event.event_type === "flow_run.continued") status = String(parse(event.payload_json).status ?? "running");
			else if (event.event_type === "flow_run.running") status = "running";
		}
		return status;
	};
	for (const reminder of sources.filter(source => source.kind === "reminder")) {
		if (!reminder.owner_conversation_id) continue;
		const owner = facts.conversationOwner(reminder.owner_conversation_id);
		if (owner?.actor_kind !== "teammate" || !owner.teammate_id) continue;
		for (const flowRun of flowRuns) {
			const bound = flowRun.graph.contract.teammate_refs.some(ref => ref.teammateId === owner.teammate_id)
				|| flowRun.graph.nodes.some(node => node.kind === "AINode" && node.teammate_ref?.teammateId === owner.teammate_id);
			if (!bound) continue;
			const judge = (point: number, setting: boolean, itemId?: string) => {
				const state = stateAt(flowRun.events, point);
				if (!state || state === "terminal" || (!setting && state === "paused")) return;
				report.violations.push(finding(5, setting ? "reminder_set_during_bound_flow" : "reminder_notice_during_bound_flow",
					"reminder", reminder.id, `Reminder ${setting ? "was set" : "entered a Turn's history"} while its Teammate's bound Flow was ${state}.`,
					{ recipient_conversation_id: reminder.owner_conversation_id, event_seqs: [point],
						evidence: { flow_run_id: flowRun.flow_run_id, flow_status_at_event: state, ...(itemId ? { item_id: itemId } : {}) } }));
			};
			// No reminder-created event exists. A Flow already open at call admission and still open at
			// publication of its result proves an illegal acceptance; a call spanning creation is ambiguous.
			if (reminder.created_seq !== null) {
				const result = facts.get<{ result_item_id: string | null }>("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?", reminder.id);
				const end = result?.result_item_id ? facts.publication(result.result_item_id) : null;
				const start = stateAt(flowRun.events, reminder.created_seq);
				if (start && start !== "terminal" && end !== null && stateAt(flowRun.events, end) !== "terminal") judge(reminder.created_seq, true);
				else if ((!start && end !== null && stateAt(flowRun.events, end)) || (start && start !== "terminal"))
					report.undecidable.push(finding(5, "reminder_acceptance_order_unknown", "reminder", reminder.id,
						"There is no reminder-created event; the call/result interval does not prove the Flow state at acceptance.",
						{ recipient_conversation_id: reminder.owner_conversation_id, evidence: { flow_run_id: flowRun.flow_run_id } }));
			}
			for (const delivery of reminder.deliveries) {
				const item = facts.item(delivery.item_id);
				if (item?.item_kind === "system") {
					const point = facts.publication(delivery.item_id);
					if (point !== null) judge(point, false, delivery.item_id);
				} else for (const row of facts.all<{ turn_id: string }>(
					"SELECT turn_id FROM turns WHERE input_item_id=? ORDER BY ready_event_seq", delivery.item_id)) {
					const point = facts.turnCreatedSeq(row.turn_id);
					if (point !== null) judge(point, false, delivery.item_id);
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Reading the facts. Everything is a SELECT; the per-row history reads are cached for the length of one check.
// ---------------------------------------------------------------------------------------------------------------------------------

type EventRow = { event_seq: number; event_type: string; payload_json: string | null; occurred_at: string };

class Facts {
	private readonly cache = new Map<string, unknown>();
	constructor(readonly db: Db) {}

	all<T>(sql: string, ...params: unknown[]): T[] {
		return this.db.sqlite.prepare(sql).all(...(params as never[])) as T[];
	}

	get<T>(sql: string, ...params: unknown[]): T | undefined {
		return (this.db.sqlite.prepare(sql).get(...(params as never[])) as T | null) ?? undefined;
	}

	private memo<T>(key: string, read: () => T): T {
		if (!this.cache.has(key)) this.cache.set(key, read());
		return this.cache.get(key) as T;
	}

	turnEvents(turnId: string): EventRow[] {
		return this.memo(`turn:${turnId}`, () => this.all<EventRow>(
			"SELECT event_seq, event_type, payload_json, occurred_at FROM events WHERE subject_kind='turn' AND subject_id=? ORDER BY event_seq", turnId));
	}

	operationEvents(operationId: string): EventRow[] {
		return this.memo(`operation:${operationId}`, () => this.all<EventRow>(
			`SELECT event_seq, event_type, payload_json, occurred_at FROM events
			 WHERE operation_id=? OR (subject_kind='operation' AND subject_id=?) ORDER BY event_seq`, operationId, operationId));
	}

	subjectEvents(kind: string, id: string): EventRow[] {
		return this.memo(`${kind}:${id}`, () => this.all<EventRow>(
			"SELECT event_seq, event_type, payload_json, occurred_at FROM events WHERE subject_kind=? AND subject_id=? ORDER BY event_seq", kind, id));
	}

	/** The one `conversation_item.published` event of an Item, or null when there is none or more than one. */
	publication(itemId: string): number | null {
		const events = this.subjectEvents("conversation_item", itemId).filter((event) => event.event_type === "conversation_item.published");
		return events.length === 1 ? events[0]!.event_seq : null;
	}

	/** When an event happened (its own time, not the time of the row it is about). */
	eventTime(seq: number): string | null {
		return this.get<{ occurred_at: string }>("SELECT occurred_at FROM events WHERE event_seq=?", seq)?.occurred_at ?? null;
	}

	item(itemId: string): ItemRow | undefined {
		return this.memo(`item:${itemId}`, () => this.get<ItemRow>(
			"SELECT item_id, conversation_id, item_kind, producer_turn_id, created_at FROM conversation_items WHERE item_id=?", itemId));
	}

	turn(turnId: string): TurnRow | undefined {
		return this.memo(`turnrow:${turnId}`, () => this.get<TurnRow>(
			`SELECT turn_id, conversation_id, input_item_id, node_run_id, status, created_at, retry_of_turn_id FROM turns WHERE turn_id=?`, turnId));
	}

	/** The first event of a Turn (it is written when the Turn is made). */
	turnCreatedSeq(turnId: string): number | null {
		return this.turnEvents(turnId)[0]?.event_seq ?? null;
	}

	turnTerminal(turnId: string): EventRow | undefined {
		return this.turnEvents(turnId).find((event) => event.event_type === "turn.terminal");
	}

	/** Whether the Turn's history reaches later model requests as of event `at` (Infinity: now). Written from the stored facts. */
	turnKeepsHistoryAt(turnId: string, at: number): boolean | null {
		const turn = this.turn(turnId);
		if (!turn) return null;
		const events = this.turnEvents(turnId).filter((event) => event.event_seq <= at);
		if (events.length === 0) return null;
		const terminal = events.find((event) => event.event_type === "turn.terminal");
		const status = terminal ? String(parse(terminal.payload_json).status ?? "") : "open";
		if (!["failed", "cancelled", "interrupted"].includes(status)) return true;
		return this.modelAnsweredBy(turnId, at) || this.replacedNodeVisitBy(turn, at);
	}

	/** A model call of the Turn that ended with success by event `at`, not a context compaction call. */
	private modelAnsweredBy(turnId: string, at: number): boolean {
		const calls = this.memo(`calls:${turnId}`, () => this.all<{ model_call_id: string; checkpointed: number }>(`
			SELECT call.model_call_id,
			  EXISTS (SELECT 1 FROM conversation_items checkpoint WHERE checkpoint.producer_turn_id=call.turn_id AND checkpoint.item_kind='system'
			    AND json_extract(checkpoint.json_body,'$.checkpoint_kind')='${CONTEXT_CHECKPOINT_KIND}'
			    AND json_extract(checkpoint.json_body,'$.model_call_id')=call.model_call_id) AS checkpointed
			FROM model_calls call WHERE call.turn_id=?`, turnId));
		return calls.some((call) => !call.model_call_id.includes("_context_compaction") && !call.checkpointed
			&& this.operationEvents(call.model_call_id).some((event) => event.event_seq <= at && event.event_type === "operation.terminal"
				&& parse(event.payload_json).outcome === "success"));
	}

	/** A node Turn that "Send now" replaced within the same NodeRun keeps its visit: the transition, the replacement, the visit frame. */
	private replacedNodeVisitBy(turn: TurnRow, at: number): boolean {
		if (!turn.node_run_id) return false;
		const frames = this.all<{ item_id: string }>(`
			SELECT item_id FROM conversation_items WHERE producer_turn_id=? AND item_kind='system'
			  AND json_extract(json_body,'$.context_kind')='${AI_NODE_VISIT_FRAME_KIND}'`, turn.turn_id);
		if (!frames.some((frame) => (this.publication(frame.item_id) ?? Infinity) <= at)) return false;
		return this.all<{ event_seq: number }>(`
			SELECT transition.event_seq FROM events transition
			JOIN turns replacement ON replacement.turn_id=json_extract(transition.payload_json,'$.replacement_turn_id')
			WHERE transition.event_type='interrupt.transitioned' AND json_extract(transition.payload_json,'$.old_turn_id')=?
			  AND replacement.node_run_id=?`, turn.turn_id, turn.node_run_id).some((row) => row.event_seq <= at);
	}

	/**
	 * Whether the Item that carried a delivery still reached the model as of event `at`: a tool result always; a system Item while
	 * the Turn that produced it keeps its history; a notice input through the Turn it started, or, before any Turn started, while
	 * its command has not failed (a cancelled one counts: the user handled it, or a Stop folded it into a summary).
	 */
	itemCountsAt(itemId: string, at: number): boolean | null {
		const item = this.item(itemId);
		if (!item) return null;
		if (item.item_kind !== "system" && item.item_kind !== "user_input") return true;
		if (item.item_kind === "system") return item.producer_turn_id ? this.turnKeepsHistoryAt(item.producer_turn_id, at) : true;
		const started = this.memo(`started:${itemId}`, () => this.all<{ turn_id: string }>(
			"SELECT turn_id FROM turns WHERE input_item_id=? ORDER BY created_at, turn_id", itemId));
		const startedBy = started.filter((row) => (this.turnCreatedSeq(row.turn_id) ?? Infinity) <= at);
		if (startedBy.length > 0) {
			const kept = startedBy.map((row) => this.turnKeepsHistoryAt(row.turn_id, at));
			if (kept.some((value) => value === true)) return true;
			return kept.some((value) => value === null) ? null : false;
		}
		// Now: the command row. At an earlier point: the command.failed event; a failed row without that event cannot be placed.
		const commands = this.memo(`carried:${itemId}`, () => this.all<{ command_id: string; status: string }>("SELECT command_id, status FROM commands WHERE input_item_id=?", itemId));
		if (at === Infinity) return !commands.some((command) => command.status === "failed");
		let unknown = false;
		for (const command of commands) {
			const failedEvent = this.subjectEvents("command", command.command_id).find((event) => event.event_type === "command.failed");
			if (failedEvent && failedEvent.event_seq <= at) return false;
			if (!failedEvent && command.status === "failed") unknown = true;
		}
		return unknown ? null : true;
	}

	/** The events after which `itemCountsAt` may change: the Turns that carry the Item, their model calls, its commands. */
	itemChangePoints(itemId: string): number[] {
		const item = this.item(itemId);
		if (!item) return [];
		const turnIds = new Set<string>();
		if (item.producer_turn_id) turnIds.add(item.producer_turn_id);
		for (const row of this.all<{ turn_id: string }>("SELECT turn_id FROM turns WHERE input_item_id=?", itemId)) turnIds.add(row.turn_id);
		const points: number[] = [];
		for (const turnId of turnIds) {
			for (const event of this.turnEvents(turnId)) points.push(event.event_seq);
			// A "Send now" replacement keeps a node visit's history: the transition naming this Turn is a change point too.
			for (const row of this.all<{ event_seq: number }>(
				"SELECT event_seq FROM events WHERE event_type='interrupt.transitioned' AND json_extract(payload_json,'$.old_turn_id')=?", turnId)) points.push(row.event_seq);
			for (const row of this.all<{ item_id: string }>("SELECT item_id FROM conversation_items WHERE producer_turn_id=? AND item_kind='system'", turnId)) {
				const seq = this.publication(row.item_id);
				if (seq !== null) points.push(seq);
			}
			for (const call of this.all<{ model_call_id: string }>("SELECT model_call_id FROM model_calls WHERE turn_id=?", turnId))
				for (const event of this.operationEvents(call.model_call_id)) if (event.event_type === "operation.terminal") points.push(event.event_seq);
		}
		for (const command of this.all<{ command_id: string }>("SELECT command_id FROM commands WHERE input_item_id=?", itemId))
			for (const event of this.subjectEvents("command", command.command_id)) points.push(event.event_seq);
		return [...new Set(points)].sort((a, b) => a - b);
	}

	conversationOwner(conversationId: string): OwnerRow | undefined {
		return this.memo(`owner:${conversationId}`, () => this.get<OwnerRow>(`
			SELECT conversation.conversation_id, conversation.owner_discriminator, actor.actor_id, actor.actor_kind, actor.teammate_id,
			  EXISTS (SELECT 1 FROM ai_node_owners node_owner WHERE node_owner.conversation_id=conversation.conversation_id) AS node_owned
			FROM conversations conversation LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE conversation.conversation_id=?`, conversationId));
	}

	captainConversations(): string[] {
		return this.memo("roots", () => this.all<{ conversation_id: string }>(`
			SELECT conversation.conversation_id FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE actor.actor_kind='captain' ORDER BY conversation.conversation_id`).map((row) => row.conversation_id));
	}

	/** The Turn a tool call was made in: the model call's Turn, or the direct Turn. */
	toolCallerTurn(toolInvocationId: string): string | null {
		const row = this.get<{ turn_id: string | null }>(`
			SELECT COALESCE(call.turn_id, tool.direct_turn_id) AS turn_id FROM tool_invocations tool
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id WHERE tool.tool_invocation_id=?`, toolInvocationId);
		return row?.turn_id ?? null;
	}

	/** The foreground chain above a Turn: the Turn, the Turn that spawned it in the foreground, and so on up. */
	foregroundChain(turnId: string): TurnRow[] {
		const chain: TurnRow[] = [];
		const seen = new Set<string>();
		let current: string | null = turnId;
		while (current && !seen.has(current)) {
			seen.add(current);
			const turn = this.turn(current);
			if (!turn) break;
			chain.push(turn);
			const spawn: { agent_spawn_id: string } | undefined = this.get<{ agent_spawn_id: string }>(
				"SELECT agent_spawn_id FROM agent_spawns WHERE child_turn_id=? AND mode='foreground'", current);
			current = spawn ? this.toolCallerTurn(spawn.agent_spawn_id) : null;
		}
		return chain;
	}
}

type ItemRow = { item_id: string; conversation_id: string; item_kind: string; producer_turn_id: string | null; created_at: string };
type TurnRow = { turn_id: string; conversation_id: string; input_item_id: string; node_run_id: string | null; status: string; created_at: string; retry_of_turn_id: string | null };
type OwnerRow = { conversation_id: string; owner_discriminator: string | null; actor_id: string | null; actor_kind: string | null; teammate_id: string | null; node_owned: number };

// ---------------------------------------------------------------------------------------------------------------------------------
// Invariant 1: what belongs to a Turn, a NodeRun or a Flow has ended once its parent has.
// ---------------------------------------------------------------------------------------------------------------------------------

function checkParentEndsChildren(facts: Facts, report: AsyncInvariantReport): void {
	const open = (rows: Array<{ parent_kind: AsyncInvariantSubjectKind; parent_id: string; parent_status: string; child_kind: AsyncInvariantSubjectKind; child_id: string; child_status: string }>) => {
		for (const row of rows) {
			report.violations.push(finding(1, "child_open_after_parent_ended", row.child_kind, row.child_id,
				`The ${row.parent_kind} ${row.parent_id} ended (${row.parent_status}) while its ${row.child_kind} ${row.child_id} is still ${row.child_status}.`,
				{ evidence: { parent_kind: row.parent_kind, parent_id: row.parent_id, parent_status: row.parent_status, child_status: row.child_status } }));
		}
	};
	type Row = Parameters<typeof open>[0][number];
	// A Turn's model calls.
	open(facts.all<Row>(`
		SELECT 'turn' AS parent_kind, turn.turn_id AS parent_id, turn.status AS parent_status, 'operation' AS child_kind,
		  operation.operation_id AS child_id, operation.operation_status AS child_status
		FROM turns turn JOIN model_calls call ON call.turn_id=turn.turn_id JOIN operations operation ON operation.operation_id=call.model_call_id
		WHERE turn.status IN ${sqlList(TURN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}`));
	// A Turn's foreground tool calls: a background shell.exec call (its mode, or moved to the background) and the process it
	// started belong to the Conversation, not to the Turn; every other call of the Turn belongs to it.
	open(facts.all<Row>(`
		SELECT 'turn' AS parent_kind, turn.turn_id AS parent_id, turn.status AS parent_status, 'operation' AS child_kind,
		  operation.operation_id AS child_id, operation.operation_status AS child_status
		FROM tool_invocations tool
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		WHERE turn.status IN ${sqlList(TURN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}
		  AND NOT (tool.tool_id='tool:shell.exec' AND ${backgroundShellSql("call_item", "tool")})`));
	// A process a foreground call of the Turn started (not a background or moved call: those belong to the Conversation).
	open(facts.all<Row>(`
		SELECT 'turn' AS parent_kind, turn.turn_id AS parent_id, turn.status AS parent_status, 'operation' AS child_kind,
		  operation.operation_id AS child_id, operation.operation_status AS child_status
		FROM shell_processes process JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		JOIN operations operation ON operation.operation_id=process.process_ref
		LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		WHERE turn.status IN ${sqlList(TURN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}
		  AND NOT ${backgroundShellSql("call_item", "tool")}`));
	// A Turn's questionnaires.
	open(facts.all<Row>(`
		SELECT 'turn' AS parent_kind, turn.turn_id AS parent_id, turn.status AS parent_status, 'input_request' AS child_kind,
		  request.input_request_id AS child_id, request.status AS child_status
		FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		WHERE turn.status IN ${sqlList(TURN_END)} AND request.status='pending'`));
	// A Turn's foreground child rounds.
	open(facts.all<Row>(`
		SELECT 'turn' AS parent_kind, parent.turn_id AS parent_id, parent.status AS parent_status, 'turn' AS child_kind,
		  child.turn_id AS child_id, child.status AS child_status
		FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns parent ON parent.turn_id=call.turn_id
		WHERE spawn.mode='foreground' AND parent.status IN ${sqlList(TURN_END)} AND child.status NOT IN ${sqlList(TURN_END)}`));
	// A NodeRun's Turns, direct tool calls, TypeScript executions and questionnaires.
	open(facts.all<Row>(`
		SELECT 'node_run' AS parent_kind, node.node_run_id AS parent_id, node.status AS parent_status, 'turn' AS child_kind,
		  turn.turn_id AS child_id, turn.status AS child_status
		FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
		WHERE node.status IN ${sqlList(RUN_END)} AND turn.status NOT IN ${sqlList(TURN_END)}`));
	open(facts.all<Row>(`
		SELECT 'node_run' AS parent_kind, node.node_run_id AS parent_id, node.status AS parent_status, 'operation' AS child_kind,
		  operation.operation_id AS child_id, operation.operation_status AS child_status
		FROM tool_invocations tool JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE node.status IN ${sqlList(RUN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}
		UNION ALL
		SELECT 'node_run', node.node_run_id, node.status, 'operation', operation.operation_id, operation.operation_status
		FROM shell_processes process JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id JOIN operations operation ON operation.operation_id=process.process_ref
		WHERE node.status IN ${sqlList(RUN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}
		UNION ALL
		SELECT 'node_run', node.node_run_id, node.status, 'operation', operation.operation_id, operation.operation_status
		FROM typescript_executions execution JOIN node_runs node ON node.node_run_id=execution.node_run_id
		JOIN operations operation ON operation.operation_id=execution.typescript_execution_id
		WHERE node.status IN ${sqlList(RUN_END)} AND operation.operation_status NOT IN ${sqlList(OPERATION_END)}`));
	open(facts.all<Row>(`
		SELECT 'node_run' AS parent_kind, node.node_run_id AS parent_id, node.status AS parent_status, 'input_request' AS child_kind,
		  request.input_request_id AS child_id, request.status AS child_status
		FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
		WHERE node.status IN ${sqlList(RUN_END)} AND request.status='pending'`));
	// A Flow's NodeRuns.
	open(facts.all<Row>(`
		SELECT 'flow_run' AS parent_kind, flow.flow_run_id AS parent_id, flow.status AS parent_status, 'node_run' AS child_kind,
		  node.node_run_id AS child_id, node.status AS child_status
		FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE flow.status IN ${sqlList(RUN_END)} AND node.status NOT IN ${sqlList(RUN_END)}`));
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The work that belongs to a Conversation (invariants 2, 3, 5): background child rounds, background commands, reminders, Flows.
// ---------------------------------------------------------------------------------------------------------------------------------

type DeliveryRef = { delivery_id: number; table: string; item_id: string };

type SessionSource = {
	kind: "agent_spawn" | "shell_process" | "reminder" | "flow_run";
	id: string;
	/** The Conversation the work belongs to and that is told about its end (Captain for a Flow). */
	owner_conversation_id: string | null;
	/** The Turn that started it (null for a Flow). */
	started_by_turn_id: string | null;
	ended: boolean;
	/** The event that ended it (the end of a Flow is one `flow_run.terminal` event). */
	end_seq: number | null;
	/** The first event of the work: the order point "it existed before an action". */
	created_seq: number | null;
	created_at: string;
	/** How the end is told, by the current behavior: told on its own, carried by an action's summary, or not told. */
	duty: { kind: "each" } | { kind: "summary"; stop_action_id: string } | { kind: "none"; why: string } | { kind: "unknown"; why: string };
	deliveries: DeliveryRef[];
	notice_id: string | null;
	command_ids: string[];
};

function readSessionSources(facts: Facts, report: AsyncInvariantReport): SessionSource[] {
	const sources: SessionSource[] = [];
	const actions = readActions(facts);
	const turnEndedBy = new Map<string, StopAction>();
	for (const action of actions) for (const turnId of action.scope.turn_ids) turnEndedBy.set(turnId, action);
	const callerConversation = (turnId: string | null) => (turnId ? facts.turn(turnId)?.conversation_id ?? null : null);

	// Background child rounds: the caller's Conversation owns them.
	for (const row of facts.all<{ agent_spawn_id: string; child_turn_id: string }>(
		"SELECT agent_spawn_id, child_turn_id FROM agent_spawns WHERE mode='background' ORDER BY agent_spawn_id")) {
		const caller = facts.toolCallerTurn(row.agent_spawn_id);
		const child = facts.turn(row.child_turn_id);
		const terminal = facts.turnTerminal(row.child_turn_id);
		const ended = !!child && TURN_END.includes(child.status);
		const deliveries = facts.all<DeliveryRef>(
			"SELECT delivery_id, 'agent_spawn_deliveries' AS \"table\", item_id FROM agent_spawn_deliveries WHERE agent_spawn_id=? ORDER BY delivery_id", row.agent_spawn_id);
		let duty: SessionSource["duty"] = { kind: "each" };
		if (ended && !terminal) duty = { kind: "unknown", why: "missing_terminal_fact" };
		else if (terminal) {
			const stoppedBy = nested(parse(terminal.payload_json), "stopped_by");
			const action = turnEndedBy.get(row.child_turn_id);
			if (stoppedBy.reason === "ancestor" && stoppedBy.kind === "system") duty = { kind: "none", why: "ended_with_its_ancestor" };
			else if (stoppedBy.reason === "session_stop" || stoppedBy.reason === "session_kill") {
				const id = typeof stoppedBy.stop_action_id === "string" ? stoppedBy.stop_action_id : action?.stop_action_id;
				duty = id ? { kind: "summary", stop_action_id: id } : { kind: "unknown", why: "missing_terminal_fact" };
			} else {
				// A result being read when a Stop or Kill ended the Turn that carried it goes into that action's summary.
				for (const delivery of deliveries) {
					const carrier = carrierTurns(facts, delivery.item_id).map((turnId) => turnEndedBy.get(turnId)).find((value) => value);
					if (carrier) { duty = { kind: "summary", stop_action_id: carrier.stop_action_id }; break; }
				}
			}
		}
		sources.push({
			kind: "agent_spawn", id: row.agent_spawn_id, owner_conversation_id: callerConversation(caller), started_by_turn_id: caller,
			ended, end_seq: terminal?.event_seq ?? null, created_seq: facts.turnCreatedSeq(row.child_turn_id),
			created_at: child?.created_at ?? "", duty, deliveries, notice_id: null, command_ids: [],
		});
	}

	// Background commands: the Conversation of the Turn that started the call owns them.
	for (const row of facts.all<{ process_ref: string; tool_invocation_id: string; status: string; created_at: string; diagnostics_json: string | null }>(`
		SELECT process.process_ref, tool.tool_invocation_id, operation.operation_status AS status, operation.created_at, process.diagnostics_json
		FROM shell_processes process JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		JOIN operations operation ON operation.operation_id=process.process_ref
		LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		WHERE tool.direct_node_run_id IS NULL AND tool.tool_id='tool:shell.exec' AND ${backgroundShellSql("call_item", "tool")}
		ORDER BY process.process_ref`)) {
		const caller = facts.toolCallerTurn(row.tool_invocation_id);
		const noticeId = `${SHELL_EXIT_NOTICE_ID_PREFIX}${row.tool_invocation_id}`;
		const ended = OPERATION_END.includes(row.status);
		const diagnostics = parse(row.diagnostics_json);
		const cleanup = String(diagnostics.cleanup_reason ?? "");
		const code = String(diagnostics.code ?? "");
		let duty: SessionSource["duty"] = { kind: "each" };
		if (cleanup === "session_kill") {
			const action = actions.find((candidate) => candidate.kind === "kill" && candidate.scope.process_refs.includes(row.process_ref));
			duty = action ? { kind: "summary", stop_action_id: action.stop_action_id } : { kind: "unknown", why: "missing_terminal_fact" };
		} else if (SIDE_EFFECT_CLEANUP.includes(cleanup) || code.startsWith("ancestor_")) duty = { kind: "none", why: `ended_as_side_effect:${cleanup || code}` };
		const terminal = facts.operationEvents(row.process_ref).find((event) => event.event_type === "operation.terminal");
		sources.push({
			kind: "shell_process", id: row.process_ref, owner_conversation_id: callerConversation(caller), started_by_turn_id: caller,
			ended, end_seq: terminal?.event_seq ?? null, created_seq: facts.operationEvents(row.process_ref)[0]?.event_seq ?? null,
			created_at: row.created_at, duty, notice_id: noticeId, deliveries: runtimeNoticeDeliveries(facts, noticeId), command_ids: [],
		});
	}

	// Reminders: the Conversation that set them.
	for (const row of facts.all<{ reminder_id: string; conversation_id: string; created_turn_id: string; created_at: string; outcome: string | null }>(
		"SELECT reminder_id, conversation_id, created_turn_id, created_at, outcome FROM reminders ORDER BY reminder_id")) {
		const noticeId = `${REMINDER_NOTICE_ID_PREFIX}${row.reminder_id}`;
		sources.push({
			kind: "reminder", id: row.reminder_id, owner_conversation_id: row.conversation_id, started_by_turn_id: row.created_turn_id,
			ended: row.outcome !== null, end_seq: null, created_seq: facts.operationEvents(row.reminder_id)[0]?.event_seq ?? null,
			created_at: row.created_at, duty: row.outcome === "cancelled" ? { kind: "none", why: "reminder_cancelled" } : { kind: "each" },
			notice_id: noticeId, deliveries: runtimeNoticeDeliveries(facts, noticeId), command_ids: [],
		});
	}

	// Flows: the Session's Captain owns them and is told the end in full (a Stop's summary lists a cancelled Flow as well; that is
	// another piece of information and not a second telling of the end).
	const captainConversations = facts.captainConversations();
	const flowRuns = facts.all<{ flow_run_id: string; status: string; created_at: string }>("SELECT flow_run_id, status, created_at FROM flow_runs ORDER BY flow_run_id");
	if (flowRuns.length > 0 && captainConversations.length !== 1)
		report.undecidable.push(finding(5, "no_unique_captain", "flow_run", flowRuns[0]!.flow_run_id, `The Session has ${captainConversations.length} Captain Conversations; a Flow's owner cannot be named.`));
	for (const flowRun of flowRuns) {
		const terminals = facts.subjectEvents("flow_run", flowRun.flow_run_id).filter((event) => event.event_type === "flow_run.terminal");
		const ended = RUN_END.includes(flowRun.status);
		if (terminals.length > 1)
			report.undecidable.push(finding(2, "missing_terminal_fact", "flow_run", flowRun.flow_run_id, "The Flow has more than one terminal event.", { event_seqs: terminals.map((event) => event.event_seq) }));
		const terminal = terminals[0];
		sources.push({
			kind: "flow_run", id: flowRun.flow_run_id, owner_conversation_id: captainConversations.length === 1 ? captainConversations[0]! : null, started_by_turn_id: null,
			ended, end_seq: terminal?.event_seq ?? null,
			created_seq: facts.subjectEvents("flow_run", flowRun.flow_run_id).find(event => event.event_type === "flow_run.created")?.event_seq ?? null, created_at: flowRun.created_at,
			duty: ended && !terminal ? { kind: "unknown", why: "missing_terminal_fact" } : { kind: "each" },
			deliveries: terminal ? facts.all<DeliveryRef>(
				"SELECT delivery_id, 'captain_flow_terminal_deliveries' AS \"table\", item_id FROM captain_flow_terminal_deliveries WHERE flow_run_id=? AND terminal_event_seq=? ORDER BY delivery_id",
				flowRun.flow_run_id, terminal.event_seq) : [],
			notice_id: null, command_ids: [],
		});
	}
	for (const source of sources) {
		source.command_ids = [...new Set(source.deliveries.flatMap((delivery) =>
			facts.all<{ command_id: string }>("SELECT command_id FROM commands WHERE input_item_id=?", delivery.item_id).map((row) => row.command_id)))];
	}
	return sources;
}

function runtimeNoticeDeliveries(facts: Facts, noticeId: string): DeliveryRef[] {
	return facts.all<DeliveryRef>(
		"SELECT delivery_id, 'captain_runtime_notice_deliveries' AS \"table\", item_id FROM captain_runtime_notice_deliveries WHERE notice_id=? ORDER BY delivery_id", noticeId);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Invariant 2: each ended piece of work that belongs to a Conversation is in exactly one state for its one duty: delivered on its
// own, carried by a summary, not told by rule, still owed, or used up (three deliveries, none read).
// ---------------------------------------------------------------------------------------------------------------------------------

function checkEndedSourcesTold(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	for (const source of sources) {
		const subjectKind: AsyncInvariantSubjectKind = source.kind;
		const recipient = source.owner_conversation_id;
		const base = { recipient_conversation_id: recipient, command_id: source.command_ids[0] ?? null };
		if (source.deliveries.length > MAX_DELIVERIES)
			report.violations.push(finding(2, "too_many_deliveries", subjectKind, source.id,
				`The end was delivered ${source.deliveries.length} times; at most ${MAX_DELIVERIES} are allowed.`, { ...base, evidence: { deliveries: source.deliveries } }));
		for (const delivery of source.deliveries) {
			const item = facts.item(delivery.item_id);
			if (item && recipient && item.conversation_id !== recipient)
				report.violations.push(finding(2, "delivery_in_wrong_conversation", "delivery", `${delivery.table}:${delivery.delivery_id}`,
					`A delivery of ${source.kind} ${source.id} is an Item of ${item.conversation_id}, not of its owner ${recipient}.`, { ...base, evidence: { source: source.id, item_id: delivery.item_id } }));
		}
		if (!source.ended) continue;
		if (source.duty.kind === "unknown") {
			report.undecidable.push(finding(2, source.duty.why, subjectKind, source.id, `How the end of ${source.kind} ${source.id} is told cannot be read from its facts.`, base));
			continue;
		}
		const counting: Array<{ delivery: DeliveryRef; seq: number | null }> = [];
		for (const delivery of source.deliveries) {
			const counts = facts.itemCountsAt(delivery.item_id, Infinity);
			if (counts === null) {
				report.undecidable.push(finding(2, "carrier_history_unknown", subjectKind, source.id, `Whether delivery ${delivery.delivery_id} still counts cannot be read.`, { ...base, evidence: { delivery } }));
				continue;
			}
			if (counts) counting.push({ delivery, seq: facts.publication(delivery.item_id) });
		}
		if (counting.length > 1)
			report.violations.push(finding(2, "duplicate_counting_delivery", subjectKind, source.id,
				`The same end of ${source.kind} ${source.id} has ${counting.length} deliveries that still count.`,
				{ ...base, event_seqs: counting.map((entry) => entry.seq ?? NaN), evidence: { deliveries: counting.map((entry) => entry.delivery) } }));
		if (source.duty.kind === "none" && counting.length > 0)
			report.violations.push(finding(2, "independent_delivery_after_summary_or_none", subjectKind, source.id,
				`The end of ${source.kind} ${source.id} is not told by rule (${source.duty.why}), yet a delivery of it counts.`,
				{ ...base, event_seqs: counting.map((entry) => entry.seq ?? NaN), evidence: { deliveries: counting.map((entry) => entry.delivery) } }));
		if (source.duty.kind === "summary") {
			const duty = source.duty;
			const action = facts.get<{ stop_action_id: string }>("SELECT stop_action_id FROM session_stop_actions WHERE stop_action_id=?", duty.stop_action_id);
			if (!action) {
				report.violations.push(finding(2, "notice_not_classified", subjectKind, source.id, `The end is said to be carried by stop action ${source.duty.stop_action_id}, which does not exist.`, base));
				continue;
			}
			const anchor = actionAnchor(facts, readActions(facts).find((candidate) => candidate.stop_action_id === duty.stop_action_id)!);
			// A delivery made before the action (the one the action cut short) is history; a new one after it is a second telling.
			const late = counting.filter((entry) => anchor.seq !== null && entry.seq !== null && entry.seq > anchor.seq);
			if (late.length > 0)
				report.violations.push(finding(2, "independent_delivery_after_summary_or_none", subjectKind, source.id,
					`The end of ${source.kind} ${source.id} is carried by the summary of ${source.duty.stop_action_id}, yet it was delivered on its own after the action.`,
					{ ...base, stop_action_id: source.duty.stop_action_id, event_seqs: late.map((entry) => entry.seq ?? NaN), evidence: { deliveries: late.map((entry) => entry.delivery) } }));
		}
	}
}

/**
 * Every result a summary carries instead of telling it on its own: a background round the action ended (named only), a round whose
 * unread result it cut off (named with its result), each folded notice (named with its text). Judged on every summary Item
 * published for the action and the receiving Conversation; carried in full by one of them is enough. Cut, left out or not listed:
 * summary_truncated; not read to its place: summary_unreadable. Both are undecidable, never violations.
 */
function checkSummariesCarryInFull(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	const actions = readActions(facts);
	for (const action of actions) {
		const items = facts.all<{ conversation_id: string; text_body: string | null; json_body: string | null }>(`
			SELECT summary.conversation_id, item.text_body, item.json_body FROM session_stop_summary_deliveries summary
			JOIN conversation_items item ON item.item_id=summary.item_id WHERE summary.stop_action_id=? ORDER BY summary.delivery_id`, action.stop_action_id);
		const readings = new Map<string, SummaryReading[]>();
		for (const item of items) {
			const body = parse(item.json_body);
			const text = item.text_body ?? String(body.text ?? "");
			const ids = Array.isArray(body.stop_action_ids) ? body.stop_action_ids.filter((id): id is string => typeof id === "string") : [action.stop_action_id];
			const reading = readSummaryItem(text, ids, (id) => {
				const reported = actions.find((candidate) => candidate.stop_action_id === id);
				if (!reported) return { stopped: [], unread: [], folds: [], ...expectedHeadAndForeign(facts, { kind: "stop", scope: { turn_ids: [], flow_run_ids: [], process_refs: [] }, stopped_turn_ids: [], stopped_turns: [], folded: [], held_queue_scopes: [] }, item.conversation_id) };
				return {
					...expectedRounds(facts, reported, item.conversation_id),
					folds: expectedFolds(facts, reported, (conversationId) => conversationId === item.conversation_id),
					...expectedHeadAndForeign(facts, reported, item.conversation_id),
				};
			});
			readings.set(item.conversation_id, [...(readings.get(item.conversation_id) ?? []), reading]);
		}
		const where = (recipient: string) => ({ recipient_conversation_id: recipient, stop_action_id: action.stop_action_id, client_command_id: action.client_command_id });
		// A receiver's summary that lists what this action did to another receiver: a violation, each object once per receiver.
		const subjectOf = { turn: "turn", flow_run: "flow_run", shell_process: "shell_process", folded_notice: "stop_action", queue: "stop_action" } as const;
		for (const [recipient, list] of readings) {
			const seen = new Set<string>();
			for (const entry of list.flatMap((reading) => reading.foreign.get(action.stop_action_id) ?? [])) {
				if (seen.has(`${entry.kind}:${entry.id}`)) continue;
				seen.add(`${entry.kind}:${entry.id}`);
				const folded = entry.kind === "folded_notice";
				const byAction = folded || entry.kind === "queue";
				report.violations.push(finding(2, "summary_lists_other_receiver", subjectOf[entry.kind], byAction ? action.stop_action_id : entry.id,
					`The summary of ${action.stop_action_id} to ${recipient} lists ${folded ? "the folded notice command" : entry.kind} ${entry.id}, which belongs to another receiver.`,
					{ ...where(recipient), ...(folded ? { command_id: entry.id } : {}), evidence: { listed_kind: entry.kind, listed_id: entry.id } }));
			}
			// An own Turn, Flow or command line that reads but does not hold exactly the receiver's own part: the summary did not carry it in full.
			const lines = new Set<string>();
			for (const entry of list.flatMap((reading) => reading.incomplete.get(action.stop_action_id) ?? [])) {
				if (lines.has(entry.line)) continue;
				lines.add(entry.line);
				report.violations.push(finding(2, "summary_incomplete_for_receiver", "stop_action", action.stop_action_id,
					`The summary of ${action.stop_action_id} to ${recipient} does not hold exactly its own ${entry.line} line (expected ${JSON.stringify(entry.expected ?? null)}, found ${JSON.stringify(entry.actual ?? null)}).`,
					{ ...where(recipient), evidence: { line: entry.line, expected: entry.expected ?? null, actual: entry.actual ?? null } }));
			}
			// Whatever else could not be read to the end is reported for the action and receiver, even when every result of its own was
			// placed or it has none: a structure the reading does not know is never passed over silently.
			const stuck = list.find((reading) => reading.stoppedAt.has(action.stop_action_id));
			if (stuck) report.undecidable.push(finding(2, "summary_unreadable", "stop_action", action.stop_action_id,
				`The summary of ${action.stop_action_id} to ${recipient} could not be read to its end (stopped at offset ${stuck.stoppedAt.get(action.stop_action_id)}).`, where(recipient)));
		}
		const judge = (kind: AsyncInvariantSubjectKind, id: string, recipient: string, place: (reading: SummaryReading) => Carried | undefined) => {
			const found = readings.get(recipient);
			if (!found) return; // no summary yet: still owed, nothing to judge
			const states = found.map((reading) => ({ reading, carried: place(reading) }));
			if (states.some((state) => state.carried === "full")) return;
			const unread = states.find((state) => state.carried === undefined && state.reading.stoppedAt.has(action.stop_action_id));
			if (unread && !states.some((state) => state.carried)) {
				report.undecidable.push(finding(2, "summary_unreadable", kind, id,
					`The summary of ${action.stop_action_id} to ${recipient} could not be read in order up to ${kind} ${id} (stopped at offset ${unread.reading.stoppedAt.get(action.stop_action_id)}).`, where(recipient)));
				return;
			}
			const carried = states.find((state) => state.carried)?.carried;
			report.undecidable.push(finding(2, "summary_truncated", kind, id,
				`The summary of ${action.stop_action_id} to ${recipient} does not carry ${kind} ${id} in full (${carried ?? "not listed"}).`, where(recipient)));
		};
		for (const source of sources) {
			if (source.kind !== "agent_spawn" || source.duty.kind !== "summary" || source.duty.stop_action_id !== action.stop_action_id || !source.owner_conversation_id) continue;
			// A round whose result was already read (a delivery that still counts) is not told again by the summary.
			if (source.deliveries.some((delivery) => facts.itemCountsAt(delivery.item_id, Infinity) === true)) continue;
			judge("agent_spawn", source.id, source.owner_conversation_id, (reading) => reading.rounds.get(action.stop_action_id)?.get(source.id));
		}
		const folds = expectedFolds(facts, action);
		for (const fold of action.folded) {
			const kind: AsyncInvariantSubjectKind = fold.kind === "agent_spawn_result" ? "agent_spawn" : fold.kind === "flow_terminal" ? "flow_run" : "delivery";
			if (!folds.some((group) => group.command_id === fold.command_id)) continue;
			judge(kind, fold.source_id, fold.conversation_id, (reading) => reading.folded.get(action.stop_action_id)?.get(fold.command_id));
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Stop and Kill actions, and where each one stands in the event order.
// ---------------------------------------------------------------------------------------------------------------------------------

type StopAction = {
	stop_action_id: string;
	source_event_seq_watermark: number | null;
	/** The Turns the action ended as its scope lists them, with role and Conversation. */
	stopped_turns: Array<{ turn_id: string; role: string; conversation_id: string }>;
	/** The queue scopes the action held. */
	held_queue_scopes: string[];
	client_command_id: string;
	kind: "stop" | "kill";
	requested_at: string;
	scope: { turn_ids: string[]; flow_run_ids: string[]; process_refs: string[]; reminder_ids: string[] };
	/** Notice commands the action cancelled before they started, whose text its summary carries instead. */
	folded: Array<{ conversation_id: string; kind: string; source_id: string; command_id: string }>;
	/** The hold commands the action wrote on queues with a person's input waiting. */
	hold_command_ids: string[];
	/** The Turns the action ended as listed in its scope's stopped_turns. */
	stopped_turn_ids: string[];
};

function readActions(facts: Facts): StopAction[] {
	return facts.all<{ stop_action_id: string; client_command_id: string; kind: "stop" | "kill"; requested_at: string; scope_json: string }>(
		"SELECT stop_action_id, client_command_id, kind, requested_at, scope_json FROM session_stop_actions ORDER BY rowid").map((row) => {
		const scope = parse(row.scope_json);
		const list = (key: string) => (Array.isArray(scope[key]) ? (scope[key] as unknown[]).filter((value): value is string => typeof value === "string") : []);
		return {
			stop_action_id: row.stop_action_id, client_command_id: row.client_command_id, kind: row.kind, requested_at: row.requested_at,
			source_event_seq_watermark: typeof scope.source_event_seq_watermark === "number" && Number.isSafeInteger(scope.source_event_seq_watermark) && scope.source_event_seq_watermark >= 0
				? scope.source_event_seq_watermark : null,
			scope: { turn_ids: list("turn_ids"), flow_run_ids: list("flow_run_ids"), process_refs: list("process_refs"), reminder_ids: list("reminder_ids") },
			folded: (Array.isArray(scope.folded_notice_commands) ? scope.folded_notice_commands as unknown[] : [])
				.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
				.map((entry) => ({ conversation_id: String(entry.conversation_id ?? ""), kind: String(entry.kind ?? ""), source_id: String(entry.source_id ?? ""), command_id: String(entry.command_id ?? "") })),
			held_queue_scopes: (Array.isArray(scope.held_queues) ? scope.held_queues as unknown[] : [])
				.map((entry) => (entry && typeof entry === "object" ? String((entry as Record<string, unknown>).queue_scope ?? "") : ""))
				.filter((scope) => scope !== ""),
			hold_command_ids: (Array.isArray(scope.held_queues) ? scope.held_queues as unknown[] : [])
				.map((entry) => (entry && typeof entry === "object" ? String((entry as Record<string, unknown>).hold_command_id ?? "") : ""))
				.filter((id) => id !== ""),
			stopped_turns: (Array.isArray(scope.stopped_turns) ? scope.stopped_turns as unknown[] : [])
				.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
				.map((entry) => ({ turn_id: String(entry.turn_id ?? ""), role: String(entry.role ?? ""), conversation_id: String(entry.conversation_id ?? "") })),
			stopped_turn_ids: (Array.isArray(scope.stopped_turns) ? scope.stopped_turns as unknown[] : [])
				.map((entry) => (entry && typeof entry === "object" ? String((entry as Record<string, unknown>).turn_id ?? "") : ""))
				.filter((id) => id !== ""),
		};
	});
}

/**
 * New actions record the event watermark before they change facts. For old actions, derive the boundary from events they wrote;
 * an old action without such events has only its time (`seq` null).
 */
function actionAnchor(facts: Facts, action: StopAction): { seq: number | null } {
	if (action.source_event_seq_watermark !== null) return { seq: action.source_event_seq_watermark };
	const seqs: number[] = [];
	for (const turnId of action.scope.turn_ids) {
		const terminal = facts.turnTerminal(turnId);
		if (terminal) seqs.push(terminal.event_seq);
	}
	for (const flowRunId of action.scope.flow_run_ids) {
		const terminal = facts.subjectEvents("flow_run", flowRunId).find((event) => event.event_type === "flow_run.terminal");
		if (terminal) seqs.push(terminal.event_seq);
	}
	// An action that ended no Turn and no Flow still wrote events in its transaction: it cancelled the notice commands it folded
	// and held the queues with a person's input waiting.
	for (const folded of action.folded) {
		const cancelled = facts.subjectEvents("command", folded.command_id).find((event) => event.event_type === "command.cancelled");
		if (cancelled) seqs.push(cancelled.event_seq);
	}
	for (const holdId of action.hold_command_ids) for (const event of facts.subjectEvents("command", holdId)) seqs.push(event.event_seq);
	// A Kill ends every live command on record in its own transaction (the stop fence): that end event is the Kill's too.
	if (action.kind === "kill") for (const processRef of action.scope.process_refs) {
		const fence = facts.get<{ fenced: number }>(`
			SELECT json_extract(diagnostics_json,'$.observation_kind')='stop_fence' AND json_extract(diagnostics_json,'$.cleanup_reason')='session_kill' AS fenced
			FROM shell_processes WHERE process_ref=?`, processRef);
		const ended = facts.operationEvents(processRef).find((event) => event.event_type === "operation.terminal");
		if (fence?.fenced && ended) seqs.push(ended.event_seq);
	}
	return { seq: seqs.length > 0 ? Math.max(...seqs) : null };
}

/** Whether something made at (`createdSeq`, `createdAt`) existed when the action was taken: true, false or null (cannot tell). */
function existedAtAction(anchor: { seq: number | null }, action: StopAction, createdSeq: number | null, createdAt: string): boolean | null {
	if (action.source_event_seq_watermark !== null && createdSeq !== null) return createdSeq <= action.source_event_seq_watermark;
	if (anchor.seq !== null && createdSeq !== null) return createdSeq < anchor.seq;
	if (createdAt < action.requested_at) return true;
	if (createdAt > action.requested_at) return false;
	return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Invariant 3: while a Stop or Kill holds a receiving Conversation back, no delivery of held-back work starts to count there.
// Explicit Resume can restore its old notice input before the pre-request summary is written. At a settled checkpoint this is
// legal only with the matching interrupted_retried event and a full summary of this action in that same retry before its first call.
// ---------------------------------------------------------------------------------------------------------------------------------

function checkHeldBackDeliveries(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	const actions = readActions(facts);
	for (const action of actions) {
		const anchor = actionAnchor(facts, action);
		const receivers = facts.all<{ conversation_id: string }>("SELECT conversation_id FROM session_stop_action_receivers WHERE stop_action_id=?", action.stop_action_id)
			.map((row) => row.conversation_id);
		const summaries = facts.all<{ delivery_id: number; conversation_id: string; item_id: string }>(
			"SELECT delivery_id, conversation_id, item_id FROM session_stop_summary_deliveries WHERE stop_action_id=? ORDER BY delivery_id", action.stop_action_id);
		for (const receiver of receivers) {
			const receiverSummaries = summaries.filter((summary) => summary.conversation_id === receiver);
			for (const source of sources) {
				if (source.owner_conversation_id !== receiver) continue;
				// Independently read the establishing call and action boundary. Older reminder actions keep the approved time rule.
				let held: boolean | null = source.started_by_turn_id !== null && action.scope.turn_ids.includes(source.started_by_turn_id);
				if (!held) held = source.kind === "reminder" && action.source_event_seq_watermark === null
					? source.created_at <= action.requested_at : existedAtAction(anchor, action, source.created_seq, source.created_at);
				if (held === null) {
					report.undecidable.push(finding(3, "action_order_unknown", source.kind, source.id,
						`Whether ${source.kind} ${source.id} began before stop action ${action.stop_action_id} cannot be told.`, { recipient_conversation_id: receiver, stop_action_id: action.stop_action_id, client_command_id: action.client_command_id }));
					continue;
				}
				if (!held) continue;
				for (const delivery of source.deliveries) judgeHeldDelivery(facts, action, anchor, receiver, receiverSummaries, source, delivery, report);
			}
		}
	}
}

/**
 * Interrupt is different from a Session Stop: a queued carrier already counts, but must not automatically
 * create a Turn. Judge at Turn creation, so a later user's message cannot legalize an earlier wrong start.
 * Read source/delivery history independently of the application gate; use shared user-opening consent within this check's interval.
 */
function checkInterruptNoticeStarts(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	const noticeItem = (itemId: string) => !!facts.get(`SELECT 1 FROM agent_spawn_deliveries WHERE item_id=?
		UNION ALL SELECT 1 FROM captain_runtime_notice_deliveries WHERE item_id=?
		UNION ALL SELECT 1 FROM captain_flow_terminal_deliveries WHERE item_id=?`, itemId, itemId, itemId);
	const interruptions = facts.all<{ command_id: string; turn_id: string; conversation_id: string }>(`
		SELECT command.command_id, turn.turn_id, turn.conversation_id FROM commands command
		JOIN turns turn ON turn.turn_id=command.target_turn_id AND turn.conversation_id=command.target_conversation_id
		JOIN actors actor ON actor.actor_id=turn.actor_id
		WHERE command.command_type='conversation.interrupt' AND command.status='applied' AND turn.node_run_id IS NULL
		  AND (actor.actor_kind='captain' OR (actor.actor_kind='teammate' AND actor.teammate_id IS NOT NULL))
		ORDER BY turn.ready_event_seq`);
	for (const interrupted of interruptions) {
		const ended = facts.turn(interrupted.turn_id)!;
		const terminal = facts.turnTerminal(ended.turn_id);
		const body = parse(terminal?.payload_json ?? null);
		if (!terminal || body.status !== "interrupted" || nested(body, "stopped_by").kind !== "user"
			|| (!ended.retry_of_turn_id && noticeItem(ended.input_item_id))) continue;
		for (const source of sources) {
			// QUESTION-6(a) includes Flow. Q2: no inheritance from an interrupted ancestor.
			if (source.owner_conversation_id !== ended.conversation_id) continue;
			for (const delivery of source.deliveries) for (const { turn_id: turnId } of facts.all<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE input_item_id=? ORDER BY ready_event_seq", delivery.item_id)) {
				const turn = facts.turn(turnId)!;
				const point = facts.turnCreatedSeq(turnId);
				if (point === null || point <= terminal.event_seq || turn.retry_of_turn_id) continue;
				// Explicit Run now/Guide replacement names this exact command and replacement Turn.
				if (facts.get(`SELECT 1 FROM events transition JOIN commands selected
					ON selected.command_id=json_extract(transition.payload_json,'$.selected_command_id')
					WHERE transition.event_type='interrupt.transitioned' AND selected.input_item_id=?
					  AND json_extract(transition.payload_json,'$.replacement_turn_id')=?`, delivery.item_id, turnId)) continue;
				if (source.created_seq === null) {
					report.undecidable.push(finding(3, "interrupt_source_order_unknown", source.kind, source.id,
						"The source's establishing event is missing; its Interrupt order cannot be read.", { recipient_conversation_id: ended.conversation_id, command_id: interrupted.command_id }));
					continue;
				}
				if (source.created_seq > terminal.event_seq) continue;
				const opened = !!facts.get(`SELECT 1 FROM turns opening
					WHERE opening.conversation_id=? AND opening.ready_event_seq>? AND opening.ready_event_seq<?
					  AND ${userOpeningTurnSql("opening")}
					UNION ALL SELECT 1 FROM reopen_report_handoffs handoff
					WHERE handoff.conversation_id=? AND handoff.after_event_seq>=? AND handoff.after_event_seq<?`,
					ended.conversation_id, terminal.event_seq, point, ended.conversation_id, terminal.event_seq, point);
				if (!opened) report.violations.push(finding(3, "automatic_notice_started_after_user_interrupt", "turn", turnId,
					`A notice of ${source.kind} ${source.id} automatically opened the directly interrupted Conversation before applied input, Resume or hand-back.`,
					{ recipient_conversation_id: ended.conversation_id, command_id: interrupted.command_id,
						event_seqs: [source.created_seq, terminal.event_seq, point], evidence: { source_kind: source.kind, source_id: source.id, item_id: delivery.item_id, interrupted_turn_id: ended.turn_id } }));
			}
		}
	}
}

function judgeHeldDelivery(
	facts: Facts, action: StopAction, anchor: { seq: number | null }, receiver: string,
	summaries: Array<{ delivery_id: number; item_id: string }>, source: SessionSource, delivery: DeliveryRef, report: AsyncInvariantReport,
): void {
	const where = { recipient_conversation_id: receiver, stop_action_id: action.stop_action_id, client_command_id: action.client_command_id };
	const published = facts.publication(delivery.item_id);
	if (published === null) {
		report.undecidable.push(finding(3, "publication_missing", "delivery", `${delivery.table}:${delivery.delivery_id}`, "The delivery Item has no single publication event.", where));
		return;
	}
	// The points where the delivery may start to count: its publication, and later changes of the Turns that carry it.
	const points = [published, ...facts.itemChangePoints(delivery.item_id).filter((seq) => seq > published)];
	let countedBefore = false;
	for (const point of points) {
		const counts = facts.itemCountsAt(delivery.item_id, point);
		if (counts === null) {
			report.undecidable.push(finding(3, "carrier_history_unknown", "delivery", `${delivery.table}:${delivery.delivery_id}`, "Whether the delivery counted at this point cannot be read.", { ...where, event_seqs: [point] }));
			return;
		}
		const startsToCount = counts && !countedBefore;
		countedBefore = counts;
		if (!startsToCount) continue;
		// Was the action already taken at this point?
		let after: boolean | null;
		if (anchor.seq !== null) after = point > anchor.seq;
		else {
			// No event of the action: compare the time of this very point (the publication or the change), never the Item's own time.
			const time = facts.eventTime(point);
			after = time === null ? null : time > action.requested_at ? true : time < action.requested_at ? false : null;
		}
		if (after === null) {
			report.undecidable.push(finding(3, "action_order_unknown", "delivery", `${delivery.table}:${delivery.delivery_id}`, "Whether the delivery came after the stop action cannot be told.", { ...where, event_seqs: [point] }));
			continue;
		}
		if (!after) continue;
		// Was the hold already lifted: a summary delivery published by this point that counted then, or three of them?
		const earlier = summaries.map((summary) => ({ summary, seq: facts.publication(summary.item_id) })).filter((entry) => entry.seq !== null && entry.seq <= point);
		const states = earlier.map((entry) => facts.itemCountsAt(entry.summary.item_id, point));
		if (states.some((state) => state === null)) {
			report.undecidable.push(finding(3, "carrier_history_unknown", "delivery", `${delivery.table}:${delivery.delivery_id}`, "Whether the summary counted at this point cannot be read.", { ...where, event_seqs: [point] }));
			continue;
		}
		const lifted = states.some((state) => state === true) || earlier.length >= MAX_DELIVERIES;
		if (!lifted && !resumedInputWithSummary(facts, delivery.item_id, point, action.stop_action_id, summaries))
			report.violations.push(finding(3, "counting_delivery_while_held", "delivery", `${delivery.table}:${delivery.delivery_id}`,
				`A delivery of ${source.kind} ${source.id} started to count while stop action ${action.stop_action_id} held ${receiver} back.`,
				{ ...where, event_seqs: [point, ...(anchor.seq !== null ? [anchor.seq] : [])], evidence: { source_kind: source.kind, source_id: source.id, item_id: delivery.item_id } }));
	}
}

/** Read the consent and carrier facts independently; no production recognition/deferral rule is called. */
function resumedInputWithSummary(facts: Facts, itemId: string, point: number, actionId: string, summaries: Array<{ item_id: string }>): boolean {
	if (facts.item(itemId)?.item_kind !== "user_input") return false;
	const retries = facts.all<{ turn_id: string; retry_of_turn_id: string }>(`
		SELECT retry.turn_id,retry.retry_of_turn_id FROM turns retry JOIN turns original ON original.turn_id=retry.retry_of_turn_id
		WHERE retry.input_item_id=? AND original.input_item_id=retry.input_item_id
		  AND retry.conversation_id=original.conversation_id AND retry.node_run_id IS NULL`, itemId);
	return retries.some((retry) => {
		if (facts.turnCreatedSeq(retry.turn_id) !== point) return false;
		const consent = facts.turnEvents(retry.retry_of_turn_id).find((event) => event.event_type === "turn.interrupted_retried"
			&& parse(event.payload_json).retry_turn_id === retry.turn_id && event.event_seq > point);
		if (!consent) return false;
		const firstCall = Math.min(Infinity, ...facts.all<{ model_call_id: string }>("SELECT model_call_id FROM model_calls WHERE turn_id=?", retry.turn_id)
			.map((call) => facts.operationEvents(call.model_call_id)[0]?.event_seq ?? -Infinity));
		if (!Number.isFinite(firstCall)) return false;
		return summaries.some((summary) => {
			const item = facts.item(summary.item_id);
			const published = facts.publication(summary.item_id);
			if (item?.item_kind !== "system" || item.producer_turn_id !== retry.turn_id || published === null
				|| published <= consent.event_seq || published >= firstCall) return false;
			const body = parse(facts.get<{ json_body: string | null }>("SELECT json_body FROM conversation_items WHERE item_id=?", summary.item_id)?.json_body ?? null);
			// Later failure can invalidate the new summary and restore F; it does not undo the earlier explicit opening.
			return body.kind === "session_stop_summary" && body.reminder !== true && Array.isArray(body.stop_action_ids)
				&& body.stop_action_ids.includes(actionId) && facts.itemCountsAt(summary.item_id, firstCall) === true;
		});
	});
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Invariant 4: after a Stop no Turn or Flow that existed is open; after a Kill's cleanup nothing that existed is open on record,
// except a command whose stop is recorded as not confirmed.
// ---------------------------------------------------------------------------------------------------------------------------------

function checkStopAndKillSettled(facts: Facts, report: AsyncInvariantReport): void {
	for (const action of readActions(facts)) {
		const anchor = actionAnchor(facts, action);
		const where = { stop_action_id: action.stop_action_id, client_command_id: action.client_command_id };
		const steps = latestSteps(facts, action.stop_action_id);
		const complete = steps.get("complete");
		if (!complete) {
			report.undecidable.push(finding(4, "kill_cleanup_incomplete", "stop_action", action.stop_action_id, `The ${action.kind} has no complete step yet.`, where));
			continue;
		}
		const code = action.kind === "stop" ? "open_after_stop" : "open_after_kill";
		const judge = (kind: AsyncInvariantSubjectKind, id: string, status: string, createdSeq: number | null, createdAt: string) => {
			const existed = existedAtAction(anchor, action, createdSeq, createdAt);
			if (existed === null)
				report.undecidable.push(finding(4, "action_order_unknown", kind, id, `Whether ${kind} ${id} existed at the ${action.kind} cannot be told.`, where));
			else if (existed)
				report.violations.push(finding(4, code, kind, id, `The ${kind} ${id} existed at the ${action.kind} and is still ${status}.`,
					{ ...where, event_seqs: [...(createdSeq !== null ? [createdSeq] : []), ...(anchor.seq !== null ? [anchor.seq] : [])], evidence: { status } }));
		};
		for (const turn of facts.all<{ turn_id: string; status: string; created_at: string }>(
			`SELECT turn_id, status, created_at FROM turns WHERE status NOT IN ${sqlList(TURN_END)} ORDER BY turn_id`))
			judge("turn", turn.turn_id, turn.status, facts.turnCreatedSeq(turn.turn_id), turn.created_at);
		for (const flowRun of facts.all<{ flow_run_id: string; status: string; created_at: string }>(
			`SELECT flow_run_id, status, created_at FROM flow_runs WHERE status NOT IN ${sqlList(RUN_END)} ORDER BY flow_run_id`))
			judge("flow_run", flowRun.flow_run_id, flowRun.status, facts.subjectEvents("flow_run", flowRun.flow_run_id)[0]?.event_seq ?? null, flowRun.created_at);
		if (action.kind === "stop") continue;
		for (const node of facts.all<{ node_run_id: string; status: string; created_at: string }>(
			`SELECT node_run_id, status, created_at FROM node_runs WHERE status NOT IN ${sqlList(RUN_END)} ORDER BY node_run_id`))
			judge("node_run", node.node_run_id, node.status, facts.subjectEvents("node_run", node.node_run_id)[0]?.event_seq ?? null, node.created_at);
		for (const request of facts.all<{ input_request_id: string; created_at: string }>(`
			SELECT request.input_request_id, operation.created_at FROM input_requests request
			JOIN operations operation ON operation.operation_id=request.input_request_id WHERE request.status='pending' ORDER BY request.input_request_id`))
			judge("input_request", request.input_request_id, "pending", facts.operationEvents(request.input_request_id)[0]?.event_seq ?? null, request.created_at);
		for (const reminder of facts.all<{ reminder_id: string; created_at: string }>("SELECT reminder_id, created_at FROM reminders WHERE outcome IS NULL ORDER BY reminder_id"))
			judge("reminder", reminder.reminder_id, "without an outcome", facts.operationEvents(reminder.reminder_id)[0]?.event_seq ?? null, reminder.created_at);
		// Every operation, a command's process included: the Kill's own transaction ends a live command on record (its stop fence) before
		// any signal, so after the cleanup none that existed is open on record. Whether the process really stopped is a different
		// question, answered by its process step (done / already_ended: confirmed; failed / unknown_after_restart: not confirmed).
		for (const operation of facts.all<{ operation_id: string; operation_status: string; created_at: string }>(`
			SELECT operation_id, operation_status, created_at FROM operations
			WHERE operation_status NOT IN ${sqlList(OPERATION_END)} ORDER BY operation_id`))
			judge("operation", operation.operation_id, operation.operation_status, facts.operationEvents(operation.operation_id)[0]?.event_seq ?? null, operation.created_at);
		// Every process the Kill captured has a step: without one, nothing shows whether it was stopped.
		for (const processRef of action.scope.process_refs) {
			if (!steps.has(`process:${processRef}`))
				report.violations.push(finding(4, "kill_process_step_missing", "shell_process", processRef,
					`The Kill captured process ${processRef} but recorded no step for it.`, where));
		}
	}
}

function latestSteps(facts: Facts, stopActionId: string): Map<string, { result: string; attempt: number }> {
	const steps = new Map<string, { result: string; attempt: number }>();
	for (const row of facts.all<{ step_key: string; attempt: number; result: string }>(
		"SELECT step_key, attempt, result FROM session_stop_action_steps WHERE stop_action_id=? ORDER BY step_key, attempt", stopActionId))
		steps.set(row.step_key, { result: row.result, attempt: row.attempt });
	return steps;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Invariant 5: what belongs to a Conversation (other than its own Turns) belongs to Captain's or a named Teammate's Conversation,
// and none of it was started inside a graph.
// ---------------------------------------------------------------------------------------------------------------------------------

function checkSessionOwners(facts: Facts, sources: SessionSource[], report: AsyncInvariantReport): void {
	for (const source of sources) {
		if (!source.owner_conversation_id) {
			if (source.kind !== "flow_run")
				report.undecidable.push(finding(5, "ownership_chain_broken", source.kind, source.id, `The Conversation that owns ${source.kind} ${source.id} cannot be found.`));
			continue;
		}
		const owner = facts.conversationOwner(source.owner_conversation_id);
		const where = { recipient_conversation_id: source.owner_conversation_id };
		if (!owner) {
			report.undecidable.push(finding(5, "ownership_chain_broken", source.kind, source.id, `Conversation ${source.owner_conversation_id} does not exist.`, where));
			continue;
		}
		const named = owner.actor_kind === "captain" || (owner.actor_kind === "teammate" && !!owner.teammate_id);
		if (!named || owner.node_owned)
			report.violations.push(finding(5, "owner_not_captain_or_teammate", source.kind, source.id,
				`${source.kind} ${source.id} belongs to Conversation ${source.owner_conversation_id}, whose owner is ${owner.actor_kind ?? owner.owner_discriminator ?? "nobody"}.`,
				{ ...where, evidence: { actor_id: owner.actor_id, actor_kind: owner.actor_kind, teammate_id: owner.teammate_id, node_owned: !!owner.node_owned } }));
		if (source.started_by_turn_id) {
			const inGraph = facts.foregroundChain(source.started_by_turn_id).find((turn) => turn.node_run_id !== null);
			if (inGraph)
				report.violations.push(finding(5, "background_work_from_graph", source.kind, source.id,
					`${source.kind} ${source.id} was started under Turn ${inGraph.turn_id} of NodeRun ${inGraph.node_run_id}; a graph may not leave work behind.`,
					{ ...where, evidence: { node_turn_id: inGraph.turn_id, node_run_id: inGraph.node_run_id } }));
		}
		for (const delivery of source.deliveries) {
			const item = facts.item(delivery.item_id);
			if (item && item.conversation_id !== source.owner_conversation_id)
				report.violations.push(finding(5, "owner_mismatch", "delivery", `${delivery.table}:${delivery.delivery_id}`,
					`A delivery of ${source.kind} ${source.id} went to ${item.conversation_id}, not to its owner ${source.owner_conversation_id}.`, { ...where, evidence: { source: source.id } }));
		}
	}
}
