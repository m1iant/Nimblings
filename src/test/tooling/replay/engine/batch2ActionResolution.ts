import type { NodeRunAINodeRuntimeDTO } from "../../../../server/flowRuns/flowRunPageContracts";
import type { WebUIAction } from "../webuiActionSchema";
import type { ActionRequester } from "./batch1ActionRequest";

/** The page's flowRunRequestedBy ownership, resolved before either transport runs. */
export function resolvePreviewRequester(preview: Readonly<Record<string, unknown>>) {
	const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
	return {
		actor_id: text(preview.created_by_actor_id) ?? "actor_captain",
		conversation_id: text(preview.created_by_conversation_id) ?? "conversation_captain",
	};
}

/** Match the same exact, first public action as FlowRunRestartButton; Recovery is not its authority. */
export function resolveFlowRestart(page: Readonly<Record<string, unknown>>, sessionId: string, flowRunId: string): string | undefined {
	if (page.status !== "ok" || page.kind !== "flow_run" || page.session_id !== sessionId || page.flow_run_id !== flowRunId || !Array.isArray(page.actions)) return;
	const action = page.actions.find((candidate: unknown) => {
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
		const value = candidate as Record<string, unknown>, target = value.target_ref as Record<string, unknown> | undefined;
		return value.action_id === "flow_run.restart" && value.kind === "command" && target?.kind === "flow_run" && target.session_id === sessionId && target.flow_run_id === flowRunId;
	});
	return action && !action.disabled ? flowRunId : undefined;
}

/** Internal state resolved by the shared executor before any browser click. Never wire data. */
export type Batch2PagePlan =
	| Readonly<{ kind: "teammate-first"; session_id: string; client_command_id: string; text: string }>
	| Readonly<{ kind: "preview-confirm"; run: Readonly<{ action_id: string; session_id: string; client_command_id: string; graph_id: string; requested_by: ActionRequester }> }>
	| Readonly<{ kind: "paired-run"; source_action_id: string; restore_without_hold?: true }>;

export function resolveTeammateOwner(receipt: unknown): { actor_id: string; conversation_id: string } {
	const value = receipt && typeof receipt === "object" && !Array.isArray(receipt) ? receipt as Record<string, unknown> : undefined;
	if (!value || !["created", "existing"].includes(String(value.status)) || typeof value.actor_id !== "string" || !value.actor_id.trim() || typeof value.conversation_id !== "string" || !value.conversation_id.trim()) throw new Error("Could not open the created Teammate's Conversation.");
	return { actor_id: value.actor_id, conversation_id: value.conversation_id };
}

/** Declare the consumer from authored actions, before a click; never infer it from a browser POST. */
export function resolvePreviewRunPair(actions: readonly WebUIAction[], bindingId: string, actionId: string) {
	let confirm: WebUIAction | undefined;
	for (const action of actions) {
		const ref = "ref" in action.target ? action.target.ref : undefined;
		if (!ref || !("graph_binding_id" in ref) || ref.graph_binding_id !== bindingId) continue;
		if (action.kind === "graph.preview.confirm") confirm = action;
		else if (action.kind === "graph.run.start" && confirm) {
			if (confirm.action_id === actionId || action.action_id === actionId) return { confirm, run: action };
			confirm = undefined;
		}
	}
}

/** The native AINode room composer submits as its bound Actor and Conversation. */
export function resolveAINodeQueueRequester(runtime: Pick<NodeRunAINodeRuntimeDTO, "actor_id" | "conversation_id"> | undefined) {
 const actorId = runtime?.actor_id, conversationId = runtime?.conversation_id;
 if (typeof actorId !== "string" || !actorId.trim() || typeof conversationId !== "string" || !conversationId.trim()) return;
 return { actor_id: actorId, conversation_id: conversationId };
}
