import { Square } from "lucide-react";
import { useState } from "react";
import type { FlowRunPageDTO, SessionPageDTO } from "../../server";
import { commandErrorMessage } from "../data/commandErrors";
import { useCancelFlowRunCommand } from "../data/commandHooks";
import { isTerminalFlowRunStatus } from "../components/statusText";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import type { TreeItem } from "./sessionTree";

export function sessionCurrentFlowRunId(session: SessionPageDTO): string | undefined {
	const active = [...new Set(session.active_flow_run_ids)];
	return active.length === 1 ? active[0] : undefined;
}

/** The FlowRun a Session tree row stands for, when it is a Flow row. */
export function treeItemFlowRunId(item: TreeItem): string | undefined {
	const target = item.kind === "flow" ? item.pageRef?.target_ref : undefined;
	return target?.kind === "flow_run" ? target.flow_run_id : undefined;
}

export function flowRunHasAction(flowRun: FlowRunPageDTO, actionId: string): boolean {
	return flowRun.actions.some(action => action.action_id === actionId && action.kind === "command" && !action.disabled &&
		action.target_ref?.kind === "flow_run" && action.target_ref.session_id === flowRun.session_id && action.target_ref.flow_run_id === flowRun.flow_run_id);
}

/**
 * Stop FlowRun, an icon beside the Flow's own icon on its row in the Session tree. Only the Session's current Flow row gets it
 * (the caller passes `sessionCurrentFlowId`), so viewing a historical Flow never retargets it. Captain's own controls are not here:
 * stopping a Captain reply is the Interrupt beside Captain's Send box.
 */
export function SessionFlowRunStopControl(props: { sessionId: string; flowRunId: string }) {
	const query = useReadQuery(qk.flowRun(props.sessionId, props.flowRunId), ({ readClient }) => readClient.flowRun(props.sessionId, props.flowRunId));
	const cancel = useCancelFlowRunCommand();
	const [error, setError] = useState<string | null>(null);
	const data = query.displayData;
	const flowRun = data?.status === "ok" && data.session_id === props.sessionId && data.flow_run_id === props.flowRunId ? data : undefined;
	const canStop = flowRun && !isTerminalFlowRunStatus(flowRun.flow_status) && flowRunHasAction(flowRun, "flow_run.cancel");
	const pending = cancel.isPending;
	const stop = async () => {
		if (!flowRun || !canStop || pending) return;
		setError(null);
		try {
			const target = { sessionId: props.sessionId, flowRunId: props.flowRunId };
			await cancel.mutateAsync(target);
		} catch (caught) { setError(commandErrorMessage(caught)); }
	};
	if (flowRun && isTerminalFlowRunStatus(flowRun.flow_status) && flowRun.flow_status !== "interrupted") return null;
	return <span className="tree-flow-stop-control" data-flow-run-id={props.flowRunId}>
		<button type="button" className="icon-button tree-flow-stop danger" data-testid="tree-flow-stop" aria-label="Stop FlowRun" disabled={!canStop || pending} onClick={() => void stop()} title={error ?? "Stop this FlowRun; keep its history and queued messages."}><Square size={12} /></button>
		{error ? <span className="command-error inline-error" role="alert">{error}</span> : null}
	</span>;
}
