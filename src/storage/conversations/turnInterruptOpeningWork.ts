import { agentSpawnBackgroundSql, shellBackgroundCallSql } from "../../core";
import { readTurnInterruptOpeningFactsSync, type TurnInterruptOpeningFact } from "./conversationInterruptNoticePolicy";
import type { SessionDbHandle } from "../types";

export type TurnInterruptOpeningWork = TurnInterruptOpeningFact & {
	foreground_flow: boolean;
	background_command: boolean;
	background_agent: boolean;
};

/** Work that was still outstanding at the Interrupt, not what happens to be running when the report is read. */
export function readTurnInterruptOpeningWorkSync(source: Pick<SessionDbHandle, "sqlite">, turnId: string): TurnInterruptOpeningWork[] {
	return readTurnInterruptOpeningFactsSync(source, turnId).map((fact) => {
		const row = source.sqlite.prepare(`
			SELECT EXISTS (
			    SELECT 1 FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			    JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
			    JOIN commands run ON run.client_command_id='captain_run_' || call.turn_id || '_' || call.model_call_id || '_' || json_extract(item.json_body,'$.model_tool_call_id')
			    JOIN events created ON created.subject_kind='flow_run' AND created.subject_id=run.applied_flow_run_id AND created.event_type='flow_run.created'
			    WHERE call.turn_id=@interrupted AND tool.tool_id='tool:graph.run' AND run.command_type='graph.run' AND run.status='applied'
			      AND COALESCE(json_extract(item.json_body,'$.arguments_json.mode'),'foreground')='foreground'
			      AND tool.result_item_id IS NULL AND json_extract(tool.error_json,'$.code')='ancestor_interrupted'
			      AND NOT EXISTS (SELECT 1 FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=tool.tool_invocation_id)
			      AND created.event_seq<@interrupted_seq
			      AND NOT EXISTS (SELECT 1 FROM events ended WHERE ended.subject_kind='flow_run' AND ended.subject_id=run.applied_flow_run_id
			        AND ended.event_type='flow_run.terminal' AND ended.event_seq<@interrupted_seq)
			  ) AS foreground_flow,
			  EXISTS (
			    SELECT 1 FROM shell_processes process JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
			    JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			    LEFT JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
			    JOIN events started ON started.operation_id=process.process_ref AND started.event_type='operation.starting'
			    WHERE call.turn_id=@interrupted AND ${shellBackgroundCallSql("item", "tool")} AND started.event_seq<@interrupted_seq
			      AND NOT EXISTS (SELECT 1 FROM events ended WHERE ended.operation_id=process.process_ref
			        AND ended.event_type='operation.terminal' AND ended.event_seq<@interrupted_seq)
			  ) AS background_command,
			  EXISTS (
			    SELECT 1 FROM agent_spawns spawn JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			    JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns child ON child.turn_id=spawn.child_turn_id
			    JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
			    WHERE call.turn_id=@interrupted AND ${agentSpawnBackgroundSql("spawn")} AND started.event_seq<@interrupted_seq
			      AND NOT EXISTS (SELECT 1 FROM events ended WHERE ended.subject_kind='turn' AND ended.subject_id=child.turn_id
			        AND ended.event_type='turn.terminal' AND ended.event_seq<@interrupted_seq)
			  ) AS background_agent
		`).get({ interrupted: fact.interrupted_turn_id, interrupted_seq: fact.interrupt_event_seq }) as {
			foreground_flow: number; background_command: number; background_agent: number;
		};
		return { ...fact, foreground_flow: !!row.foreground_flow,
			background_command: !!row.background_command, background_agent: !!row.background_agent };
	});
}
