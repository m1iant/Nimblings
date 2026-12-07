import { safeStringPrefix, type ErrorSummary } from "../../core";
import type { GraphDefinition } from "../../graph";
import {
	isTerminalFlowRunStatus,
	listActiveFlowRunsSync,
	readFlowRunStartRefusalSync,
	readFlowRunSync,
	readFlowRunExecutionFenceSync,
	readFlowRunPauseFactsSync,
	readFlowRunReopenRetryFactsSync,
	readWaitingReplyNodeRunsIncludingPausedSync,
	readFlowRunTerminalFailureSync,
	readSessionExecutionStateSync,
	readFlowRunWorkProtectionSync,
	type FlowRunRow,
	type NodeRunRow,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { PageActionDTO } from "../http/routeSharedContracts";
import { jsonValueKindName } from "./flowValueKind";
import { normalizeNodeFailure } from "./nodeFailure";

/** Scalar fields shared by page and summary, with no reads or formatting side effects. */
export function flowRunHeaderFields(
	context: AppServerContext,
	flowRun: FlowRunRow,
	graphId: string,
	pausePending: boolean,
) {
	return {
		session_id: context.sessionId,
		flow_run_id: flowRun.flow_run_id,
		graph_id: graphId,
		graph_version_id: flowRun.graph_version_id,
		flow_status: flowRun.status,
		control_state: pausePending ? "pausing" as const : undefined,
		created_at: flowRun.created_at,
		started_at: flowRun.started_at,
		updated_at: flowRun.updated_at,
		terminal_at: flowRun.terminal_at,
	};
}

export function protectedFlowRunNodeLabel(
	graph: GraphDefinition,
	protection: ReturnType<typeof readFlowRunWorkProtectionSync>,
): string {
	return protection
		? graph.nodes.find(node => node.graph_node_id === protection.graph_node_id)?.label ?? protection.graph_node_id
		: "";
}

export function flowRunWorkProtectionFields(
	protection: ReturnType<typeof readFlowRunWorkProtectionSync>,
	label: string,
) {
	return protection ? {
		work_protection: {
			...protection,
			node_label: label,
			message: protection.message.replace(protection.graph_node_id, label),
		},
	} : {};
}

export function flowRunLatestErrorDTO(
	flowRun: FlowRunRow,
	nodeRuns: NodeRunRow[],
	context?: AppServerContext,
): ErrorSummary | undefined {
	if (flowRun.status !== "failed") return undefined;
	const failedNode = [...nodeRuns]
		.reverse()
		.find((row) => row.status === "failed" || row.error_json !== undefined);
	if (failedNode) {
		const failure = context
			? normalizeNodeFailure(failedNode.error_json)
			: undefined;
		return {
			code: "node_run_failed",
			message: failure?.message ?? `Node ${failedNode.graph_node_id} failed.`,
			details: {
				node_run_id: failedNode.node_run_id,
				graph_node_id: failedNode.graph_node_id,
				has_error: failedNode.error_json !== undefined,
				error_kind: jsonValueKindName(failedNode.error_json),
				...(failure ? { failure } : {}),
			},
		};
	}
	if (flowRun.status === "failed") {
		const refusal = context ? readFlowRunStartRefusalSync(context.db, flowRun.flow_run_id) : undefined;
		const recorded = context && !refusal ? readFlowRunTerminalFailureSync(context.db, flowRun.flow_run_id) : undefined;
		if (recorded) {
			// The message is shown as recorded (paths and values included, like a node failure), cut to the display length and made well-formed; the sentence and details carry the same text.
			const shown = normalizeNodeFailure(recorded.message)?.message ?? safeStringPrefix(recorded.message, 1200);
			return {
				code: "flow_run_failed",
				message: `Failure: ${recorded.kind} in ${recorded.where}: ${shown}`,
				details: { failure: { ...recorded, message: shown } },
			};
		}
		return refusal
			? { code: refusal.code, message: normalizeNodeFailure(refusal.message)?.message ?? refusal.code }
			: {
					code: "flow_run_failed",
					message: `FlowRun ${flowRun.flow_run_id} failed.`,
				};
	}
	return undefined;
}

export function flowRunActions(
	context: AppServerContext,
	flowRun: FlowRunRow,
	pausePending = false,
): PageActionDTO[] {
	const targetRef = {
		kind: "flow_run" as const,
		session_id: context.sessionId,
		flow_run_id: flowRun.flow_run_id,
	};
	if (["failed", "cancelled", "interrupted"].includes(flowRun.status)) {
		const blockedReason = restartBlockedReason(context);
		return [
			{
				action_id: "flow_run.restart",
				label: "Restart",
				kind: "command",
				target_ref: targetRef,
				disabled: blockedReason !== undefined,
				...(blockedReason ? { blocked_reason: blockedReason } : {}),
			},
		];
	}
	if (flowRun.status === "paused") {
		const protection=readFlowRunWorkProtectionSync(context.db,flowRun.flow_run_id,context.maxNodeRunsPerFlowRun);
		return [
			...(protection?.can_resume===false?[]:[{
				action_id: "flow_run.resume",
				label: "Continue",
				kind: "command" as const,
				target_ref: targetRef,
			}]),
			{
				action_id: "flow_run.cancel",
				label: "Stop",
				kind: "command",
				target_ref: targetRef,
			},
		];
	}
	if (pausePending) {
		return [
			{
				action_id: "flow_run.cancel",
				label: "Stop",
				kind: "command",
				target_ref: targetRef,
			},
		];
	}
	if (!isTerminalFlowRunStatus(flowRun.status)) {
		return [
			{
				action_id: "flow_run.pause",
				label: "Pause",
				kind: "command",
				target_ref: targetRef,
			},
			{
				action_id: "flow_run.cancel",
				label: "Stop",
				kind: "command",
				target_ref: targetRef,
			},
		];
	}
	// Succeeded Flows have no continuation or restart action.
	return [];
}

/** An interrupted Flow may restart only while the Session runs nothing else. */
function restartBlockedReason(context: AppServerContext): string | undefined {
	if (readSessionExecutionStateSync(context.db).status !== "running")
		return "Continue the Session before restarting this run.";
	return listActiveFlowRunsSync(context.db).length > 0
		? "Another FlowRun is active"
		: undefined;
}

/** Read status, controls and their reasons in one synchronous storage snapshot. */
export function readFlowRunControlFields(context: AppServerContext, flowRunId: string, graph: GraphDefinition) {
	return context.db.transaction(tx => {
		const flowRun = readFlowRunSync(tx, flowRunId);
		if (!flowRun) return null;
		const pausePending = flowRun.status !== "paused" && readFlowRunExecutionFenceSync(tx, flowRunId).kind === "pause_pending";
		const label = (id: string) => graph.nodes.find(node => node.graph_node_id === id)?.label ?? id;
		const protection = readFlowRunWorkProtectionSync(tx, flowRunId, context.maxNodeRunsPerFlowRun);
		return {
			...flowRunHeaderFields(context, flowRun, flowRun.graph_id, pausePending),
			pause_facts: readFlowRunPauseFactsSync(tx, flowRunId),
			reopen_retry_facts: readFlowRunReopenRetryFactsSync(tx, flowRunId).map(fact => ({ ...fact, label: label(fact.graph_node_id) })),
			interrupted_reply_nodes: readWaitingReplyNodeRunsIncludingPausedSync(tx, flowRunId).map(fact => ({ ...fact, label: label(fact.graph_node_id) })),
			...flowRunWorkProtectionFields(protection, protectedFlowRunNodeLabel(graph, protection)),
			actions: flowRunActions(context, flowRun, pausePending),
		};
	});
}
