import type { JsonObject } from "../../../../core";
import {
	appendStorageToolInvocationPersistenceEventInTx,
	type SessionDbHandle,
} from "../../../../storage";
import type {
	ToolExecutionProvenance,
	ToolResult,
	ToolSpec,
} from "../../../../tools";
import { appendRunningModelToolFixture } from "../../harnesses/storageHarness";

const agentSpawnFixtureSpec = {
	tool_id: "tool:agent.spawn",
	display_name: "Spawn Agent",
	description: "Native Agent-spawn fixture ToolSpec.",
	input_schema: { type: "object" },
	kind: "agent",
	spec_hash: "spec_agent_spawn_operation_detail_fixture",
} satisfies ToolSpec;

export async function appendNativeAgentInvocationStarted(
	db: SessionDbHandle,
	input: {
		tool_invocation_id: string;
		operation_id: string;
		arguments_json: JsonObject;
		occurred_at: string;
		provenance: ToolExecutionProvenance;
	},
): Promise<ToolExecutionProvenance> {
	const provenance = {
		session_id: db.session.session_id,
		...input.provenance,
	};
	const modelCallId = `model_call_for_${input.tool_invocation_id}`;
	const modelToolCallId = `tool_call_for_${input.tool_invocation_id}`;
	await appendRunningModelToolFixture(db, {
		model_call_id: modelCallId,
		model_tool_call_id: modelToolCallId,
		tool_invocation_id: input.tool_invocation_id,
		tool_id: agentSpawnFixtureSpec.tool_id,
		arguments_json: input.arguments_json,
		provenance,
		occurred_at: input.occurred_at,
	});
	return {
		...provenance,
		model_call_id: modelCallId,
	};
}

export function appendNativeAgentInvocationTerminal(
	db: SessionDbHandle,
	input: {
		tool_invocation_id: string;
		operation_id: string;
		event_type:
			| "tools.tool_invocation.completed"
			| "tools.tool_invocation.failed";
		outcome: "success" | "failure";
		result: ToolResult;
		occurred_at: string;
		provenance: ToolExecutionProvenance;
	},
): void {
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
				event_type: input.event_type,
				tool_invocation_id: input.tool_invocation_id,
				operation_id: input.operation_id,
				provenance: input.provenance,
				payload: {
					tool_invocation_id: input.tool_invocation_id,
					operation_id: input.operation_id,
					operation_status: "finished",
					outcome: input.outcome,
					...(input.result.error ? { error: input.result.error } : {}),
				},
				result: input.result,
			},
			input.occurred_at,
		),
	);
}
