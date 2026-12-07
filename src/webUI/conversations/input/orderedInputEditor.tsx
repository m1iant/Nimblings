import {
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Paperclip } from "lucide-react";
import { CONVERSATION_INPUT_LIMITS as limits } from "../../../core";
import { type InputImageUploadDTO } from "./conversationInputImageClient";
import {
	beginDraftImageUpload,
	canMoveDraftImage,
	inputDraftSummary,
	insertDraftImages,
	moveDraftImage,
	removeDraftImage,
 removeDraftReport,
	settleDraftImageUpload,
	updateDraftText,
	type InputDraft,
	type InputDraftCursor,
	type DraftImagePart,
} from "./orderedInputDraft";
import "../../ordered-input.css";
import { ReportAttachmentCard } from "../../sessions/restartReportAttachment";

export type ComposerKeyDownIntent = {
	key: string;
	shiftKey: boolean;
	isComposing?: boolean;
	keyCode?: number;
};

export function shouldSubmitComposerOnKeyDown(
	input: ComposerKeyDownIntent,
): boolean {
	return (
		input.key === "Enter" &&
		!input.shiftKey &&
		!input.isComposing &&
		input.keyCode !== 229
	);
}


type OrderedInputEditorProps = {
	value: InputDraft;
	onChange: (draft: InputDraft) => void;
	onSubmit: () => void | Promise<void>;
	uploadImage: (file: File) => Promise<InputImageUploadDTO>;
	placeholder: string;
	disabled?: boolean;
	autoFocus?: boolean;
	externalUploads?: boolean;
};

/** Clipboard items and files expose the same native image; take one representation. */
export function clipboardImages(
	clipboard: Pick<DataTransfer, "items" | "files">,
): File[] {
	const items = Array.from(clipboard.items)
		.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
		.flatMap((item) => {
			const file = item.getAsFile();
			return file ? [file] : [];
		});
	return items.length
		? items
		: Array.from(clipboard.files).filter((file) =>
				file.type.startsWith("image/"),
			);
}

/** Input leaf: its parent owns the form, delivery actions and submission gate. */
export function OrderedInputEditor(props: OrderedInputEditorProps) {
	const latest = useRef(props.value),
		change = useRef(props.onChange);
	latest.current = props.value;
	change.current = props.onChange;
	const cursor = useRef<InputDraftCursor | undefined>(undefined);
	const composing = useRef(false);
	const previousDraftId = useRef<string>(undefined);
	const fields = useRef(new Map<string, HTMLTextAreaElement>());
	const [focusId, setFocusId] = useState<string>();
	const [selectionError, setSelectionError] = useState<string>();
	const summary = inputDraftSummary(props.value);
	const emit = useCallback((draft: InputDraft) => {
		latest.current = draft;
		change.current(draft);
	}, []);

	useEffect(() => {
		if (props.externalUploads) return;
		let active = true;
		const draftId = props.value.id;
		for (const part of props.value.parts) {
			if (
				part.type !== "image" ||
				part.source !== "upload" ||
				part.status !== "uploading"
			)
				continue;
			const request = part.request;
			void request.then((outcome) => {
				if (!active || latest.current.id !== draftId) return;
				emit(settleDraftImageUpload(latest.current, part.id, request, outcome));
			});
		}
		return () => {
			active = false;
		};
	}, [props.value, props.externalUploads, emit]);
	useEffect(() => {
		const expiries = props.value.parts
			.flatMap((p) =>
				p.type === "image" && p.source === "upload" && p.status === "ready"
					? [Date.parse(p.uploaded.expires_at)]
					: [],
			)
			.filter((at) => at > Date.now());
		if (!expiries.length) return;
		const draftId = props.value.id;
		const timer = setTimeout(
			() => {
				if (latest.current.id === draftId) emit({ ...latest.current });
			},
			Math.min(
				2_147_483_647,
				Math.max(1, Math.min(...expiries) - Date.now() + 1),
			),
		);
		return () => clearTimeout(timer);
	}, [props.value, emit]);
	useEffect(() => {
		if (previousDraftId.current === props.value.id) return;
		previousDraftId.current = props.value.id;
		cursor.current = undefined;
		setSelectionError(undefined);
		composing.current = false;
		if (props.autoFocus && !props.disabled)
			fields.current.values().next().value?.focus();
	}, [props.value.id, props.autoFocus, props.disabled]);
	useEffect(() => {
		if (!focusId || props.disabled) return;
		const field = fields.current.get(focusId);
		if (field) {
			field.focus();
			field.setSelectionRange(0, 0);
			cursor.current = { partId: focusId, start: 0, end: 0 };
			setFocusId(undefined);
		}
	}, [focusId, props.disabled]);

	function addImages(files: File[]) {
		if (props.disabled || !files.length) return;
		const current = latest.current;
		const images = current.parts.filter(
			(p): p is DraftImagePart => p.type === "image",
		);
		if (images.length + files.length > limits.maxInputImages) {
			setSelectionError("Use at most five images per input.");
			return;
		}
		const bytes =
			images.reduce(
				(n, p) =>
					n + (p.source === "retained" ? p.image.size_bytes : p.file.size),
				0,
			) + files.reduce((n, f) => n + f.size, 0);
		if (bytes > limits.maxInputImageBytes) {
			setSelectionError("Images together must be no larger than 50 MiB.");
			return;
		}
		setSelectionError(undefined);
		const incoming = files.map((file) =>
			beginDraftImageUpload(file, props.uploadImage),
		);
		const next = insertDraftImages(current, incoming, cursor.current);
		emit(next);
		const last = next.parts.findIndex((p) => p.id === incoming.at(-1)?.id);
		setFocusId(next.parts[last + 1]?.id);
	}
	function remember(field: HTMLTextAreaElement, partId: string) {
		cursor.current = {
			partId,
			start: field.selectionStart,
			end: field.selectionEnd,
		};
	}
	function retry(part: DraftImagePart) {
		if (part.source !== "upload" || props.disabled) return;
		const replacement = beginDraftImageUpload(
			part.file,
			props.uploadImage,
			part.id,
		);
		emit({
			...latest.current,
			parts: latest.current.parts.map((p) =>
				p.id === part.id ? replacement : p,
			),
		});
	}
	return (
		<fieldset
			className="ordered-input-editor"
			aria-label="Ordered message input"
			disabled={props.disabled}
			onDragOver={(event) => {
				if (event.dataTransfer.types.includes("Files")) event.preventDefault();
			}}
			onDrop={(event) => {
				if (event.dataTransfer.files.length) {
					event.preventDefault();
					addImages(Array.from(event.dataTransfer.files));
				}
			}}
		>
			<div className="ordered-input-draft">
				{props.value.parts.map((part, index) =>
					part.type === "text" ? (
						<textarea
							key={part.id}
							ref={(field) => {
								if (field) fields.current.set(part.id, field);
								else fields.current.delete(part.id);
							}}
							className="ordered-input-text"
							value={part.text}
							rows={part.text ? Math.min(8, part.text.split("\n").length) : 1}
							aria-label={
								index === 0 ? props.placeholder : `Text part ${index + 1}`
							}
							placeholder={
								index === 0 ? props.placeholder : "Continue writing…"
							}
							disabled={props.disabled}
							onChange={(event) => {
								remember(event.currentTarget, part.id);
								emit(
									updateDraftText(
										latest.current,
										part.id,
										event.currentTarget.value,
									),
								);
							}}
							onFocus={(event) => remember(event.currentTarget, part.id)}
							onSelect={(event) => remember(event.currentTarget, part.id)}
							onCompositionStart={() => {
								composing.current = true;
							}}
							onCompositionEnd={() => {
								composing.current = false;
							}}
							onKeyDown={(event) => {
								if (
									props.disabled ||
									!shouldSubmitComposerOnKeyDown({
										key: event.key,
										shiftKey: event.shiftKey,
										isComposing:
											composing.current || event.nativeEvent.isComposing,
										keyCode: event.nativeEvent.keyCode,
									})
								)
									return;
								event.preventDefault();
								if (inputDraftSummary(latest.current).ready)
									void props.onSubmit();
							}}
							onPaste={(event) => {
								const files = clipboardImages(event.clipboardData);
								if (files.length) {
									event.preventDefault();
									remember(event.currentTarget, part.id);
									addImages(files);
								}
							}}
						/>
					) : part.type === "restart_report" ? <div key={part.id} className="ordered-input-report">
 <ReportAttachmentCard title={part.title} openCount={part.openCount} text={part.preview} draft />
 <button type="button" className="text-button" disabled={props.disabled} onClick={() => emit(removeDraftReport(latest.current))}>Remove report</button>
 </div> : (
						<div className="ordered-input-image" key={part.id}>
							<DraftImagePreview part={part} />
							<div className="ordered-input-image-info">
								<span className="ordered-input-filename">
									{part.source === "retained"
										? "Queued image"
										: part.file.name || "Pasted image"}
								</span>
								{part.source === "upload" && part.status === "uploading" ? (
									<span role="status">
										<progress aria-label="Uploading image" /> Uploading…
									</span>
								) : null}
								{part.source === "upload" && part.status === "error" ? (
									<span role="alert">{part.error}</span>
								) : null}
								<div className="ordered-input-image-actions">
									<button
										type="button"
										disabled={
											props.disabled ||
											!canMoveDraftImage(props.value, part.id, -1)
										}
										onClick={() =>
											emit(moveDraftImage(latest.current, part.id, -1))
										}
										aria-label="Move image earlier"
									>
										←
									</button>
									<button
										type="button"
										disabled={
											props.disabled ||
											!canMoveDraftImage(props.value, part.id, 1)
										}
										onClick={() =>
											emit(moveDraftImage(latest.current, part.id, 1))
										}
										aria-label="Move image later"
									>
										→
									</button>
									{part.source === "upload" &&
									(part.status === "error" ||
										(part.status === "ready" &&
											Date.parse(part.uploaded.expires_at) <= Date.now())) ? (
										<button
											type="button"
											disabled={props.disabled}
											onClick={() => retry(part)}
										>
											Retry upload
										</button>
									) : null}
									<button
										type="button"
										disabled={props.disabled}
										onClick={() =>
											emit(removeDraftImage(latest.current, part.id))
										}
										aria-label="Remove image"
									>
										Remove
									</button>
								</div>
							</div>
						</div>
					),
				)}
			</div>
			<div className="ordered-input-attachments">
				<label className="ordered-input-file-label">
					<Paperclip size={15} aria-hidden="true" />
					<span className="visually-hidden">Attach images</span>
					<input
						type="file"
						multiple
						accept="image/png,image/jpeg,image/webp"
						disabled={props.disabled}
						onChange={(event) => {
							addImages(Array.from(event.currentTarget.files ?? []));
							event.currentTarget.value = "";
						}}
					/>
				</label>
				{summary.imageCount ? <span className="muted">{summary.imageCount} / 5 images</span> : null}
			</div>
			{selectionError || summary.error ? (
				<div className="ordered-input-error" role="alert">
					{selectionError ?? summary.error}
				</div>
			) : null}
		</fieldset>
	);
}
function DraftImagePreview({ part }: { part: DraftImagePart }) {
	const file = part.source === "upload" ? part.file : undefined;
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		if (
			!file ||
			!["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
			!URL.createObjectURL
		)
			return;
		const objectUrl = URL.createObjectURL(file);
		setUrl(objectUrl);
		return () => URL.revokeObjectURL(objectUrl);
	}, [file]);
	const src = part.source === "retained" ? part.image.content_url : url;
	return src ? (
		<img
			className="ordered-input-thumbnail"
			src={src}
			alt="Selected input attachment"
		/>
	) : (
		<span className="ordered-input-thumbnail muted">Image</span>
	);
}
