import type { CommandResultDTO } from "../../core";
import type { GraphSelection } from "../graphs/graphFocus";
import { markFlowRunFirstReadPending } from "../flowRuns/flowRunFirstRead";
import type { GraphTabMode, WebTab } from "../navigation/tab";
import { type RuntimeTabOptions, tabFromRuntimeRef } from "../navigation/openTab";
import type { ProductTabRuntimeRef } from "../navigation/productTabContracts";

/** A FlowRun stays in its owning tab and uses the confirmed Snapshot and actual receipt. */
export function flowRunTabFromResult(result: CommandResultDTO, input: {
	graphId: string; graphVersionId: string; title: string; mode: GraphTabMode; focus?: GraphSelection | null;
}): WebTab | undefined {
	if (result.status === "command_conflict") return undefined;
	const ref = commandResultRef(result);
	if (ref?.kind !== "flow_run" || !ref.flow_run_id || (ref.graph_id && ref.graph_id !== input.graphId)) return undefined;
	if (commandResultCreatedFlowRun(result) && ref.session_id) markFlowRunFirstReadPending(ref.session_id, ref.flow_run_id);
	return { id: `graph:${input.graphId}`, kind: "graph", title: input.title, graphId: input.graphId,
		graphMode: input.mode, graphVersionId: input.graphVersionId,
		graphPreviewId: undefined, graphFlowRunId: ref.flow_run_id,
		...(input.mode !== "run" ? { graphAwaitingRunId: ref.flow_run_id } : {}),
		...(input.focus !== undefined ? { graphFocus: input.focus } : {}) };
}

export function openCommandResultTarget(
	result: CommandResultDTO,
	openTab: (tab: WebTab) => void,
	options?: RuntimeTabOptions,
): string | undefined {
	const ref = commandResultRef(result);
	const tab = ref ? tabFromRuntimeRef(ref, options) : undefined;
	if (tab) {
		if (
			commandResultCreatedFlowRun(result) &&
			ref?.kind === "flow_run" &&
			typeof ref.session_id === "string" &&
			typeof ref.flow_run_id === "string"
		) {
			markFlowRunFirstReadPending(ref.session_id, ref.flow_run_id);
		}
		openTab(tab);
	}
	return ref?.kind === "session" ? ref.session_id : undefined;
}

function commandResultCreatedFlowRun(result: CommandResultDTO): boolean {
	return (
		(result.status === "accepted" &&
			(result.command_type === "graph.run" ||
				result.command_type === "graph_version.run")) ||
		(result.status === "completed" &&
			result.command_type === "graph.run.latest")
	);
}

export function commandResultRef(
	result: CommandResultDTO,
): ProductTabRuntimeRef | null {
	if (result.status === "accepted" && result.target_ref)
		return result.target_ref;
	if (result.status === "completed" && result.result_ref)
		return result.result_ref;
	if (result.status === "already_applied") return result.current_ref;
	if (result.status === "command_conflict" && result.existing_result_ref) {
		return result.existing_result_ref;
	}
	return null;
}
