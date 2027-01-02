import { ReportAttachmentCard } from "../../sessions/restartReportAttachment";
import { Pencil, Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ConversationQueueRow } from "./conversationQueueRow";
import { inputStateKey } from "./conversationInputProvider";
import { useInputCell } from "./useConversationInputStore";
import { observeInputUploads } from "./useInputDraft";
import { uploadConversationImage } from "./conversationInputImageClient";
import { MessageContent } from "../../components/messageMarkdown";
import { DraftFileCard } from "./attachmentControls";
import { OrderedInputEditor } from "./orderedInputEditor";
import {
	beginDraftImageUpload, beginDraftFileUpload,
	createInputDraftFromParts,
	inputDraftSummary,
	type InputDraft,
	type InputDraftPart,
	type DraftImagePart,
} from "./orderedInputDraft";
import type { InputImageUploadDTO } from "./conversationInputImageClient";
import type { PendingSend, PendingSendController } from "./pendingSendController";

export function prepareEditablePendingDraft(
	job: Pick<PendingSend, "draft" | "attemptCount" | "unknown" | "alreadyDelivered"> & { replacement?: InputDraft },
	upload: (file: File, signal: AbortSignal, cancelToken: string) => Promise<InputImageUploadDTO>,
	draftScope?: string,
): InputDraft {
	const sourceDraft = job.replacement ?? job.draft;
	const tokenMayBeConsumed = Boolean(job.unknown || job.alreadyDelivered || job.attemptCount > 0);
	if (!tokenMayBeConsumed) return sourceDraft;
	let changed = false;
	const parts: InputDraftPart[] = sourceDraft.parts.map((part) => {
		if (part.type === "file" && part.source !== "retained" && part.status === "ready") {
			changed = true;
			if (part.source === "upload") return beginDraftFileUpload(part.file, part.uploaded.session_id, draftScope);
			return { type: "file", id: part.id, source: "upload", status: "error",
				file: new File([], part.uploaded.filename, { type: part.uploaded.mime }), error: "Re-select this file before sending." };
		}
		if (part.type !== "image") return part;
		if (part.source === "upload" && part.status === "ready") {
			changed = true;
			const restaged = beginDraftImageUpload(part.file, upload);
			return { ...restaged, detail: part.detail };
		}
		if (part.source === "staged") {
			changed = true;
			return {
				type: "image",
				id: part.id,
				source: "upload",
				file: new File([], part.filename, { type: part.uploaded.mime }),
				detail: part.detail,
				status: "error",
				error: "Re-select this image before sending the edited message.",
			};
		}
		return part;
	});
	return changed ? { ...createInputDraftFromParts(parts), captainPendingTurn: sourceDraft.captainPendingTurn } : sourceDraft;
}

type Editor = { id: string; draft: InputDraft };
export function PendingSendQueue(props: {
	allowAttachments?: boolean;
	sessionId: string;
	queueScope: string;
	jobs: readonly PendingSend[];
	controller: PendingSendController;
	offset: number;
	paused: boolean;
	canManage?: boolean;
}) {
	const editor = useInputCell<Editor | undefined>(
		inputStateKey(props.sessionId, "pending-send-editor", props.queueScope),
		() => undefined,
	);
	observeInputUploads(
		editor.cell,
		(value) => value?.draft,
		(value, draft) => (value ? { ...value, draft } : value),
	);
	const selected = props.jobs.find((job) => job.id === editor.value?.id);
	const save = () => {
		const current = editor.cell.get();
		if (
			props.canManage === false ||
			!current.value ||
			!props.jobs.some((job) => job.id === current.value?.id) ||
			!inputDraftSummary(current.value.draft, undefined, props.allowAttachments).ready
		)
			return;
		props.controller.requestCancel(current.value.id, current.value.draft);
		editor.cell.clearIfRevision(current.revision, undefined);
	};
	return (
		<>
			{props.jobs.map((job, index) => (
				<ConversationQueueRow
					key={job.id}
					position={props.offset + index + 1}
					actions={props.canManage === false ? null :
						<>
							<button
								type="button"
								className="text-button"
								disabled={job.cancelRequested}
								onClick={() =>
									editor.set({
										id: job.id,
										draft: props.allowAttachments === false ? job.replacement ?? job.draft : prepareEditablePendingDraft(job, (image, signal, cancelToken) =>
											uploadConversationImage({ sessionId: props.sessionId, image, signal, cancelToken }), props.queueScope,
										),
									})
								}
							>
								<Pencil size={14} /> Edit
							</button>
							<button
								type="button"
								className="text-button"
								disabled={
									(props.allowAttachments === false && (job.replacement ?? job.draft).parts.some(p => p.type === "file" || p.type === "image")) ||
									props.paused ||
									job.phase === "sending" ||
									(job.phase === "blocked" && !job.runNowRequested) ||
									job.cancelRequested
								}
								onClick={() => props.controller.runNow(job.id)}
							>
								<Play size={14} /> Run now
							</button>
							<button
								type="button"
								className="text-button danger"
								disabled={job.cancelRequested}
								onClick={() => props.controller.requestCancel(job.id)}
							>
								<X size={14} /> Cancel
							</button>
						</>
					}
				>
					<DraftInputPreview draft={job.replacement ?? job.draft} />
					{job.phase === "sending" ? (
						<span className="muted" role="status">
							Sending…
						</span>
					) : job.cancelRequested ? (
						<span className="muted" role="status">
							{job.replacement
								? "Confirming the edit…"
								: "Confirming cancellation…"}
						</span>
					) : null}
					{job.phase === "blocked" ? (
						<p className="command-error" role="alert">
							{job.error}
						</p>
					) : null}
				</ConversationQueueRow>
			))}
			{props.canManage !== false && editor.value && selected ? (
				<li className="queue-full-editor">
					<strong>Edit queued input</strong>
					<OrderedInputEditor draftScope={props.queueScope} allowAttachments={props.allowAttachments} sessionId={props.sessionId}
						sharedDraft={selected.replacement ?? selected.draft}
						value={editor.value.draft}
						onChange={(draft) =>
							editor.set((current) =>
								current ? { ...current, draft } : current,
							)
						}
						externalUploads
						onSubmit={save}
						uploadImage={(image, signal, cancelToken) =>
							uploadConversationImage({ sessionId: props.sessionId, image, signal, cancelToken })
						}
						placeholder="Edit text or paste an image"
						disabled={selected.cancelRequested}
					/>
					<div className="input-control-actions">
						<button
							type="button"
							className="primary-button"
							onClick={save}
							disabled={
								!inputDraftSummary(editor.value.draft, undefined, props.allowAttachments).ready ||
								selected.cancelRequested
							}
						>
							{selected.alreadyDelivered ? "Send as new message" : "Save edit"}
						</button>
						<button
							type="button"
							className="text-button"
							onClick={() => editor.set(undefined)}
						>
							Close editor
						</button>
					</div>
				</li>
			) : null}
		</>
	);
}

export function DraftInputPreview(props: { draft: InputDraft }) {
	return (
		<div className="ordered-input-content ordered-input-compact">
			{props.draft.parts.map((part) =>
				part.type === "text" ? (
					<MessageContent key={part.id} text={part.text} />
				) : part.type === "file" ? <DraftFileCard key={part.id} part={part} /> : part.type === "restart_report" ? <ReportAttachmentCard key={part.id} title={part.title} openCount={part.openCount} text={part.preview} draft analysisOnly={part.analysis_only} /> : (
					<DraftImagePreview key={part.id} part={part} />
				),
			)}
		</div>
	);
}
function DraftImagePreview({ part }: { part: DraftImagePart }) {
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		if (part.source === "retained") {
			setUrl(part.image.content_url);
			return;
		}
		if (part.source === "staged") {
			setUrl(part.thumbnailUrl);
			return;
		}
		const value = URL.createObjectURL(part.file);
		setUrl(value);
		return () => URL.revokeObjectURL(value);
	}, [part]);
	return url ? (
		<img src={url} alt="Input attachment" loading="lazy" decoding="async" />
	) : (
		<span className="muted">Image attachment</span>
	);
}
