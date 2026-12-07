import type { ReactNode } from "react";
import type { AgentOperationDetailView } from "../../server";
import type { WebTab } from "../navigation/tab";
import { useStopBackgroundAgentCommand } from "../data/commandHooks";
import { ConversationPanel } from "../conversations/pageConversation";
import { agentStatusText } from "./processPresentation";
import { displayStatusText } from "../components/statusText";
import { statusClass } from "../components/statusClass";
import { exhaustedNoticeText } from "../sessions/sessionStopView";

/** Both spawn modes use the actual child Turn's conversation, including reused Teammates. */
export function AgentOperationDetail(props: {
 sessionId: string;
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
 const controls = <>
  <span className={`state-chip ${statusClass(state)}`} role="status" data-testid="agent-detail-state">{agent ? agentStatusText(agent) : displayStatusText(state)}</span>
  {props.live && agent?.can_stop ? <button type="button" className="text-button process-stop" data-testid="agent-detail-stop" disabled={stop.isPending} onClick={() => stop.mutate({sessionId:props.sessionId,agentSpawnId:agent.agent_spawn_id})}>{stop.isPending ? "Stopping…" : stop.data?.status === "failed" || agent.unsettled_process_refs?.length ? "Retry stop" : "Stop"}</button> : null}
 </>;
 const conversationId = props.view.child_conversation_id;
 const turnId = props.view.child_turn_id;
 return <>
  {props.renderHeader(controls)}
  {props.beforeBody}
  {stop.data?.status === "failed" ? <p role="alert">{stop.data.error?.message ?? "Stop failed. Try again."}</p> : null}
  {agent?.result_delivery_exhausted ? <p className="muted">{exhaustedNoticeText("this task's result")}</p> : null}
  {props.live && conversationId && turnId && props.view.spawn_state === "created" ? <details className="tool-detail-section agent-task-prompt"><summary>Task prompt</summary>{props.children}</details> : props.children}
  {props.view.spawn_state === "created" ? <section aria-label="Task execution" className="agent-task-execution">
   {!props.live ? <p className="muted">Task conversation is unavailable in this saved view.</p>
    : conversationId && turnId ? <ConversationPanel sessionId={props.sessionId} conversationId={conversationId} turnId={turnId} showComposer={false} showHeader={false} metadataInParent openTab={props.openTab ?? (() => {})} />
    : <p className="muted">Task conversation is unavailable.</p>}
  </section> : null}
 </>;
}
