import { notifyCommandProgress } from "../../storage";
import { reconcileQueuedNodeArtifacts } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { resumeQueuedFlowRun } from "../sessions/sessionExecutionCommands";

/** Post-commit reconciliation and existing dispatchers only. */
export async function wakeSessionQueueRuntime(context: AppServerContext, queueScope: string): Promise<void> {
	notifyCommandProgress(context.db);
	if (queueScope === "session:flow") return resumeQueuedFlowRun(context);
	if (!queueScope.startsWith("conversation:")) return;
	const conversationId = queueScope.slice("conversation:".length);
	const owner = context.db.sqlite.prepare(`
		SELECT actor.actor_kind FROM conversations conversation JOIN actors actor
		ON actor.actor_id=conversation.owner_actor_id WHERE conversation.conversation_id=?
	`).get(conversationId) as { actor_kind: string } | undefined;
	if (owner?.actor_kind === "captain") {
		await context.captainInteractionService?.kickCaptainQueue?.(conversationId);
		return;
	}
	const flowRuns = context.db.sqlite.prepare(`
		SELECT DISTINCT node.flow_run_id FROM turns turn_row
		JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE turn_row.conversation_id=? AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
	`).all(conversationId) as Array<{ flow_run_id: string }>;
	for (const flowRun of flowRuns) {
		reconcileQueuedNodeArtifacts(context.db, flowRun.flow_run_id, context.now?.(), context.scratchManager);
		if (context.wakeFlowRuntime) context.wakeFlowRuntime(flowRun.flow_run_id);
		else await context.flowRuntimeService?.kick({ flowRunId: flowRun.flow_run_id });
	}
	// A queued message to a Teammate or AINode Conversation is answered as
	// direct chat as soon as that Conversation is idle.
	await context.agentRuntime?.drainReadyTurns();
}
