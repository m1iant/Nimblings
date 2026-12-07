import type { CommandRecord } from "../commands/commandTypes";
import type { SessionDbHandle } from "../types";
import { noticeTurnSql } from "./conversationInputBudget";
import { userOpeningTurnSql } from "./conversationUserOpening";
import { reminderNoticeIdSql, shellNoticeIdSql } from "../notices/runtimeNoticeSources";

type Source = Pick<SessionDbHandle, "sqlite">;
export type ConversationInterruptNoticeFact = {
	command_id: string;
	turn_id: string;
	event_seq: number;
};
export type InterruptNoticeSource = {
	kind: "shell" | "reminder" | "spawn" | "flow";
	source_id: string;
	conversation_id: string;
	established_event_seq: number;
};
export type TurnInterruptOpeningFact = {
	opening_turn_id: string;
	opening_event_seq: number;
	opening_kind: "message" | "resume";
	interrupt_command_id: string;
	interrupted_turn_id: string;
	interrupt_event_seq: number;
};

// Consent uses the shared opening predicate; this local test only labels an already verified opening.
const resumeOpeningTurnSql = (turn: string) => `(${turn}.node_run_id IS NULL AND EXISTS (
	SELECT 1 FROM commands resume WHERE resume.command_type='turn.retry_interrupted' AND resume.status='applied'
	  AND resume.applied_turn_id=${turn}.turn_id AND resume.target_turn_id=${turn}.retry_of_turn_id
	  AND resume.target_conversation_id=${turn}.conversation_id))`;
const DIRECT_CONVERSATION_INTERRUPTS_SQL = `
	SELECT command.command_id, ended.turn_id, ended.conversation_id, terminal.event_seq
	FROM commands command
	JOIN turns ended ON ended.turn_id=command.target_turn_id AND ended.conversation_id=command.target_conversation_id
	JOIN actors actor ON actor.actor_id=ended.actor_id
	JOIN events terminal ON terminal.subject_kind='turn' AND terminal.subject_id=ended.turn_id AND terminal.event_type='turn.terminal'
	WHERE command.command_type='conversation.interrupt' AND command.status='applied' AND ended.node_run_id IS NULL
	  AND (actor.actor_kind='captain' OR (actor.actor_kind='teammate' AND actor.teammate_id IS NOT NULL))
	  AND json_extract(terminal.payload_json,'$.status')='interrupted'
	  AND json_extract(terminal.payload_json,'$.stopped_by.kind')='user'
	  AND NOT ${noticeTurnSql("ended")}`;

/**
 * Direct user Interrupts of a named Agent outside a node, still awaiting applied input in this Conversation.
 * A queued message, Guide, node visit, assigned task or automatic notice is not an opening. Explicit Resume is, including
 * Resume of a notice input; do not change the real-input predicate shared by the automatic-work budgets.
 * A hand-back opens only Interrupts already present in its frozen event snapshot; later Interrupts still hold notices.
 * These facts survive restart. No current clock, retained-history test or ancestor closure is involved.
 */
export function readConversationInterruptNoticeFactsSync(source: Source, conversationId: string): ConversationInterruptNoticeFact[] {
	return source.sqlite.prepare(`
		SELECT interrupted.command_id, interrupted.turn_id, interrupted.event_seq
		FROM (${DIRECT_CONVERSATION_INTERRUPTS_SQL}) interrupted
		WHERE interrupted.conversation_id=?
		  AND NOT EXISTS (SELECT 1 FROM reopen_report_handoffs handoff
		    WHERE handoff.conversation_id=interrupted.conversation_id AND handoff.after_event_seq>=interrupted.event_seq)
		  AND NOT EXISTS (
		    SELECT 1 FROM turns opener
		    WHERE opener.conversation_id=interrupted.conversation_id AND opener.ready_event_seq>interrupted.event_seq
		      AND ${userOpeningTurnSql("opener")})
		ORDER BY interrupted.event_seq, interrupted.command_id
	`).all(conversationId) as ConversationInterruptNoticeFact[];
}

/**
 * The direct Interrupts for which this exact applied Turn is the first opening in its Conversation.
 * Unlike the pending-hold reader, this keeps returning the same facts after the opening or later Turns end,
 * so every request of that opening can use the same explanation. Empty for unknown/later/notice/node Turns;
 * a verified Resume of a notice is an opening. No Item, history visibility or rendered wording is written.
 */
export function readTurnInterruptOpeningFactsSync(source: Source, turnId: string): TurnInterruptOpeningFact[] {
	return source.sqlite.prepare(`
		SELECT opening.turn_id AS opening_turn_id, opening.ready_event_seq AS opening_event_seq,
		       CASE WHEN ${resumeOpeningTurnSql("opening")} THEN 'resume' ELSE 'message' END AS opening_kind,
		       interrupted.command_id AS interrupt_command_id, interrupted.turn_id AS interrupted_turn_id,
		       interrupted.event_seq AS interrupt_event_seq
		FROM (${DIRECT_CONVERSATION_INTERRUPTS_SQL}) interrupted
		JOIN turns opening ON opening.conversation_id=interrupted.conversation_id AND opening.ready_event_seq>interrupted.event_seq
		WHERE opening.turn_id=? AND ${userOpeningTurnSql("opening")}
		  AND NOT EXISTS (SELECT 1 FROM reopen_report_handoffs handoff
		    WHERE handoff.conversation_id=interrupted.conversation_id AND handoff.after_event_seq>=interrupted.event_seq
		      AND handoff.after_event_seq<opening.ready_event_seq)
		  AND NOT EXISTS (
		    SELECT 1 FROM turns earlier
		    WHERE earlier.conversation_id=interrupted.conversation_id AND earlier.ready_event_seq>interrupted.event_seq
		      AND earlier.ready_event_seq<opening.ready_event_seq AND ${userOpeningTurnSql("earlier")})
		ORDER BY interrupted.event_seq, interrupted.command_id
	`).all(turnId) as TurnInterruptOpeningFact[];
}

/** QUESTION-6(a): every notice source, including Flow, waits if established before a still-pending direct Interrupt. */
export function readNoticeSourceInterruptBlockSync(source: Source, notice: InterruptNoticeSource): ConversationInterruptNoticeFact | undefined {
	return readConversationInterruptNoticeFactsSync(source, notice.conversation_id)
		.find((interrupt) => notice.established_event_seq <= interrupt.event_seq);
}

/** Trusted establishing facts, before or after queueing; prefixes alone never classify an input. */
export function readRuntimeNoticeInterruptBlockSync(source: Source, noticeId: string): ConversationInterruptNoticeFact | undefined {
	const notice = source.sqlite.prepare(`
		SELECT 'shell' AS kind, process.process_ref AS source_id, caller.conversation_id, started.event_seq AS established_event_seq
		FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		JOIN events started ON started.operation_id=process.process_ref AND started.event_type='operation.starting'
		WHERE ${shellNoticeIdSql("tool")}=@notice
		UNION ALL
		SELECT 'reminder', reminder.reminder_id, reminder.conversation_id, started.event_seq
		FROM reminders reminder
		JOIN events started ON started.operation_id=reminder.reminder_id AND started.event_type='operation.starting'
		WHERE ${reminderNoticeIdSql("reminder")}=@notice
	`).get({ notice: noticeId }) as InterruptNoticeSource | null;
	return notice ? readNoticeSourceInterruptBlockSync(source, notice) : undefined;
}

/** The spawn's own establishing event, before a carrier exists, for shared batch partitioning. */
export function readAgentSpawnNoticeInterruptBlockSync(source: Source, agentSpawnId: string): ConversationInterruptNoticeFact | undefined {
	const notice = source.sqlite.prepare(`
		SELECT 'spawn' AS kind, spawn.agent_spawn_id AS source_id, caller.conversation_id, started.event_seq AS established_event_seq
		FROM agent_spawns spawn
		JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns caller ON caller.turn_id=call.turn_id
		WHERE spawn.agent_spawn_id=?
	`).get(agentSpawnId) as InterruptNoticeSource | undefined;
	return notice ? readNoticeSourceInterruptBlockSync(source, notice) : undefined;
}

/** All sources carried by this queued input, in delivery order. One held member holds the whole input. */
export function readNoticeCommandInterruptBlockSync(source: Source, command: Pick<CommandRecord, "input_item_id">): ConversationInterruptNoticeFact | undefined {
	if (!command.input_item_id) return undefined;
	const runtime = source.sqlite.prepare(`SELECT notice_id FROM captain_runtime_notice_deliveries WHERE item_id=? ORDER BY delivery_id`)
		.all(command.input_item_id) as Array<{ notice_id: string }>;
	for (const row of runtime) {
		const block = readRuntimeNoticeInterruptBlockSync(source, row.notice_id);
		if (block) return block;
	}
	const rounds = source.sqlite.prepare(`
		SELECT 'spawn' AS kind, spawn.agent_spawn_id AS source_id, caller.conversation_id, started.event_seq AS established_event_seq, delivery.delivery_id
		FROM agent_spawn_deliveries delivery JOIN agent_spawns spawn ON spawn.agent_spawn_id=delivery.agent_spawn_id
		JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns caller ON caller.turn_id=call.turn_id
		WHERE delivery.item_id=@item
		UNION ALL
		SELECT 'flow', delivery.flow_run_id, item.conversation_id, started.event_seq, delivery.delivery_id
		FROM captain_flow_terminal_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id
		JOIN events started ON started.subject_kind='flow_run' AND started.subject_id=delivery.flow_run_id AND started.event_type='flow_run.created'
		WHERE delivery.item_id=@item ORDER BY delivery_id
	`).all({ item: command.input_item_id }) as InterruptNoticeSource[];
	for (const notice of rounds) {
		const block = readNoticeSourceInterruptBlockSync(source, notice);
		if (block) return block;
	}
	return undefined;
}
