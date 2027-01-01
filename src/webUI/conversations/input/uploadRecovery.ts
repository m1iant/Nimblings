import type { UploadSource } from "../../files/folderUploadSource";
import { uploadFetch } from "../../files/patchTransport";
import { claimUpload } from "../../files/uploadOwnership";
import { z } from "zod";
import { randomUuid } from "../../data/randomUuid";
import { sampleFileFingerprint } from "../../files/chunkedUploadTransfer";
import { idSchema } from "./conversationInputTransport";

const schema = z.object({
	workspace: z.string(),
	draftScope: z.string().default(""),
	sessionId: idSchema,
	filename: z.string(),
	mime: z.string(),
	size: z.number(),
	lastModified: z.number(),
	clientUploadId: idSchema,
	uploadId: idSchema.optional(),
	fingerprint: z.string(),
	expires: z.number(),
});
type Record = z.infer<typeof schema>;
const claimed = new Set<string>();
const key = (session: string) => "nimblings:attachment-resume:v1:" + session;
function read(session: string): Record[] {
	try {
		const rows = JSON.parse(sessionStorage.getItem(key(session)) ?? "[]");
		return rows.flatMap((raw: unknown) => {
			const row = schema.safeParse(raw);
			return row.success && row.data.sessionId === session && row.data.expires > Date.now() ? [row.data] : [];
		});
	} catch {
		return [];
	}
}
function update(session: string, id: string, record?: Record) {
	const rows = read(session).filter((r) => r.clientUploadId !== id);
	if (record) rows.push(record);
	try {
		if (rows.length) sessionStorage.setItem(key(session), JSON.stringify(rows));
		else sessionStorage.removeItem(key(session));
	} catch {
		/* Private mode still allows fresh uploads. */
	}
}

export function recoverySlot(sessionId: string, file: UploadSource, signal: AbortSignal, fresh = false, draftScope = "") {
	const matches = (r: Record) =>
		r.draftScope === draftScope && !claimed.has(r.clientUploadId) &&
		r.filename === file.name &&
		r.mime === file.type &&
		r.size === file.size &&
		r.lastModified === file.lastModified;
	const fingerprint = sampleFileFingerprint(file, signal).catch(() => "");
	let row: Record | undefined;
	let clientUploadId = randomUuid();
	let closed = false;
	const claim = async () => {
		const hash = await fingerprint;
		signal.throwIfAborted();
		row = read(sessionId).find((r) => matches(r) && hash && r.fingerprint === hash);
		if (row) {
			clientUploadId = row.clientUploadId;
			claimed.add(clientUploadId);
		}
	};
	return {
		ready: !fresh && read(sessionId).some(matches) ? claim() : undefined,
		get id() {
			return clientUploadId;
		},
		get previous() {
			return row;
		},
		async save(uploadId?: string, workspace?: string) {
			const hash = await fingerprint;
			if (!hash || closed) return;
			row = {
				draftScope, sessionId,
				filename: file.name,
				mime: file.type,
				size: file.size,
				lastModified: file.lastModified,
				fingerprint: hash,
				clientUploadId,
				uploadId: uploadId ?? row?.uploadId,
				workspace: workspace ?? row?.workspace ?? globalThis.location?.origin ?? "",
				expires: Date.now() + 7200000,
			};
			update(sessionId, clientUploadId, row);
		},
		lock() {
			claimed.add(clientUploadId);
		},
		close(forget: boolean) {
			closed = true;
			if (forget) update(sessionId, clientUploadId);
			claimed.delete(clientUploadId);
		},
	};
}

export async function discardInterruptedUploads(sessionId: string, draftScope = "") {
	for (const row of read(sessionId)) {
		if (row.draftScope !== draftScope || claimed.has(row.clientUploadId) || !row.uploadId) continue;
		claimed.add(row.clientUploadId);
		let release: Awaited<ReturnType<typeof claimUpload>> | undefined;
		try {
			release = await claimUpload(row.clientUploadId);
			const response = await uploadFetch(
				"/sessions/" + encodeURIComponent(sessionId) + "/input-uploads/" + encodeURIComponent(row.uploadId),
				{ method: "DELETE" },
			);
			if (!response.ok && response.status !== 404) throw new Error("Could not discard interrupted upload.");
			update(sessionId, row.clientUploadId);
		} finally {
			release?.();
			claimed.delete(row.clientUploadId);
		}
	}
}
