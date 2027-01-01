import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AccessibleArtifactFile, ToolCancellationToken } from "../types";

export async function copyAttachmentAtomically(source: AccessibleArtifactFile, dest: string,
	overwrite: boolean, cancellation?: ToolCancellationToken, target: "managed" | "project" = "managed") {
	const parent = await lstat(dirname(dest));
	if (!parent.isDirectory()) throw new Error("Invalid destination directory");
	const tmp = join(dirname(dest), `.nimblings-${randomUUID()}.tmp`);
	const file = await open(tmp, "wx", 0o600);
	let publishedByRename = false;
	const check = () => {
		if (cancellation?.aborted) throw Object.assign(new Error("Cancelled"), { code: "tool_cancelled" });
	};
	try {
		try {
			const hash = createHash("sha256");
			const buffer = Buffer.allocUnsafe(128 * 1024);
			let size = 0;
			for (;;) {
				check();
				const count = await source.read(buffer);
				if (!count) break;
				size += count;
				hash.update(buffer.subarray(0, count));
				for (let written = 0; written < count;) {
					check();
					const { bytesWritten } = await file.write(buffer, written, count - written);
					if (!bytesWritten) throw new Error("Incomplete write");
					written += bytesWritten;
				}
			}
			if (size !== source.metadata.size_bytes || hash.digest("hex") !== source.metadata.sha256)
				throw Object.assign(new Error("Integrity failure"), { code: "attachment_content_invalid" });
			check();
			let mode = 0o600;
			if (target === "project") {
				const previous = overwrite ? await lstat(dest).catch(error => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				}) : undefined;
				if (previous && !previous.isFile()) throw new Error("Invalid destination");
				mode = previous ? previous.mode & 0o777 : 0o644;
			}
			await file.chmod(mode);
			await file.sync();
			const actual = await file.stat();
			const named = await lstat(tmp);
			const current = await lstat(dirname(dest));
			if (actual.ino !== named.ino || actual.dev !== named.dev || actual.nlink !== 1 ||
				current.ino !== parent.ino || current.dev !== parent.dev || !current.isDirectory())
				throw new Error("Destination changed during export");
		} finally { await file.close(); }
		check();
		if (overwrite) {
			await rename(tmp, dest);
			publishedByRename = true;
		} else await link(tmp, dest);
	} finally {
		if (!publishedByRename) await unlink(tmp);
	}
}
