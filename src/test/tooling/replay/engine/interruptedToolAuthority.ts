import type { SessionDbHandle } from "../../../../storage";

/** A user Interrupt fences foreground work without publishing its result or asking the model again. */
export function readInterruptedToolProof(db: Pick<SessionDbHandle, "sqlite">, toolId: string): { event_seq: number } | undefined {
	return db.sqlite.prepare(`SELECT ended.event_seq FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN events started ON started.operation_id=operation.operation_id AND started.event_type='operation.starting'
		JOIN events fenced ON fenced.operation_id=operation.operation_id AND fenced.event_type='operation.terminal'
		JOIN events ended ON ended.subject_kind='turn' AND ended.subject_id=turn.turn_id AND ended.event_type='turn.terminal'
		JOIN commands command ON command.target_turn_id=turn.turn_id AND command.target_conversation_id=turn.conversation_id
		JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=command.command_id AND applied.event_type='command.applied'
		WHERE tool.tool_invocation_id=? AND actor.actor_kind IN ('captain','teammate') AND turn.node_run_id IS NULL
		AND operation.operation_kind='tool' AND operation.operation_status='finished' AND operation.outcome='interrupted'
		AND json_extract(fenced.payload_json,'$.outcome')='interrupted' AND fenced.occurred_at=operation.terminal_at
		AND turn.status='interrupted' AND ended.occurred_at=turn.terminal_at AND turn.terminal_at=operation.terminal_at
		AND json_extract(ended.payload_json,'$.status')='interrupted'
		AND command.command_type IN ('turn.pause','conversation.interrupt') AND command.status='applied'
		AND command.terminal_at=turn.terminal_at AND started.event_seq<fenced.event_seq AND fenced.event_seq<ended.event_seq
		AND ended.event_seq<applied.event_seq LIMIT 1`).get(toolId) as { event_seq: number } | undefined;
}
