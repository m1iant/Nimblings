import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";

import { createTwoFilesPatch } from "diff";
import picomatch from "picomatch";

import type { JsonValue } from "../../core";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES, filePathRefusal, refusalWithAdvice } from "../../core";
import { writeToolArtifact } from "../outputPayloadPolicy";
import {
	ATTACHMENT_EXPORT_TOOL_ID,
	FILE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	IMAGE_READ_TOOL_ID,
} from "../toolIds";
import type { ToolExecutionContext, ToolResult } from "../types";
import { targetsRuntimeStorage, targetsControlDirectory, fileActionPolicyAllowsRealPath, fileActionPolicyAllowsPath, fileActionPolicyDeniedPatterns } from "./filePathPolicy";
import {
	objectArg,
	optionalBoolean,
	optionalNonNegativeInteger,
	optionalPositiveInteger,
	optionalString,
	requiredRawString,
	requiredString,
} from "./toolInputReaders";
import { managedAccess } from "./virtualPath";
import { toolFailure } from "./toolActionResult";

export const DEFAULT_MAX_BYTES = 64 * 1024;
export const DEFAULT_MAX_LINES = 2_000;
export const DEFAULT_MAX_GLOB_RESULTS = 100;
export const MAX_GLOB_RESULTS = 1_000;
export const MAX_INLINE_FILE_DIFF_BYTES = MAX_INLINE_OUTPUT_PAYLOAD_BYTES;

export type FileSystemToolHandlersInput = {
	defaultCwd?: string;
	replayMutationBoundary?: ReplayFileMutationBoundary;
	/**
	 * Whether the model that made this call reads images; undefined when the
	 * caller is not a model call or the host cannot tell.
	 */
	modelAcceptsImages?: (context: ToolExecutionContext) => boolean | undefined;
};

export type ReplayFileMutationBoundary = Readonly<{
	resolveMutationPath(
		input: Readonly<{
			path: string;
			cwd: string | undefined;
			default_cwd: string | undefined;
		}>,
	): Promise<string>;
	resolveSearchCwd(
		input: Readonly<{ cwd: string | undefined }>,
	): Promise<string>;
}>;

export type TextReplacement = {
	old_text: string;
	new_text: string;
	replace_all: boolean;
};

export type FileReadInput = ImageReadInput & {
	start_line: number;
	max_lines: number;
	max_bytes: number;
	start_byte?: number;
	expected_sha256?: string;
};

export type FileWriteInput = {
	path: string;
	cwd?: string;
	content: string;
	create_dirs: boolean;
	overwrite: boolean;
	expected_sha256?: string;
};

export type FileUpdateInput = {
	path: string;
	cwd?: string;
	replacements: TextReplacement[];
	expected_sha256?: string;
};

export type FileAccessAction = "read" | "write" | "delete";

export type FileAccessTarget = Readonly<{
	path: string;
	action: FileAccessAction;
}>;

export type FileToolAccessPlan = Readonly<{
	targets: readonly FileAccessTarget[];
}>;

export type ExistingTextFile = {
	exists: boolean;
	isFile: boolean;
	buffer?: Buffer;
	text?: string;
	sha256?: string;
};

export function resolvePath(
	path: string,
	cwd: string | undefined,
	input: FileSystemToolHandlersInput,
): string {
	const base = input.defaultCwd ?? process.cwd();
	return cwd ? resolve(base, cwd, path) : resolve(base, path);
}

export async function resolveMutationPath(
	path: string,
	cwd: string | undefined,
	input: FileSystemToolHandlersInput,
): Promise<string> {
	if (!input.replayMutationBoundary) return resolvePath(path, cwd, input);
	return input.replayMutationBoundary.resolveMutationPath({
		path,
		cwd,
		default_cwd: input.defaultCwd,
	});
}

export function validateFileReadInput(value: JsonValue): FileReadInput {
	const record = objectArg(value, FILE_READ_TOOL_ID);
	const startByte = record.start_byte === undefined ? undefined : optionalNonNegativeInteger(record, "start_byte", 0);
	const expectedHash = optionalString(record, "expected_sha256", FILE_READ_TOOL_ID);
	if ((startByte !== undefined && (!expectedHash || record.start_line !== undefined)) ||
		(expectedHash !== undefined && !/^[a-f0-9]{64}$/i.test(expectedHash))) {
		throw { code: "tool_input_invalid", message: "start_byte requires expected_sha256 (64 hexadecimal characters) and cannot be combined with start_line.", retryable: false };
	}
	return {
		...readLocator(record, FILE_READ_TOOL_ID),
		start_line: optionalPositiveInteger(record, "start_line", 1),
		max_lines: optionalPositiveInteger(record, "max_lines", DEFAULT_MAX_LINES),
		max_bytes: optionalPositiveInteger(record, "max_bytes", DEFAULT_MAX_BYTES),
		...(startByte !== undefined ? { start_byte: startByte } : {}),
		...(expectedHash ? { expected_sha256: expectedHash.toLowerCase() } : {}),
	};
}

export type ImageReadInput = { path: string; cwd?: string } | { artifact_id: string };
function readLocator(record: Record<string, JsonValue>, id: string): ImageReadInput {
	if ("artifact_id" in record) {
		if ("path" in record || "cwd" in record)
			throw { code: "tool_input_invalid", message: "Provide either path (with optional cwd) or artifact_id.", retryable: false };
		return { artifact_id: requiredString(record, "artifact_id", id) };
	}
	return { path: requiredString(record, "path", id), cwd: optionalString(record, "cwd", id) };
}

export function validateImageReadInput(value: JsonValue): ImageReadInput {
	const record = objectArg(value, IMAGE_READ_TOOL_ID);
	return readLocator(record, IMAGE_READ_TOOL_ID);
}

export function validateFileWriteInput(value: JsonValue): FileWriteInput {
	const record = objectArg(value, FILE_WRITE_TOOL_ID);
	return {
		path: requiredString(record, "path", FILE_WRITE_TOOL_ID),
		cwd: optionalString(record, "cwd", FILE_WRITE_TOOL_ID),
		content: requiredRawString(record, "content", FILE_WRITE_TOOL_ID),
		create_dirs: optionalBoolean(record, "create_dirs", false),
		overwrite: optionalBoolean(record, "overwrite", true),
		expected_sha256: optionalString(
			record,
			"expected_sha256",
			FILE_WRITE_TOOL_ID,
		),
	};
}

export function validateFileUpdateInput(value: JsonValue): FileUpdateInput {
	const record = objectArg(value, FILE_UPDATE_TOOL_ID);
	return {
		path: requiredString(record, "path", FILE_UPDATE_TOOL_ID),
		cwd: optionalString(record, "cwd", FILE_UPDATE_TOOL_ID),
		replacements: requiredReplacements(record),
		expected_sha256: optionalString(
			record,
			"expected_sha256",
			FILE_UPDATE_TOOL_ID,
		),
	};
}

export function resolveFileReadAccessTarget(
	readInput: { path: string; cwd?: string },
	input: FileSystemToolHandlersInput,
): FileAccessTarget {
	return {
		path: resolvePath(readInput.path, readInput.cwd, input),
		action: "read",
	};
}

/** file.write and file.update resolve their target the same way. */
export async function resolveFileMutationAccessTarget(
	target: Pick<FileWriteInput | FileUpdateInput, "path" | "cwd">,
	input: FileSystemToolHandlersInput,
): Promise<FileAccessTarget> {
	return {
		path: await resolveMutationPath(target.path, target.cwd, input),
		action: "write",
	};
}

export async function resolveFileToolAccessPlan(
	toolId: string,
	value: JsonValue,
	input: FileSystemToolHandlersInput,
): Promise<FileToolAccessPlan | undefined> {
	if (toolId === IMAGE_READ_TOOL_ID || toolId === FILE_READ_TOOL_ID) {
		const read = toolId === IMAGE_READ_TOOL_ID ? validateImageReadInput(value) : validateFileReadInput(value);
		return { targets: "artifact_id" in read ? [] : [resolveFileReadAccessTarget(read, input)] };
	}
	if (toolId === ATTACHMENT_EXPORT_TOOL_ID) {
		const args = objectArg(value, toolId);
		return { targets: [await resolveFileMutationAccessTarget({
			path: requiredString(args, "path", toolId), cwd: optionalString(args, "cwd", toolId),
		}, input)] };
	}
	if (toolId === FILE_WRITE_TOOL_ID) {
		return {
			targets: [
				await resolveFileMutationAccessTarget(
					validateFileWriteInput(value),
					input,
				),
			],
		};
	}
	if (toolId === FILE_UPDATE_TOOL_ID) {
		return {
			targets: [
				await resolveFileMutationAccessTarget(
					validateFileUpdateInput(value),
					input,
				),
			],
		};
	}
	return undefined;
}

export function replayMutationPathFailure(): ToolResult {
	return toolFailure(
		"replay_file_path_not_allowed",
		"Replay File mutation path is outside the owned workspace.",
	);
}

export function requiredReplacements(
	record: Record<string, JsonValue>,
): TextReplacement[] {
	const value = record.replacements;
	if (!Array.isArray(value) || value.length === 0) {
		throw {
			code: "tool_input_invalid",
			message: `${FILE_UPDATE_TOOL_ID} requires at least one replacement.`,
			retryable: false,
		};
	}
	return value.map((item, index) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw {
				code: "tool_input_invalid",
				message: `${FILE_UPDATE_TOOL_ID} replacement ${index} must be an object.`,
				retryable: false,
			};
		}
		const replacement = item as Record<string, JsonValue>;
		return {
			old_text: requiredString(
				replacement,
				"old_text",
				`${FILE_UPDATE_TOOL_ID} replacement ${index}`,
			),
			new_text: requiredRawString(
				replacement,
				"new_text",
				`${FILE_UPDATE_TOOL_ID} replacement ${index}`,
			),
			replace_all: optionalBoolean(replacement, "replace_all", false),
		};
	});
}

export async function readExistingFile(
	absolutePath: string,
): Promise<ExistingTextFile> {
	try {
		const fileStat = await stat(absolutePath);
		if (!fileStat.isFile()) return { exists: true, isFile: false };
		const buffer = await readFile(absolutePath);
		return {
			exists: true,
			isFile: true,
			buffer,
			text: buffer.toString("utf8"),
			sha256: sha256(buffer),
		};
	} catch {
		return { exists: false, isFile: false };
	}
}

export function sha256(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

export async function storeFileDiff(
	context: ToolExecutionContext,
	input: {
		role: string;
		path: string;
		beforeText: string;
		afterText: string;
	},
): Promise<{
	diff_inline?: string;
	diff_artifact_id?: string;
}> {
	if (input.beforeText === input.afterText) return {};
	const diffText = createTwoFilesPatch(
		input.path,
		input.path,
		input.beforeText,
		input.afterText,
		"before",
		"after",
	);
	return storeRenderedFileDiff(context, { role: input.role, diffText });
}

export async function storeRenderedFileDiff(
	context: ToolExecutionContext,
	input: { role: string; diffText: string },
): Promise<{
	diff_inline?: string;
	diff_artifact_id?: string;
}> {
	const diffText = input.diffText;
	if (Buffer.byteLength(diffText, "utf8") <= MAX_INLINE_FILE_DIFF_BYTES) {
		return { diff_inline: diffText };
	}
	if (!context.writeArtifact) return {};
	const artifactId = await writeToolArtifact(context, {
		role: input.role,
		value: diffText,
		mime: "text/plain",
		forceFile: true,
	});
	return artifactId ? { diff_artifact_id: artifactId } : {};
}

export function createPathMatcher(pattern: string): (path: string) => boolean {
	const normalized = toPosixPath(pattern);
	const matchPath = picomatch(normalized, { dot: true });
	if (normalized.includes("/")) return (path) => matchPath(path);
	const matchName = picomatch(normalized, { dot: true });
	return (path) => matchPath(path) || matchName(basename(path));
}

/**
 * The refusal of a call whose path the caller's files policy does not allow, checked on the exact path the tool is
 * about to touch; undefined when it is allowed or no policy came with the call.
 */
export async function filePathPolicyFailure(
	context: ToolExecutionContext | undefined,
	action: "read" | "write",
	path: string,
	input: FileSystemToolHandlersInput,
): Promise<ToolResult | undefined> {
	if (action === "read" && await targetsRuntimeStorage(path))
		return toolFailure("file_read_denied", "Runtime storage is private. Use attachment.list and an accessible artifact_id.");
	if (action === "write") {
		if (await targetsControlDirectory(path)) {
			return toolFailure(
				"file_write_denied",
				"Cannot modify .nimblings with file tools. Use Settings, WebUI or the dedicated asset tools.",
				{ path, action },
			);
		}
		// A hard link has no canonical name that could prove its other aliases are outside .nimblings.
		const info = await stat(path).catch(() => undefined);
		if (info?.isFile() && info.nlink > 1) {
			return toolFailure("file_write_denied", "Cannot safely modify a hard-linked file because its other links cannot be verified outside .nimblings (use Settings or dedicated tools for .nimblings assets).", { path, action });
		}
	}
	const access = await managedAccess(context, path, action);
	if (access === "denied") {
		return toolFailure(`file_${action}_denied`, "Unsafe managed path or read-only inbox/spill. Write to @scratch/ or @run/out/.");
	}
	if (access === "allowed") return undefined;
	const policy = context?.effectivePolicy?.files[action];
	if (!policy || await fileActionPolicyAllowsRealPath(policy, path, { defaultCwd: input.defaultCwd ?? process.cwd() })) return undefined;
	const source = { effectivePolicy: context!.effectivePolicy!, nodeRunId: context!.provenance.node_run_id, refusalContext: context!.refusalContext };
	const base = { defaultCwd: input.defaultCwd ?? process.cwd() };
	const message = fileActionPolicyAllowsPath(policy, path, base)
		? refusalWithAdvice(source, `${action} ${path} because it resolves through a symbolic link outside the allowed ${action} paths`, "Choose a path whose real target is allowed, or say what you could not do.")
		: filePathRefusal(source, action, path, fileActionPolicyDeniedPatterns(policy, path, base));
	return toolFailure(
		`file_${action}_denied`,
		message,
		{ path, action },
	);
}

export function toPosixPath(path: string): string {
	return path.replaceAll("\\", "/").split(sep).join("/");
}
