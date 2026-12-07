import type {
	AgentSpawnDetailFact,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	InputRequestDetailSource,
	ToolInvocationDetailSource,
} from "../readModel/detailDtos";
import type { TimelineRuntimeRefDTO } from "../http/routeSharedContracts";

export function agentOperationRelatedRefs(
	context: AppServerContext,
	input: {
		toolInvocation: ToolInvocationDetailSource;
		agentSpawn: AgentSpawnDetailFact | null;
	},
): TimelineRuntimeRefDTO[] {
	const refs = [...conversationRelatedRefs(context, input.toolInvocation.conversation_id, input.toolInvocation.turn_id)];
	if (!input.agentSpawn) return refs;
	refs.push(
		{
			kind: "actor",
			session_id: context.sessionId,
			actor_id: input.agentSpawn.parent_actor_id,
		},
		{
			kind: "actor",
			session_id: context.sessionId,
			actor_id: input.agentSpawn.child_actor_id,
		},
		...conversationRelatedRefs(
			context,
			input.agentSpawn.child_conversation_id,
			input.agentSpawn.child_turn_id,
		),
	);
	return refs;
}

export function inputRequestRelatedRefs(
	context: AppServerContext,
	row: InputRequestDetailSource,
): TimelineRuntimeRefDTO[] {
	return [
		{
			kind: "input_request",
			session_id: context.sessionId,
			input_request_id: row.input_request_id,
		},
	];
}

export function conversationRelatedRefs(
	context: AppServerContext,
	conversationId: string | undefined,
	turnId: string | undefined,
): TimelineRuntimeRefDTO[] {
	if (!conversationId) return [];
	const refs: TimelineRuntimeRefDTO[] = [
		{
			kind: "conversation",
			session_id: context.sessionId,
			conversation_id: conversationId,
		},
	];
	if (turnId) {
		refs.push({
			kind: "conversation_turn",
			session_id: context.sessionId,
			conversation_id: conversationId,
			turn_id: turnId,
		});
	}
	return refs;
}
