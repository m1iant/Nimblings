import { open } from "node:fs/promises";
import { closeSync, constants, fstatSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { isAttachmentInputPart, sanitizeAttachmentFilename, type StoreZipEntry } from "../../core";
import { getArtifactSync, readAcceptedInputContentSync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { prepareArtifactContentResponseAsync } from "./artifactContentResponse";
import { sendArchive } from "./workspaceArchiveDownload";
import { siblingName } from "./workspacePathPolicy";

class Unavailable extends Error {}

export async function downloadAttachments(
	context: AppServerContext,
	session: string,
	item: string,
	response: ServerResponse,
) {
	function reject(status: number, code: string) {
		response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
		response.end(
			JSON.stringify({
				code,
				message:
					status === 500
						? "Attachment verification failed."
						: status === 410
							? "No attachments are available."
							: "Message attachments not found.",
			}),
		);
	}
	if (context.sessionId !== session || context.db.session.session_id !== session) return reject(404, "not_found");
	const parts = context.db
		.transaction((tx) => readAcceptedInputContentSync(tx, item))
		?.stored_parts?.filter(isAttachmentInputPart);
	if (!parts?.length) return reject(404, "not_found");
	try {
		await sendArchive(response, "attachments.zip", async (signal) => {
			const names = new Set<string>();
			const entries: StoreZipEntry[] = [];
			for (const part of parts) {
				signal.throwIfAborted();
				const source = await prepareArtifactContentResponseAsync(
					context,
					part.artifact_id,
					undefined,
					undefined,
					false,
					signal,
				);
				if (source.kind === "json" && [404, 410].includes(source.response.statusCode)) continue;
				if (source.kind !== "file") throw new Error("Invalid attachment content");
				const verified = (() => {
					try {
						return fstatSync(source.file_descriptor);
					} finally {
						closeSync(source.file_descriptor);
					}
				})();
				const location = getArtifactSync(context.db, part.artifact_id)?.storage_path;
				if (!location) continue;
				const fallback = part.type === "image" ? "image." + part.mime.slice(6) : "file.bin";
				const safe = sanitizeAttachmentFilename(part.filename, fallback);
				const base = /^[a-z]:/i.test(safe) || safe.toLowerCase() === ".nimblings" ? fallback : safe;
				let path = base;
				for (let i = 1; names.has(path.normalize("NFC").toLowerCase()); i++) path = siblingName(base, String(i));
				names.add(path.normalize("NFC").toLowerCase());
				entries.push({
					path,
					size: BigInt(part.size_bytes),
					async *open() {
						const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
						try {
							const current = await file.stat();
							if (
								!current.isFile() ||
								current.nlink !== 1 ||
								current.ino !== verified.ino ||
								current.dev !== verified.dev ||
								current.size !== verified.size ||
								current.mtimeMs !== verified.mtimeMs ||
								current.ctimeMs !== verified.ctimeMs
							)
								throw new Error("Attachment changed during download");
							for (let at = 0; at < part.size_bytes; ) {
								signal.throwIfAborted();
								const data = Buffer.allocUnsafe(Math.min(part.size_bytes - at, 256 * 1024));
								const { bytesRead } = await file.read(data, 0, data.length, at);
								if (!bytesRead) throw new Unavailable();
								at += bytesRead;
								yield data.subarray(0, bytesRead);
							}
						} finally {
							await file.close();
						}
					},
				});
			}
			if (!entries.length) throw new Unavailable();
			return entries;
		});
	} catch (error) {
		if (error instanceof Unavailable) reject(410, "attachment_content_missing");
		else reject(500, "artifact_stored_fact_invalid");
	}
}
