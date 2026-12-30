import type { ConversationPageDTO } from "../../../server";
import type { WebTab } from "../../navigation/tab";
import { ConversationInterruptButton } from "../conversationInterruptButton";
import { CaptainTurnControls } from "../captainTurnControls";
import { ConversationInputComposer } from "./conversationInputComposer";
import { ConversationQueuePanel } from "./conversationQueuePanel";
import { type OptimisticConversationInput } from "../pageConversationTranscript";
import { useReadQuery } from "../../data/readQuery";
import { qk } from "../../data/queryKeys";
import { shouldPresentAgentSendImmediately } from "./agentMessageComposer";


export function SessionGraphQueue(props: {
	sessionId: string;
	actorId: string;
	conversationId: string;
}) {
	const query = useReadQuery(qk.session(props.sessionId), ({ readClient }) =>
		readClient.sessionPage(props.sessionId),
	);
	const session = query.displayData;
	if (
		session?.status !== "ok" ||
		session.session_id !== props.sessionId ||
		(session.graphs.length === 0 && !session.held_queues?.some(held => held.queue_scope === "session:flow"))
	)
		return null;
	return (
			<ConversationQueuePanel
				sessionId={props.sessionId}
				queueScope="session:flow"
				requestedBy={{
					actor_id: props.actorId,
					conversation_id: props.conversationId,
				}}
				label="Queued FlowRuns"
				collapsed
			/>
	);
}


export function CaptainComposer(props: {
	autoFocus?: boolean;
	sessionId: string;
	conversationId: string;
	actorId: string;
	conversation?: ConversationPageDTO;
	sessionStatus?: string;
	queueHeld?: boolean;
	openTab: (tab: WebTab) => void;
	onOptimisticSubmit: (text: string, clientCommandId: string) => OptimisticConversationInput;
	onSubmitted?: () => void;
}) {
	return (
		<ConversationInputComposer
			key={`${props.sessionId}:${props.conversationId}`}
			sessionId={props.sessionId}
			target={{ kind: "captain", conversationId: props.conversationId }}
			requestedBy={{
				actor_id: props.actorId,
				conversation_id: props.conversationId,
			}}
			placeholder="Ask Captain anything, or describe a Graph you want"
			autoFocus={props.autoFocus ?? true}
 captainConversation={props.conversation}
			actionControls={<>
				{props.conversation ? <CaptainTurnControls compact sessionId={props.sessionId} conversation={props.conversation} actorId={props.actorId} /> : null}
				<ConversationInterruptButton sessionId={props.sessionId} conversationId={props.conversationId} interrupt={props.conversation?.turn_interrupt}
					requestedBy={{ actor_id: props.actorId, conversation_id: props.conversationId }} />
			</>}
			immediatePresentation={Boolean(props.conversation) && shouldPresentAgentSendImmediately({
				conversation: props.conversation!,
				sessionStatus: props.sessionStatus,
				queueHeld: props.queueHeld,
			})}
			onOptimisticSubmit={props.onOptimisticSubmit}
			onSubmitted={props.onSubmitted}
		/>
	);
}
