import type { ConversationPageDTO } from "../../../server";
import { ReportComposerOptions } from "../../sessions/restartReportAttachment";
import { Send } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { inputStateKey } from "./conversationInputProvider";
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

export function ConversationInputComposer(props: {
	sessionId: string;
	target: OrderedSendInput["target"];
	requestedBy: CommandRequestedBy;
	placeholder?: string;
	autoFocus?: boolean;
	disabled?: boolean;
	actionControls?: ReactNode;
 captainConversation?: ConversationPageDTO;
 allowReport?: boolean;
	immediatePresentation?: boolean;
	onOptimisticSubmit?: (text: string, clientCommandId: string) => void;
	/** This mounted composer transferred its send to the delivery queue. */
	onSubmitted?: () => void;
}) {
	const scope = inputStateKey(
		props.sessionId,
		"composer",
		props.target.kind,
		props.target.conversationId,
		props.target.kind === "ainode" ? props.target.nodeRunId : "",
	);
	// Only a node's text-only reply gets a reload backup. InputDraft itself
	// (Files, upload promises, image references) stays in browser memory.
	const textBackup = props.target.kind === "ainode" ? `nimblings:nodeReplyText:${scope}` : undefined;
	const draftState = useInputDraft(scope, () => {
		try { return createInputDraft(textBackup ? sessionStorage.getItem(textBackup) ?? "" : ""); }
		catch { return createInputDraft(); }
	});
	useEffect(() => {
		if (!textBackup) return;
		const save = () => {
			const parts = draftState.cell.get().value.parts;
			const text = parts.every(part => part.type === "text") ? parts.map(part => part.type === "text" ? part.text : "").join("\n") : "";
			try {
				if (text) sessionStorage.setItem(textBackup, text);
				else sessionStorage.removeItem(textBackup);
			} catch { /* The in-memory editor still owns the draft if storage is unavailable. */ }
		};
		save();
		return draftState.cell.subscribe(save);
	}, [draftState.cell, textBackup]);
	const draft = draftState.value;
	const { controller } = usePendingSends();
	const [error, setError] = useState<string>();
	const summary = inputDraftSummary(draft);
	const submit = () => {
		if (!summary.ready || props.disabled) return;
		const submitted = draftState.cell.get();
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
			className={`composer ordered-conversation-composer${props.target.kind === "captain" ? " captain-conversation-composer" : ""}`}
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<OrderedInputEditor
				value={draft}
				onChange={draftState.set}
				externalUploads
				onSubmit={submit}
				uploadImage={(image) =>
					uploadConversationImage({ sessionId: props.sessionId, image })
				}
				placeholder={props.placeholder ?? "Write a message or paste an image"}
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
			{summary.error || error ? (
				<p className="command-error" role="alert">
					{summary.error ?? error}
				</p>
			) : null}
		</form>
	);
}
