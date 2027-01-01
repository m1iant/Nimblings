import type { ModelInputContentPart } from "../../core";
import { readAcceptedInputContentSync } from "../commands/acceptedInputContent";
import { assertBoundNodeKindInTx } from "../graphs/boundGraphSnapshotPolicy";
import { readCommandByIdSync } from "../commands/commandStore";
import { classifyTurnOwnerSync } from "./turnOwner";
import type { CommandRecord } from "../commands/commandTypes";
import {
	readCommandStateAtEventSync,
	readOperationStateAtEventSync,
	type HistoricalOperationState,
} from "../repositoryReaders/conversationHistoryAtEvent";
import type { StorageTransaction, StorageReader } from "../types";

export type TurnSteerSummary = {
	steer_command_id: string;
	input_item_id: string;
	target_turn_id: string;
	status: "pending" | "applied" | "cancelled" | "needs_retarget" | "retargeted";
	accepted_event_seq: number;
	application?: {
		event_seq: number;
		model_call_id: string;
		model_input_ordinal: number;
		model_operation_status: HistoricalOperationState["operation_status"];
		model_outcome?: HistoricalOperationState["outcome"];
	};
	retarget_command_id?: string;
	source_queue_command_id?: string;
};
type TurnSteerState = TurnSteerSummary & {
	command: CommandRecord;
	text: string;
	parts: ModelInputContentPart[];
};
export function readConversationSteersSync(
	tx: StorageReader,
	conversationId: string,
	options: { throughEventSeq?: number } = {},
): TurnSteerState[] {
	const ids = tx.sqlite
		.prepare(
			"SELECT command_id FROM commands WHERE command_type='turn.steer' AND target_conversation_id=? ORDER BY queue_seq",
		)
		.all(conversationId) as { command_id: string }[];
	return ids
		.flatMap(({ command_id: commandId }) => {
			const row = readTurnSteerSync(tx, commandId, options);
			return row ? [row] : [];
		})
		.sort((a, b) => a.accepted_event_seq - b.accepted_event_seq);
}
export function readTurnSteersSync(
	tx: StorageReader,
	turnId: string,
	options: { throughEventSeq?: number } = {},
): TurnSteerState[] {
	const ids = tx.sqlite
		.prepare(
			"SELECT command_id FROM commands WHERE command_type='turn.steer' AND target_turn_id=? ORDER BY queue_seq",
		)
		.all(turnId) as { command_id: string }[];
	return ids.flatMap(({ command_id: commandId }) => {
		const row = readTurnSteerSync(tx, commandId, options);
		return row ? [row] : [];
	});
}
export function readPendingTurnSteersSync(
	tx: StorageReader,
	turnId: string,
	options: { throughEventSeq?: number } = {},
): TurnSteerState[] {
	if (options.throughEventSeq !== undefined)
		return readTurnSteersSync(tx, turnId, options).filter(
			(row) => row.status === "pending",
		);
	const ids = tx.sqlite
		.prepare(
			"SELECT command_id FROM commands WHERE command_type='turn.steer' AND target_turn_id=? AND status='queued' ORDER BY queue_seq",
		)
		.all(turnId) as { command_id: string }[];
	return ids.flatMap(({ command_id: commandId }) => {
		const row = readTurnSteerSync(tx, commandId);
		return row?.status === "pending" ? [row] : [];
	});
}

/** The response can only answer inputs accepted before its frozen request began.
 * Applied/cancelled Guides still fence an older answer; pending alone is not proof. */
export function hasTurnSteerAfterModelCallSync(tx: StorageReader, turnId: string, modelCallId: string): boolean {
	const start = tx.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='operation.starting'")
		.get(modelCallId) as { event_seq: number } | undefined;
	if (!start) return true;
	return Boolean(tx.sqlite.prepare(`
		SELECT 1 FROM commands guide JOIN events accepted
		  ON accepted.subject_kind='command' AND accepted.subject_id=guide.command_id AND accepted.event_type='command.accepted'
		WHERE guide.command_type='turn.steer' AND guide.target_turn_id=? AND accepted.event_seq>? LIMIT 1
	`).get(turnId, start.event_seq));
}

export function readTurnSteerSync(
	tx: StorageReader,
	commandId: string,
	options: { throughEventSeq?: number } = {},
): TurnSteerState | null {
	const boundary = options.throughEventSeq ?? Number.MAX_SAFE_INTEGER;
	if (!Number.isSafeInteger(boundary) || boundary < 0)
		throw new Error("steer_event_boundary_invalid");
	const raw = readCommandByIdSync(tx, commandId);
	if (
		raw?.command_type !== "turn.steer" ||
		!raw.input_item_id ||
		!raw.target_turn_id
	)
		return null;
	const lifecycle = readCommandStateAtEventSync(tx, commandId, boundary);
	if (!lifecycle) return null;
	const accepted = tx.sqlite
		.prepare(
			"SELECT event_seq FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='command.accepted' AND event_seq<=?",
		)
		.get(commandId, boundary) as { event_seq: number } | undefined;
	if (!accepted) return null;
	const content = readAcceptedInputContentSync(tx, raw.input_item_id);
	if (!content) throw new Error("steer_content_missing");
	const fromQueue = tx.sqlite
		.prepare(
			"SELECT payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='steer.from_queue' AND event_seq<=?",
		)
		.get(commandId, boundary) as { payload_json: string } | undefined;
	const applied = tx.sqlite
		.prepare(
			"SELECT event_seq,payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='steer.applied' AND event_seq<=?",
		)
		.get(commandId, boundary) as
		| { event_seq: number; payload_json: string }
		| undefined;
	const retarget = tx.sqlite
		.prepare(
			"SELECT subject_id FROM events WHERE subject_kind='command' AND event_type='steer.retargeted' AND json_extract(payload_json,'$.steer_command_id')=? AND event_seq<=?",
		)
		.get(commandId, boundary) as { subject_id: string } | undefined;
	const terminal = tx.sqlite
		.prepare(
			"SELECT 1 FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal' AND event_seq<=?",
		)
		.get(raw.target_turn_id, boundary);
	let application: TurnSteerSummary["application"];
	if (applied) {
		const body = JSON.parse(applied.payload_json) as {
			model_call_id: string;
			model_input_ordinal: number;
		};
		const model = readOperationStateAtEventSync(
			tx,
			body.model_call_id,
			boundary,
		);
		if (!model) throw new Error("steer_application_model_missing");
		application = {
			event_seq: applied.event_seq,
			...body,
			model_operation_status: model.operation_status,
			...(model.outcome ? { model_outcome: model.outcome } : {}),
		};
	}
	return {
		command: {
			...raw,
			...lifecycle,
			terminal_at: lifecycle.status === "queued" ? null : lifecycle.updated_at,
		},
		steer_command_id: commandId,
		input_item_id: raw.input_item_id,
		target_turn_id: raw.target_turn_id,
		accepted_event_seq: accepted.event_seq,
		text: content.text,
		parts: content.parts,
		status: applied
			? "applied"
			: retarget
				? "retargeted"
				: lifecycle.status === "cancelled" || lifecycle.status === "failed"
					? "cancelled"
					: terminal
						? "needs_retarget"
						: "pending",
		...(application ? { application } : {}),
		...(retarget ? { retarget_command_id: retarget.subject_id } : {}),
		...(fromQueue
			? {
					source_queue_command_id: JSON.parse(fromQueue.payload_json)
						.source_command_id as string,
				}
			: {}),
	};
}
export function readSteerSummaryForCommandSync(
	tx: StorageReader,
	commandId: string,
	throughEventSeq?: number,
): TurnSteerSummary | undefined {
	const command = readCommandByIdSync(tx, commandId);
	let originalId = commandId;
	if (command?.command_type !== "turn.steer") {
		const fromQueue = tx.sqlite
			.prepare(
				"SELECT subject_id FROM events WHERE subject_kind='command' AND event_type='steer.from_queue' AND json_extract(payload_json,'$.source_command_id')=? AND event_seq<=? ORDER BY event_seq DESC LIMIT 1",
			)
			.get(commandId, throughEventSeq ?? Number.MAX_SAFE_INTEGER) as
			| { subject_id: string }
			| undefined;
		const event = tx.sqlite
			.prepare(
				"SELECT payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND event_type IN ('steer.cancelled','steer.retargeted') AND event_seq<=?",
			)
			.get(commandId, throughEventSeq ?? Number.MAX_SAFE_INTEGER) as
			| { payload_json: string }
			| undefined;
		if (fromQueue) originalId = fromQueue.subject_id;
		else if (event)
			originalId = JSON.parse(event.payload_json).steer_command_id;
		else return undefined;
	}
	const row = readTurnSteerSync(tx, originalId, { throughEventSeq });
	if (!row) return undefined;
	const { command: ignoredCommand, text: ignoredText, parts: ignoredParts, ...summary } = row;
	return summary;
}

/** Started exact Turn with a Captain, node AINode, or graph-external Teammate owner. */
export function readSteerTargetSync(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
): {
	kind: "captain" | "ainode" | "agent";
	node_run_id?: string;
	flow_run_id?: string;
} | null {
	const row = tx.sqlite
		.prepare(`SELECT t.status,t.started_at,t.node_run_id,c.closed_at,
	 n.status AS node_status,n.flow_run_id,f.status AS flow_status
	 FROM turns t JOIN conversations c ON c.conversation_id=t.conversation_id
	 LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id LEFT JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
	 WHERE t.turn_id=? AND t.conversation_id=?
	   -- No other Turn of the Conversation is working: a later finished chat or a
	   -- queued spawn does not hide the node Turn that is running now.
	   AND NOT EXISTS (SELECT 1 FROM turns other WHERE other.conversation_id=t.conversation_id AND other.turn_id<>t.turn_id
	     AND other.status IN ('running','pausing','waiting_input','waiting_agent','waiting_tool'))`)
		.get(turnId, conversationId) as
		| {
				status: string;
				started_at: string | null;
				node_run_id: string | null;
				closed_at: string | null;
				node_status: string | null;
				flow_run_id: string | null;
				flow_status: string | null;
		  }
		| undefined;
	if (
		!row ||
		!row.started_at ||
		row.closed_at ||
		![
			"queued",
			"running",
			"waiting_tool",
			"waiting_agent",
			"waiting_input",
		].includes(row.status)
	)
		return null;
	const owner = classifyTurnOwnerSync(tx, turnId, conversationId);
	if (owner?.guideKind === "agent" || owner?.guideKind === "captain") return { kind: owner.guideKind };
	if (
		owner?.guideKind !== "ainode" || !row.node_run_id || !row.flow_run_id ||
		!["running", "waiting_tool", "waiting_agent", "waiting_input"].includes(
			row.node_status ?? "",
		) ||
		!["running", "waiting_tool", "waiting_agent", "waiting_input"].includes(
			row.flow_status ?? "",
		)
	)
		return null;
	assertBoundNodeKindInTx(tx, row.node_run_id, "AINode");
	return {
		kind: "ainode",
		node_run_id: row.node_run_id,
		flow_run_id: row.flow_run_id,
	};
}
