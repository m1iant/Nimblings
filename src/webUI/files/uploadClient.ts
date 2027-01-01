import { sendPatch, UploadTimeoutError } from "./patchTransport";
import { explorerHeaders, notifyAuthRequiredIfUnauthorized } from "./explorerClient";

export { UploadTimeoutError };

export type ProjectSource = { kind?: "folder-zip" | "file"; skippedCount?: number };
export type UploadResult = { kind?: "directory"; archive_bytes?: number; extracted_bytes?: number;
	file_count?: number; directory_count?: number; skipped_count?: number; status: "completed"; path: string; name: string; size: number; mtime_ms: number };
export type Decision = { mode: "create" | "auto-rename" } | { mode: "replace"; expected_target_version: string };
type Failure = {
	code?: string; message?: string; offset?: number; target_kind?: string;
	target_version?: string | null; result?: UploadResult;
};
type Initialized = {
	kind?: "file" | "folder-zip";
	upload_id: string; offset: number; total_bytes: number; chunk_size: number;
	max_total_bytes: number; result?: UploadResult;
};

export class UploadError extends Error {
	constructor(readonly status: number, readonly details: Failure) {
		super(details.message ?? `Upload request failed (HTTP ${status}).`);
	}
}

async function request<T>(path: string, method: string, signal: AbortSignal, body?: BodyInit, headers?: Record<string, string>, folder = false) {
	const timeout = AbortSignal.timeout(folder ? 600_000 : 30_000);
	const combined = AbortSignal.any([signal, timeout]);
	try {
		const response = await fetch(`/workspace/explorer/uploads${path}`, {
			method, signal: combined, body, headers: { ...explorerHeaders, ...headers },
		});
		if (!response.ok) {
			notifyAuthRequiredIfUnauthorized(response.status);
			const details = method === "HEAD" ? null : await response.json().catch(() => null);
			throw new UploadError(response.status, details ?? {});
		}
		return (method === "HEAD" ? response.headers : await response.json()) as T;
	} catch (error) {
		if (timeout.aborted && combined.reason === timeout.reason) throw new UploadTimeoutError();
		throw error;
	}
}

async function post<T>(path: string, value: object, signal: AbortSignal, folder = false): Promise<T> {
	return request<T>(path, "POST", signal, JSON.stringify(value), { "Content-Type": "application/json" }, folder);
}

export async function initUpload(parent: string, name: string, total_bytes: number, client_upload_id: string, signal: AbortSignal, source?: ProjectSource) {
	const result = await post<Initialized>("", { parent, name, total_bytes, client_upload_id,
		...(source?.kind === "folder-zip" && { kind: source.kind, archive_version: 1, skipped_count: source.skippedCount ?? 0 }) }, signal);
	if (source?.kind === "folder-zip" && result.kind !== source.kind) {
		if (!result.result && !result.offset) await cancelUpload(result.upload_id, signal).catch(() => {});
		throw new UploadError(400, { message: "This server does not support folder uploads." });
	}
	return result;
}

export async function headUpload(id: string, signal: AbortSignal, options?: { digest?: boolean }) {
	const headers = await request<Headers>(`/${id}${options?.digest ? "?digest=1" : ""}`, "HEAD", signal);
	return {
		offset: Number(headers.get("upload-offset") ?? NaN),
		length: Number(headers.get("upload-length") ?? NaN),
		state: headers.get("upload-state"), kind: headers.get("upload-kind"),
		digest: headers.get("upload-digest") ?? undefined,
	};
}

export async function patchUploadChunk(id: string, offset: number, chunk: Blob, signal: AbortSignal, progress: (loaded:number) => void) {
	const response = await sendPatch("/workspace/explorer/uploads/" + id,
		{ ...explorerHeaders, "Upload-Offset": String(offset) }, chunk, signal, progress);
	if (!response.ok) {
		notifyAuthRequiredIfUnauthorized(response.status);
		throw new UploadError(response.status, await response.json().catch(() => null) ?? {});
	}
	return (await response.json()).offset as number;
}

export async function completeUpload(id: string, decision: Decision, signal: AbortSignal, folder = false) {
	const send = () => post<UploadResult>(`/${id}/complete`, decision, signal, folder);
	try { return await send(); }
	catch (error) {
		if (!folder || signal.aborted || !(error instanceof TypeError || error instanceof UploadTimeoutError
			|| (error instanceof UploadError && error.status >= 500))) throw error;
		const head = await headUpload(id, signal);
		if (head.state !== "completed" && !(head.state === "uploading" && head.offset === head.length)) throw error;
		return send();
	}
}

export async function cancelUpload(id: string, signal: AbortSignal) {
	await request(`/${id}`, "DELETE", signal);
}
