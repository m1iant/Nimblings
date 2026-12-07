import type { ActorElementSummaryDTO } from "../../server";
import type { WebTab } from "../navigation/tab";
import { Detail, GenericBody } from "../components/detailItem";
import { displayActorKind, isActorBody, isConversationBody, isCaptainBody } from "./conversationLabels";
import { ReadOnlyFallback } from "../data/pageReadState";
import { AcceptedMessagePanel, CommandDetailPanel } from "./pageMessageCommand";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { AgentModelBadge } from "../settings/agentModelBadge";
import { ConversationPanel } from "./pageConversation";
import { ConversationView } from "./conversationView";


export function AgentElementPage(props: {
	sessionId: string;
	elementId: string;
	openTab: (tab: WebTab) => void;
}) {
	if (props.elementId.startsWith("message:") && props.elementId.length > 8) {
		return (
			<AcceptedMessagePanel
				sessionId={props.sessionId}
				messageId={props.elementId.slice(8)}
			/>
		);
	}
	if (props.elementId.startsWith("command:") && props.elementId.length > 8) {
		return (
			<CommandDetailPanel
				sessionId={props.sessionId}
				commandId={props.elementId.slice(8)}
			/>
		);
	}
	return <GeneralAgentElementPage {...props} />;
}

function GeneralAgentElementPage(props: {
	sessionId: string;
	elementId: string;
	openTab: (tab: WebTab) => void;
}) {
	const page = useReadQuery(qk.element(props.sessionId, props.elementId), ({ readClient }) =>
		readClient.elementPage(props.sessionId, props.elementId),
	);
	const data = page.displayData;
	if (data?.status !== "ok") return <ReadOnlyFallback query={page} />;
	const body = data.body;
	if ("kind" in body && body.kind === "conversation_reference") return <ConversationPanel
		sessionId={props.sessionId} conversationId={body.conversation_id} openTab={props.openTab} />;
	if (isConversationBody(body)) {
		return (
			<ConversationView
				sessionId={props.sessionId}
				conversation={body}
				readStateUncertain={page.isError || page.readUnavailable}
				openTab={props.openTab}
			/>
		);
	}
	if (isActorBody(body)) {
		return (
			<div className="page-stack">
				<header className="page-header">
					<div>
						<div className="eyebrow">Agent</div>
						<div className="agent-heading"><h2>{data.title}</h2><AgentModelBadge selection={body.actor.model_selection} /></div>
					</div>
					<span className="state-chip">{body.actor.lifecycle}</span>
				</header>
				<AgentProfile actor={body.actor} />
				{body.actor.primary_conversation_id ? (
					<ConversationPanel
						sessionId={props.sessionId}
						conversationId={body.actor.primary_conversation_id}
						openTab={props.openTab}
					/>
				) : (
					<div className="empty-panel">
						No conversation is available for this agent.
					</div>
				)}
			</div>
		);
	}
	if (isCaptainBody(body)) {
		if (body.conversation_id) return <ConversationPanel
			sessionId={props.sessionId}
			conversationId={body.conversation_id}
			openTab={props.openTab}
		/>;
		return (
			<div className="page-stack">
				<header className="page-header">
					<div className="agent-heading"><h2>{data.title}</h2><AgentModelBadge selection={body.model_selection} /></div>
				</header>
				<p className="muted">{body.summary}</p>
			</div>
		);
	}
	return (
		<GenericBody
			title={data.title}
			summary={data.subtitle ?? "Read-only page"}
		/>
	);
}

function AgentProfile(props: { actor: ActorElementSummaryDTO }) {
	const profile = props.actor.profile;
	return (
		<details className="agent-profile">
			<summary className="agent-profile-summary">
				<span className="agent-profile-identity">
					<span className="eyebrow">Agent profile</span>
					<strong>{profile.display_name ?? "Name unavailable"}</strong>
				</span>
				<span className="state-chip">{props.actor.lifecycle}</span>
				<span className="state-chip">{displayActorKind(profile.identity)}</span>
			</summary>
			<div className="agent-profile-detail">
				<p>
					{profile.instruction_summary ??
						profile.instruction_unavailable_reason ??
						"Unavailable"}
				</p>
				<div className="detail-grid compact">
					<Detail label="Actor ID" value={props.actor.actor_id} />
					<Detail label="Teammate" value={props.actor.teammate_id} />
				</div>
			</div>
		</details>
	);
}
