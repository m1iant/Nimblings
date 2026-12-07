import type { FlowRunPageDTO, FlowRunNodeVisitDTO } from "../../../server";
import { isTerminalFlowRunStatus } from "../../../core";

/** Legacy summary fixture selection; product rendering uses server-owned current work. */
export function currentFlowVisits(flowRun: FlowRunPageDTO): FlowRunNodeVisitDTO[] {
	if (isTerminalFlowRunStatus(flowRun.flow_status)) return [];
	return (flowRun.presentation?.visits ?? []).filter((visit) =>
		[
			"ready",
			"running",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
			"waiting_interaction",
			"pausing",
			"paused",
		].includes(visit.status),
	);
}

export function latestAINodeResult(
	flowRun: FlowRunPageDTO,
): FlowRunNodeVisitDTO | undefined {
	return (flowRun.presentation?.visits ?? [])
		.filter(
			(visit) =>
				visit.node_kind === "AINode" &&
				visit.status === "succeeded" &&
				visit.summary,
		)
		.at(-1);
}
