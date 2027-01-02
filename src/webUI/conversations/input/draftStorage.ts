import type { InputImageDetail } from "../../../core";
import { createClientCommandId } from "../../data/commandClient";
import type { InputImageUploadDTO } from "./conversationInputImageClient";
import {
	createInputDraft,
	createInputDraftFromParts,
	type InputDraft,
	type InputDraftPart,
} from "./orderedInputDraft";
import type { ConversationInputCell } from "./conversationInputStore";
import { useInputCell } from "./useConversationInputStore";

const COMPOSER_DRAFT_PREFIX = "nimblings:composerDraft:";
const TEXT_DRAFT_PREFIX = "nimblings:textDraft:";
const JSON_DRAFT_PREFIX = "nimblings:jsonDraft:";
const CONSUMED_UPLOAD_TOKENS_KEY = "nimblings:consumedUploads:v1";
const consumedPrefix = "nimblings:consumedUploads:v2:";
const MAX_THUMBNAIL_DATA_URL_LENGTH = 14_000;
const THUMBNAIL_MAX_EDGE = 96;

function browserLocalStorage(): Storage | undefined {
	try {
		return typeof localStorage !== "undefined" ? localStorage : undefined;
	} catch {
		return undefined;
	}
}

function readConsumedUploadTokens(): string[] {
	const storage = browserLocalStorage();
	if (!storage) return [];
	try {
		const raw = storage.getItem(CONSUMED_UPLOAD_TOKENS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed)
			? parsed.filter((entry): entry is string => typeof entry === "string")
			: [];
	} catch {
		return [];
	}
}

export function markUploadTokensConsumed(tokens: readonly string[]): void {
	const clean = tokens.filter((token) => typeof token === "string" && token.length > 0);
	if (!clean.length) return;
	const storage = browserLocalStorage();
	if (!storage) return;
	try {
		const now = Date.now();
		for (const token of clean) storage.setItem(consumedPrefix + token, String(now + 7200000));
		for (let i = storage.length - 1; i >= 0; i--) {
			const key = storage.key(i);
			if (key?.startsWith(consumedPrefix) && Number(storage.getItem(key)) <= now) storage.removeItem(key);
		}
	} catch {
		/* Ignore storage failures. */
	}
}

export function isUploadTokenConsumed(token: string): boolean {
	if (!token) return false;
	try { if (Number(browserLocalStorage()?.getItem(consumedPrefix + token)) > Date.now()) return true; }
	catch { /* Storage may be restricted. */ }
	return readConsumedUploadTokens().includes(token);
}

import { stagedFileSchema, type InputFileUploadDTO } from "./conversationInputFileClient";
type PersistedDraftPart =
	| { type: "staged_file"; uploaded: InputFileUploadDTO }
	| { type: "text"; text: string }
	| {
			type: "staged_image";
			filename: string;
			detail: InputImageDetail;
			uploaded: InputImageUploadDTO;
			thumbnailUrl?: string;
	  };

type PersistedComposerDraftV1 = {
	v: 1;
	parts: PersistedDraftPart[];
};

const thumbnailCache = new WeakMap<File, string>();
const thumbnailPending = new WeakMap<File, Promise<string | undefined>>();
const persistedCells = new WeakSet<object>();

function browserSessionStorage(): Storage | undefined {
	try {
		return typeof sessionStorage !== "undefined" ? sessionStorage : undefined;
	} catch {
		return undefined;
	}
}

export function clearSessionDrafts(sessionId: string): void {
	const prefixes = [COMPOSER_DRAFT_PREFIX, TEXT_DRAFT_PREFIX, JSON_DRAFT_PREFIX]
		.map(prefix => prefix + "[" + JSON.stringify(sessionId) + ",");
	for (const storage of [browserLocalStorage(), browserSessionStorage()]) {
		if (!storage) continue;
		try {
			for (let i = storage.length - 1; i >= 0; i--) {
				const key = storage.key(i);
				if (key && prefixes.some(prefix => key.startsWith(prefix))) storage.removeItem(key);
			}
		} catch { /* Storage may be disabled. */ }
	}
}

export function composerDraftStorageKey(scope: string): string {
	return `${COMPOSER_DRAFT_PREFIX}${scope}`;
}

export function textDraftStorageKey(scope: string): string {
	return `${TEXT_DRAFT_PREFIX}${scope}`;
}

export function jsonDraftStorageKey(scope: string): string {
	return `${JSON_DRAFT_PREFIX}${scope}`;
}

export function readSessionDraftText(scope: string): string {
	const storage = browserSessionStorage();
	if (!storage) return "";
	try {
		return storage.getItem(textDraftStorageKey(scope)) ?? "";
	} catch {
		return "";
	}
}

export function writeSessionDraftText(scope: string, text: string): void {
	const storage = browserSessionStorage();
	if (!storage) return;
	const key = textDraftStorageKey(scope);
	try {
		if (text) storage.setItem(key, text);
		else storage.removeItem(key);
	} catch {
		/* Keep in-memory draft when browser storage is full or restricted. */
	}
}

export function readSessionDraftJson<T>(
	scope: string,
	parse: (raw: unknown) => T | undefined,
	fallback: () => T,
): T {
	const storage = browserSessionStorage();
	if (!storage) return fallback();
	try {
		const raw = storage.getItem(jsonDraftStorageKey(scope));
		if (!raw) return fallback();
		return parse(JSON.parse(raw)) ?? fallback();
	} catch {
		return fallback();
	}
}

export function writeSessionDraftJson<T>(
	scope: string,
	value: T,
	isEmpty: (value: T) => boolean,
): void {
	const storage = browserSessionStorage();
	if (!storage) return;
	const key = jsonDraftStorageKey(scope);
	try {
		if (isEmpty(value)) storage.removeItem(key);
		else storage.setItem(key, JSON.stringify(value));
	} catch {
		/* Keep in-memory draft when browser storage is full or restricted. */
	}
}

function isValidStagedUpload(value: unknown): value is InputImageUploadDTO {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.status === "staged" &&
		typeof candidate.session_id === "string" &&
		candidate.session_id.length > 0 &&
		typeof candidate.artifact_id === "string" &&
		candidate.artifact_id.length > 0 &&
		typeof candidate.upload_token === "string" &&
		candidate.upload_token.length > 0 &&
		(candidate.mime === "image/png" ||
			candidate.mime === "image/jpeg" ||
			candidate.mime === "image/webp") &&
		typeof candidate.sha256 === "string" &&
		typeof candidate.size_bytes === "number" &&
		Number.isFinite(candidate.size_bytes) &&
		candidate.size_bytes > 0 &&
		typeof candidate.width === "number" &&
		Number.isFinite(candidate.width) &&
		candidate.width > 0 &&
		typeof candidate.height === "number" &&
		Number.isFinite(candidate.height) &&
		candidate.height > 0 &&
		typeof candidate.expires_at === "string" &&
		Number.isFinite(Date.parse(candidate.expires_at))
	);
}

function isValidDetail(value: unknown): value is InputImageDetail {
	return value === "auto" || value === "low" || value === "high";
}

function isSafeThumbnailDataUrl(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_THUMBNAIL_DATA_URL_LENGTH &&
		/^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(value)
	);
}

export function serializeComposerDraft(
	draft: InputDraft,
	options: { now?: number; includeThumbnails?: boolean } = {},
): PersistedComposerDraftV1 | undefined {
	const now = options.now ?? Date.now();
	const includeThumbnails = options.includeThumbnails ?? true;
	const parts: PersistedDraftPart[] = [];
	let hasContent = false;

	for (const part of draft.parts) {
		if (part.type === "text") {
			if (part.text.length > 0) {
				parts.push({ type: "text", text: part.text });
				hasContent = true;
			}
			continue;
		}
		if (part.type === "file" && part.source !== "retained" && part.status === "ready" && Date.parse(part.uploaded.expires_at) > now && !isUploadTokenConsumed(part.uploaded.upload_token)) {
			parts.push({ type: "staged_file", uploaded: part.uploaded });
			hasContent = true;
		}
		if (part.type === "image") {
			if (part.source === "staged") {
				if (Date.parse(part.uploaded.expires_at) <= now) continue;
				parts.push({
					type: "staged_image",
					filename: part.filename,
					detail: part.detail,
					uploaded: part.uploaded,
					...(includeThumbnails && part.thumbnailUrl
						? { thumbnailUrl: part.thumbnailUrl }
						: {}),
				});
				hasContent = true;
				continue;
			}
			if (part.source === "upload" && part.status === "ready") {
				if (Date.parse(part.uploaded.expires_at) <= now) continue;
				const thumbnailUrl = includeThumbnails
					? thumbnailCache.get(part.file)
					: undefined;
				parts.push({
					type: "staged_image",
					filename: part.file.name || "Pasted image",
					detail: part.detail,
					uploaded: part.uploaded,
					...(thumbnailUrl ? { thumbnailUrl } : {}),
				});
				hasContent = true;
			}
		}
	}

	return hasContent ? { v: 1, parts } : undefined;
}

export function deserializeComposerDraft(
	raw: string,
	options: { sessionId?: string; now?: number } = {},
): InputDraft | undefined {
	const now = options.now ?? Date.now();
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.v !== 1 || !Array.isArray(record.parts)) return undefined;

	const restored: InputDraftPart[] = [];
	for (const entry of record.parts) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Record<string, unknown>;
		if (item.type === "staged_file") {
			const result = stagedFileSchema.safeParse(item.uploaded);
			if (result.success && (!options.sessionId || options.sessionId === result.data.session_id)
				&& Date.parse(result.data.expires_at) > now && !isUploadTokenConsumed(result.data.upload_token))
				restored.push({ type: "file", source: "staged", id: createClientCommandId(), status: "ready", uploaded: result.data });
			continue;
		}
		if (item.type === "text" && typeof item.text === "string") {
			if (item.text.length > 0) {
				restored.push({
					type: "text",
					id: createClientCommandId(),
					text: item.text,
				});
			}
			continue;
		}
		if (
			item.type === "staged_image" &&
			isValidStagedUpload(item.uploaded) &&
			isValidDetail(item.detail) &&
			(!options.sessionId || item.uploaded.session_id === options.sessionId) &&
			Date.parse(item.uploaded.expires_at) > now &&
			!isUploadTokenConsumed(item.uploaded.upload_token)
		) {
			restored.push({
				type: "image",
				id: createClientCommandId(),
				source: "staged",
				status: "ready",
				filename:
					typeof item.filename === "string" && item.filename.length > 0
						? item.filename
						: "Pasted image",
				detail: item.detail,
				uploaded: Object.freeze({ ...item.uploaded }),
				...(isSafeThumbnailDataUrl(item.thumbnailUrl)
					? { thumbnailUrl: item.thumbnailUrl }
					: {}),
			});
		}
	}

	if (!restored.length) return undefined;
	return createInputDraftFromParts(restored);
}

export function readStoredComposerDraft(
	scope: string,
	options: { sessionId?: string; legacyTextKey?: string; now?: number } = {},
): InputDraft {
	const storage = browserSessionStorage();
	if (!storage) return createInputDraft();
	try {
		const raw = storage.getItem(composerDraftStorageKey(scope));
		if (raw) {
			const restored = deserializeComposerDraft(raw, options);
			if (restored) return restored;
		}
		if (options.legacyTextKey) {
			const legacy = storage.getItem(options.legacyTextKey);
			if (legacy) return createInputDraft(legacy);
		}
	} catch {
		/* Ignore storage read failures and start with an empty draft. */
	}
	return createInputDraft();
}

export function writeStoredComposerDraft(
	scope: string,
	draft: InputDraft,
	options: { legacyTextKey?: string; now?: number } = {},
): boolean {
	const storage = browserSessionStorage();
	if (!storage) return true;
	const key = composerDraftStorageKey(scope);
	const serialized = serializeComposerDraft(draft, {
		now: options.now,
		includeThumbnails: true,
	});
	try {
		if (!serialized) {
			storage.removeItem(key);
			if (options.legacyTextKey) storage.removeItem(options.legacyTextKey);
			return true;
		}
		try {
			storage.setItem(key, JSON.stringify(serialized));
			if (options.legacyTextKey) storage.removeItem(options.legacyTextKey);
			return true;
		} catch {
			// Quota fallback 1: drop thumbnails and keep lightweight staged image metadata + text.
			const withoutThumbnails = serializeComposerDraft(draft, {
				now: options.now,
				includeThumbnails: false,
			});
			if (withoutThumbnails) {
				try {
					storage.setItem(key, JSON.stringify(withoutThumbnails));
					if (options.legacyTextKey) storage.removeItem(options.legacyTextKey);
					return true;
				} catch {
					// Quota fallback 2: keep text parts only.
					const textOnly = withoutThumbnails.parts.filter(
						(part) => part.type === "text",
					);
					if (textOnly.length) {
						storage.setItem(key, JSON.stringify({ v: 1, parts: textOnly }));
						if (options.legacyTextKey) storage.removeItem(options.legacyTextKey);
						return false;
					}
				}
			}
			return false;
		}
	} catch {
		/* In-memory ConversationInputStore still owns the live draft. */
		return false;
	}
}

/**
 * Generates a small (<14 KB) preview thumbnail for a staged image so reloading the
 * browser tab can still show a visual preview without putting full images in sessionStorage.
 */
export function ensureDraftImageThumbnail(
	file: File,
	onReady?: () => void,
): void {
	if (thumbnailCache.has(file) || thumbnailPending.has(file)) return;
	if (
		typeof document === "undefined" ||
		typeof URL === "undefined" ||
		typeof URL.createObjectURL !== "function" ||
		typeof Image === "undefined"
	) {
		return;
	}
	const task = new Promise<string | undefined>((resolve) => {
		const objectUrl = URL.createObjectURL(file);
		const img = new Image();
		const finish = (result: string | undefined) => {
			URL.revokeObjectURL(objectUrl);
			if (result && result.length <= MAX_THUMBNAIL_DATA_URL_LENGTH) {
				thumbnailCache.set(file, result);
				onReady?.();
			}
			resolve(result);
		};
		img.onload = () => {
			try {
				const maxSide = Math.max(img.naturalWidth, img.naturalHeight, 1);
				const scale = Math.min(1, THUMBNAIL_MAX_EDGE / maxSide);
				const width = Math.max(1, Math.round(img.naturalWidth * scale));
				const height = Math.max(1, Math.round(img.naturalHeight * scale));
				const canvas = document.createElement("canvas");
				canvas.width = width;
				canvas.height = height;
				const ctx = canvas.getContext("2d");
				if (!ctx) {
					finish(undefined);
					return;
				}
				ctx.drawImage(img, 0, 0, width, height);
				const webp = canvas.toDataURL("image/webp", 0.65);
				if (isSafeThumbnailDataUrl(webp)) {
					finish(webp);
					return;
				}
				const jpeg = canvas.toDataURL("image/jpeg", 0.65);
				finish(isSafeThumbnailDataUrl(jpeg) ? jpeg : undefined);
			} catch {
				finish(undefined);
			}
		};
		img.onerror = () => finish(undefined);
		img.src = objectUrl;
	});
	thumbnailPending.set(file, task);
}

/**
 * Attaches a sessionStorage persistence observer directly to the store cell so
 * background image uploads that settle after switching tabs are also saved.
 */
export function observeComposerDraftPersistence(
	scope: string,
	cell: ConversationInputCell<InputDraft>,
	options: { legacyTextKey?: string; allowAttachments?: boolean } = {},
): void {
	if (persistedCells.has(cell)) return;
	persistedCells.add(cell);
	const save = () => {
		const current = cell.get().value;
		writeStoredComposerDraft(scope, current, options);
		if (options.allowAttachments === false) return;
		for (const part of current.parts) {
			if (
				part.type === "image" &&
				part.source === "upload" &&
				part.status === "ready"
			) {
				ensureDraftImageThumbnail(part.file, save);
			}
		}
	};
	cell.subscribe(save);
	save();
}

export function observeSessionTextDraftPersistence(
	scope: string,
	cell: ConversationInputCell<string>,
): void {
	if (persistedCells.has(cell)) return;
	persistedCells.add(cell);
	const save = () => writeSessionDraftText(scope, cell.get().value);
	cell.subscribe(save);
	save();
}

export function observeSessionJsonDraftPersistence<T>(
	scope: string,
	cell: ConversationInputCell<T>,
	isEmpty: (value: T) => boolean,
): void {
	if (persistedCells.has(cell)) return;
	persistedCells.add(cell);
	const save = () => writeSessionDraftJson(scope, cell.get().value, isEmpty);
	cell.subscribe(save);
	save();
}

/** Shared text draft backed by ConversationInputStore + sessionStorage. */
export function useSessionTextDraft(scope?: string) {
	const state = useInputCell<string>(scope ?? "__ephemeral_text_draft__", () =>
		scope ? readSessionDraftText(scope) : "",
	);
	if (scope) observeSessionTextDraftPersistence(scope, state.cell);
	return state;
}

/** Shared structured JSON draft backed by ConversationInputStore + sessionStorage. */
export function useSessionJsonDraft<T>(
	scope: string,
	parse: (raw: unknown) => T | undefined,
	fallback: () => T,
	isEmpty: (value: T) => boolean,
) {
	const state = useInputCell<T>(scope, () =>
		readSessionDraftJson(scope, parse, fallback),
	);
	observeSessionJsonDraftPersistence(scope, state.cell, isEmpty);
	return state;
}
