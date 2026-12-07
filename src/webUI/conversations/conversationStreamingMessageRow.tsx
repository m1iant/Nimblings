import { useLiveModelTextSnapshot } from "../data/liveModelText";
import { MessageContent } from "../components/messageMarkdown";


export function ConversationStreamingMessageRow(props: {
	sessionId: string;
	modelCallId: string;
	ownerActorName?: string;
}) {
	const snapshot = useLiveModelTextSnapshot(props.sessionId, props.modelCallId);
	const visibleMessages = snapshot.messages.filter((message) => message.kind !== "reasoning");
	if (visibleMessages.length === 0) return null;
	return (
		<>{visibleMessages.map((message, index) => (
			<article key={message.id}
				className="message-row conversation-turn assistant conversation-streaming"
				aria-label={message.phase === "commentary" ? "Assistant commentary" : "Assistant message"}
				aria-live="polite"
				data-message-phase={message.phase}
				data-testid={`streaming-message-${props.modelCallId}${index ? `-${index}` : ""}`}
			>
				<div className="message-bubble">
					<MessageContent text={message.text} streaming />
				</div>
			</article>
		))}</>
	);
}
