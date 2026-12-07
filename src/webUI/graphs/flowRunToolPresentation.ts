import { isTerminalFlowRunStatus } from "../components/statusText";
import type { JsonValue } from "../../core";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

function object(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
type FlowRunRowStatus = { summary: string; status: string; admissionOnly: boolean };

function parseFlowRunResult(value: JsonValue | undefined) {
	const envelope = object(value);
	const result = object(envelope?.structured) ?? object(object(envelope?.payload)?.structured) ?? envelope;
	if (!result || typeof result.graph_id !== "string" || typeof result.status !== "string") return undefined;
	if (result.execution_phase === "admission" && ["cancelled", "failed"].includes(result.status))
		return { status: result.status, admissionOnly: true, admissionFailed: true, flowRunId: undefined };
	if (result.execution_phase === "admission" && result.status === "queued")
		return { status: result.status, admissionOnly: true, queued: true, flowRunId: undefined };
	if (result.execution_phase === "terminal" && isTerminalFlowRunStatus(result.status))
		return { status: result.status, admissionOnly: false, flowRunId: typeof result.flow_run_id === "string" ? result.flow_run_id : undefined };
	if (result.execution_phase === "execution" && typeof result.flow_run_id === "string")
		return { status: result.status, admissionOnly: false, live: true, flowRunId: result.flow_run_id };
	if (!["accepted", "queued", "retry_same", "duplicate", "already_applied"].includes(result.status)) return undefined;
	return { status: result.status, admissionOnly: true, flowRunId: typeof result.flow_run_id === "string" ? result.flow_run_id : undefined };
}

export function flowRunRowStatus(value: JsonValue | undefined, currentFlowRunStatus?: string): FlowRunRowStatus | undefined {
	const result = parseFlowRunResult(value);
	if (!result) return;
	if (result.admissionFailed) return { summary: `FlowRun request ${result.status} before execution.`, status: result.status, admissionOnly: true };
	if (result.queued) return { summary: "FlowRun is queued.", status: "queued", admissionOnly: true };
	if (!result.admissionOnly) {
		const status = result.live ? currentFlowRunStatus ?? result.status : result.status;
		return { summary: `FlowRun ${status.replaceAll("_", " ")}.`, status, admissionOnly: false };
	}
	const submission = result.flowRunId ? "FlowRun started." : "FlowRun request submitted.";
	return {
		summary: currentFlowRunStatus ? `${submission} Current flow: ${currentFlowRunStatus.replaceAll("_", " ")}.`
			: `${submission} This historical call recorded submission only.`,
		status: currentFlowRunStatus ?? (result.flowRunId ? "started" : "submitted"),
		admissionOnly: true,
	};
}


export function useFlowRunToolPresentation(sessionId: string, value: JsonValue | undefined, current = true) {
	const result = parseFlowRunResult(value);
	const flowRun = useReadQuery(qk.flowRunSummary(sessionId, result?.flowRunId ?? "unavailable"),
		({ readClient }) => readClient.flowRunSummary(sessionId, result?.flowRunId ?? ""),
		{ enabled: current && Boolean(result?.flowRunId && (result.admissionOnly || result.live)), retry: false });
	const data = flowRun.displayData;
	const exactFlowRun = current && data?.status === "ok" && data.session_id === sessionId && data.flow_run_id === result?.flowRunId ? data : undefined;
	const presentation = flowRunRowStatus(value, exactFlowRun?.flow_status);
	if (!presentation) return undefined;
	return { ...presentation, flowRunId: result?.flowRunId,
		// A branch can wait for its answer while another branch keeps the Flow running.
		pendingInputs: exactFlowRun && !isTerminalFlowRunStatus(exactFlowRun.flow_status) && !isTerminalFlowRunStatus(presentation.status)
			? exactFlowRun.presentation?.input_requests?.filter((input) => input.status === "pending") ?? [] : [],
		graphName: exactFlowRun?.presentation?.graph_name ?? (typeof object(value)?.graph_name === "string" ? object(value)?.graph_name as string : undefined) };
}
