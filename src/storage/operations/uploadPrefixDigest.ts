import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

/** SHA256(previous digest bytes || chunk), starting with an empty prefix. */
export async function computeFilePrefixDigest(file: FileHandle, length: number, chunkSize: number) {
	if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || !Number.isSafeInteger(length) || length < 0)
		throw new RangeError("Invalid prefix bounds");
	let prev: Buffer = Buffer.alloc(0);
	const buffer = Buffer.allocUnsafe(Math.min(chunkSize, length));
	for (let position = 0; position < length; position += chunkSize) {
		const target = Math.min(chunkSize, length - position);
		for (let filled = 0; filled < target; ) {
			const { bytesRead } = await file.read(buffer, filled, target - filled, position + filled);
			if (!bytesRead) throw new Error("Incomplete upload prefix");
			filled += bytesRead;
		}
		prev = createHash("sha256").update(prev).update(buffer.subarray(0, target)).digest();
	}
	return prev.toString("hex");
}
