import { isTerminalFlowRunStatus } from "../components/statusText";
import { CornerDownRight, Play } from "lucide-react";
import { useState } from "react";
import type { FlowRunPageDTO } from "../../server";
import type { JsonValue } from "../../core";
import { commandErrorMessage } from "../data/commandErrors";
import { useRunGraphCommand } from "../data/commandHooks";
import { type WebTab } from "../navigation/tab";
import { tabFromRuntimeRef } from "../navigation/openTab";
import { openCommandResultTarget } from "../data/commandResultTarget";


/** Whether attempts of this Run can be continued from: only an ended Run is. */
export function canContinueFromAttempt(flowRun: Pick<FlowRunPageDTO, "flow_status">): boolean {
	return isTerminalFlowRunStatus(flowRun.flow_status);
}

/** Header line of a Run that continues an earlier Run. */
export function FlowRunContinuationLine(props: {
	flow: FlowRunPageDTO;
	openTab: (tab: WebTab) => void;
}) {
	const from = props.flow.continued_from;
	if (!from) return null;
	const parent = tabFromRuntimeRef(
		{ kind: "flow_run", session_id: props.flow.session_id, flow_run_id: from.flow_run_id },
		{ graphId: props.flow.graph_id },
	);
	return (
		<p className="muted flow-run-continuation" data-continued-from={from.flow_run_id}>
			<CornerDownRight size={14} /> Continues{" "}
			{parent ? (
				<button type="button" className="text-button" onClick={() => props.openTab(parent)}>
					FlowRun {from.run_index}
				</button>
			) : (
				<>FlowRun {from.run_index}</>
			)}{" "}
			from {from.node_label} attempt {from.attempt}; kept {from.kept.length} earlier{" "}
			{from.kept.length === 1 ? "step" : "steps"}.
			{from.variables_restored_from === "recomputation" ? (
				<span className="flow-run-continuation-note">
					Graph Variables were recomputed by rerunning that FlowRun's TypeScript, because it predates recorded variable writes.
				</span>
			) : null}
		</p>
	);
}

/**
 * Starts a new Run of the Graph's selected revision from one attempt of this
 * ended Run. Earlier successful steps are kept and variables are restored to
 * that point; the optional JSON replaces named variables.
 */
export function ContinueFromAttempt(props: {
	flow: FlowRunPageDTO;
	nodeRunId: string;
	label: string;
	attempt: number;
	openTab: (tab: WebTab) => void;
	onClose: () => void;
}) {
	const run = useRunGraphCommand();
	const [variables, setVariables] = useState("");
	const [error, setError] = useState<string | null>(null);
	const submit = async () => {
		setError(null);
		let initialVariables: Record<string, JsonValue> | undefined;
		if (variables.trim()) {
			try {
				const parsed = JSON.parse(variables) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				initialVariables = parsed as Record<string, JsonValue>;
			} catch {
				setError("Variables must be a JSON object, for example {\"name\": \"value\"}.");
				return;
			}
		}
		try {
			const result = await run.mutateAsync({
				sessionId: props.flow.session_id,
				graphId: props.flow.graph_id,
				conversationId: "conversation_captain",
				continueFromNodeRunId: props.nodeRunId,
				...(initialVariables ? { initialVariables } : {}),
			});
			openCommandResultTarget(result, props.openTab, { graphId: props.flow.graph_id });
			props.onClose();
		} catch (caught) {
			setError(commandErrorMessage(caught));
		}
	};
	return (
		<div className="flow-continue-panel" data-continue-from={props.nodeRunId}>
			<p>
				Start a new FlowRun of this Graph's current revision from {props.label} attempt {props.attempt}. Steps that
				succeeded before it are kept, Graph Variables start with the values they had there, and workspace files are
				not rolled back.
			</p>
			<label className="flow-continue-variables">
				<span>Change variables (optional JSON object)</span>
				<textarea
					rows={3}
					value={variables}
					placeholder='{"name": "value"}'
					onChange={(event) => setVariables(event.target.value)}
				/>
			</label>
			<div className="command-card-actions">
				<button type="button" className="primary-button" disabled={run.isPending} onClick={() => void submit()}>
					<Play size={14} /> Continue from here
				</button>
				<button type="button" className="text-button" onClick={props.onClose}>
					Cancel
				</button>
				{error ? <span className="command-error inline-error" role="alert">{error}</span> : null}
			</div>
		</div>
	);
}
