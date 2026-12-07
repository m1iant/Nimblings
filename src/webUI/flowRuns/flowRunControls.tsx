import { flowRunHasAction } from "../sessions/sessionCurrentWorkControls";
import { Pause, Play } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { FlowRunPageDTO } from "../../server";
import type { CommandResultDTO } from "../../core";
import { commandRefusal, type RunRefusal } from "../data/commandErrors";
import { FlowRunBlockers } from "./flowRunBlockers";
import { usePauseFlowRunCommand, useResumeFlowRunCommand } from "../data/commandHooks";
import { SessionExecutionNotice } from "../sessions/sessionExecutionControl";
import { isTerminalFlowRunStatus } from "../components/statusText";
import type { WebTab } from "../navigation/tab";
import { ConversationQueuePanel } from "../conversations/input/conversationQueuePanel";

/** The Graph and Flow pages act on the same authoritative run and enabled actions. */
export function FlowRunControls(props: {
	flow: FlowRunPageDTO;
	inline?: boolean;
	children?: ReactNode;
	navigationAction?: ReactNode;
	openTab?: (tab: WebTab) => void;
	onResult?: (result: CommandResultDTO) => void;
}) {
	const pause = usePauseFlowRunCommand();
	const resume = useResumeFlowRunCommand();
	const [error, setError] = useState<RunRefusal | null>(null);
	const protection = props.flow.work_protection;
	// Continue is offered for every paused Flow: a boundary pause, a work-count
	// protection, or an interrupted AINode conversation whose node is paused.
	const canContinue =
		flowRunHasAction(props.flow, "flow_run.resume") &&
		(protection ? Boolean(protection.can_resume) : props.flow.flow_status === "paused");
	const canPause = flowRunHasAction(props.flow, "flow_run.pause");
	const pending = pause.isPending || resume.isPending;
	const run = async (command: typeof resume) => {
		setError(null);
		try {
			const result = await command.mutateAsync({
				sessionId: props.flow.session_id,
				flowRunId: props.flow.flow_run_id,
			});
			props.onResult?.(result);
		} catch (caught) {
			setError(commandRefusal(caught));
		}
	};
	const pauseReason = props.flow.pause_facts?.reason;
	const pauseMessage = pauseReason === "user_pause" ? "Paused by you."
		: pauseReason === "host_reopen" ? "Paused because Nimblings reopened."
		: pauseReason ? "Paused at a work limit." : undefined;
	const retries = props.flow.reopen_retry_facts ?? [];
	const waiting = props.flow.interrupted_reply_nodes ?? [];
	const showNode = (graphNodeId: string) => props.openTab?.({
		id: `graph:${props.flow.graph_id}`, kind: "graph", title: "Graph",
		graphId: props.flow.graph_id, graphVersionId: props.flow.graph_version_id,
		graphFlowRunId: props.flow.flow_run_id, graphMode: "run",
		graphFocus: { kind: "node", id: graphNodeId },
	});
	return (
		<section className={props.inline ? "flow-controls-inline" : "command-card flow-controls-card"} aria-label="FlowRun controls">
			{!isTerminalFlowRunStatus(props.flow.flow_status) ? <SessionExecutionNotice sessionId={props.flow.session_id} /> : null}
			{pauseMessage ? <p className="flow-pause-reason" role="status">{pauseMessage}</p> : null}
			{protection ? (
				<div className="read-state" role="status">
					<strong>{protection.node_label} · {protection.count}/{protection.limit}</strong>
					<p>{protection.message}</p>
				</div>
			) : null}
			{retries.length ? <div className="flow-reopen-group"><details className="flow-reopen-members" open={!props.inline && retries.length <= 5}>
				<summary>Continue will run these nodes again: ({retries.length})</summary>
				<ul>{retries.map(member => <li key={member.old_node_run_id} data-retry-node-run-id={member.old_node_run_id}>
					<span>{member.label} · Attempt {member.attempt}</span>{" "}
					<button type="button" className="text-button" disabled={!props.openTab} onClick={() => showNode(member.graph_node_id)}>Show in graph</button>
				</li>)}</ul>
			</details><p className="flow-reopen-risk">They were cut off midway; actions they already took may have taken effect.</p></div> : null}
			{waiting.length ? <details className="flow-reopen-members" open={!props.inline && waiting.length <= 5}>
				<summary>Still waiting for your reply after Continue: ({waiting.length})</summary>
				<ul>{waiting.map(member => <li key={member.node_run_id} data-waiting-node-run-id={member.node_run_id}>
					<span>{member.label}</span>{" "}
					<button type="button" className="text-button" disabled={!props.openTab} onClick={() => showNode(member.graph_node_id)}>Show in graph</button>
				</li>)}</ul>
			</details> : null}
			{props.children}
			<div className="command-card-actions">
				{props.navigationAction}
				{canContinue ? (
					<button type="button" className="text-button" disabled={pending} onClick={() => void run(resume)}>
						<Play size={14} /> {protection?.reason === "node_failure_limit" ? "Retry once" : "Continue"}
					</button>
				) : null}
				{canPause ? (
					<button type="button" className="text-button" disabled={pending} onClick={() => void run(pause)}>
						<Pause size={14} /> Pause
					</button>
				) : null}
			</div>
			{error ? <FlowRunBlockers sessionId={props.flow.session_id} refusal={error} /> : null}
			<ConversationQueuePanel sessionId={props.flow.session_id} queueScope="session:flow" requestedBy={{ actor_id: "actor_captain" }} label="Queued FlowRuns" collapsed />
		</section>
	);
}
