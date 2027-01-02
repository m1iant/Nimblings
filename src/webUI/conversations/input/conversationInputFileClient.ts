import { sendPatch, uploadFetch } from "../../files/patchTransport";
import { z } from "zod";
import { randomUuid } from "../../data/randomUuid";
import { claimUpload } from "../../files/uploadOwnership";
import { recoverySlot } from "./uploadRecovery";
import type { UploadSource } from "../../files/folderUploadSource";
import { type OutsideUpload, filePrefixDigest, scheduleUpload, transferChunks } from "../../files/chunkedUploadTransfer";
import { UploadError } from "../../files/uploadClient";
import { idSchema } from "./conversationInputTransport";

export const stagedFileSchema = z.object({
	type: z.literal("file"),
	status: z.literal("staged"),
	session_id: idSchema,
	filename: z.string().min(1),
	mime: z.string().min(1),
	size_bytes: z.number().int().nonnegative(),
	artifact_id: idSchema,
	upload_token: idSchema,
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	expires_at: z.string().datetime({ offset: true }),
});
export type InputFileUploadDTO = z.infer<typeof stagedFileSchema>;
type Upload = { file: UploadSource; signal?: AbortSignal; onProgress?: (bytes: number) => void };

async function checked(response: Response) {
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		throw new Error(body?.code ?? `Upload failed (HTTP ${response.status}).`);
	}
	return response.json();
}

export async function releaseDraftFile(upload: InputFileUploadDTO) {
	const path =
		"/sessions/" + encodeURIComponent(upload.session_id) + "/input-uploads/" + encodeURIComponent(upload.upload_token);
	await uploadFetch(path, { method: "DELETE" }).catch(() => {});
}

type SessionUpload = Upload & { sessionId: string; draftScope?: string; onQueued?: () => void; onStart?: () => void };
const initSchema = z.object({
	upload_id: idSchema,
	offset: z.number().int().nonnegative(),
	workspace: z.string().optional(),
	chunk_bytes: z
		.number()
		.int()
		.positive()
		.max(4 * 1024 ** 2),
});

async function initialize(root: string, file: UploadSource, id: string, signal: AbortSignal, outside: OutsideUpload, workspace?: string) {
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const response = await uploadFetch(root, {
			method: "POST",
			signal,
			headers: { "Content-Type": "application/json", ...(workspace ? { "X-Input-Scope": workspace } : {}) },
			body: JSON.stringify({ client_upload_id: id, filename: file.name, mime: file.type, size_bytes: file.size }),
		});
		if (response.status !== 429) return initSchema.parse(await checked(response));
		const body = await response.json();
		signal.throwIfAborted();
		if (body.reason !== "active_slots" || attempt === 3)
			throw new Error("Upload capacity reached. Remove files or discard interrupted uploads and try again.");
		await outside(() => new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				resolve();
			};
			const timer = setTimeout(finish, 250 * 2 ** attempt);
			signal.addEventListener("abort", finish, { once: true });
		}));
	}
}

async function verifyPrefix(path: string, file: UploadSource, length: number, chunk: number, signal: AbortSignal, known?: Response) {
	const [head, local] = await Promise.all([
		known?.headers.has("upload-digest") ? known : uploadFetch(path + "?digest=1", { method: "HEAD", cache: "no-store", signal }),
		filePrefixDigest(file, length, chunk, signal),
	]);
	if (!head.ok) throw new UploadError(head.status,{message:"Could not verify interrupted upload."});
	return Number(head.headers.get("upload-offset") ?? NaN) === length && head.headers.get("upload-digest") === local;
}

export function uploadConversationFile(input: SessionUpload) {
	const signal = input.signal ?? new AbortController().signal;
	return scheduleUpload(
		"session:" + input.sessionId,
		signal,
		outside => {
			input.onStart?.();
			return sendFile(input, signal, outside);
		},
		input.onQueued,
	);
}

async function sendFile(
	{ sessionId, file, onProgress, draftScope }: SessionUpload,
	signal: AbortSignal, outside: OutsideUpload,
): Promise<InputFileUploadDTO> {
	const root = "/sessions/" + encodeURIComponent(idSchema.parse(sessionId)) + "/input-uploads";

	for (let attempt = 0; attempt < 2; attempt++) {
		const slot = recoverySlot(sessionId, file, signal, attempt > 0, draftScope);
		if (slot.ready) await slot.ready;
		slot.lock();
		const release = await claimUpload(slot.id).catch(error => { slot.close(false); throw error; });
		const prior = slot.previous;
		let path = prior?.uploadId ? root + "/" + encodeURIComponent(prior.uploadId) : undefined;
		let forget = false;
		let saving = slot.save();
		try {
			const initializing = initialize(root, file, slot.id, signal, outside, prior?.uploadId ? prior.workspace : undefined);
			const init = await initializing;
			path = root + "/" + encodeURIComponent(init.upload_id);
			saving = slot.save(init.upload_id, init.workspace);
			const url = path;
			const validate = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= file.size;
			if (!validate(init.offset)) throw new Error("Invalid upload offset.");
			if (init.offset && !(await verifyPrefix(url, file, init.offset, init.chunk_bytes, signal))) {
				const discarded = await uploadFetch(url, { method: "DELETE" });
				if (!discarded.ok && discarded.status !== 404) throw new Error("Could not release interrupted upload.");
				forget = true;
				continue;
			}
			if (init.offset) onProgress?.(init.offset);
			await transferChunks({
				file, outside,
				offset: init.offset,
				chunkSize: init.chunk_bytes,
				signal,
				progress: onProgress,
				async patch(start, chunk, progress) {
					const response = await sendPatch(url, { "Upload-Offset": String(start) }, chunk, signal, progress);
					if (!response.ok) {
						const body = await response.json().catch(() => null);
						throw new UploadError(response.status, {code: body?.code, message: body?.code});
					}
					return (await response.json()).offset;
				},
				async recover() {
					const head = await uploadFetch(url + "?digest=1", { method: "HEAD", cache: "no-store", signal });
					if (!head.ok) throw new UploadError(head.status,{message:"Could not verify interrupted upload."});
					const n = Number(head.headers.get("upload-offset") ?? NaN);
					if (!validate(n) || (head.headers.has("upload-length") && Number(head.headers.get("upload-length")) !== file.size))
						throw new Error("Cannot verify upload offset.");
					if (n && !(await verifyPrefix(url,file,n,init.chunk_bytes,signal,head)))
						throw new Error("Cannot verify upload offset.");
					return n;
				},
			});
			const result = stagedFileSchema.parse(await checked(await uploadFetch(url + "/complete", { method: "POST", signal })));
			signal.throwIfAborted();
			if (result.session_id !== sessionId || result.size_bytes !== file.size || result.upload_token !== init.upload_id)
				throw new Error("Unexpected staged attachment.");
			forget = true;
			return result;
		} catch (error) {
			if (signal.aborted) {
				forget = true;
				if (path) await uploadFetch(path, { method: "DELETE" }).catch(() => {});
			}
			if (error instanceof Error && error.message === "input_upload_scope_changed") {
				forget = true;
				continue;
			}
			if (!path && error instanceof Error && error.message.startsWith("Upload capacity")) forget = true;
			throw error;
		} finally {
			if (!forget) await saving;
			slot.close(forget);
			release();
		}
	}
	throw new Error("Cannot resume this file. Select it again.");
}
