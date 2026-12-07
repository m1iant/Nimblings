import { readHostCutNodeRunIdsSync } from "../flowRuns/flowReopenPolicy";
import { agentSpawnForegroundSql } from "../../core";
import { namedAgentTurnSql } from "../conversations/namedAgentTurn";
import { insertEventInTx } from "../eventInsert";
import { holdQueueInTx } from "../commands/queueManagementFactOwner";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { isRuntimeNoticeCommand } from "../notices/noticeCommandFacts";
import { newStorageId } from "../utils";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
export type RuntimeBoundaryKind = "model" | "shell" | "between" | "spawn" | "graph";
export type RuntimeCut = {
	turn_id: string;
	boundary_kind: RuntimeBoundaryKind;
};
export type RuntimeBoundarySnapshot = {
	had_work: boolean;
	turns: RuntimeCut[];
	flow_run_ids: string[];
	node_run_ids: string[];
	operation_ids: string[];
};
export type RuntimeEpoch = {
	epoch_id: string;
	opened_event_seq: number;
	close_started_event_seq: number | null;
	boundary_had_work: number | null;
	ended_event_seq: number | null;
	end_kind: "closed" | "lost" | null;
};
function snapshot(tx: StorageReader): RuntimeBoundarySnapshot {
	const turns = tx.sqlite.prepare(`SELECT t.turn_id,
 CASE WHEN EXISTS (SELECT 1 FROM model_calls m JOIN operations o ON o.operation_id=m.model_call_id WHERE m.turn_id=t.turn_id AND o.operation_status NOT IN ('finished','crashed')) THEN 'model'
 WHEN EXISTS (SELECT 1 FROM tool_invocations v LEFT JOIN model_calls m ON m.model_call_id=v.source_model_call_id JOIN operations o ON o.operation_id=v.tool_invocation_id WHERE COALESCE(m.turn_id,v.direct_turn_id)=t.turn_id AND v.tool_id='tool:graph.run' AND o.operation_status NOT IN ('finished','crashed')) THEN 'graph'
 WHEN t.status='waiting_agent' THEN 'spawn'
 WHEN t.status='waiting_tool' THEN 'shell' ELSE 'between' END AS boundary_kind
 FROM turns t WHERE t.status NOT IN ('completed','failed','cancelled','interrupted','paused')
 -- A named Agent's durable direct-chat questionnaire is waiting for the user,
 -- not execution lost with this host, only when no other foreground work is unsettled.
 -- Delegated and node Turns keep their own fences.
 AND NOT (t.status='waiting_input'
  AND EXISTS (SELECT 1 FROM actors actor WHERE actor.actor_id=t.actor_id AND ${namedAgentTurnSql("t", "actor")})
  AND EXISTS (SELECT 1 FROM input_requests request
   JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
   LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
   WHERE request.status='pending' AND COALESCE(call.turn_id,tool.direct_turn_id)=t.turn_id
    AND NOT EXISTS (SELECT 1 FROM model_calls other_call JOIN operations operation ON operation.operation_id=other_call.model_call_id
     WHERE other_call.turn_id=t.turn_id AND operation.operation_status NOT IN ('finished','crashed'))
    AND NOT EXISTS (SELECT 1 FROM tool_invocations other_tool
     JOIN operations operation ON operation.operation_id=other_tool.tool_invocation_id
     LEFT JOIN model_calls other_call ON other_call.model_call_id=other_tool.source_model_call_id
     WHERE COALESCE(other_call.turn_id,other_tool.direct_turn_id)=t.turn_id
      AND other_tool.tool_invocation_id<>request.input_request_id AND operation.operation_status NOT IN ('finished','crashed'))
    AND NOT EXISTS (SELECT 1 FROM agent_spawns spawn
     JOIN tool_invocations spawn_tool ON spawn_tool.tool_invocation_id=spawn.agent_spawn_id
     LEFT JOIN model_calls spawn_call ON spawn_call.model_call_id=spawn_tool.source_model_call_id
     JOIN turns child ON child.turn_id=spawn.child_turn_id
     WHERE COALESCE(spawn_call.turn_id,spawn_tool.direct_turn_id)=t.turn_id AND ${agentSpawnForegroundSql("spawn")}
      AND (child.status NOT IN ('completed','failed','cancelled','interrupted') OR spawn_tool.result_item_id IS NULL))))
 ORDER BY t.ready_event_seq,t.turn_id`).all() as RuntimeCut[];
	const flowRuns = tx.sqlite.prepare("SELECT flow_run_id FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted','paused','pausing') ORDER BY created_at,flow_run_id").all() as {
		flow_run_id: string;
	}[];
	const operations = tx.sqlite.prepare("SELECT operation_id FROM operations WHERE operation_status NOT IN ('finished','crashed') OR operation_id IN (SELECT process_ref FROM shell_processes WHERE json_extract(diagnostics_json,'$.cleanup_reason')='session_kill' AND json_extract(diagnostics_json,'$.status')='stop_requested' AND NOT EXISTS(SELECT 1 FROM events confirmed WHERE confirmed.operation_id=shell_processes.process_ref AND confirmed.event_type='shell_process.end_confirmed')) ORDER BY created_at,operation_id").all() as {
		operation_id: string;
	}[];
	// Persistent reminders are future subscriptions, not in-flight work.
	const background = tx.sqlite.prepare(`SELECT 1 FROM shell_processes s JOIN operations o ON o.operation_id=s.process_ref WHERE o.operation_status NOT IN ('finished','crashed') OR (json_extract(s.diagnostics_json,'$.cleanup_reason')='session_kill' AND json_extract(s.diagnostics_json,'$.status')='stop_requested' AND NOT EXISTS(SELECT 1 FROM events confirmed WHERE confirmed.operation_id=s.process_ref AND confirmed.event_type='shell_process.end_confirmed')) LIMIT 1`).get();
	const nodeRunIds = readHostCutNodeRunIdsSync(tx);
	return { had_work: nodeRunIds.length > 0 || turns.length > 0 || flowRuns.length > 0 || Boolean(background), turns, flow_run_ids: flowRuns.map(x => x.flow_run_id), node_run_ids: nodeRunIds, operation_ids: operations.map(x => x.operation_id) };
}
export function readCurrentRuntimeEpochSync(source: Pick<StorageTransaction, "sqlite">): RuntimeEpoch | undefined {
	return (source.sqlite.prepare("SELECT * FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as RuntimeEpoch | null) ?? undefined;
}
/** First write on real startup, before Kill or any other recovery mutates the cut. */
export function prepareSessionRuntimeStartup(db: SessionDbHandle, at = new Date().toISOString()): void {
	db.transaction(tx => {
		const old = readCurrentRuntimeEpochSync(tx);
		if (old) {
			const cut = old.close_started_event_seq ? undefined : snapshot(tx);
			const ended = insertEventInTx(tx, { event_type: "runtime_epoch.lost", subject_kind: "runtime_epoch", subject_id: old.epoch_id, occurred_at: at,
				...(old.close_started_event_seq ? { caused_by_event_seq: old.close_started_event_seq } : {}), payload: cut ?? {} }).event_seq;
			tx.sqlite.prepare("UPDATE session_runtime_epochs SET boundary_had_work=COALESCE(boundary_had_work,?),ended_event_seq=?,end_kind='lost' WHERE epoch_id=?").run(cut ? Number(cut.had_work) : null, ended, old.epoch_id);
		}
		const epochId = newStorageId("runtime_epoch");
		const opened = insertEventInTx(tx, { event_type: "runtime_epoch.opened", subject_kind: "runtime_epoch", subject_id: epochId, occurred_at: at, payload: {} }).event_seq;
		tx.sqlite.prepare("INSERT INTO session_runtime_epochs(epoch_id,opened_event_seq) VALUES (?,?)").run(epochId, opened);
	});
}
/** The original cut survives failed close and all subsequent cleanup attempts. */
export function beginSessionRuntimeClose(db: SessionDbHandle, at = new Date().toISOString()): void {
	db.transaction(tx => {
		const epoch = readCurrentRuntimeEpochSync(tx);
		if (!epoch || epoch.close_started_event_seq)
			return;
		const cut = snapshot(tx);
		const event = insertEventInTx(tx, { event_type: "runtime_epoch.closing", subject_kind: "runtime_epoch", subject_id: epoch.epoch_id, occurred_at: at, payload: cut }).event_seq;
		tx.sqlite.prepare("UPDATE session_runtime_epochs SET close_started_event_seq=?,boundary_had_work=? WHERE epoch_id=?").run(event, Number(cut.had_work), epoch.epoch_id);
	});
}
export function completeSessionRuntimeClose(db: SessionDbHandle, at = new Date().toISOString()): void {
	db.transaction(tx => {
		const epoch = readCurrentRuntimeEpochSync(tx);
		if (!epoch)
			return;
		if (!epoch.close_started_event_seq)
			throw new Error("runtime_close_not_started");
		const ended = insertEventInTx(tx, { event_type: "runtime_epoch.closed", subject_kind: "runtime_epoch", subject_id: epoch.epoch_id, occurred_at: at, caused_by_event_seq: epoch.close_started_event_seq, payload: {} }).event_seq;
		tx.sqlite.prepare("UPDATE session_runtime_epochs SET ended_event_seq=?,end_kind='closed' WHERE epoch_id=?").run(ended, epoch.epoch_id);
	});
}
export function readRuntimeTurnCutSync(source: Pick<StorageTransaction, "sqlite">, turnId: string): (RuntimeCut & {
	epoch_id: string;
	event_seq: number;
}) | undefined {
	const row = source.sqlite.prepare(`SELECT epoch.epoch_id,event.event_seq,member.value AS member FROM session_runtime_epochs epoch
 JOIN events event ON event.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq), json_each(event.payload_json,'$.turns') member
 WHERE json_extract(member.value,'$.turn_id')=? ORDER BY epoch.opened_event_seq DESC LIMIT 1`).get(turnId) as {
		epoch_id: string;
		event_seq: number;
		member: string;
	} | undefined;
	return row ? { ...JSON.parse(row.member) as RuntimeCut, epoch_id: row.epoch_id, event_seq: row.event_seq } : undefined;
}
/** Only the just-ended host's immutable sample is eligible for startup backfill; older cuts retain their own resolution. */
export function readLatestEndedRuntimeCutsSync(source: Pick<StorageTransaction, "sqlite">): RuntimeCut[] {
	const row = source.sqlite.prepare(`SELECT event.payload_json FROM session_runtime_epochs epoch
	 JOIN events event ON event.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
	 WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq DESC LIMIT 1`).get() as { payload_json: string } | undefined;
	return row ? (JSON.parse(row.payload_json) as { turns?: RuntimeCut[] }).turns ?? [] : [];
}
/** Run once for a new epoch, before any drainer or timer can register. */
export function holdReopenedQueuesInTx(tx: StorageTransaction, at: string): string[] {
	const held: string[] = [];
	const epoch = readCurrentRuntimeEpochSync(tx);
	if (!epoch)
		return held;
	const previous = tx.sqlite.prepare("SELECT 1 FROM session_runtime_epochs WHERE opened_event_seq<? LIMIT 1").get(epoch.opened_event_seq);
	if (!previous)
		return held;
	const scopes = tx.sqlite.prepare(`SELECT queue_scope FROM commands WHERE status='queued' AND command_type IN ('captain.send_message','ainode.send_message','steer.retarget_as_queue','graph.run') GROUP BY queue_scope ORDER BY MIN(queue_seq),queue_scope`).all() as {
		queue_scope: string;
	}[];
	for (const { queue_scope: queueScope } of scopes) {
		const state = readCommandQueueStateSync(tx, queueScope);
		if (state.held)
			continue;
		if (!state.ordered_command_ids.some(id => !isRuntimeNoticeCommand(tx, tx.sqlite.prepare("SELECT input_item_id FROM commands WHERE command_id=?").get(id) as {
			input_item_id: string | null;
		})))
			continue;
		held.push(holdQueueInTx(tx, { queue_scope: queueScope, client_command_id: `reopen:${epoch.epoch_id}:${queueScope}`, at, hold_reason: { kind: "reopen", epoch_id: epoch.epoch_id } }).command_id);
	}
	return held;
}
