import { SHELL_EXIT_NOTICE_ID_PREFIX, REMINDER_NOTICE_ID_PREFIX } from "../../../../core";
import type { SessionDbHandle } from "../../../../storage";

type NativeFlowTrigger = Readonly<{ kind: "flow_terminal"; flow_run_id: string; graph_id: string; run_ordinal: number; terminal_event_seq: number }>;
type RuntimeTurnTrigger = NativeFlowTrigger | Readonly<{ kind: "report_handback"; actions: readonly { client_command_id: string; tool_invocation_id: string | null }[] }> | Readonly<{ kind: "reopen_report"; client_command_id: string; pending_choice: string | null }> | Readonly<{ kind: "runtime_notices"; tool_invocation_ids: readonly string[] }>;
const noticeTurns = new WeakMap<object, { turnId: string; source?: RuntimeTurnTrigger }>();

/** Ordinary notifications own the Turn input; report handback owns its native receiver-side carrier. */
export function readAutomaticCaptainTurnProof(db: SessionDbHandle, turnId: string): object | undefined {
    const handback = readReportHandbackTurnProof(db, turnId);
    if (handback) return handback;
	const row = db.sqlite.prepare(`SELECT turn.turn_id FROM turns turn
		JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN conversation_items input ON input.item_id=turn.input_item_id AND input.conversation_id=turn.conversation_id
		WHERE turn.turn_id=? AND actor.actor_kind IN ('captain','teammate') AND turn.node_run_id IS NULL
		AND NOT EXISTS(SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn.turn_id)
		AND (EXISTS(SELECT 1 FROM captain_runtime_notice_deliveries delivery WHERE delivery.item_id=input.item_id)
		 OR EXISTS(SELECT 1 FROM captain_flow_terminal_deliveries delivery WHERE delivery.item_id=input.item_id)
		 OR EXISTS(SELECT 1 FROM agent_spawn_deliveries delivery WHERE delivery.item_id=input.item_id))`)
		.get(turnId) as { turn_id: string } | undefined;
	if (!row) return undefined;
	const proof = Object.freeze({ kind: "native_runtime_notification" });
	const deliveries = db.sqlite.prepare(`SELECT delivery.flow_run_id,delivery.terminal_event_seq,snapshot.graph_id FROM captain_flow_terminal_deliveries delivery
		JOIN turns turn ON turn.input_item_id=delivery.item_id
		JOIN flow_runs flow ON flow.flow_run_id=delivery.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		WHERE turn.turn_id=? AND delivery.channel='notice_turn'`).all(turnId) as { flow_run_id: string; terminal_event_seq: number; graph_id: string }[];
	let source: RuntimeTurnTrigger | undefined;
	if (deliveries.length === 1) {
		const delivery = deliveries[0]!;
		const runs = db.sqlite.prepare(`SELECT flow.flow_run_id FROM flow_runs flow
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN events created ON created.subject_kind='flow_run' AND created.subject_id=flow.flow_run_id AND created.event_type='flow_run.created'
			WHERE snapshot.graph_id=? ORDER BY created.event_seq`).all(delivery.graph_id) as { flow_run_id: string }[];
		if (new Set(runs.map(run => run.flow_run_id)).size !== runs.length) throw new Error("Ambiguous Flow source occurrence.");
		const runOrdinal = runs.findIndex(run => run.flow_run_id === delivery.flow_run_id) + 1;
		if (runOrdinal < 1) throw new Error("Missing Flow source occurrence.");
		source = Object.freeze({ kind: "flow_terminal", ...delivery, run_ordinal: runOrdinal });
	}
	if (!source) {
		const sources = db.sqlite.prepare(`SELECT tool.tool_invocation_id FROM turns turn
			JOIN captain_runtime_notice_deliveries delivery ON delivery.item_id=turn.input_item_id
			JOIN tool_invocations tool ON delivery.notice_id=? || tool.tool_invocation_id OR delivery.notice_id=? || tool.tool_invocation_id
			WHERE turn.turn_id=?
			UNION SELECT spawn.agent_spawn_id FROM turns turn JOIN agent_spawn_deliveries delivery ON delivery.item_id=turn.input_item_id
			JOIN agent_spawns spawn ON spawn.agent_spawn_id=delivery.agent_spawn_id WHERE turn.turn_id=?`)
			.all(SHELL_EXIT_NOTICE_ID_PREFIX, REMINDER_NOTICE_ID_PREFIX, turnId, turnId) as { tool_invocation_id: string }[];
		if (sources.length) source = Object.freeze({ kind: "runtime_notices", tool_invocation_ids: Object.freeze(sources.map(row => row.tool_invocation_id).sort()) });
	}
	noticeTurns.set(proof, { turnId, ...(source ? { source } : {}) });
	return proof;
}

/** A report send/retry is a real user command even though it has no conversation.jsonl message entry. */
export function readReopenReportTurnProof(db: SessionDbHandle, turnId: string): object | undefined {
	const rows = db.sqlite.prepare(`SELECT command.client_command_id,command.captain_pending_choice FROM commands command
		JOIN turns turn ON turn.turn_id=command.applied_turn_id
		JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN conversation_items input ON input.item_id=command.input_item_id AND input.conversation_id=turn.conversation_id
		WHERE turn.turn_id=? AND actor.actor_kind='captain' AND turn.node_run_id IS NULL AND command.command_type='captain.send_message'
		AND command.status='applied' AND command.target_conversation_id=turn.conversation_id
		AND (turn.input_item_id=command.input_item_id OR command.captain_pending_choice='resume_with_report' AND turn.retry_of_turn_id=command.target_turn_id)
		AND EXISTS(SELECT 1 FROM json_each(input.json_body, '$.parts') part WHERE json_extract(part.value,'$.type')='restart_report')`).all(turnId) as { client_command_id: string; captain_pending_choice: string | null }[];
	if (rows.length !== 1) return undefined;
	const proof = Object.freeze({ kind: "native_report_input" });
	noticeTurns.set(proof, { turnId, source: Object.freeze({ kind: "reopen_report", client_command_id: rows[0]!.client_command_id, pending_choice: rows[0]!.captain_pending_choice }) });
	return proof;
}
export function readRuntimeTriggeredTurnProof(db: SessionDbHandle, turnId: string): object | undefined {
	return readAutomaticCaptainTurnProof(db, turnId) ?? readReopenReportTurnProof(db, turnId);
}

export function isAutomaticCaptainTurnProof(proof: unknown, turnId: unknown): boolean {
	return typeof proof === "object" && proof !== null && typeof turnId === "string" && noticeTurns.get(proof)?.turnId === turnId;
}

/** Metadata is returned only for a native proof bound to this exact Turn. */
export function automaticCaptainTurnSource(proof: unknown, turnId: unknown): RuntimeTurnTrigger | undefined {
	if (!isAutomaticCaptainTurnProof(proof, turnId)) return undefined;
	return noticeTurns.get(proof as object)?.source;
}

/** The native report carrier is produced by the receiver Turn; it need not be its original input. */
export function readReportHandbackTurnProof(db: SessionDbHandle, turnId: string): object | undefined {
    const rows = db.sqlite.prepare(`SELECT DISTINCT action.action_id,action.client_command_id,
        json_extract(action.requested_by_json,'$.tool_invocation_id') AS tool_invocation_id
        FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id
        JOIN conversations conversation ON conversation.conversation_id=turn.conversation_id AND conversation.owner_actor_id=turn.actor_id
        JOIN conversation_items item ON item.producer_turn_id=turn.turn_id AND item.conversation_id=turn.conversation_id
            AND item.item_kind='system' AND json_extract(item.json_body,'$.kind')='reopen_report_section'
        JOIN reopen_report_section_deliveries delivery ON delivery.item_id=item.item_id AND delivery.conversation_id=turn.conversation_id
        JOIN reopen_report_handoffs handoff ON handoff.report_id=delivery.report_id AND handoff.conversation_id=turn.conversation_id
        JOIN reopen_handback_actions action ON action.action_id=handoff.action_id AND action.execution_epoch_id=handoff.execution_epoch_id
        JOIN events started ON started.subject_kind='turn' AND started.subject_id=turn.turn_id AND started.event_type='turn.running'
        WHERE turn.turn_id=? AND turn.node_run_id IS NULL AND actor.actor_kind IN ('captain','teammate','nimbling')
        AND handoff.after_event_seq<started.event_seq
        AND EXISTS(SELECT 1 FROM json_each(item.json_body,'$.report_ids') report WHERE report.value=delivery.report_id)
        AND EXISTS(SELECT 1 FROM json_each(action.scope_json,'$.sections') section
            WHERE json_extract(section.value,'$.report_id')=delivery.report_id AND json_extract(section.value,'$.conversation_id')=turn.conversation_id)
        ORDER BY action.action_id`).all(turnId) as { action_id: string; client_command_id: string; tool_invocation_id: string | null }[];
    if (!rows.length) return undefined;
    const proof = Object.freeze({ kind: "native_report_handback" });
    noticeTurns.set(proof, { turnId, source: Object.freeze({ kind: "report_handback", actions: Object.freeze(rows.map(row => Object.freeze({ client_command_id: row.client_command_id, tool_invocation_id: row.tool_invocation_id }))) }) });
    return proof;
}
