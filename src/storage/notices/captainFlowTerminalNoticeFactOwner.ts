import { flowRunTerminalDeliveryCountsSql } from "./captainFlowTerminalEffectiveSql";
import { MAX_NOTICE_DELIVERIES } from "../sqlite/schema/schemaNoticeCarrier";
import { noticeDeliveriesExhausted } from "./noticeDeliveryOwedSql";
import { materializeToolResult } from "../operations/toolResultCodec";
import { readNormalizedToolResultItemSync } from "../operations/toolResultItemReader";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { nowIso, parseJsonValue } from "../utils";

/**
 * Facts of how a Flow's end reaches Captain. Whether Captain is owed the news is not
 * stored: it is a `flow_run.terminal` event with no row in captain_flow_terminal_deliveries. A delivery row is written in the
 * same transaction that hands the news over (the result of Captain's graph.run, a system Item of Captain's running
 * Turn, or the input of a queued Captain input), so the news and its record commit together or not at all.
 *
 * This module only reads and records facts. It decides nothing about when or how to deliver. The one runtime caller so far is
 * the write of a tool result (recordToolResultFlowTerminalDeliveryInTx).
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

type CaptainFlowRunTerminalChannel = "tool_result" | "in_turn" | "notice_turn";

/** A Flow end Captain has not been told about. */
export type OwedFlowRunTerminalNotice = {
	flow_run_id: string;
	/** The `flow_run.terminal` event, which is also the order the owed ends are listed in. */
	terminal_event_seq: number;
	/** When the end was recorded (that event's time). */
	terminal_at: string;
	/** The Flow's final status as the FlowRun row has it now. */
	flow_status: "succeeded" | "failed" | "cancelled" | "interrupted";
};

type FlowTerminalDelivery = {
	delivery_id: number;
	flow_run_id: string;
	terminal_event_seq: number;
	channel: CaptainFlowRunTerminalChannel;
	item_id: string;
	tool_invocation_id: string | null;
	created_at: string;
};

type RecordFlowRunTerminalDeliveryInput = {
	flow_run_id: string;
	channel: CaptainFlowRunTerminalChannel;
	/** The Item that carries the news: the tool result, the system Item or the Captain input. */
	item_id: string;
	/** The graph.run call whose result it is; required exactly for `tool_result`. */
	tool_invocation_id?: string;
	at?: string;
};

/** The delivery row `delivery` still counts: the Item that carries it still reaches Captain's later requests (captain-flow-terminal-effective-sql.ts). */
const COUNTS = flowRunTerminalDeliveryCountsSql("delivery");

const DELIVERY_COLUMNS = "delivery_id, flow_run_id, terminal_event_seq, channel, item_id, tool_invocation_id, created_at";

/**
 * Every Flow end that has no delivery that still counts, oldest end first (a delivery whose Item Captain never read does not count,
 * see captain-flow-terminal-effective-sql.ts), except an end already delivered MAX_NOTICE_DELIVERIES times. The same rule serves
 * the scan and the transaction that delivers, so a Flow is owed exactly while this lists it.
 */
export function listOwedFlowRunTerminalNotices(source: Source): OwedFlowRunTerminalNotice[] {
	return source.sqlite.prepare(`
		SELECT terminal.subject_id AS flow_run_id, terminal.event_seq AS terminal_event_seq, terminal.occurred_at AS terminal_at,
		       flow.status AS flow_status
		FROM events terminal
		JOIN flow_runs flow ON flow.flow_run_id = terminal.subject_id
		WHERE terminal.event_type = 'flow_run.terminal' AND terminal.subject_kind = 'flow_run'
		  AND NOT EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries delivery WHERE delivery.terminal_event_seq = terminal.event_seq AND ${COUNTS})
		  AND (SELECT COUNT(*) FROM captain_flow_terminal_deliveries given WHERE given.terminal_event_seq = terminal.event_seq) < ${MAX_NOTICE_DELIVERIES}
		ORDER BY terminal.event_seq
	`).all() as OwedFlowRunTerminalNotice[];
}

/**
 * How many times the end of a Flow was delivered to Captain, and whether one of them still counts; `exhausted` once it was sent the most
 * times and none counts: nothing more is sent. The same shape as `readNoticeDeliveryStatusSync` gives a command's or a round's notice.
 */
export function readFlowRunTerminalDeliveryStatusSync(source: Source, flowRunId: string): { attempts: number; counted: boolean; exhausted: boolean } {
	const row = source.sqlite.prepare(`
		SELECT (SELECT COUNT(*) FROM captain_flow_terminal_deliveries given WHERE given.terminal_event_seq = terminal.event_seq) AS attempts,
		       EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries delivery WHERE delivery.terminal_event_seq = terminal.event_seq AND ${COUNTS}) AS counted
		FROM events terminal
		WHERE terminal.event_type = 'flow_run.terminal' AND terminal.subject_kind = 'flow_run' AND terminal.subject_id = ?
		ORDER BY terminal.event_seq DESC LIMIT 1
	`).get(flowRunId) as { attempts: number; counted: number } | undefined;
	if (!row) return { attempts: 0, counted: false, exhausted: false };
	return { attempts: row.attempts, counted: row.counted === 1, exhausted: noticeDeliveriesExhausted(row.counted === 1, row.attempts) };
}

/**
 * Whether the end of a Flow was sent to Captain the most times and none of them counts: the one fact the Flow's page and card show. It
 * reads the carriers (the Items) only once the end was sent that many times, so a card read stays free of the transcript.
 */
export function isFlowRunTerminalDeliveryExhaustedSync(source: Source, flowRunId: string): boolean {
	const row = source.sqlite.prepare(`
		SELECT COUNT(*) AS attempts FROM captain_flow_terminal_deliveries given
		WHERE given.terminal_event_seq = (SELECT terminal.event_seq FROM events terminal WHERE terminal.event_type = 'flow_run.terminal'
			AND terminal.subject_kind = 'flow_run' AND terminal.subject_id = ? ORDER BY terminal.event_seq DESC LIMIT 1)
	`).get(flowRunId) as { attempts: number };
	return row.attempts >= MAX_NOTICE_DELIVERIES && readFlowRunTerminalDeliveryStatusSync(source, flowRunId).exhausted;
}

/** The deliveries of one Flow's end, in the order they were recorded, the ones Captain never read included. Empty while Captain has not been told at all. */
export function readFlowRunTerminalDeliveriesSync(source: Source, flowRunId: string): FlowTerminalDelivery[] {
	return source.sqlite.prepare(`SELECT ${DELIVERY_COLUMNS} FROM captain_flow_terminal_deliveries WHERE flow_run_id = ? ORDER BY delivery_id`)
		.all(flowRunId) as FlowTerminalDelivery[];
}

/** The deliveries of one Flow's end that still count (Captain has read them or will), in the order they were recorded. */
export function readCountingFlowRunTerminalDeliveriesSync(source: Source, flowRunId: string): FlowTerminalDelivery[] {
	return source.sqlite.prepare(`SELECT ${DELIVERY_COLUMNS} FROM captain_flow_terminal_deliveries delivery WHERE delivery.flow_run_id = ? AND ${COUNTS} ORDER BY delivery_id`)
		.all(flowRunId) as FlowTerminalDelivery[];
}

/**
 * Records, in the caller's transaction, that Captain was told of a Flow's end. Idempotent: when the end already has a delivery
 * it changes nothing and returns that delivery. Throws when the Flow has not ended. The triggers still refuse a delivery that
 * does not match its channel (wrong Item kind, a call that is not Captain's graph.run).
 */
export function recordFlowRunTerminalDeliveryInTx(
	tx: StorageTransaction,
	input: RecordFlowRunTerminalDeliveryInput,
): { kind: "recorded" | "already_delivered"; delivery: FlowTerminalDelivery } {
	const terminal = tx.sqlite.prepare(`
		SELECT event_seq FROM events
		WHERE event_type = 'flow_run.terminal' AND subject_kind = 'flow_run' AND subject_id = ?
		ORDER BY event_seq DESC LIMIT 1
	`).get(input.flow_run_id) as { event_seq: number } | undefined;
	if (!terminal) throw new Error(`flow_terminal_delivery_not_terminal: ${input.flow_run_id} has no flow_run.terminal event`);
	// A delivery that still counts keeps the end delivered; so does the limit on deliveries (the latest one is returned then).
	const existing = tx.sqlite.prepare(`SELECT ${DELIVERY_COLUMNS} FROM captain_flow_terminal_deliveries delivery
		WHERE delivery.terminal_event_seq = ? AND ${COUNTS} ORDER BY delivery_id LIMIT 1`).get(terminal.event_seq) as FlowTerminalDelivery | undefined
		?? ((tx.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE terminal_event_seq = ?").get(terminal.event_seq) as { n: number }).n >= MAX_NOTICE_DELIVERIES
			? tx.sqlite.prepare(`SELECT ${DELIVERY_COLUMNS} FROM captain_flow_terminal_deliveries WHERE terminal_event_seq = ? ORDER BY delivery_id DESC LIMIT 1`).get(terminal.event_seq) as FlowTerminalDelivery
			: undefined);
	if (existing) return { kind: "already_delivered", delivery: existing };
	const delivery = tx.sqlite.prepare(`
		INSERT INTO captain_flow_terminal_deliveries (flow_run_id, terminal_event_seq, channel, item_id, tool_invocation_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		RETURNING ${DELIVERY_COLUMNS}
	`).get(
		input.flow_run_id, terminal.event_seq, input.channel, input.item_id ?? null, input.tool_invocation_id ?? null, input.at ?? nowIso(),
	) as FlowTerminalDelivery;
	return { kind: "recorded", delivery };
}

/**
 * Called by the write of a model-origin tool result, in that same transaction. When the call is Captain's graph.run and
 * its result carries a Flow's end (`execution_phase: "terminal"`), records the tool_result delivery for that end. Anything else
 * (attention, detached or refused results, another tool, a Flow whose end was never recorded) records nothing and never throws,
 * so a result is never lost because of this record. An end that already has a delivery keeps it: a result that reads an end
 * told before is a read, not a second delivery.
 */
export function recordToolResultFlowRunTerminalDeliveryInTx(
	tx: StorageTransaction,
	input: { tool_invocation_id: string; result_item_id: string; at?: string },
): FlowTerminalDelivery | undefined {
	const tool = tx.sqlite.prepare(`
		SELECT tool.tool_id FROM tool_invocations tool
		JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
		JOIN turns turn ON turn.turn_id = call.turn_id
		JOIN actors actor ON actor.actor_id = turn.actor_id AND actor.actor_kind = 'captain'
		WHERE tool.tool_invocation_id = ? AND tool.tool_id = 'tool:graph.run'
	`).get(input.tool_invocation_id) as { tool_id: string } | undefined;
	if (!tool) return undefined;
	const flowRunId = terminalFlowRunOfResultItem(tx, input.result_item_id);
	if (!flowRunId) return undefined;
	const ended = tx.sqlite.prepare(`
		SELECT 1 FROM events WHERE event_type = 'flow_run.terminal' AND subject_kind = 'flow_run' AND subject_id = ? LIMIT 1
	`).get(flowRunId);
	if (!ended) return undefined;
	return recordFlowRunTerminalDeliveryInTx(tx, {
		flow_run_id: flowRunId, channel: "tool_result", item_id: input.result_item_id, tool_invocation_id: input.tool_invocation_id, at: input.at,
	}).delivery;
}

/** The Flow a result item reports the end of, if it does. An inline body is read directly; one stored as an Artifact is read whole. */
function terminalFlowRunOfResultItem(tx: StorageReader, itemId: string): string | undefined {
	const row = tx.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id = ? AND item_kind = 'tool_result'")
		.get(itemId) as { json_body: string | null } | undefined;
	if (!row) return undefined;
	let structured: unknown;
	if (row.json_body) {
		structured = (parseJsonValue(row.json_body) as { payload?: { structured?: unknown } } | undefined)?.payload?.structured;
	} else {
		try { structured = materializeToolResult(tx, readNormalizedToolResultItemSync(tx, itemId)).structured; } catch { return undefined; }
	}
	if (!structured || typeof structured !== "object" || Array.isArray(structured)) return undefined;
	const { execution_phase: phase, flow_run_id: flowRunId } = structured as { execution_phase?: unknown; flow_run_id?: unknown };
	return phase === "terminal" && typeof flowRunId === "string" ? flowRunId : undefined;
}
