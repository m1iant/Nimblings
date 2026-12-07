import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { commandErrorMessage } from "../data/commandErrors";
import { createClientCommandId } from "../data/commandClient";
import { useCancelFlowRunCommand, useConfirmShellProcessEndedCommand, useResumeFlowRunCommand } from "../data/commandHooks";
import { InputActionFeedback, useConversationInputAction } from "../conversations/input/conversationInputAction";
import { prepareQueueManagement } from "../conversations/input/conversationInputTransport";
import { CaptainTurnControls } from "../conversations/captainTurnControls";
import { reopenReminderInvocationId } from "./reopenReportSource";
import { postSessionKillRetry } from "./sessionStopControls";
import { describeKillRetryResult } from "./sessionStopView";
import { openTeammateConversationTab, openOperationTab } from "../navigation/openTab";
import { qk } from "../data/queryKeys";
import { useReadQuery } from "../data/readQuery";
import type { ReopenItem, ReopenSection } from "./reopenReport";
import type { WebTab } from "../navigation/tab";

type Action = ReopenItem["actions"][number];

/** The report supplies availability; existing command paths still recheck it when a person clicks. */
export function ReopenReportActions(props: { sessionId: string; item: ReopenItem; section: ReopenSection; disabled: boolean; openTab: (tab: WebTab) => void }) {
	const { item, section } = props;
	const originalCall = reopenReminderInvocationId(item);
	const openConversation = () => props.openTab(section.actor.actor_kind === "captain" ? { id: "captain", kind: "captain", title: "Captain agent" }
		: section.actor.actor_kind === "teammate" && section.actor.teammate_id ? openTeammateConversationTab(section.actor.teammate_id, "Teammate")
		: { id: `agent:${section.conversation_id}`, kind: "agent", title: section.actor.actor_kind === "nimbling" ? "Nimbling" : "Agent", conversationId: section.conversation_id });
	const turnActions = item.actions.filter(action => action.action === "resume" || action.action === "abandon");
	return <>
		{item.current.state === "open" && turnActions.length ? <ReportTurnControls {...props} /> : null}
		{item.current.state === "open" ? item.actions.filter(action => !["resume", "abandon", "answer", "open_conversation"].includes(action.action)).map(action =>
			<ReportCommandButton key={action.action} action={action} sessionId={props.sessionId} disabled={props.disabled} />) : null}
		{item.actions.some(action => action.action === "open_conversation" && action.available) ? <button type="button" className="text-button" onClick={openConversation}>{item.kind === "pending_questionnaire" && item.current.state === "open" ? "Open questionnaire" : "Open conversation"}</button> : null}
		{item.object_ids.flow_run_id ? <button type="button" className="text-button" onClick={() => props.openTab({ id: `flowrun:${item.object_ids.flow_run_id}`, kind: "flowrun", title: "FlowRun", flowRunId: item.object_ids.flow_run_id })}>Open FlowRun</button> : null}
		{(item.kind === "unknown_operation" || item.kind === "kill_step") && item.object_ids.operation_id ? <button type="button" className="text-button" onClick={() => props.openTab(openOperationTab(item.object_ids.operation_id!, "Command"))}>Open command</button> : null}
		{originalCall ? <button type="button" className="text-button" onClick={() => props.openTab(openOperationTab(originalCall, "Reminder"))}>Open original call</button> : null}
	</>;
}

function ReportTurnControls(props: { sessionId: string; item: ReopenItem; section: ReopenSection; disabled: boolean }) {
	const query = useReadQuery(qk.conversation(props.sessionId, props.section.conversation_id), ({ readClient }) => readClient.conversation(props.sessionId, props.section.conversation_id));
	const conversation = query.displayData?.status === "ok" ? query.displayData : undefined;
	const pending = conversation?.pending_resume;
	// A later recovery in the same Conversation must never retarget an old report's controls.
	if (!conversation || !pending || pending.source_turn_id !== props.item.object_id || pending.retryable_event_seq !== props.item.boundary_ref.event_seq || !props.section.actor.actor_id) return null;
	const allowed = (name: string) => props.item.actions.some(action => action.action === name && action.available);
	return <fieldset className="reopen-report-turn-actions" disabled={props.disabled || Boolean(query.error || query.readUnavailable || query.isFetching)}>
		<legend className="sr-only">Interrupted reply actions</legend><CaptainTurnControls compact sessionId={props.sessionId} actorId={props.section.actor.actor_id} kind={props.section.actor.actor_kind === "captain" ? "captain" : "agent"}
			conversation={{ ...conversation, pending_resume: { ...pending, can_resume: pending.can_resume && allowed("resume"), can_abandon: pending.can_abandon && allowed("abandon") } }} />
	</fieldset>;
}

const labels = { continue: "Continue", stop_run: "Stop FlowRun", release: "Release queue", confirm_ended: "Confirm it has ended", retry_kill: "Retry Kill" };
function ReportCommandButton(props: { sessionId: string; action: Action; disabled: boolean }) {
	const client = useQueryClient();
	const resume = useResumeFlowRunCommand(), stop = useCancelFlowRunCommand(), confirm = useConfirmShellProcessEndedCommand();
	const release = useConversationInputAction();
	const sending = useRef(false);
	const [pending, setPending] = useState(false);
	const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();
	const action = props.action;
	if (!(action.action in labels)) return null;
	const label = labels[action.action as keyof typeof labels];
	const busy = pending || release.locked;
	const releaseQueue = () => {
		if (props.disabled || !action.available || busy || action.expected_snapshot_event_seq === undefined || !action.target.queue_scope) return;
		release.run(() => prepareQueueManagement({ sessionId: props.sessionId, clientCommandId: createClientCommandId(), requestedBy: { actor_id: "actor_captain" } }, "release", {
			queue_scope: action.target.queue_scope!, expected_snapshot_event_seq: action.expected_snapshot_event_seq!,
		}), () => { void client.invalidateQueries({ queryKey: ["read", props.sessionId] }); }, () => { void client.invalidateQueries({ queryKey: ["read", props.sessionId] }); });
	};
	const run = async () => {
		if (sending.current || props.disabled || !action.available) return;
		sending.current = true; setPending(true); setFeedback(undefined);
		try {
			if (action.action === "continue" && action.target.flow_run_id) await resume.mutateAsync({ sessionId: props.sessionId, flowRunId: action.target.flow_run_id });
			else if (action.action === "stop_run" && action.target.flow_run_id) await stop.mutateAsync({ sessionId: props.sessionId, flowRunId: action.target.flow_run_id });
			else if (action.action === "confirm_ended" && action.target.operation_id) await confirm.mutateAsync({ sessionId: props.sessionId, operationId: action.target.operation_id });
			else if (action.action === "retry_kill" && action.target.stop_action_id) {
				const result = describeKillRetryResult(await postSessionKillRetry({ sessionId: props.sessionId, stopActionId: action.target.stop_action_id, clientCommandId: createClientCommandId() }));
				setFeedback({ text: result.text, error: result.tone === "error" });
			}
		} catch (caught) { setFeedback({ text: commandErrorMessage(caught), error: true }); }
		finally { sending.current = false; setPending(false); void client.invalidateQueries({ queryKey: ["read", props.sessionId] }); }
	};
	return <>
		<button type="button" className="text-button" disabled={props.disabled || !action.available || busy} title={action.reason?.replaceAll("_", " ")} onClick={action.action === "release" ? releaseQueue : () => void run()}>{label}</button>
		{action.action === "release" ? <InputActionFeedback action={release} errorsOnly /> : null}
		{feedback ? <span className={feedback.error ? "command-error" : "muted"} role={feedback.error ? "alert" : "status"}>{feedback.text}</span> : null}
	</>;
}
