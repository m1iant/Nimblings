import type { UploadSource } from "../../files/folderUploadSource";
import { uploadConversationFile, type InputFileUploadDTO } from "./conversationInputFileClient";
import type {
	QueueEditDTO,
	QueueEditImageDTO,
} from "../../../server";
import {
	CONVERSATION_INPUT_LIMITS as limits,
	parseTransportConversationInput,
	type InputImageDetail,
	type TransportConversationInput,
 type TransportRestartReportPart,
 type CaptainPendingTurnChoice,
} from "../../../core";
import {
	parseQueueEditContent,
	type QueueEditContent,
} from "../../../core";
import { randomUuid } from "../../data/randomUuid";
import { createClientCommandId } from "../../data/commandClient";
import { releaseDraftImage, type InputImageUploadDTO } from "./conversationInputImageClient";
import { conversationTransportFailure } from "./conversationInputTransport";

type UploadOutcome<T = InputImageUploadDTO> =
	| { ok: true; value: T }
	| { ok: false; error: string };
export type DraftTextPart = { type: "text"; id: string; text: string };
export type DraftImagePart = {
	type: "image";
	id: string;
	detail: InputImageDetail;
} & (
	| { source: "retained"; image: QueueEditImageDTO }
	| {
			source: "staged";
			filename: string;
			uploaded: InputImageUploadDTO;
			status: "ready";
			thumbnailUrl?: string;
	  }
	| ({ source: "upload"; file: File } & (
			| { status: "uploading"; request: Promise<UploadOutcome>; cancelToken: string; controller: AbortController }
			| { status: "ready"; uploaded: InputImageUploadDTO }
			| { status: "error"; error: string }
	  ))
);
export type DraftReportPart = TransportRestartReportPart & { id: string; title: string; openCount: number; preview: string };
export type DraftRetainedFilePart = {
	type: "file";
	id: string;
	source: "retained";
	file: NonNullable<QueueEditDTO["files"]>[number];
};
type FileOutcome = UploadOutcome<InputFileUploadDTO>;
export type DraftFilePart = DraftRetainedFilePart | ({ type: "file"; id: string } & (
	| { source: "staged"; status: "ready"; uploaded: InputFileUploadDTO }
	| ({ source: "upload"; file: UploadSource } & (
		| { status: "uploading"; request: Promise<FileOutcome>; controller: AbortController; progress: EventTarget; bytes: () => number }
		| { status: "ready"; uploaded: InputFileUploadDTO }
		| { status: "error"; error: string }
	))
));

export function beginDraftFileUpload(file: UploadSource, sessionId: string, draftScope?: string): DraftFilePart {
	const controller = new AbortController(), progress = new EventTarget();
	let bytes = 0;
	const report = (value:number) => { bytes = value; progress.dispatchEvent(new Event("progress")); };
	const request = uploadConversationFile({ sessionId, draftScope, file, signal: controller.signal,
		onQueued: () => report(-1), onStart: () => report(0), onProgress: report,
	}).then<FileOutcome, FileOutcome>(value => ({ ok: true, value }),
		error => ({ ok: false, error: error instanceof Error ? error.message : "File upload failed." }));
	return { type: "file", source: "upload", file, id: createClientCommandId(), status: "uploading",
		controller, progress, bytes: () => bytes, request };
}

export type InputDraftPart = DraftFilePart | DraftTextPart | DraftImagePart | DraftReportPart;
/** Ephemeral browser state, including File/upload promises. Never persist or serialize. */
export type InputDraft = { id: string; parts: InputDraftPart[]; captainPendingTurn?: CaptainPendingTurnChoice; reportBoundarySampled?: boolean };
export type InputDraftCursor = { partId: string; start: number; end: number };
export type InputDraftSummary = {
	text: string;
	imageCount: number;
	optimisticText: string;
	empty: boolean;
	ready: boolean;
	error?: string;
};

function textPart(text = ""): DraftTextPart {
	return { type: "text", id: createClientCommandId(), text };
}
export function createInputDraft(text = ""): InputDraft {
	return { id: createClientCommandId(), parts: [textPart(text)] };
}
export function createInputDraftFromParts(parts: InputDraftPart[]): InputDraft {
	return withTextSlots({ id: createClientCommandId(), parts });
}
function withTextSlots(draft: InputDraft): InputDraft {
	const parts: InputDraftPart[] = [];
	for (const part of draft.parts) {
		const previous = parts.at(-1);
		if (part.type === "text" && previous?.type === "text") {
			if (!part.text) continue;
			if (!previous.text) parts.pop();
		}
		if (part.type !== "text" && parts.at(-1)?.type !== "text")
			parts.push(textPart());
		parts.push(part);
	}
	if (parts.at(-1)?.type !== "text") parts.push(textPart());
	return { ...draft, parts };
}
export function inputDraftFromQueueEdit(dto: QueueEditDTO): InputDraft {
	const content = parseQueueEditContent(dto.input_content);
	return withTextSlots({
		id: createClientCommandId(),
		parts: content.parts.map((part): InputDraftPart => {
			if (part.type === "text") return textPart(part.text);
			if (part.type === "retained_file") {
				const file = dto.files?.find(f => f.source_item_id === dto.input_item_id &&
					f.source_item_id === part.source_item_id && f.part_ordinal === part.part_ordinal && f.artifact_id === part.artifact_id);
				if (!file) throw new Error("Reload the queued file before editing.");
				return { type: "file", source: "retained", id: createClientCommandId(), file };
			}
			if (part.type !== "retained_image")
				throw new Error("Reload the full queued input before editing.");
			const image = dto.images.find(
				(candidate) =>
					candidate.source_item_id === part.source_item_id &&
					candidate.part_ordinal === part.part_ordinal &&
					candidate.artifact_id === part.artifact_id,
			);
			if (!image || image.source_item_id !== dto.input_item_id)
				throw new Error("The queued image is unavailable. Reload this input.");
			return {
				type: "image",
				id: createClientCommandId(),
				source: "retained",
				image: { ...image },
				detail: part.detail ?? image.detail,
			};
		}),
	});
}
export function inputDraftSummary(
	draft: InputDraft,
	now = Date.now(),
	allowAttachments = true,
): InputDraftSummary {
	const images = draft.parts.filter(
		(part): part is DraftImagePart => part.type === "image",
	);
	const texts = draft.parts.filter(
		(part): part is DraftTextPart =>
			part.type === "text" && part.text.length > 0,
	);
	const text = texts.map((part) => part.text).join("\n");
	const reports = draft.parts.filter(part => part.type === "restart_report");
	const files = draft.parts.filter(part => part.type === "file");
	const empty = files.length === 0 && images.length === 0 && !reports.length && !text.trim();
	let error: string | undefined;
	if (!allowAttachments && (images.length || files.length))
		error = "Nimblings cannot receive attachments. Remove images and files to send the text.";
	else if (images.length > limits.maxInputImages)
		error = "Use at most five images per input.";
	else if (
		images.reduce(
			(n, part) =>
				n +
				(part.source === "retained"
					? part.image.size_bytes
					: part.source === "staged"
						? part.uploaded.size_bytes
						: part.file.size),
			0,
		) > limits.maxInputImageBytes
	)
		error = "Images together must be no larger than 50 MiB.";
	else if (images.length + files.length + texts.length + reports.length > limits.maxParts)
		error = "This input has too many parts.";
	else if (new TextEncoder().encode(text).byteLength > limits.maxTextBytes)
		error = "Input text must be no larger than 256 KiB.";
	for (const part of [...images, ...files]) {
		if (error || part.source === "retained") continue;
		if (part.source === "staged") {
			if (Date.parse(part.uploaded.expires_at) <= now)
				error = "An attachment upload expired. Remove it and select it again.";
			continue;
		}
		if (part.status === "error") error = part.error;
		else if (
			part.status === "ready" &&
			Date.parse(part.uploaded.expires_at) <= now
		)
			error = "An attachment upload expired. Remove it and select it again.";
	}
	return {
		text,
		imageCount: images.length,
		optimisticText: text || (reports.length ? "Reopen report" : files.length && !images.length ? "File attachment" : "Image attachment"),
		empty,
		ready:
			!empty &&
			!error &&
			[...images, ...files].every((p) => p.source === "retained" || p.status === "ready"),
		...(error ? { error } : {}),
	};
}
function wireParts(draft: InputDraft, allowAttachments: boolean): (QueueEditContent["parts"][number] | TransportRestartReportPart)[] {
	const summary = inputDraftSummary(draft, undefined, allowAttachments);
	if (!summary.ready)
		throw new Error(
			summary.error ??
				(summary.empty
					? "Enter text or attach a file."
					: "Wait for attachment uploads to finish."),
		);
	return draft.parts.flatMap((part): (QueueEditContent["parts"][number] | TransportRestartReportPart)[] => {
 if (part.type === "restart_report") return [{ type: part.type, report_ids: part.report_ids, analysis_only: part.analysis_only ?? false }];
		if (part.type === "text")
			return part.text.length ? [{ type: "text", text: part.text }] : [];
		if (part.type === "file") {
			if (part.source !== "retained") {
				if (part.status !== "ready") throw new Error("Wait for file uploads to finish.");
				return [{ type: "file", artifact_id: part.uploaded.artifact_id, upload_token: part.uploaded.upload_token }];
			}
			const { artifact_id, source_item_id, part_ordinal } = part.file;
			return [{ type: "retained_file", artifact_id, source_item_id, part_ordinal }];
		}
		if (part.source === "retained")
			return [
				{
					type: "retained_image",
					source_item_id: part.image.source_item_id,
					part_ordinal: part.image.part_ordinal,
					artifact_id: part.image.artifact_id,
					detail: part.detail,
				},
			];
		if (part.status !== "ready")
			throw new Error("Wait for attachment uploads to finish.");
		return [
			{
				type: "image",
				artifact_id: part.uploaded.artifact_id,
				upload_token: part.uploaded.upload_token,
				detail: part.detail,
			},
		];
	});
}
export function draftToConversationInput(
	draft: InputDraft, allowAttachments = true,
): TransportConversationInput {
	if (
		draft.parts.some(
			(part) => (part.type === "file" || part.type === "image") && part.source === "retained",
		)
	)
		throw new Error(
			"Retained images can only be submitted to this queued input's Edit action.",
		);
	return parseTransportConversationInput({ parts: wireParts(draft, allowAttachments) });
}
export function draftToQueueEditInput(draft: InputDraft, allowAttachments = true): QueueEditContent {
	if (draft.parts.some(part => part.type === "restart_report")) throw new Error("A sent report cannot be edited. Send a new report instead.");
 return parseQueueEditContent({ parts: wireParts(draft, allowAttachments) });
}
export function updateDraftText(
	draft: InputDraft,
	partId: string,
	text: string,
): InputDraft {
	return {
		...draft,
		parts: draft.parts.map((part) =>
			part.type === "text" && part.id === partId ? { ...part, text } : part,
		),
	};
}
export function insertDraftImages(
	draft: InputDraft,
	images: (DraftImagePart | DraftFilePart)[],
	cursor?: InputDraftCursor,
): InputDraft {
	let index = draft.parts.findIndex(
		(part) => part.id === cursor?.partId && part.type === "text",
	);
	if (index < 0) index = draft.parts.length - 1;
	const part = draft.parts[index];
	if (part?.type !== "text")
		return withTextSlots({ ...draft, parts: [...draft.parts, ...images] });
	const start = Math.max(
		0,
		Math.min(
			cursor?.partId === part.id ? cursor.start : part.text.length,
			part.text.length,
		),
	);
	const end = Math.max(
		start,
		Math.min(cursor?.partId === part.id ? cursor.end : start, part.text.length),
	);
	return withTextSlots({
		...draft,
		parts: [
			...draft.parts.slice(0, index),
			{ ...part, text: part.text.slice(0, start) },
			...images,
			textPart(part.text.slice(end)),
			...draft.parts.slice(index + 1),
		],
	});
}
export type DraftFocusTarget = { partId: string; offset: number };

export function removeDraftImageWithCursor(
	draft: InputDraft,
	id: string,
): { draft: InputDraft; focus?: DraftFocusTarget } {
	const index = draft.parts.findIndex(
		(part) => part.id === id && (part.type === "image" || part.type === "file"),
	);
	if (index < 0) return { draft };
	const before = draft.parts[index - 1];
	const after = draft.parts[index + 1];
	if (before?.type === "text" && after?.type === "text") {
		const merged: DraftTextPart = {
			...before,
			text: before.text + after.text,
		};
		return {
			draft: withTextSlots({
				...draft,
				parts: [
					...draft.parts.slice(0, index - 1),
					merged,
					...draft.parts.slice(index + 2),
				],
			}),
			focus: { partId: merged.id, offset: before.text.length },
		};
	}
	const next = withTextSlots({
		...draft,
		parts: draft.parts.filter(
			(part) => part.id !== id || (part.type !== "image" && part.type !== "file"),
		),
	});
	const fallback =
		before?.type === "text"
			? { partId: before.id, offset: before.text.length }
			: after?.type === "text"
				? { partId: after.id, offset: 0 }
				: undefined;
	return { draft: next, focus: fallback };
}

export function removeDraftImage(draft: InputDraft, id: string): InputDraft {
	return removeDraftImageWithCursor(draft, id).draft;
}
export function moveDraftImage(
	draft: InputDraft,
	id: string,
	direction: -1 | 1,
): InputDraft {
	const parts = [...draft.parts];
	const index = parts.findIndex((p) => p.id === id && (p.type === "image" || p.type === "file"));
	const neighbor = imageMoveTarget(draft, id, direction);
	if (neighbor < 0) return draft;
	const [part] = parts.splice(index, 1);
	if (!part) return draft;
	parts.splice(neighbor, 0, part);
	return withTextSlots({ ...draft, parts });
}
function imageMoveTarget(
	draft: InputDraft,
	id: string,
	direction: -1 | 1,
): number {
	const index = draft.parts.findIndex(
		(part) => part.id === id && (part.type === "image" || part.type === "file"),
	);
	if (index < 0) return -1;
	let neighbor = index + direction;
	while (
		draft.parts[neighbor]?.type === "text" &&
		!(draft.parts[neighbor] as DraftTextPart).text
	)
		neighbor += direction;
	return draft.parts[neighbor] ? neighbor : -1;
}
export function canMoveDraftImage(
	draft: InputDraft,
	id: string,
	direction: -1 | 1,
): boolean {
	return imageMoveTarget(draft, id, direction) >= 0;
}
export function beginDraftImageUpload(
	file: File,
	upload: (file: File, signal: AbortSignal, cancelToken: string) => Promise<InputImageUploadDTO>,
	id = createClientCommandId(),
): DraftImagePart {
	const base = {
		type: "image" as const,
		id,
		source: "upload" as const,
		file,
		detail: "auto" as const,
	};
	const error = !["image/png", "image/jpeg", "image/webp"].includes(file.type)
		? "Choose a PNG, JPEG or WebP image."
		: file.size <= 0 || file.size > limits.maxImageBytes
			? "Each image must contain data and be no larger than 20 MiB."
			: undefined;
	if (error) return { ...base, status: "error", error };
	const controller = new AbortController();
	const cancelToken = randomUuid();
	const request: Promise<UploadOutcome> = Promise.resolve()
		.then(() => upload(file, controller.signal, cancelToken))
		.then(
			(value) => ({ ok: true as const, value }),
			(caught) => {
				const failure = conversationTransportFailure(caught);
				return {
					ok: false as const,
					error:
						failure && failure.code !== "invalid_response"
							? failure.message
							: "Image upload failed. Retry or select the image again.",
				};
			},
		);
	return { ...base, status: "uploading", request, controller, cancelToken };
}

export function cancelDraftImage(part: DraftImagePart, sessionId?: string, shared?: InputDraft) {
	if (part.source === "retained" || part.status === "error") return;
	function release(upload: InputImageUploadDTO) {
		if (upload.session_id !== sessionId || shared?.parts.some(p => p.type === "image" && p.source !== "retained" &&
			p.status === "ready" && p.uploaded.upload_token === upload.upload_token)) return;
		void releaseDraftImage(upload);
	}
	if (part.status === "ready") return release(part.uploaded);
	if (shared?.parts.some(p => p.type === "image" && p.source === "upload" && p.status === "uploading" && p.request === part.request)) return;
	part.controller.abort();
	if (sessionId) void releaseDraftImage({ session_id: sessionId, upload_token: part.cancelToken });
	void part.request.then(result => { if (result.ok) release(result.value); });
}
/** The exact pending request is shared across editor remounts; never stage twice automatically. */
export function watchDraftUpload(part: InputDraftPart, seen?: WeakSet<Promise<unknown>>): { request: Promise<unknown>; settle: Promise<(draft: InputDraft) => InputDraft> } | undefined {
	if ((part.type !== "image" && part.type !== "file") || part.source !== "upload" || part.status !== "uploading") return;
	if (seen?.has(part.request)) return;
	seen?.add(part.request);
	if (part.type === "image") {
		const request = part.request;
		return { request, settle: request.then(result => draft => settleDraftImageUpload(draft, part.id, request, result)) };
	}
	return { request: part.request, settle: part.request.then(result => draft => {
		if (!draft.parts.includes(part)) return draft;
		const base = { id: part.id, type: part.type, source: part.source, file: part.file };
		const next: DraftFilePart = result.ok ? { ...base, status: "ready", uploaded: result.value }
			: { ...base, status: "error", error: result.error };
		return { ...draft, parts: draft.parts.map(p => p === part ? next : p) };
	}) };
}

export function settleDraftImageUpload(
	draft: InputDraft,
	partId: string,
	request: Promise<UploadOutcome>,
	outcome: UploadOutcome,
): InputDraft {
	if (!draft.parts.some((part) => part.type === "image" && part.source === "upload" && part.id === partId && part.status === "uploading" && part.request === request)) return draft;
	return {
		...draft,
		parts: draft.parts.map((part) => {
			if (
				part.type !== "image" ||
				part.source !== "upload" ||
				part.id !== partId ||
				part.status !== "uploading" ||
				part.request !== request
			)
				return part;
			const { request: ignoredRequest, ...base } = part;
			return outcome.ok
				? { ...base, status: "ready", uploaded: outcome.value }
				: { ...base, status: "error", error: outcome.error };
		}),
	};
}

/** One report per message, with ordinary text slots on both sides. */
export function attachDraftReport(draft: InputDraft, report: Omit<DraftReportPart, "id" | "type">): InputDraft {
 const parts = draft.parts.filter(part => part.type !== "restart_report");
 return withTextSlots({ ...draft, reportBoundarySampled: false, captainPendingTurn: undefined,
  parts: [...parts, { ...report, type: "restart_report", id: createClientCommandId() }, textPart()] });
}
export function removeDraftReport(draft: InputDraft): InputDraft {
 return withTextSlots({ ...draft, captainPendingTurn: undefined, reportBoundarySampled: false,
  parts: draft.parts.filter(part => part.type !== "restart_report") });
}

export type DictationInsertionAnchor = {
	draftId: string;
	partId: string;
	start: number;
	end: number;
	originalText: string;
};

function findTextPart(draft: InputDraft, partId?: string): DraftTextPart | undefined {
	if (partId) {
		const exact = draft.parts.find(
			(part): part is DraftTextPart => part.type === "text" && part.id === partId,
		);
		if (exact) return exact;
	}
	for (let i = draft.parts.length - 1; i >= 0; i -= 1) {
		const part = draft.parts[i];
		if (part?.type === "text") return part;
	}
	return undefined;
}

export function captureDictationAnchor(
	draft: InputDraft,
	cursor: InputDraftCursor | undefined,
): DictationInsertionAnchor | undefined {
	const target = findTextPart(draft, cursor?.partId);
	if (!target) return undefined;
	const start =
		cursor && cursor.partId === target.id
			? Math.max(0, Math.min(cursor.start, target.text.length))
			: target.text.length;
	const end =
		cursor && cursor.partId === target.id
			? Math.max(start, Math.min(cursor.end, target.text.length))
			: target.text.length;
	return {
		draftId: draft.id,
		partId: target.id,
		start,
		end,
		originalText: target.text,
	};
}

function joinInsertedText(before: string, inserted: string, after: string): {
	text: string;
	caretOffset: number;
} {
	const asciiWordEnd = /[A-Za-z0-9]$/;
	const asciiWordStart = /^[A-Za-z0-9]/;
	const leadingSpace =
		before.length > 0 && asciiWordEnd.test(before) && asciiWordStart.test(inserted)
			? " "
			: "";
	const trailingSpace =
		after.length > 0 && asciiWordEnd.test(inserted) && asciiWordStart.test(after)
			? " "
			: "";
	const prefix = before + leadingSpace + inserted;
	return {
		text: prefix + trailingSpace + after,
		caretOffset: prefix.length,
	};
}

export function insertDraftTextAtCursor(
	draft: InputDraft,
	cursor: InputDraftCursor | undefined,
	rawText: string,
	anchor?: DictationInsertionAnchor,
): { draft: InputDraft; focus: DraftFocusTarget } | undefined {
	const inserted = rawText.trim();
	if (!inserted) return undefined;
	if (anchor && anchor.draftId !== draft.id) return undefined;

	let target: DraftTextPart | undefined;
	let start: number;
	let end: number;

	if (anchor) {
		const anchoredPart = draft.parts.find(
			(part): part is DraftTextPart =>
				part.type === "text" && part.id === anchor.partId,
		);
		if (anchoredPart && anchoredPart.text === anchor.originalText) {
			target = anchoredPart;
			start = Math.max(0, Math.min(anchor.start, target.text.length));
			end = Math.max(start, Math.min(anchor.end, target.text.length));
		} else {
			const cursorPart = cursor
				? draft.parts.find(
						(part): part is DraftTextPart =>
							part.type === "text" && part.id === cursor.partId,
					)
				: undefined;
			target = cursorPart ?? anchoredPart ?? findTextPart(draft);
			if (!target) return undefined;
			const caret =
				cursorPart && cursor
					? Math.max(0, Math.min(cursor.end, target.text.length))
					: target.text.length;
			start = caret;
			end = caret;
		}
	} else {
		target = findTextPart(draft, cursor?.partId);
		if (!target) return undefined;
		start =
			cursor && cursor.partId === target.id
				? Math.max(0, Math.min(cursor.start, target.text.length))
				: target.text.length;
		end =
			cursor && cursor.partId === target.id
				? Math.max(start, Math.min(cursor.end, target.text.length))
				: target.text.length;
	}

	const before = target.text.slice(0, start);
	const after = target.text.slice(end);
	const joined = joinInsertedText(before, inserted, after);

	return {
		draft: {
			...draft,
			parts: draft.parts.map((part) =>
				part.type === "text" && part.id === target.id
					? { ...part, text: joined.text }
					: part,
			),
		},
		focus: { partId: target.id, offset: joined.caretOffset },
	};
}
