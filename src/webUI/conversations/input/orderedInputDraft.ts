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
import { createClientCommandId } from "../../data/commandClient";
import type { InputImageUploadDTO } from "./conversationInputImageClient";
import { conversationTransportFailure } from "./conversationInputTransport";

type UploadOutcome =
	| { ok: true; value: InputImageUploadDTO }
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
			| { status: "uploading"; request: Promise<UploadOutcome> }
			| { status: "ready"; uploaded: InputImageUploadDTO }
			| { status: "error"; error: string }
	  ))
);
export type DraftReportPart = TransportRestartReportPart & { id: string; title: string; openCount: number; preview: string };
export type InputDraftPart = DraftTextPart | DraftImagePart | DraftReportPart;
/** Ephemeral browser state, including File/upload promises. Never persist or serialize. */
export type InputDraft = { id: string; parts: InputDraftPart[]; captainPendingTurn?: CaptainPendingTurnChoice; reportBoundarySampled?: boolean };
export type InputDraftCursor = { partId: string; start: number; end: number };
export type InputDraftSummary = {
	text: string;
	imageCount: number;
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
 const empty = images.length === 0 && !reports.length && !text.trim();
	let error: string | undefined;
	if (images.length > limits.maxInputImages)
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
	else if (images.length + texts.length + reports.length > limits.maxParts)
		error = "This input has too many text and image parts.";
	else if (new TextEncoder().encode(text).byteLength > limits.maxTextBytes)
		error = "Input text must be no larger than 256 KiB.";
	for (const part of images) {
		if (error || part.source === "retained") continue;
		if (part.source === "staged") {
			if (Date.parse(part.uploaded.expires_at) <= now)
				error = "An image upload expired. Remove it and select it again.";
			continue;
		}
		if (part.status === "error") error = part.error;
		else if (
			part.status === "ready" &&
			Date.parse(part.uploaded.expires_at) <= now
		)
			error = "An image upload expired. Retry its upload or select it again.";
	}
	return {
		text,
		imageCount: images.length,
		empty,
		ready:
			!empty &&
			!error &&
			images.every((p) => p.source === "retained" || p.status === "ready"),
		...(error ? { error } : {}),
	};
}
function wireParts(draft: InputDraft): (QueueEditContent["parts"][number] | TransportRestartReportPart)[] {
	const summary = inputDraftSummary(draft);
	if (!summary.ready)
		throw new Error(
			summary.error ??
				(summary.empty
					? "Enter text or select an image."
					: "Wait for image uploads to finish."),
		);
	return draft.parts.flatMap((part): (QueueEditContent["parts"][number] | TransportRestartReportPart)[] => {
 if (part.type === "restart_report") return [{ type: part.type, report_ids: part.report_ids, analysis_only: part.analysis_only ?? false }];
		if (part.type === "text")
			return part.text.length ? [{ type: "text", text: part.text }] : [];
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
			throw new Error("Wait for image uploads to finish.");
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
	draft: InputDraft,
): TransportConversationInput {
	if (
		draft.parts.some(
			(part) => part.type === "image" && part.source === "retained",
		)
	)
		throw new Error(
			"Retained images can only be submitted to this queued input's Edit action.",
		);
	return parseTransportConversationInput({ parts: wireParts(draft) });
}
export function draftToQueueEditInput(draft: InputDraft): QueueEditContent {
	if (draft.parts.some(part => part.type === "restart_report")) throw new Error("A sent report cannot be edited. Send a new report instead.");
 return parseQueueEditContent({ parts: wireParts(draft) });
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
	images: DraftImagePart[],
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
		(part) => part.id === id && part.type === "image",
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
			(part) => part.id !== id || part.type !== "image",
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
	const index = parts.findIndex((p) => p.id === id && p.type === "image");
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
		(part) => part.id === id && part.type === "image",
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
	upload: (file: File) => Promise<InputImageUploadDTO>,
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
	const request: Promise<UploadOutcome> = Promise.resolve()
		.then(() => upload(file))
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
	return { ...base, status: "uploading", request };
}
/** The exact pending request is shared across editor remounts; never stage twice automatically. */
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
