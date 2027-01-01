import {
	FILE_READ_TOOL_DESCRIPTION,
	FILE_UPDATE_TOOL_DESCRIPTION,
	FILE_WRITE_TOOL_DESCRIPTION,
} from "../../prompts";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { editDistance, type JsonValue } from "../../core";
import { readBoundedUtf8File } from "./filesystemRead";
import {
	FILE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
} from "../toolIds";
import type { ToolHandler, ToolResult } from "../types";
import {
	type FileReadInput,
	type FileSystemToolHandlersInput,
	type FileUpdateInput,
	type FileWriteInput,
	type TextReplacement,
	readExistingFile,
	replayMutationPathFailure,
	resolveFileReadAccessTarget,
	resolveFileMutationAccessTarget,
	sha256,
	validateFileReadInput,
	validateFileUpdateInput,
	validateFileWriteInput,
	filePathPolicyFailure,
	storeFileDiff,
} from "./filesystemToolSupport";
import { virtualPath } from "./virtualPath";
import { attachmentFailure } from "./attachmentList";
import { toolFailure } from "./toolActionResult";

export function fileReadHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<FileReadInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: FILE_READ_TOOL_ID,
			display_name: "Read File",
			description:
				FILE_READ_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				properties: {
					artifact_id: { type: "string" },
					path: { type: "string" },
					cwd: { type: "string" },
					start_line: { type: "integer" },
					start_byte: { type: "integer", minimum: 0 },
					expected_sha256: { type: "string" },
					max_lines: { type: "integer" },
					max_bytes: { type: "integer" },
				},
				additionalProperties: false,
			},
			kind: "file",
			spec_hash: "fileRead",
			annotations: { read_only: true, mutating: false },
		},
		validate: validateFileReadInput,
		async execute(readInput, context) {
			if ("artifact_id" in readInput) {
				if (!context.attachments) return attachmentFailure();
				try {
					const source = await context.attachments.open(readInput.artifact_id);
					return await readBoundedUtf8File(source.metadata.filename, readInput, context.cancellation, source);
				} catch (error) { return attachmentFailure(error); }
			}
			const absolutePath =
				virtualPath(readInput, context) ??
				resolveFileReadAccessTarget(readInput, input).path;
			if (typeof absolutePath !== "string") return absolutePath;
			const denied = await filePathPolicyFailure(
				context,
				"read",
				absolutePath,
				input,
			);
			if (denied) return denied;
			return readBoundedUtf8File(absolutePath, readInput, context.cancellation);
		},
	};
}

export function fileWriteHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<FileWriteInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: FILE_WRITE_TOOL_ID,
			display_name: "Write File",
			description:
				FILE_WRITE_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: ["path", "content"],
				properties: {
					path: { type: "string" },
					cwd: { type: "string" },
					content: { type: "string" },
					create_dirs: { type: "boolean" },
					overwrite: { type: "boolean" },
					expected_sha256: { type: "string" },
				},
				additionalProperties: false,
			},
			kind: "file",
			mutating: true,
			spec_hash: "fileWrite",
			annotations: { read_only: false, mutating: true },
		},
		validate: validateFileWriteInput,
		async execute(writeInput, context) {
			const resolved =
				virtualPath(writeInput, context, true) ??
				(await resolveMutationTarget(writeInput, input));
			if (typeof resolved !== "string") return resolved;
			const absolutePath = resolved;
			const writeDenied = await filePathPolicyFailure(context, "write", absolutePath, input);
			if (writeDenied) return writeDenied;
			const before = await readExistingFile(absolutePath);
			if (before.exists && !before.isFile) {
				return toolFailure(
					"file_not_regular",
					`Not a regular file: ${absolutePath} (a directory or special file).`,
					{
						path: absolutePath,
						exists: true,
					},
				);
			}
			if (before.exists && !writeInput.overwrite) {
				return toolFailure(
					"file_exists",
					`File already exists: ${absolutePath}. Pass overwrite: true to replace it, or use tool:file.update for a targeted change.`,
					{
						path: absolutePath,
						exists: true,
					},
				);
			}
			if (
				writeInput.expected_sha256 &&
				writeInput.expected_sha256 !== before.sha256
			) {
				return hashMismatchFailure(absolutePath, before.exists, writeInput.expected_sha256, before.sha256);
			}

			if (writeInput.create_dirs) {
				await mkdir(dirname(absolutePath), { recursive: true });
			}
			try {
				await writeFile(absolutePath, writeInput.content, "utf8");
			} catch (error) {
				return toolFailure(
					"file_write_failed",
					error instanceof Error ? error.message : "File write failed.",
					{ path: absolutePath },
				);
			}
			const afterBuffer = Buffer.from(writeInput.content, "utf8");
			const afterHash = sha256(afterBuffer);
			const structured: Record<string, JsonValue> = {
				path: absolutePath,
				created: !before.exists,
				bytes_written: afterBuffer.byteLength,
				after_hash: afterHash,
			};
			if (before.sha256) structured.before_hash = before.sha256;
			const diff = await storeFileDiff(context, {
				role: "tool.file.write.diff",
				path: absolutePath,
				beforeText: before.text ?? "",
				afterText: writeInput.content,
			});
			attachDiff(structured, diff);
			return {
				ok: true,
				summary: `Wrote ${afterBuffer.byteLength} byte(s) to ${absolutePath}.`,
				modelText: `Wrote ${afterBuffer.byteLength} byte(s) to ${absolutePath}.`,
				structured,
				contentRefs: diff.diff_artifact_id
					? [diff.diff_artifact_id]
					: undefined,
			};
		},
	};
}

export function fileUpdateHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<FileUpdateInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: FILE_UPDATE_TOOL_ID,
			display_name: "Update File",
			description:
				FILE_UPDATE_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: ["path", "replacements"],
				properties: {
					path: { type: "string" },
					cwd: { type: "string" },
					replacements: {
						type: "array",
						items: {
							type: "object",
							required: ["old_text", "new_text"],
							properties: {
								old_text: { type: "string" },
								new_text: { type: "string" },
								replace_all: { type: "boolean" },
							},
							additionalProperties: false,
						},
					},
					expected_sha256: { type: "string" },
				},
				additionalProperties: false,
			},
			kind: "file",
			mutating: true,
			spec_hash: "fileUpdate",
			annotations: { read_only: false, mutating: true },
		},
		validate: validateFileUpdateInput,
		async execute(updateInput, context) {
			const resolved =
				virtualPath(updateInput, context, true) ??
				(await resolveMutationTarget(updateInput, input));
			if (typeof resolved !== "string") return resolved;
			const absolutePath = resolved;
			const updateDenied = await filePathPolicyFailure(context, "write", absolutePath, input);
			if (updateDenied) return updateDenied;
			const before = await readExistingFile(absolutePath);
			if (!before.exists) {
				return toolFailure(
					"file_not_found",
					`File not found: ${absolutePath}. Check the path (a relative path resolves against cwd) or locate the file with tool:search.glob.`,
					{
						path: absolutePath,
						exists: false,
					},
				);
			}
			if (!before.isFile || before.text === undefined) {
				return toolFailure(
					"file_not_regular",
					`Not a regular file: ${absolutePath} (a directory or special file).`,
					{
						path: absolutePath,
						exists: true,
					},
				);
			}
			if (
				updateInput.expected_sha256 &&
				updateInput.expected_sha256 !== before.sha256
			) {
				return hashMismatchFailure(absolutePath, true, updateInput.expected_sha256, before.sha256);
			}

			const updated = applyReplacements(before.text, updateInput.replacements);
			if (!updated.ok) return updated.failure;

			try {
				await writeFile(absolutePath, updated.text, "utf8");
			} catch (error) {
				return toolFailure(
					"file_update_failed",
					error instanceof Error ? error.message : "File update failed.",
					{ path: absolutePath },
				);
			}
			const afterBuffer = Buffer.from(updated.text, "utf8");
			const afterHash = sha256(afterBuffer);
			const beforeHash =
				before.sha256 ?? sha256(Buffer.from(before.text, "utf8"));
			const structured: Record<string, JsonValue> = {
				path: absolutePath,
				replacement_count: updateInput.replacements.length,
				changed_ranges: updated.changedRanges,
				before_hash: beforeHash,
				after_hash: afterHash,
			};
			const diff = await storeFileDiff(context, {
				role: "tool.file.update.diff",
				path: absolutePath,
				beforeText: before.text,
				afterText: updated.text,
			});
			attachDiff(structured, diff);
			return {
				ok: true,
				summary: `Applied ${updated.changedRanges.length} replacement(s) to ${absolutePath}.`,
				modelText: `Applied ${updated.changedRanges.length} replacement(s) to ${absolutePath}.`,
				structured,
				contentRefs: diff.diff_artifact_id
					? [diff.diff_artifact_id]
					: undefined,
			};
		},
	};
}

/** The current line most like the first line of old_text, so the model sees what the file actually says there. */
function closestLineHint(text: string, oldText: string): string {
	const wanted = oldText.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
	if (!wanted) return "";
	const lines = text.split(/\r?\n/);
	let best: { index: number; score: number } | undefined;
	lines.forEach((line, index) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		const score = trimmed.includes(wanted) || wanted.includes(trimmed) ? 0 : editDistance(trimmed.slice(0, 120), wanted.slice(0, 120));
		if (!best || score < best.score) best = { index, score };
	});
	if (!best || best.score > Math.max(8, Math.floor(wanted.length * 0.6))) return "";
	const shown = lines[best.index]?.trim() ?? "";
	return ` Closest current line ${best.index + 1}: ${JSON.stringify(shown.length > 120 ? `${shown.slice(0, 117)}...` : shown)}.`;
}

const MATCH_COUNT_LIMIT = 1000;

/**
 * 1-based start lines of the places old_text matches, overlapping matches included, so an ambiguous target is
 * never edited. Counting stops at MATCH_COUNT_LIMIT: past that the answer is the same and a pathological file
 * (one repeated character) would otherwise cost length × old_text work.
 */
function matchLineNumbers(text: string, oldText: string): number[] {
	const lines: number[] = [];
	let line = 1;
	let counted = 0;
	for (let start = text.indexOf(oldText); start !== -1 && lines.length < MATCH_COUNT_LIMIT; start = text.indexOf(oldText, start + 1)) {
		for (; counted < start; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
		lines.push(line);
	}
	return lines;
}

async function resolveMutationTarget(
	target: Pick<FileWriteInput, "path" | "cwd">,
	input: FileSystemToolHandlersInput,
): Promise<string | ToolResult> {
	try {
		return (await resolveFileMutationAccessTarget(target, input)).path;
	} catch {
		if (input.replayMutationBoundary) {
			return replayMutationPathFailure();
		}
		throw new Error("File mutation path resolution failed.");
	}
}

function hashMismatchFailure(
	absolutePath: string,
	exists: boolean,
	expectedSha256: string,
	actualSha256: string | undefined,
): ToolResult {
	const structured: Record<string, JsonValue> = {
		path: absolutePath,
		exists,
		expected_sha256: expectedSha256,
	};
	if (actualSha256) structured.actual_sha256 = actualSha256;
	return toolFailure(
		"file_hash_mismatch",
		`File hash mismatch for ${absolutePath}: the file changed since the hash you supplied. Read it again with tool:file.read to get the current sha256, then retry.`,
		structured,
	);
}

function attachDiff(
	structured: Record<string, JsonValue>,
	diff: { diff_inline?: string; diff_artifact_id?: string },
): void {
	if (diff.diff_inline) structured.diff_inline = diff.diff_inline;
	if (diff.diff_artifact_id) {
		structured.diff_artifact_id = diff.diff_artifact_id;
	}
}

function applyReplacements(
	text: string,
	replacements: TextReplacement[],
):
	| {
			ok: true;
			text: string;
			changedRanges: {
				replacement_index: number;
				occurrence: number;
				start_offset: number;
				old_length: number;
				new_length: number;
			}[];
	  }
	| { ok: false; failure: ToolResult } {
	let current = text;
	const changedRanges: {
		replacement_index: number;
		occurrence: number;
		start_offset: number;
		old_length: number;
		new_length: number;
	}[] = [];

	for (const [replacementIndex, replacement] of replacements.entries()) {
		if (!replacement.replace_all) {
			const lines = matchLineNumbers(current, replacement.old_text);
			if (lines.length > 1) {
				const shown = lines.slice(0, 5).join(", ") + (lines.length > 5 ? ", ..." : "");
				const count = lines.length < MATCH_COUNT_LIMIT ? `${lines.length} times` : `at least ${MATCH_COUNT_LIMIT} times`;
				// Earlier replacements of this call already changed the text these lines count in.
				const where = changedRanges.length > 0 ? "the file as changed by the earlier replacements of this call" : "the current file";
				return {
					ok: false,
					failure: toolFailure(
						"file_update_text_not_unique",
						`Replacement ${replacementIndex} old_text occurs ${count} in ${where} (lines ${shown}). Include more surrounding lines so it matches exactly one place, or set replace_all to change every occurrence. Nothing was written.`,
						{
							replacement_index: replacementIndex,
							applied_replacements: changedRanges.length,
							occurrences: lines.length,
						},
					),
				};
			}
		}
		let searchFrom = 0;
		let occurrence = 0;
		let found = false;
		while (true) {
			const start = current.indexOf(replacement.old_text, searchFrom);
			if (start === -1) break;
			found = true;
			occurrence += 1;
			current =
				current.slice(0, start) +
				replacement.new_text +
				current.slice(start + replacement.old_text.length);
			changedRanges.push({
				replacement_index: replacementIndex,
				occurrence,
				start_offset: start,
				old_length: replacement.old_text.length,
				new_length: replacement.new_text.length,
			});
			if (!replacement.replace_all) break;
			searchFrom = start + replacement.new_text.length;
		}
		if (!found) {
			return {
				ok: false,
				failure: toolFailure(
					"file_update_text_not_found",
					`Replacement ${replacementIndex} old_text was not found in the current file.${closestLineHint(current, replacement.old_text)} Read that range with tool:file.read and copy old_text exactly, including whitespace and line breaks.`,
					{
						replacement_index: replacementIndex,
						applied_replacements: changedRanges.length,
					},
				),
			};
		}
	}

	return { ok: true, text: current, changedRanges };
}
