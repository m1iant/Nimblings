import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { JsonValue } from "../../core";
import type { ToolCancellationToken, ToolResult } from "../types";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type FileReadInput } from "./filesystemToolSupport";
import { toolFailure } from "./toolActionResult";

/** Hash/count in chunks, retaining only one bounded output window. Own the FileHandle without a stream:
 * Bun 1.3.11 leaks its native descriptor when a stream and FileHandle share close ownership. */
export async function readBoundedUtf8File(path: string, input: FileReadInput, cancellation?: ToolCancellationToken): Promise<ToolResult> {
	const cancelled = (): ToolResult | undefined => cancellation?.aborted
		? toolFailure(`tool_${cancellation.reason ?? "cancelled"}`, "File read stopped before completion.", { path })
		: undefined;
	if (cancellation?.aborted) return cancelled()!;
	let file: Awaited<ReturnType<typeof open>>;
	try { file = await open(path, "r"); }
	catch { return toolFailure("file_not_found", `File not found: ${path}. Check the path (a relative path resolves against cwd) or locate the file with tool:search.glob.`, { path, exists: false }); }
	try {
		if (cancellation?.aborted) return cancelled()!;
		const before = await file.stat();
		if (!before.isFile()) return toolFailure("file_not_regular", `Not a regular file: ${path} (a directory or special file). Use tool:search.glob to list what is inside.`, { path, exists: true });
		const maxBytes = Math.min(input.max_bytes, DEFAULT_MAX_BYTES);
		const maxLines = Math.min(input.max_lines, DEFAULT_MAX_LINES);
		const hash = createHash("sha256");
		let offset = 0, line = 1, previousCR = false;
		let startByte: number | undefined, startLine = input.start_line;
		let retained = 0;
		const parts: Buffer[] = [];
		const buffer = Buffer.allocUnsafe(DEFAULT_MAX_BYTES);
		while (true) {
			if (cancellation?.aborted) return cancelled()!;
			const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
			if (cancellation?.aborted) return cancelled()!;
			if (bytesRead === 0) break;
			const chunk = buffer.subarray(0, bytesRead);
			hash.update(chunk);
			let chunkStart = startByte === undefined ? undefined : 0;
			for (let index = 0; index < chunk.length; index++) {
				const byte = chunk.readUInt8(index);
				if (startByte === undefined && (input.start_byte !== undefined
					? offset + index === input.start_byte
					: line === input.start_line && !(previousCR && byte === 10))) {
					startByte = offset + index;
					startLine = line;
					chunkStart = index;
					if ((byte & 0xc0) === 0x80) return toolFailure("file_read_invalid_cursor", "start_byte must point to a UTF-8 character boundary.", { path, start_byte: startByte });
				}
				if (byte === 13 || (byte === 10 && !previousCR)) line++;
				previousCR = byte === 13;
			}
			if (chunkStart !== undefined && retained < maxBytes + 4) {
				const part = chunk.subarray(chunkStart, chunkStart + maxBytes + 4 - retained);
				// The read buffer is reused on the next iteration.
				parts.push(Buffer.from(part));
				retained += part.length;
			}
			offset += chunk.length;
		}
		const after = await file.stat();
		if (cancellation?.aborted) return cancelled()!;
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || offset !== after.size)
			return toolFailure("file_changed_during_read", "File changed while reading. Read the needed range again.", { path });
		const sourceHash = hash.digest("hex");
		if (input.expected_sha256 && input.expected_sha256 !== sourceHash)
			return toolFailure("file_hash_mismatch", "File changed since the prior read. Start a fresh read of the needed range.", { path, expected_sha256: input.expected_sha256, actual_sha256: sourceHash });
		if (input.start_byte !== undefined && input.start_byte > offset)
			return toolFailure("file_read_invalid_cursor", "start_byte is beyond the end of this file.", { path, size_bytes: offset });
		if (startByte === undefined) { startByte = offset; startLine = line; }
		if (input.start_byte === offset) startLine = line;
		const captured = Buffer.concat(parts, retained);
		let end = Math.min(maxBytes, captured.length);
		while (end > 0 && end < captured.length && (captured.readUInt8(end) & 0xc0) === 0x80) end--;
		// Do not split a CRLF delimiter across pages.
		if (end > 0 && captured[end - 1] === 13 && captured[end] === 10) end--;
		let selectedLines = 0;
		for (let index = 0; index < end; index++) {
			if (captured[index] !== 13 && captured[index] !== 10) continue;
			if (captured[index] === 13 && captured[index + 1] === 10) index++;
			selectedLines++;
			if (selectedLines === maxLines) { end = index + 1; break; }
		}
		if (end === 0 && startByte < offset)
			return toolFailure("file_read_byte_limit_too_small", "max_bytes cannot fit the next UTF-8 character or line delimiter. Request at least 4 bytes.", { path, effective_max_bytes: maxBytes });
		let preview: string;
		try { preview = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(captured.subarray(0, end)); }
		catch { return toolFailure("file_not_utf8", "The selected range is not valid UTF-8 text.", { path }); }
		const endByte = startByte + end;
		const rangeLines = preview.length === 0 ? 0 : preview.split(/\r\n|\n|\r/).length - (/\r$|\n$/.test(preview) ? 1 : 0);
		const truncated = startByte > 0 || endByte < offset;
		const structured: Record<string, JsonValue> = {
			path, exists: true, encoding: "utf8", size_bytes: offset, line_count: offset ? line : 0,
			range: { start_line: startLine, line_count: rangeLines, start_byte: startByte, end_byte: endByte },
			limits: { requested_max_bytes: input.max_bytes, effective_max_bytes: maxBytes,
				requested_max_lines: input.max_lines, effective_max_lines: maxLines },
			preview, truncated, sha256: sourceHash,
			...(endByte < offset ? { continuation: { start_byte: endByte, expected_sha256: sourceHash } } : {}),
		};
		return { ok: true, summary: `Read ${rangeLines} line(s) from ${path}${truncated ? " (truncated)" : ""}.`, modelText: preview, structured };
	} finally { await file.close(); }
}
