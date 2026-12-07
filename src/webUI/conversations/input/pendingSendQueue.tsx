import { ReportAttachmentCard } from "../../sessions/restartReportAttachment";
import { Pencil, Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ConversationQueueRow } from "./conversationQueueRow";
import { inputStateKey } from "./conversationInputProvider";
import { useInputCell } from "./useConversationInputStore";
import { observeInputUploads } from "./useInputDraft";
import { uploadConversationImage } from "./conversationInputImageClient";
import { MessageContent } from "../../components/messageMarkdown";
import { OrderedInputEditor } from "./orderedInputEditor";
import {
	inputDraftSummary,
	type InputDraft,
	type DraftImagePart,
} from "./orderedInputDraft";
import type { PendingSend, PendingSendController } from "./pendingSendController";

type Editor = { id: string; draft: InputDraft };
export function PendingSendQueue(props: {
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
			!inputDraftSummary(current.value.draft).ready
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
										draft: job.replacement ?? job.draft,
									})
								}
							>
								<Pencil size={14} /> Edit
							</button>
							<button
								type="button"
								className="text-button"
								disabled={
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
					<OrderedInputEditor
						value={editor.value.draft}
						onChange={(draft) =>
							editor.set((current) =>
								current ? { ...current, draft } : current,
							)
						}
						externalUploads
						onSubmit={save}
						uploadImage={(image) =>
							uploadConversationImage({ sessionId: props.sessionId, image })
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
								!inputDraftSummary(editor.value.draft).ready ||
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
				) : part.type === "restart_report" ? <ReportAttachmentCard key={part.id} title={part.title} openCount={part.openCount} text={part.preview} draft analysisOnly={part.analysis_only} /> : (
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
