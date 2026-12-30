import type { ReactNode } from "react";
import type { AgentOperationDetailView, OperationDetailDTO } from "../../server";
import type { WebTab } from "../navigation/tab";
import { useStopBackgroundAgentCommand } from "../data/commandHooks";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { AgentModelBadge } from "../settings/agentModelBadge";
import { agentExecutionConversationTab } from "./agentToolPresentation";
import { agentStatusText } from "./processPresentation";
import { displayStatusText } from "../components/statusText";
import { statusClass } from "../components/statusClass";
import { exhaustedNoticeText } from "../sessions/sessionStopView";

/** Agent spawn operation detail: shows the child's model, initial task prompt, and an explicit link to its Conversation. */
export function AgentOperationDetail(props: {
	sessionId: string;
	detail: OperationDetailDTO;
	view: AgentOperationDetailView;
	live: boolean;
	renderHeader: (controls?: ReactNode) => ReactNode;
	beforeBody: ReactNode;
	children?: ReactNode;
	openTab?: (tab: WebTab) => void;
}) {
	const stop = useStopBackgroundAgentCommand();
	const agent = props.view.background;
	const state = agent?.state ?? props.view.child_turn_status ?? props.view.operation_status;
	const teammateId = props.view.child_teammate_id;
	const teammates = useReadQuery(
		qk.teammates(props.sessionId),
		({ readClient }) => readClient.teammates(props.sessionId),
		{ enabled: Boolean(teammateId) },
	);
	const teammateName = teammateId && teammates.displayData?.status === "ok"
		? teammates.displayData.teammates.find((teammate) => teammate.teammate_id === teammateId)?.name
		: undefined;
	const conversationId = props.view.child_conversation_id;
	const turnId = props.view.child_turn_id;
	const conversationTab = props.live
		? agentExecutionConversationTab(props.detail, teammateName)
		: undefined;
	const controls = <>
		{props.view.child_model_selection ? (
			<AgentModelBadge selection={props.view.child_model_selection} readOnly />
		) : null}
		{conversationTab && props.openTab ? (
			<button
				type="button"
				className="text-button"
				data-testid="agent-detail-open-conversation"
				onClick={() => props.openTab?.(conversationTab)}
			>
				Open conversation
			</button>
		) : null}
		<span className={`state-chip ${statusClass(state)}`} role="status" data-testid="agent-detail-state">
			{agent ? agentStatusText(agent) : displayStatusText(state)}
		</span>
		{props.live && agent?.can_stop ? (
			<button
				type="button"
				className="text-button process-stop"
				data-testid="agent-detail-stop"
				disabled={stop.isPending}
				onClick={() => stop.mutate({ sessionId: props.sessionId, agentSpawnId: agent.agent_spawn_id })}
			>
				{stop.isPending ? "Stopping…" : stop.data?.status === "failed" || agent.unsettled_process_refs?.length ? "Retry stop" : "Stop"}
			</button>
		) : null}
	</>;
	return <>
		{props.renderHeader(controls)}
		{props.beforeBody}
		{stop.data?.status === "failed" ? <p role="alert">{stop.data.error?.message ?? "Stop failed. Try again."}</p> : null}
		{agent?.result_delivery_exhausted ? <p className="muted">{exhaustedNoticeText("this task's result")}</p> : null}
		<section aria-label="Task prompt" className="tool-detail-section agent-task-prompt">
			<h3 className="tool-detail-caption">Task prompt</h3>
			{props.children}
		</section>
		{props.view.spawn_state === "created" && (!props.live || !conversationId || !turnId) ? (
			<p className="muted">
				{!props.live
					? "Task conversation is unavailable in this saved view."
					: "Task conversation is unavailable."}
			</p>
		) : null}
	</>;
}
