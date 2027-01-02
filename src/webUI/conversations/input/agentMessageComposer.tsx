import { randomUuid } from "../../data/randomUuid";
import type { TransportConversationInput } from "../../../core";
import type { ConversationPageDTO } from "../../../server";
import { ReportComposerOptions } from "../../sessions/restartReportAttachment";
import { isActiveTurn } from "../conversationStatus";
import { OrderedInputEditor } from "./orderedInputEditor";
import { useInputDraft } from "./useInputDraft";
import { InputStoreContext, inputStateKey } from "./conversationInputProvider";
import {
	observeComposerDraftPersistence,
	readStoredComposerDraft,
	textDraftStorageKey,
	writeStoredComposerDraft,
} from "./draftStorage";
import { transferComposerDraft } from "./composerDraftTransfer";
import {
	createInputDraft,
	draftToConversationInput,
	inputDraftSummary,
	type InputDraft,
} from "./orderedInputDraft";
import { uploadConversationImage } from "./conversationInputImageClient";
import { queueActionUnavailableText } from "./queueActionPresentation";
import { Send } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export function agentMessageDraftScope(sessionId: string, conversationId: string): string {
	return inputStateKey(sessionId, "composer", "agent-message", conversationId);
}

export function teammateFirstMessageDraftScope(sessionId: string, teammateId: string): string {
	return inputStateKey(sessionId, "composer", "teammate-draft", teammateId);
}

export function agentMessagePayload(
	draft: InputDraft,
	options: { trimText?: boolean } = {},
): { message: string } | { input_content: TransportConversationInput } {
	const hasRichParts = draft.parts.some(
		(part) => part.type === "file" || part.type === "image" || part.type === "restart_report",
	);
	if (hasRichParts) return { input_content: draftToConversationInput(draft) };
	const text = inputDraftSummary(draft).text;
	return { message: options.trimText ? text.trim() : text };
}

export function shouldPresentAgentSendImmediately(input: {
	conversation: Pick<
		ConversationPageDTO,
		| "recent_turns"
		| "queued_inputs"
		| "has_more_queued_inputs"
		| "pending_agent_messages"
		| "retryable_interrupted_turn_id"
		| "pending_resume"
	>;
	sessionStatus?: string;
	queueHeld?: boolean;
}): boolean {
	if (input.sessionStatus && input.sessionStatus !== "running") return false;
	if (input.queueHeld) return false;
	if (input.conversation.retryable_interrupted_turn_id || input.conversation.pending_resume) return false;
	if (
		input.conversation.recent_turns.some(
			(turn) => isActiveTurn(turn.status) && turn.status !== "paused",
		)
	)
		return false;
	if (
		input.conversation.queued_inputs.length > 0 ||
		input.conversation.has_more_queued_inputs ||
		(input.conversation.pending_agent_messages?.length ?? 0) > 0
	)
		return false;
	return true;
}

/** A Teammate page keeps its unsent draft across tab switches, reloads, and the first-message handoff. */
type AgentMessageDraft = {
	draft: InputDraft;
	onChange: (draft: InputDraft) => void;
	pending: boolean;
	onPendingChange: (pending: boolean) => void;
};

export const AgentMessageDraftContext = createContext<AgentMessageDraft | undefined>(undefined);

export function AgentMessageDraftProvider(props: {
	sessionId?: string;
	teammateId?: string;
	conversationId?: string;
	children: ReactNode;
}) {
	const store = useContext(InputStoreContext);
	const scope =
		props.sessionId && props.conversationId
			? agentMessageDraftScope(props.sessionId, props.conversationId)
			: props.sessionId && props.teammateId
				? teammateFirstMessageDraftScope(props.sessionId, props.teammateId)
				: undefined;
	const legacyTextKey = scope ? textDraftStorageKey(scope) : undefined;
	const persisted = useInputDraft(
		scope ?? "__ephemeral_agent_draft__",
		() =>
			scope
				? readStoredComposerDraft(scope, {
						sessionId: props.sessionId,
						legacyTextKey,
					})
				: createInputDraft(),
	);
	if (scope) {
		observeComposerDraftPersistence(scope, persisted.cell, { legacyTextKey });
	}
	const [localDraft, setLocalDraft] = useState<InputDraft>(() => createInputDraft());
	const [pending, setPending] = useState(false);

	const persistedRef = useRef(persisted);
	persistedRef.current = persisted;
	// If the person started typing before the Teammate had a conversation and a Graph node
	// opened the conversation before they hit Send, carry the unsent text over seamlessly.
	useEffect(() => {
		if (!props.sessionId || !props.teammateId || !props.conversationId) return;
		const firstScope = teammateFirstMessageDraftScope(props.sessionId, props.teammateId);
		const targetScope = agentMessageDraftScope(props.sessionId, props.conversationId);
		const firstLegacyKey = textDraftStorageKey(firstScope);
		const targetLegacyKey = textDraftStorageKey(targetScope);
		if (store) {
			transferComposerDraft({
				store,
				source: { sessionId: props.sessionId, scope: firstScope, legacyTextKey: firstLegacyKey },
				target: { sessionId: props.sessionId, scope: targetScope, legacyTextKey: targetLegacyKey },
			});
			return;
		}
		const firstDraft = readStoredComposerDraft(firstScope, {
			sessionId: props.sessionId,
			legacyTextKey: firstLegacyKey,
		});
		if (inputDraftSummary(firstDraft).empty) return;
		if (!inputDraftSummary(persistedRef.current.cell.get().value).empty) return;
		persistedRef.current.set(firstDraft);
		if (writeStoredComposerDraft(targetScope, firstDraft, { legacyTextKey: targetLegacyKey })) {
			writeStoredComposerDraft(firstScope, createInputDraft(), { legacyTextKey: firstLegacyKey });
		}
	}, [props.sessionId, props.teammateId, props.conversationId, store]);

	const draft = scope ? persisted.value : localDraft;
	const onChange = useCallback(
		(next: InputDraft) => {
			if (scope) persisted.set(next);
			else setLocalDraft(next);
		},
		[scope, persisted],
	);

	return (
		<AgentMessageDraftContext.Provider
			value={{ draft, onChange, pending, onPendingChange: setPending }}
		>
			{props.children}
		</AgentMessageDraftContext.Provider>
	);
}

export function AgentMessageComposer(props: {
	sessionId: string;
	conversationId: string;
	placeholder: string;
	allowImages?: boolean;
	allowReport?: boolean;
	immediatePresentation?: boolean;
	onAccepted: () => void;
	disabled?: boolean;
	blockedReason?: string;
	interrupt?: ReactNode;
	/** The message shows in the transcript at once when immediatePresentation is true; a queued or refused send takes it back out. */
	onSubmitted?: (text: string, clientCommandId: string) => void;
	onRouted?: (
		clientCommandId: string,
		result: {
			status: string;
			text?: string;
			wasOptimistic?: boolean;
			command_id?: string;
			item_id?: string;
		},
	) => void;
}) {
	const sharedDraft = useContext(AgentMessageDraftContext);
	const scope = agentMessageDraftScope(props.sessionId, props.conversationId);
	const legacyTextKey = textDraftStorageKey(scope);
	const localDraft = useInputDraft(scope, () =>
		readStoredComposerDraft(scope, {
			sessionId: props.sessionId,
			legacyTextKey,
		}),
	);
	observeComposerDraftPersistence(scope, localDraft.cell, { legacyTextKey });
	const currentDraft = sharedDraft ? sharedDraft.draft : localDraft.value;
	const setDraft = sharedDraft ? sharedDraft.onChange : localDraft.set;
	const latestDraftRef = useRef(currentDraft);
	latestDraftRef.current = currentDraft;
	const hasReport = currentDraft.parts.some((part) => part.type === "restart_report");
	const summary = inputDraftSummary(currentDraft, undefined, props.allowImages);
	const useOrderedEditor = props.allowImages !== false || hasReport || currentDraft.parts.some(p => p.type === "image" || p.type === "file");
	const [sending, setPending] = useState(false);
	const sendingRef = useRef(false);
	const pending = sending || sharedDraft?.pending === true;
	const [error, setError] = useState<string>();
	const requestIdRef = useRef<string | null>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const restoreFocusRef = useRef(false);
	useEffect(() => {
		if (!pending && restoreFocusRef.current && document.activeElement === document.body) {
			formRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
		}
		if (!pending) restoreFocusRef.current = false;
	}, [pending]);
	const updateDraft = (value: InputDraft) => {
		requestIdRef.current = null;
		latestDraftRef.current = value;
		setDraft(value);
	};
	const send = async () => {
		const draftToSend = latestDraftRef.current;
		const sendSummary = inputDraftSummary(draftToSend, undefined, props.allowImages);
		if (!sendSummary.ready || sendingRef.current || pending || props.disabled) return;
		sendingRef.current = true;
		restoreFocusRef.current = Boolean(formRef.current?.contains(document.activeElement));
		setPending(true);
		setError(undefined);
		const requestId = requestIdRef.current ?? randomUuid();
		requestIdRef.current = requestId;
		const sendHasReport = draftToSend.parts.some((part) => part.type === "restart_report");
		const sendUseOrderedEditor = props.allowImages !== false || sendHasReport;
		const optimisticText =
			sendSummary.optimisticText;
		const showOptimistic = props.immediatePresentation !== false;
		if (showOptimistic) props.onSubmitted?.(optimisticText, requestId);
		try {
			const payload = sendUseOrderedEditor
				? agentMessagePayload(draftToSend)
				: { message: sendSummary.text };
			const response = await fetch(`/sessions/${encodeURIComponent(props.sessionId)}/conversations/${encodeURIComponent(props.conversationId)}/agent-messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: requestId, payload }),
			});
			const result = await response.json() as { status?: string; message?: string; command_id?: string; item_id?: string };
			if (!response.ok) {
				throw new Error(result.message ?? "Agent message was not accepted.");
			}
			props.onRouted?.(requestId, {
				status: result.status ?? "accepted",
				text: optimisticText,
				wasOptimistic: showOptimistic,
				command_id: result.command_id,
				item_id: result.item_id,
			});
			const cleared = createInputDraft();
			latestDraftRef.current = cleared;
			setDraft(cleared);
			requestIdRef.current = null;
			props.onAccepted();
		} catch (caught) {
			props.onRouted?.(requestId, { status: "failed", wasOptimistic: showOptimistic });
			setError(caught instanceof Error ? caught.message : "Agent message failed.");
		} finally {
			sendingRef.current = false;
			setPending(false);
		}
	};
	const alertMessage = useOrderedEditor ? (error === summary.error ? undefined : error) : summary.error ?? error;
	return (
		<form
			ref={formRef}
			className="composer agent-message-composer"
			onSubmit={(event) => {
				event.preventDefault();
				void send();
			}}
		>
			{useOrderedEditor ? (
				<OrderedInputEditor draftScope={scope} allowAttachments={props.allowImages} sessionId={props.sessionId}
					value={currentDraft}
					onChange={updateDraft}
					externalUploads
					acceptPageDrop
					onSubmit={send}
					uploadImage={(image, signal, cancelToken) =>
						uploadConversationImage({ sessionId: props.sessionId, image, signal, cancelToken })
					}
					placeholder={props.placeholder}
					ariaLabel="Message this Agent"
					disabled={pending || props.disabled}
					autoFocus
				/>
			) : (
				<textarea
					// biome-ignore lint/a11y/noAutofocus: Opening the agent composer explicitly moves focus to its message field.
					autoFocus
					aria-label="Message this Agent"
					value={summary.text}
					rows={1}
					placeholder={props.placeholder}
					disabled={pending || props.disabled}
					onChange={(event) => updateDraft(createInputDraft(event.target.value))}
					onKeyDown={(event) => {
						if (
							event.key === "Enter" &&
							!event.shiftKey &&
							!event.nativeEvent.isComposing
						) {
							event.preventDefault();
							void send();
						}
					}}
				/>
			)}
			{props.allowReport ? (
				<ReportComposerOptions
					sessionId={props.sessionId}
					draft={currentDraft}
					onChange={updateDraft}
					disabled={pending || props.disabled}
				/>
			) : null}
			{useOrderedEditor ? (
				<div className="input-control-row">
					{props.interrupt}
					<button
						type="submit"
						className="primary-button"
						disabled={pending || props.disabled || !summary.ready}
					>
						<Send size={15} /> Send
					</button>
				</div>
			) : (
				<>
					{props.interrupt}
					<button
						type="submit"
						className="primary-button"
						disabled={pending || props.disabled || !summary.ready}
					>
						<Send size={15} /> Send
					</button>
				</>
			)}
			{props.blockedReason ? (
				<p className="muted">{queueActionUnavailableText(props.blockedReason)}</p>
			) : null}
			{alertMessage ? (
				<p className="command-error" role="alert">
					{alertMessage}
				</p>
			) : null}
		</form>
	);
}
