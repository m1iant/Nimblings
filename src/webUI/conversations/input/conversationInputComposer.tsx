import type { ConversationPageDTO } from "../../../server";
import { ReportComposerOptions } from "../../sessions/restartReportAttachment";
import { Send } from "lucide-react";
import { type ReactNode, useState } from "react";
import { inputStateKey } from "./conversationInputProvider";
import {
	isUploadTokenConsumed,
	observeComposerDraftPersistence,
	readStoredComposerDraft,
	textDraftStorageKey,
} from "./draftStorage";
import { agentMessageDraftScope } from "./agentMessageComposer";
import { queueActionUnavailableText } from "./queueActionPresentation";
import { usePendingSends } from "./useConversationInputStore";
import { useInputDraft } from "./useInputDraft";
import type { CommandRequestedBy } from "../../data/commandClient";
import { prepareOrderedSend, type OrderedSendInput } from "./conversationMessageCommand";
import { uploadConversationImage } from "./conversationInputImageClient";
import { conversationCommandContext } from "./conversationQueuePanel";
import {
	createInputDraft,
	draftToConversationInput,
	inputDraftSummary,
} from "./orderedInputDraft";
import { OrderedInputEditor } from "./orderedInputEditor";

export function composerDraftScope(
	sessionId: string,
	target: OrderedSendInput["target"],
): string {
	if (target.kind === "agent") {
		return agentMessageDraftScope(sessionId, target.conversationId);
	}
	return inputStateKey(
		sessionId,
		"composer",
		target.kind,
		target.conversationId,
		target.kind === "ainode" ? target.nodeRunId : "",
	);
}

export function ConversationInputComposer(props: {
	sessionId: string;
	target: OrderedSendInput["target"];
	requestedBy: CommandRequestedBy;
	placeholder?: string;
	ariaLabel?: string;
	autoFocus?: boolean;
	disabled?: boolean;
	blockedReason?: string;
	actionControls?: ReactNode;
 captainConversation?: ConversationPageDTO;
 allowReport?: boolean;
	immediatePresentation?: boolean;
	onOptimisticSubmit?: (text: string, clientCommandId: string) => void;
	/** This mounted composer transferred its send to the delivery queue. */
	onSubmitted?: () => void;
}) {
	const scope = composerDraftScope(props.sessionId, props.target);
	const legacyTextKey =
		props.target.kind === "agent"
			? textDraftStorageKey(scope)
			: props.target.kind === "ainode"
				? `nimblings:nodeReplyText:${scope}`
				: undefined;
	const draftState = useInputDraft(scope, () =>
		readStoredComposerDraft(scope, {
			sessionId: props.sessionId,
			legacyTextKey,
		}),
	);
	observeComposerDraftPersistence(scope, draftState.cell, { legacyTextKey });
	const draft = draftState.value;
	const { controller } = usePendingSends();
	const [error, setError] = useState<string>();
	const summary = inputDraftSummary(draft);
	const submit = () => {
		if (!summary.ready || props.disabled) return;
		const submitted = draftState.cell.get();
		if (
			props.target.kind === "agent" &&
			props.target.guideDelegationTurnId &&
			submitted.value.parts.some((part) => part.type === "restart_report")
		) {
			setError("Remove the attached reopen report before guiding an active delegated task.");
			return;
		}
		if (
			submitted.value.parts.some(
				(part) =>
					part.type === "image" &&
					part.source !== "retained" &&
					part.status === "ready" &&
					isUploadTokenConsumed(part.uploaded.upload_token),
			)
		) {
			setError("An attached image was already sent in another tab. Re-attach the image before sending.");
			return;
		}
		try {
				const context = conversationCommandContext(
					props.sessionId,
					props.requestedBy,
				);
				const inputContent = draftToConversationInput(submitted.value);
				const prepared = prepareOrderedSend(context, {
					target: props.target,
					inputContent,
 captainPendingTurn: submitted.value.captainPendingTurn,
				});
				const hasEarlierPendingSend = controller.getSnapshot().some(job => job.sessionId === props.sessionId && job.queueScope === `conversation:${props.target.conversationId}`);
				controller.enqueue({ prepared, target: props.target, requestedBy: props.requestedBy, draft: submitted.value, immediatePresentation: Boolean(props.immediatePresentation && !hasEarlierPendingSend) });
				props.onSubmitted?.();
				if (props.immediatePresentation && !hasEarlierPendingSend)
					props.onOptimisticSubmit?.(summary.text || "Image attachment", prepared.clientCommandId);
				// Ownership moves to the queue before the composer is cleared. Later receipts do not touch it.
				draftState.cell.clearIfRevision(submitted.revision, createInputDraft());
				setError(undefined);
		} catch (caught) { setError(caught instanceof Error ? caught.message : "Review the input before sending."); }
	};
	return (
		<form
			className={`composer ordered-conversation-composer${props.target.kind === "captain" ? " captain-conversation-composer" : props.target.kind === "agent" ? " agent-message-composer" : ""}`}
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<OrderedInputEditor
				value={draft}
				onChange={draftState.set}
				externalUploads
				acceptPageDrop
				onSubmit={submit}
				uploadImage={(image) =>
					uploadConversationImage({ sessionId: props.sessionId, image })
				}
				placeholder={props.placeholder ?? "Write a message or paste an image"}
				ariaLabel={props.ariaLabel}
				disabled={props.disabled}
				autoFocus={props.autoFocus}
			/>
			{(props.target.kind === "captain" ? Boolean(props.captainConversation) : props.allowReport) ? <ReportComposerOptions sessionId={props.sessionId} draft={draft} onChange={draftState.set} disabled={props.disabled} isCaptain={props.target.kind === "captain"} captainConversation={props.captainConversation} /> : null}
			<div className="input-control-row">
				{props.actionControls}
				<button
					type="submit"
					className="primary-button"
					disabled={!summary.ready || props.disabled}
				>
					<Send size={15} />
					Send
				</button>
			</div>
			{props.disabled && props.blockedReason ? (
				<p className="muted" role="status">
					{queueActionUnavailableText(props.blockedReason)}
				</p>
			) : null}
			{summary.error || error ? (
				<p className="command-error" role="alert">
					{summary.error ?? error}
				</p>
			) : null}
		</form>
	);
}
