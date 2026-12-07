import { ReportComposerOptions } from "../../sessions/restartReportAttachment";
import { OrderedInputEditor } from "./orderedInputEditor";
import { useInputDraft } from "./useInputDraft";
import { inputStateKey } from "./conversationInputProvider";
import { createInputDraft, draftToConversationInput, inputDraftSummary } from "./orderedInputDraft";
import { uploadConversationImage } from "./conversationInputImageClient";
import { queueActionUnavailableText } from "./queueActionPresentation";
import { Send } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** A Teammate page keeps its unsent draft across the first-message handoff. */
type AgentMessageDraft = {
	message: string;
	onChange: (message: string) => void;
	pending: boolean;
	onPendingChange: (pending: boolean) => void;
};

export const AgentMessageDraftContext = createContext<AgentMessageDraft | undefined>(undefined);

export function AgentMessageDraftProvider(props: { children: ReactNode }) {
	const [message, setMessage] = useState("");
	const [pending, setPending] = useState(false);
	// Keep state here: the same children pass through, and only the two composers subscribe.
	return <AgentMessageDraftContext.Provider value={{ message, onChange: setMessage, pending, onPendingChange: setPending }}>
		{props.children}
	</AgentMessageDraftContext.Provider>;
}

export function AgentMessageComposer(props: {
	sessionId: string; conversationId: string; placeholder: string; allowReport?: boolean; onAccepted: () => void; disabled?: boolean; blockedReason?: string; interrupt?: ReactNode;
	/** The message shows in the transcript at once; a queued or refused send takes it back out. */
	onSubmitted?: (text: string, clientCommandId: string) => void;
	onRouted?: (clientCommandId: string, result: { status: string; command_id?: string; item_id?: string }) => void;
}) {
	const draft = useContext(AgentMessageDraftContext);
	const [localMessage, setLocalMessage] = useState("");
	const message = draft?.message ?? localMessage;
	const setMessage = draft?.onChange ?? setLocalMessage;
	const reportDraft = useInputDraft(inputStateKey(props.sessionId, "composer", "teammate", props.conversationId), () => createInputDraft(message));
 const hasReport = reportDraft.value.parts.some(part => part.type === "restart_report");
 const reportSummary = inputDraftSummary(reportDraft.value);
 const [sending, setPending] = useState(false);
	const pending = sending || draft?.pending === true;
	const [error, setError] = useState<string>();
	const requestIdRef = useRef<string | null>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const restoreFocusRef = useRef(false);
	useEffect(() => {
		if (!pending && restoreFocusRef.current && document.activeElement === document.body) inputRef.current?.focus();
		if (!pending) restoreFocusRef.current = false;
	}, [pending]);
	const send = async () => {
		if ((hasReport ? !reportSummary.ready : !message.trim()) || pending || props.disabled) return;
		restoreFocusRef.current = document.activeElement === inputRef.current;
		setPending(true);
		setError(undefined);
		const requestId = requestIdRef.current ?? crypto.randomUUID();
		requestIdRef.current = requestId;
		props.onSubmitted?.(hasReport ? reportSummary.text || "Reopen report" : message, requestId);
		try {
			const response = await fetch(`/sessions/${encodeURIComponent(props.sessionId)}/conversations/${encodeURIComponent(props.conversationId)}/agent-messages`, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: requestId, payload: hasReport ? { input_content: draftToConversationInput(reportDraft.value) } : { message } }),
			});
			const result = await response.json() as { status?: string; message?: string; command_id?: string; item_id?: string };
			if (!response.ok) {
				props.onRouted?.(requestId, { status: "failed" });
				throw new Error(result.message ?? "Agent message was not accepted.");
			}
			props.onRouted?.(requestId, { status: result.status ?? "accepted", command_id: result.command_id, item_id: result.item_id });
			setMessage("");
 reportDraft.set(createInputDraft());
			requestIdRef.current = null;
			props.onAccepted();
		} catch (caught) {
			props.onRouted?.(requestId, { status: "failed" });
			setError(caught instanceof Error ? caught.message : "Agent message failed.");
		} finally {
			setPending(false);
		}
	};
	return <form className="composer agent-message-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
		{hasReport ? <OrderedInputEditor value={reportDraft.value} onChange={value => { requestIdRef.current = null; reportDraft.set(value); setMessage(inputDraftSummary(value).text); }} externalUploads onSubmit={send} uploadImage={image => uploadConversationImage({ sessionId: props.sessionId, image })} placeholder="Message this Agent" disabled={pending || props.disabled} autoFocus /> : <textarea ref={inputRef} autoFocus aria-label="Message this Agent" value={message} rows={1} placeholder={props.placeholder}
			disabled={pending || props.disabled} onChange={(event) => { requestIdRef.current = null; setMessage(event.target.value); }}
			onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />}
		{props.allowReport ? <ReportComposerOptions sessionId={props.sessionId} draft={hasReport ? reportDraft.value : createInputDraft(message)} onChange={value => { requestIdRef.current = null; reportDraft.set(value); setMessage(inputDraftSummary(value).text); }} disabled={pending || props.disabled} /> : null}
 {props.interrupt}
		{props.blockedReason ? <p className="muted">{queueActionUnavailableText(props.blockedReason)}</p> : null}
		<button type="submit" className="primary-button" disabled={pending || props.disabled || (hasReport ? !reportSummary.ready : !message.trim())}><Send size={15} /> Send</button>
		{error ? <p className="command-error" role="alert">{error}</p> : null}
	</form>;
}
