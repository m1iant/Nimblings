import { createContext, useContext } from "react";
import type { TeammateRunBlocker } from "../../core";
import type { RunRefusal } from "../data/commandErrors";
import { qk } from "../data/queryKeys";
import { useReadQuery } from "../data/readQuery";
import { SessionBackgroundContext } from "../sessions/sessionBackgroundContext";
import { openTeammateConversationTab, openOperationTab } from "../navigation/openTab";
import type { WebTab } from "../navigation/tab";
import "./graph-run-blockers.css";

export const RunBlockerNavigationContext = createContext<{
	openTab: (tab: WebTab) => void;
	reveal: (target: {tab?: WebTab; selector: string; fallbackSelector?: string; sidebar?: boolean}) => void;
} | undefined>(undefined);

export function FlowRunBlockers(props: {
	sessionId: string;
	refusal: RunRefusal;
	openTab?: (tab: WebTab) => void;
	title?: string;
	onDismiss?: () => void;
}) {
	const navigation = useContext(RunBlockerNavigationContext);
	const background = useContext(SessionBackgroundContext);
	const openTab = props.openTab ?? navigation?.openTab;
	const blockers = props.refusal.details?.blockers ?? [];
	const teammates = useReadQuery(qk.teammates(props.sessionId), ({ readClient }) => readClient.teammates(props.sessionId), {enabled:blockers.length > 0});
	const tree = useReadQuery(qk.tree(props.sessionId), ({ readClient }) => readClient.elementTree(props.sessionId), {enabled:blockers.length > 0});
	const data = teammates.displayData;
	const names = new Map(data?.status === "ok" ? data.teammates.map(teammate => [teammate.teammate_id,teammate.name]) : []);
	// Match the sidebar's current names; the list remains a fallback while the tree loads.
	const treeData = tree.displayData;
	if (treeData?.status === "ok" && treeData.session_id === props.sessionId) {
		for (const node of treeData.nodes) {
			const ref = node.target_ref;
			if (node.kind === "teammate" && ref.kind === "teammate" && ref.session_id === props.sessionId && node.label.trim()) {
				names.set(ref.teammate_id, node.label);
			}
		}
	}
	const groups = new Map<string,TeammateRunBlocker[]>();
	for (const blocker of blockers) groups.set(blocker.teammate_id,[...(groups.get(blocker.teammate_id) ?? []),blocker]);
	if (!blockers.length && !props.title) return <div className="command-error inline-error" role="alert">{props.refusal.message}</div>;
	return <section className="run-blockers" role="alert" data-testid="flow-run-blockers">
		<div className="run-blockers-heading"><strong>{props.title ?? "This FlowRun did not start. Handle these items, then Run again."}</strong>
			{props.onDismiss ? <button type="button" className="text-button" onClick={props.onDismiss}>Dismiss</button> : null}</div>
		{!blockers.length ? <p className="run-blockers-legacy">{props.refusal.message}</p> : [...groups].map(([id,reasons]) => {
			const name = names.get(id)?.trim() || "A Teammate";
			return <div className="run-blockers-teammate" key={id}><strong>{name}</strong><ul>{reasons.map(reason => {
				const limited = reasons.some(other => other.kind === "notice_turn_limit" && other.conversation_id === reason.conversation_id);
				const tab = openTeammateConversationTab(id,name);
				let label = "Open conversation";
				let action = () => openTab?.(tab);
				if ((reason.kind === "background_shell" || reason.kind === "process_unsettled") && reason.operation_id) {
					label = "Open detail"; action = () => openTab?.(openOperationTab(reason.operation_id!,"Background command"));
				} else if (reason.kind === "background_agent") {
					label = "Show in sidebar"; action = () => background?.selectAsyncWork?.({kind:"spawn",operationId:reason.object_id});
				} else if (reason.kind === "queued_command") {
					label = "Open queue"; action = () => navigation?.reveal({tab,selector:`[data-command-id="${CSS.escape(reason.object_id)}"]`,fallbackSelector:`[data-queue-scope="${CSS.escape(reason.queue_scope ?? `conversation:${reason.conversation_id}`)}"]`});
				} else if (reason.kind === "resume_pending") {
					label = "Show Resume"; action = () => navigation?.reveal({tab,selector:`[data-turn-id="${CSS.escape(reason.turn_id ?? reason.object_id)}"] [data-control-action="resume"]`});
				}
				return <li key={`${reason.kind}:${reason.object_id}`}><span>{blockerMessage(reason,limited)}</span>{" "}<button type="button" className="text-button" onClick={action}>{label}</button></li>;
			})}</ul></div>;
		})}
	</section>;
}

export function blockerMessage(reason: TeammateRunBlocker, limited = false): string {
	switch (reason.kind) {
		case "turn_running": return reason.state === "waiting_agent" ? "A reply is waiting for its agent task to finish." : reason.state === "waiting_tool" ? "A reply is waiting for its tool to finish." : reason.state === "pausing" ? "A reply is pausing." : "A reply is still running. Wait for it to finish or stop it.";
		case "turn_paused": return "A reply is paused. Continue it or stop it.";
		case "turn_waiting_input": return "A reply is waiting for your answer.";
		case "queued_turn": return "A reply is queued and has not started yet.";
		case "queued_command": return "A message is queued. Let it finish or cancel it from the queue.";
		case "background_shell": return reason.state === "starting" ? "A background command is still starting." : "A background command is still running. Wait for it to finish or stop it.";
		case "background_agent": return "A background agent task has not finished. Wait for it or stop it in the sidebar.";
		case "process_unsettled": return `Command ${reason.object_id} is still held after Stop failed. Retry Stop on Processes, or confirm after checking it ended; alternatively choose another Teammate.`;
		case "resume_pending": return "A restart interrupted a reply. Use Resume on this Teammate's conversation.";
		case "notice_turn_limit": return `Automatic turns have reached their limit${reason.notice_budget ? ` (${reason.notice_budget.used}/${reason.notice_budget.limit})` : ""}. Send this Teammate a new message.`;
		case "notice_owed": return limited ? "A notification is waiting because the automatic turn limit was reached. Send this Teammate a new message, or choose another Teammate." : `${reason.state === "reminder" ? "Reminder" : reason.state === "agent_spawn" ? "Background agent" : "Command"} result ${reason.object_id} is undelivered. Message this Teammate, or choose another Teammate.`;
	}
}
