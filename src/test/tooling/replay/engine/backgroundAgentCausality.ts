import type { ModelCallRow, SessionDbHandle, ToolInvocationRow } from "../../../../storage";

type Identity = { actor_id: string | null; conversation_id: string | null; turn_id: string | null };
export type BackgroundAgentAdmission = Readonly<{
	native_mode: unknown;
	requested_mode: unknown;
	invocation: ToolInvocationRow;
	spawn_id: unknown;
	child_actor_id: unknown;
	child_conversation_id: unknown;
	child_turn_id: unknown;
	published_event_seq: number | null;
	terminal_event_seq: number | null;
}>;

/** Admission is a successful receipt naming this exact round, never the child's final result. */
export function backgroundAgentAdmissionMatches(facts: BackgroundAgentAdmission): boolean {
	const result = facts.invocation.result_json as Record<string, unknown> | undefined;
	const structured = result?.structured as Record<string, unknown> | undefined;
	const child = structured?.child_turn as Record<string, unknown> | undefined;
	return facts.native_mode === "background" && facts.requested_mode === "background" &&
		facts.invocation.operation_status === "finished" && facts.invocation.outcome === "success" &&
		!!facts.invocation.terminal_at && result?.ok === true && structured?.kind === "agent.spawned" &&
		structured.mode === "background" && facts.spawn_id === facts.invocation.tool_invocation_id &&
		structured.spawn_input_message_id === facts.spawn_id && structured.child_actor_id === facts.child_actor_id &&
		structured.child_conversation_id === facts.child_conversation_id && child?.kind === "started" &&
		child.turn_id === facts.child_turn_id && typeof facts.child_actor_id === "string" &&
		typeof facts.child_conversation_id === "string" && typeof facts.child_turn_id === "string" &&
		facts.published_event_seq !== null && facts.terminal_event_seq !== null &&
		facts.published_event_seq <= facts.terminal_event_seq;
}

export function backgroundChildIsAuthoringCut(child: Identity & { status: unknown; mode: unknown }, missing: Identity | undefined): boolean {
	return child.mode === "background" && !!missing && child.status === "running" && child.turn_id === missing.turn_id &&
		child.actor_id === missing.actor_id && child.conversation_id === missing.conversation_id;
}

export type BackgroundAgentDelivery = Readonly<{
	agent_spawn_id: string; mode: string; child_turn_id: string; child_status: string;
	actor_id: string; conversation_id: string; item_id: string; model_call_id: string;
	terminal_event_seq: number; event_seq: number; request_event_seq: number;
}>;

export function backgroundAgentDeliveryMatches(
	row: BackgroundAgentDelivery, expected: Identity & { spawn_id: string; child_turn_id: string },
): boolean {
	return row.mode === "background" && row.agent_spawn_id === expected.spawn_id &&
		row.child_turn_id === expected.child_turn_id && ["completed", "failed", "cancelled", "interrupted"].includes(row.child_status) &&
		row.actor_id === expected.actor_id && row.conversation_id === expected.conversation_id &&
		row.terminal_event_seq < row.event_seq && row.event_seq < row.request_event_seq;
}

/** Native delivery -> its carrier Turn -> a dispatched parent-side ModelCall after publication.
 * Both inline notices and a later notice Turn use this same path; no Scenario/Actor-kind exception.
 */
export function readBackgroundAgentDelivery(
	db: SessionDbHandle, spawnId: string, childTurnId: string, parent: Identity,
): { model_call_id: string; event_seq: number; item_id: string }[] {
	return (db.sqlite.prepare(`SELECT call.model_call_id, published.event_seq, item.item_id,
			spawn.agent_spawn_id, spawn.mode, child.turn_id AS child_turn_id, child.status AS child_status,
			receiver.actor_id, receiver.conversation_id, ended.event_seq AS terminal_event_seq,
			requested.event_seq AS request_event_seq
		FROM agent_spawns spawn
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN events ended ON ended.event_type='turn.terminal' AND ended.subject_kind='turn'
			AND ended.subject_id=child.turn_id AND json_extract(ended.payload_json,'$.status')=child.status
			AND ended.occurred_at=child.terminal_at
		JOIN agent_spawn_deliveries delivery ON delivery.agent_spawn_id=spawn.agent_spawn_id
		JOIN conversation_items item ON item.item_id=delivery.item_id
		JOIN events published ON published.event_type='conversation_item.published'
			AND published.subject_kind='conversation_item' AND published.subject_id=item.item_id
		JOIN turns receiver ON receiver.conversation_id=item.conversation_id
			AND ((item.item_kind='system' AND receiver.turn_id=item.producer_turn_id)
				OR (item.item_kind='user_input' AND receiver.input_item_id=item.item_id))
		JOIN model_calls call ON call.turn_id=receiver.turn_id
		JOIN events requested ON requested.operation_id=call.model_call_id AND requested.event_type='operation.starting'
		WHERE spawn.agent_spawn_id=? AND spawn.mode='background' AND child.turn_id=?
			AND child.status IN ('completed','failed','cancelled','interrupted')
			AND receiver.actor_id=? AND receiver.conversation_id=?
			AND ended.event_seq<published.event_seq AND published.event_seq<requested.event_seq
		ORDER BY requested.event_seq`).all(spawnId, childTurnId, parent.actor_id!, parent.conversation_id!) as BackgroundAgentDelivery[]).filter(row => backgroundAgentDeliveryMatches(row, { ...parent, spawn_id: spawnId, child_turn_id: childTurnId }));
}

/** Only the actual missing child can pause the parent's not-yet-dispatched continuation. */
export function backgroundParentFollowupIsPending(
	db: SessionDbHandle, parent: Identity, source: ModelCallRow | undefined, models: readonly ModelCallRow[],
): boolean {
	if (!source || !parent.turn_id) return false;
	const turn = db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(parent.turn_id) as { status: string } | undefined;
	return turn?.status === "running" && models.filter(call => call.turn_id === parent.turn_id).every(call =>
		call.created_event_seq <= source.created_event_seq || (call.operation_status === "running" && call.outcome === undefined &&
			call.response_first_item_id === undefined && call.response_last_item_id === undefined && call.error_json === undefined));
}

/** A successful background admission wait may be interrupted only by its own native child lineage. */
export function backgroundAgentAdmissionWaitMatches(
	wait: { kind: string; ok?: unknown }, invocation: ToolInvocationRow, nativeMode: unknown,
): boolean {
	const result = invocation.result_json as Record<string, unknown> | undefined;
	return wait.kind === "tool.result" && wait.ok === true && nativeMode === "background" &&
		invocation.tool_id === "tool:agent.spawn" && invocation.operation_status === "finished" &&
		invocation.outcome === "success" && result?.ok === true;
}

import { reopenReportPayloadSchema, type FrozenReopenReportItem } from "../../../../storage/reopening/reopenReportSchemas";
import { readHostRestartTurnProof, type HostSigkillBoundary } from "./hostRestartAuthority";

type RestartChildIdentity = { spawn_id: string; child_turn_id: string; child_conversation_id: string; parent_turn_id: string; epoch_id: string; terminal_event_seq: number };
export function backgroundRestartItemMatches(item: FrozenReopenReportItem, expected: RestartChildIdentity): boolean {
    return item.kind === "interrupted_background_turn" && item.object_id === expected.child_turn_id &&
        item.ids.turn_id === expected.child_turn_id && item.ids.agent_spawn_id === expected.spawn_id &&
        item.conversation_id === expected.child_conversation_id && item.origin_turn_id === expected.parent_turn_id &&
        item.origin_tool_invocation_id === expected.spawn_id && item.boundary_ref.epoch_id === expected.epoch_id &&
        item.boundary_ref.event_seq === expected.terminal_event_seq && item.snapshot.runtime_fact === "interrupted" && item.snapshot.external_outcome === "unknown";
}
/** Host loss reports this round instead of delivering an ordinary result. Both authorities may never be combined. */
export function readBackgroundRestartReport(db: SessionDbHandle, spawnId: string, childTurnId: string, boundaries: readonly HostSigkillBoundary[]): { event_seq: number } | undefined {
    if (!boundaries.length || db.sqlite.prepare("SELECT 1 FROM agent_spawn_deliveries WHERE agent_spawn_id=? LIMIT 1").get(spawnId)) return undefined;
    const turn = readHostRestartTurnProof(db, childTurnId, boundaries);
    if (!turn) return undefined;
    const row = db.sqlite.prepare(`SELECT child.conversation_id,parent.turn_id AS parent_turn_id,epoch.ended_event_seq
        FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
        JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
        JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns parent ON parent.turn_id=call.turn_id
        JOIN session_runtime_epochs epoch ON epoch.epoch_id=? AND epoch.end_kind='lost'
        WHERE spawn.agent_spawn_id=? AND spawn.child_turn_id=? AND spawn.mode='background'`)
        .get(turn.epoch_id, spawnId, childTurnId) as { conversation_id: string; parent_turn_id: string; ended_event_seq: number } | undefined;
    if (!row) return undefined;
    const reports = db.sqlite.prepare(`SELECT event_seq,payload_json FROM events WHERE event_type='runtime_epoch.reopen_reported'
        AND event_seq>? AND event_seq<=?`).all(turn.event_seq, turn.reopened_event_seq) as { event_seq: number; payload_json: string }[];
    const matches = reports.filter(report => {
        const payload = reopenReportPayloadSchema.parse(JSON.parse(report.payload_json));
        return payload.cut_event_seq === row.ended_event_seq && payload.items.filter(item => backgroundRestartItemMatches(item, {
            spawn_id: spawnId, child_turn_id: childTurnId, child_conversation_id: row.conversation_id,
            parent_turn_id: row.parent_turn_id, epoch_id: turn.epoch_id, terminal_event_seq: turn.event_seq,
        })).length === 1;
    });
    return matches.length === 1 ? { event_seq: matches[0]!.event_seq } : undefined;
}
