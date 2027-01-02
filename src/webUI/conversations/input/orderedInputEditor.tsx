import {
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { droppedSources, selectedFolders, type Selection } from "../../files/folderSelection";
import { folderUploadSource, type UploadSource } from "../../files/folderUploadSource";
import { DraftFileCard, EditorNotices } from "./attachmentControls";
import { discardInterruptedUploads } from "./uploadRecovery";
import { releaseDraftFile } from "./conversationInputFileClient";
import { createPortal } from "react-dom";
import { FolderPlus, ImagePlus, Paperclip, RotateCw, X } from "lucide-react";
import { CONVERSATION_INPUT_LIMITS as limits } from "../../../core";
import type { InputImageUploadDTO } from "./conversationInputImageClient";
import {
	beginDraftImageUpload, beginDraftFileUpload, cancelDraftImage,
	captureDictationAnchor,
	inputDraftSummary,
	insertDraftImages,
	insertDraftTextAtCursor,
	removeDraftImageWithCursor,
	removeDraftReport,
	watchDraftUpload,
	updateDraftText,
	type DraftFocusTarget,
	type InputDraft,
	type InputDraftCursor,
	type DraftImagePart,
} from "./orderedInputDraft";
import { useVoiceDictation } from "./useVoiceDictation";
import { VoiceDictationButton } from "./voiceDictationButton";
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
	sessionId?: string;
	draftScope?: string;
	value: InputDraft;
	onChange: (draft: InputDraft) => void;
	onSubmit: () => void | Promise<void>;
	uploadImage: (file: File, signal: AbortSignal, cancelToken: string) => Promise<InputImageUploadDTO>;
	placeholder: string;
	ariaLabel?: string;
	disabled?: boolean;
	autoFocus?: boolean;
	externalUploads?: boolean;
	/** Pending edits can share credentials with a queued send until saved. */
	sharedDraft?: InputDraft;
	allowAttachments?: boolean;
	acceptPageDrop?: boolean;
};

type PageImageDropHandler = (files: File[], data: DataTransfer) => void;

type PageImageDropSnapshot = {
	dragging: boolean;
	activeHandler?: PageImageDropHandler;
};

const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

function inferredImageMime(filename: string): "image/png" | "image/jpeg" | "image/webp" | undefined {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	return undefined;
}

export function hasDraggedFiles(
	dataTransfer: Pick<DataTransfer, "types" | "items"> | null | undefined,
): boolean {
	if (!dataTransfer) return false;
	if (Array.from(dataTransfer.types ?? []).includes("Files")) return true;
	return Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file");
}

export function droppedFiles(
	dataTransfer: Pick<DataTransfer, "files" | "items"> | null | undefined,
): File[] {
	if (!dataTransfer) return [];
	const files = Array.from(dataTransfer.files ?? []);
	if (files.length) return files;
	return Array.from(dataTransfer.items ?? [])
		.filter((item) => item.kind === "file")
		.flatMap((item) => {
			const file = item.getAsFile();
			return file ? [file] : [];
		});
}

export function normalizeDroppedImageFiles(files: readonly File[]): {
	images: File[];
	rejectedCount: number;
} {
	const images: File[] = [];
	let rejectedCount = 0;
	for (const file of files) {
		const mime = file.type.toLowerCase();
		if (SUPPORTED_IMAGE_MIMES.has(mime)) {
			images.push(file);
			continue;
		}
		if (!mime) {
			const inferred = inferredImageMime(file.name);
			if (inferred) {
				images.push(
					typeof File === "function"
						? new File([file], file.name, {
								type: inferred,
								lastModified: file.lastModified,
							})
						: file,
				);
				continue;
			}
		}
		rejectedCount += 1;
	}
	return { images, rejectedCount };
}

export function isPageDropTargetVisible(element: HTMLElement | null): boolean {
	if (!element?.isConnected) return false;
	if (element.closest("[hidden]")) return false;
	if (typeof element.checkVisibility === "function" && !element.checkVisibility()) {
		return false;
	}
	return true;
}

type PageImageDropRegistration = {
	handler: PageImageDropHandler;
	isVisible: () => boolean;
};

function createPageImageDropController() {
	const entries: PageImageDropRegistration[] = [];
	const listeners = new Set<() => void>();
	let dragging = false;
	let dragDepth = 0;
	let attached = false;

	const activeHandler = (): PageImageDropHandler | undefined => {
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.isVisible()) return entry.handler;
		}
		return undefined;
	};

	const emit = () => {
		for (const listener of listeners) listener();
	};

	const setDragging = (next: boolean) => {
		if (dragging === next) return;
		dragging = next;
		emit();
	};

	const clearDrag = () => {
		dragDepth = 0;
		setDragging(false);
	};

	const onDragEnter = (event: globalThis.DragEvent) => {
		if (!activeHandler() || !hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		dragDepth += 1;
		setDragging(true);
	};

	const onDragOver = (event: globalThis.DragEvent) => {
		if (!activeHandler() || !hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		setDragging(true);
	};

	const onDragLeave = (event: globalThis.DragEvent) => {
		if (!dragDepth && !dragging) return;
		if (event.relatedTarget === null) {
			clearDrag();
			return;
		}
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) setDragging(false);
	};

	const onDrop = (event: globalThis.DragEvent) => {
		const active = activeHandler();
		clearDrag();
		if (!active || !hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		if (event.dataTransfer) active(droppedFiles(event.dataTransfer), event.dataTransfer);
	};

	const syncListeners = () => {
		if (typeof window === "undefined") return;
		if (entries.length > 0 && !attached) {
			attached = true;
			window.addEventListener("dragenter", onDragEnter);
			window.addEventListener("dragover", onDragOver);
			window.addEventListener("dragleave", onDragLeave);
			window.addEventListener("drop", onDrop);
			window.addEventListener("dragend", clearDrag);
			window.addEventListener("blur", clearDrag);
		} else if (entries.length === 0 && attached) {
			attached = false;
			window.removeEventListener("dragenter", onDragEnter);
			window.removeEventListener("dragover", onDragOver);
			window.removeEventListener("dragleave", onDragLeave);
			window.removeEventListener("drop", onDrop);
			window.removeEventListener("dragend", clearDrag);
			window.removeEventListener("blur", clearDrag);
			clearDrag();
		}
	};

	return {
		register(
			handler: PageImageDropHandler,
			options?: { isVisible?: () => boolean },
		) {
			const entry: PageImageDropRegistration = {
				handler,
				isVisible: options?.isVisible ?? (() => true),
			};
			entries.push(entry);
			syncListeners();
			emit();
			return () => {
				const index = entries.lastIndexOf(entry);
				if (index >= 0) entries.splice(index, 1);
				syncListeners();
				emit();
			};
		},
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		snapshot(): PageImageDropSnapshot {
			return { dragging, activeHandler: activeHandler() };
		},
		clearDrag,
	};
}

export const pageImageDropController = createPageImageDropController();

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

function imagePartLabel(part: DraftImagePart): string {
	return part.source === "retained"
		? part.image.filename ?? "Queued image"
		: part.source === "staged"
			? part.filename || "Pasted image"
			: part.file.name || "Pasted image";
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
	const localDragDepthRef = useRef(0);
	const [isLocalDragging, setIsLocalDragging] = useState(false);
	const [isPageDragging, setIsPageDragging] = useState(false);
	const [focusTarget, setFocusTarget] = useState<DraftFocusTarget>();
	const [selectionError, setSelectionError] = useState<string>();
	const allowAttachments = props.allowAttachments !== false;
	const summary = inputDraftSummary(props.value, undefined, allowAttachments);
	const hasImages = summary.imageCount > 0 || props.value.parts.some(p => p.type === "file");
	const emit = useCallback((draft: InputDraft) => {
		latest.current = draft;
		change.current(draft);
	}, []);
	const dictation = useVoiceDictation({
		draftId: props.value.id,
		disabled: props.disabled,
		captureAnchor: () =>
			captureDictationAnchor(latest.current, cursor.current),
		onTranscript: (text, anchor) => {
			const inserted = insertDraftTextAtCursor(
				latest.current,
				cursor.current,
				text,
				anchor,
			);
			if (!inserted) return;
			emit(inserted.draft);
			setFocusTarget(inserted.focus);
		},
	});

	useEffect(() => {
		if (props.externalUploads) return;
		let active = true;
		const draftId = props.value.id;
		for (const part of props.value.parts) {
			const upload = watchDraftUpload(part);
			if (!upload) continue;
			void upload.settle.then((apply) => {
				if (!active || latest.current.id !== draftId) return;
				emit(apply(latest.current));
			});
		}
		return () => {
			active = false;
		};
	}, [props.value, props.externalUploads, emit]);
	useEffect(() => {
		const expiries = props.value.parts
			.flatMap((p) =>
				(p.type === "image" || p.type === "file") &&
				(p.source === "staged" ||
					(p.source === "upload" && p.status === "ready"))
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
		if (!focusTarget || props.disabled) return;
		const field = fields.current.get(focusTarget.partId);
		if (field) {
			const clamped = Math.max(0, Math.min(focusTarget.offset, field.value.length));
			field.focus();
			field.setSelectionRange(clamped, clamped);
			cursor.current = { partId: focusTarget.partId, start: clamped, end: clamped };
			setFocusTarget(undefined);
		}
	}, [focusTarget, props.disabled]);

	function focusSlot(partId: string, offset: number) {
		const field = fields.current.get(partId);
		if (field) {
			const clamped = Math.max(0, Math.min(offset, field.value.length));
			field.focus();
			field.setSelectionRange(clamped, clamped);
			cursor.current = { partId, start: clamped, end: clamped };
		} else {
			setFocusTarget({ partId, offset });
		}
	}

	function removeImage(imageId: string) {
		const part = latest.current.parts.find(p => p.id === imageId);
		if (part?.type === "image") cancelDraftImage(part, props.sessionId, props.sharedDraft);
		if (part?.type === "file" && part.source === "upload" && part.status === "uploading") part.controller.abort();
		if (part?.type === "file" && part.source !== "retained" && part.status === "ready"
			&& part.uploaded.session_id === props.sessionId && !props.sharedDraft?.parts.some(p =>
				p.type === "file" && p.source !== "retained" && p.status === "ready" && p.uploaded.upload_token === part.uploaded.upload_token))
			void releaseDraftFile(part.uploaded);
		const { draft, focus } = removeDraftImageWithCursor(latest.current, imageId);
		emit(draft);
		if (focus) setFocusTarget(focus);
	}

	function addImages(files: UploadSource[]): string | undefined {
		if (!allowAttachments || props.disabled || !files.length) return undefined;
		const current = latest.current;
		const images = current.parts.filter(
			(p): p is DraftImagePart => p.type === "image",
		);
		files = files.map(file => "kind" in file ? file : normalizeDroppedImageFiles([file]).images[0] ?? file);
		const native = files.filter(file => SUPPORTED_IMAGE_MIMES.has(file.type));
		if (native.length !== files.length && !props.sessionId) return "Select a session before attaching files.";
		if (images.length + native.length > limits.maxInputImages) {
			return "Use at most five images per input.";
		}
		const bytes =
			images.reduce(
				(n, p) =>
					n +
					(p.source === "retained"
						? p.image.size_bytes
						: p.source === "staged"
							? p.uploaded.size_bytes
							: p.file.size),
				0,
			) + native.reduce((n, f) => n + f.size, 0);
		if (bytes > limits.maxInputImageBytes) {
			return "Images together must be no larger than 50 MiB.";
		}
		const incoming = files.map((file) =>
			!("kind" in file) && SUPPORTED_IMAGE_MIMES.has(file.type) ? beginDraftImageUpload(file, props.uploadImage) : beginDraftFileUpload(file, props.sessionId!, props.draftScope),
		);
		const next = insertDraftImages(current, incoming, cursor.current);
		emit(next);
		const last = next.parts.findIndex((p) => p.id === incoming.at(-1)?.id);
		const nextSlot = next.parts[last + 1];
		if (nextSlot) setFocusTarget({ partId: nextSlot.id, offset: 0 });
		return undefined;
	}
	const scanning = useRef(new Set<AbortController>());
	// biome-ignore lint/correctness/useExhaustiveDependencies: Changing the destination invalidates any in-flight directory scan.
	useEffect(() => {
		const pending = scanning.current;
		return () => { for (const controller of pending) controller.abort(); };
	}, [props.draftScope, props.sessionId, allowAttachments, props.disabled]);
	function attachSelection(selection: Selection) {
		try {
			const error = addImages(selection.sources.map(source => source.kind === "file" ? source.file : folderUploadSource(source)));
			setSelectionError(error ?? (selection.skippedCount ? "Skipped " + selection.skippedCount + " protected or invalid entries." : undefined));
		} catch (error) { setSelectionError(String(error)); }
	}
	function handleDroppedFiles(data: DataTransfer) {
		if (!allowAttachments || props.disabled) return;
		const controller = new AbortController();
		scanning.current.add(controller);
		const id = latest.current.id;
		void droppedSources(data, controller.signal).then(selection => {
			if (!controller.signal.aborted && latest.current.id === id) attachSelection(selection);
		}, error => { if (!controller.signal.aborted) setSelectionError(String(error)); })
			.finally(() => scanning.current.delete(controller));
	}
	const fieldsetRef = useRef<HTMLFieldSetElement | null>(null);
	const handleDroppedFilesRef = useRef(handleDroppedFiles);
	handleDroppedFilesRef.current = handleDroppedFiles;
	useEffect(() => {
		if (!allowAttachments || !props.acceptPageDrop || props.disabled) {
			setIsPageDragging(false);
			return;
		}
		const handler: PageImageDropHandler = (_, data) => handleDroppedFilesRef.current(data);
		const sync = () => {
			const snap = pageImageDropController.snapshot();
			setIsPageDragging(snap.dragging && snap.activeHandler === handler);
		};
		const unsubscribe = pageImageDropController.subscribe(sync);
		const unregister = pageImageDropController.register(handler, {
			isVisible: () => isPageDropTargetVisible(fieldsetRef.current),
		});
		sync();
		return () => {
			unregister();
			unsubscribe();
			setIsPageDragging(false);
		};
	}, [allowAttachments, props.acceptPageDrop, props.disabled]);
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
			ref={fieldsetRef}
			className="ordered-input-editor"
			aria-label="Ordered message input"
			disabled={props.disabled}
			data-dragging-files={!isPageDragging && isLocalDragging ? "true" : undefined}
			onDragEnter={(event) => {
				if (props.disabled || !hasDraggedFiles(event.dataTransfer)) return;
				event.preventDefault();
				if (!allowAttachments) return;
				localDragDepthRef.current += 1;
				setIsLocalDragging(true);
			}}
			onDragOver={(event) => {
				if (props.disabled || !hasDraggedFiles(event.dataTransfer)) return;
				event.preventDefault();
				if (!allowAttachments) { event.dataTransfer.dropEffect = "none"; return; }
				event.dataTransfer.dropEffect = "copy";
				setIsLocalDragging(true);
			}}
			onDragLeave={(event) => {
				if (!localDragDepthRef.current) return;
				const related = event.relatedTarget as Node | null;
				if (related && event.currentTarget.contains(related)) {
					localDragDepthRef.current = Math.max(0, localDragDepthRef.current - 1);
					if (localDragDepthRef.current === 0) setIsLocalDragging(false);
					return;
				}
				localDragDepthRef.current = 0;
				setIsLocalDragging(false);
			}}
			onDrop={(event) => {
				localDragDepthRef.current = 0;
				setIsLocalDragging(false);
				pageImageDropController.clearDrag();
				if (props.disabled || !hasDraggedFiles(event.dataTransfer)) return;
				event.preventDefault();
				event.stopPropagation();
				if (allowAttachments) handleDroppedFiles(event.dataTransfer);
			}}
		>
			<div
				className={`ordered-input-draft${hasImages ? " ordered-input-draft--has-images" : ""}`}
			>
				{props.value.parts.map((part, index) => {
					if (part.type === "text") {
						const isTrailing = index === props.value.parts.length - 1;
						const isMultiline = part.text.includes("\n");
						const isEmptySlot = hasImages && !isTrailing && part.text.length === 0;
						const textClassName = [
							"ordered-input-text",
							hasImages ? "ordered-input-text--inline" : "",
							isTrailing ? "ordered-input-text--trailing" : "",
							isEmptySlot ? "ordered-input-text--slot-empty" : "",
							isMultiline ? "ordered-input-text--multiline" : "",
						]
							.filter(Boolean)
							.join(" ");
						return (
							<textarea
								key={part.id}
								ref={(field) => {
									if (field) fields.current.set(part.id, field);
									else fields.current.delete(part.id);
								}}
								className={textClassName}
								value={part.text}
								rows={part.text ? Math.min(8, part.text.split("\n").length) : 1}
								aria-label={
									index === 0 ? (props.ariaLabel ?? props.placeholder) : `Text part ${index + 1}`
								}
								placeholder={
									!hasImages && index === 0
										? props.placeholder
										: hasImages && isTrailing && !summary.text
											? props.placeholder
											: ""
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
									if (props.disabled) return;
									const isComposing =
										composing.current ||
										event.nativeEvent.isComposing ||
										event.nativeEvent.keyCode === 229;
									if (isComposing) return;

									const field = event.currentTarget;
									const atStart =
										field.selectionStart === 0 && field.selectionEnd === 0;
									const atEnd =
										field.selectionStart === field.value.length &&
										field.selectionEnd === field.value.length;
									const currentParts = latest.current.parts;
									const currentIndex = currentParts.findIndex(
										(item) => item.id === part.id,
									);

									if (event.key === "Backspace" && atStart && currentIndex > 0) {
										const previous = currentParts[currentIndex - 1];
										if ((previous?.type === "image" || previous?.type === "file")) {
											event.preventDefault();
											removeImage(previous.id);
											return;
										}
									}
									if (
										event.key === "Delete" &&
										atEnd &&
										currentIndex >= 0 &&
										currentIndex < currentParts.length - 1
									) {
										const nextPart = currentParts[currentIndex + 1];
										if ((nextPart?.type === "image" || nextPart?.type === "file")) {
											event.preventDefault();
											removeImage(nextPart.id);
											return;
										}
									}
									if (
										event.key === "ArrowLeft" &&
										!event.shiftKey &&
										!event.metaKey &&
										!event.ctrlKey &&
										!event.altKey &&
										atStart &&
										currentIndex >= 2
									) {
										const previous = currentParts[currentIndex - 1];
										const beforePrev = currentParts[currentIndex - 2];
										if ((previous?.type === "image" || previous?.type === "file") && beforePrev?.type === "text") {
											event.preventDefault();
											focusSlot(beforePrev.id, beforePrev.text.length);
											return;
										}
									}
									if (
										event.key === "ArrowRight" &&
										!event.shiftKey &&
										!event.metaKey &&
										!event.ctrlKey &&
										!event.altKey &&
										atEnd &&
										currentIndex >= 0 &&
										currentIndex + 2 < currentParts.length
									) {
										const nextPart = currentParts[currentIndex + 1];
										const afterNext = currentParts[currentIndex + 2];
										if ((nextPart?.type === "image" || nextPart?.type === "file") && afterNext?.type === "text") {
											event.preventDefault();
											focusSlot(afterNext.id, 0);
											return;
										}
									}

									if (
										!shouldSubmitComposerOnKeyDown({
											key: event.key,
											shiftKey: event.shiftKey,
											isComposing,
											keyCode: event.nativeEvent.keyCode,
										})
									)
										return;
									event.preventDefault();
									if (inputDraftSummary(latest.current).ready)
										void props.onSubmit();
								}}
								onPaste={(event) => {
									if (!allowAttachments) return;
									const files = droppedFiles(event.clipboardData);
									if (files.length) {
										event.preventDefault();
										remember(event.currentTarget, part.id);
										setSelectionError(addImages(files));
									}
								}}
							/>
						);
					}
					if (part.type === "restart_report") {
						return (
							<div key={part.id} className="ordered-input-report">
								<ReportAttachmentCard
									title={part.title}
									openCount={part.openCount}
									text={part.preview}
									draft
								/>
								<button
									type="button"
									className="text-button"
									disabled={props.disabled}
									onClick={() => emit(removeDraftReport(latest.current))}
								>
									Remove report
								</button>
							</div>
						);
					}
					if (part.type === "file") return (
						<DraftFileCard key={part.id} part={part} remove={() => removeImage(part.id)} />
					);
					const label = imagePartLabel(part);
					const isUploading =
						part.source === "upload" && part.status === "uploading";
					const isError = part.source === "upload" && part.status === "error";
					const isExpired =
						part.source === "upload" &&
						part.status === "ready" &&
						Date.parse(part.uploaded.expires_at) <= Date.now();
					const canRetry = allowAttachments && (isError || isExpired);
					const chipTitle = isError ? `${label}: ${part.error}` : label;
					return (
						<span
							className={`ordered-input-image${isError || isExpired ? " ordered-input-image--error" : ""}${isUploading ? " ordered-input-image--uploading" : ""}`}
							key={part.id}
							title={chipTitle}
						>
							<button
								type="button"
								className="ordered-input-image-preview"
								disabled={props.disabled}
								aria-label={`${label}, press Delete to remove`}
								onKeyDown={(event) => {
									if (props.disabled) return;
									if (event.key === "Backspace" || event.key === "Delete") {
										event.preventDefault();
										removeImage(part.id);
										return;
									}
									if (event.key === "ArrowLeft") {
										const prev = latest.current.parts[index - 1];
										if (prev?.type === "text") {
											event.preventDefault();
											focusSlot(prev.id, prev.text.length);
										}
									} else if (event.key === "ArrowRight") {
										const next = latest.current.parts[index + 1];
										if (next?.type === "text") {
											event.preventDefault();
											focusSlot(next.id, 0);
										}
									}
								}}
							>
								<DraftImagePreview part={part} />
							</button>
							{isUploading ? (
								<progress
									className="ordered-input-upload-progress"
									aria-label="Uploading image"
								/>
							) : null}
							{canRetry ? (
								<button
									type="button"
									className="ordered-input-image-retry"
									disabled={props.disabled}
									onClick={() => retry(part)}
									aria-label="Retry upload"
									title="Retry upload"
								>
									<RotateCw size={11} aria-hidden="true" />
								</button>
							) : null}
							<button
								type="button"
								className="ordered-input-image-remove"
								disabled={props.disabled}
								onClick={() => removeImage(part.id)}
								aria-label="Remove image"
								title="Remove image"
							>
								<X size={11} aria-hidden="true" />
							</button>
						</span>
					);
				})}
			</div>
			<div className="ordered-input-attachments">
				{allowAttachments ? (
					<>
						<label className="ordered-input-file-label" title="Attach images or files">
							<Paperclip size={15} aria-hidden="true" />
							<span className="visually-hidden">Attach images or files</span>
							<input
								type="file"
								multiple
								aria-label="Attach images or files" data-testid="session-file-input"
								disabled={props.disabled}
								onChange={(event) => {
									setSelectionError(addImages(Array.from(event.currentTarget.files ?? [])));
									event.currentTarget.value = "";
								}}
							/>
						</label>
						{props.sessionId && <label className="ordered-input-file-label" title="Attach folder">
							<FolderPlus size={15} aria-hidden="true" />
							<input type="file" multiple {...{ webkitdirectory: "" }} aria-label="Attach folder"
								disabled={props.disabled} onChange={event => {
									try { attachSelection(selectedFolders(event.currentTarget.files ?? [])); }
									catch (error) { setSelectionError(String(error)); }
									event.currentTarget.value = "";
								}} />
						</label>}
					</>
				) : null}
				<VoiceDictationButton dictation={dictation} disabled={props.disabled} />
				{allowAttachments && summary.imageCount ? (
					<span className="muted ordered-input-count">
						{summary.imageCount} / 5 images
					</span>
				) : null}
			</div>
			{allowAttachments && <EditorNotices draft={props.value} showSweep={!!props.acceptPageDrop}/>}
			{selectionError || summary.error || dictation.notice ? (
				<div className="ordered-input-error" role="alert">
					{selectionError ?? summary.error ?? dictation.notice}
					{props.sessionId && summary.error?.startsWith("Upload capacity") &&
						<button type="button" onClick={() => void discardInterruptedUploads(props.sessionId!, props.draftScope).then(
							() => setSelectionError("Interrupted uploads discarded. Remove the failed file and select it again."),
							() => setSelectionError("Cleanup failed. Try again."))}>Discard interrupted uploads</button>}
				</div>
			) : null}
			{isPageDragging && typeof document !== "undefined"
				? createPortal(
						<div className="page-image-drop-overlay" aria-hidden="true">
							<div className="page-image-drop-card">
								<ImagePlus size={22} />
								<span>Drop files anywhere to attach</span>
								<small>Images and other files will be attached to this message</small>
							</div>
						</div>,
						document.body,
					)
				: null}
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
	const src =
		part.source === "retained"
			? part.image.content_url
			: part.source === "staged"
				? part.thumbnailUrl
				: url;
	return src ? (
		<img
			className="ordered-input-thumbnail"
			src={src}
			alt="Selected input attachment"
		/>
	) : (
		<span className="ordered-input-thumbnail ordered-input-thumbnail--placeholder muted">
			IMG
		</span>
	);
}
