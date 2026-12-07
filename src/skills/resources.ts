import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { TextDecoder } from "node:util";

import { type JsonValue, assertJsonSafe } from "../core";
import type {
	ReadSkillResourceInput,
	ReadableSkillResourceKind,
	SkillDiagnostic,
	SkillResourceContent,
	SkillResourceReadResult,
	SkillResourceSummary,
} from "./types";
import { skillRevisionId } from "../tools";

export type SkillCatalogResourceReadRequest = {
	name: string;
	relative_path: string;
	expected_content_hash?: string;
};

export type SkillCatalogResourceReadCapabilityResult =
	| {
			ok: true;
			skill_name: string;
			skill_revision_id: string;
			resource_kind: ReadableSkillResourceKind;
			relative_path: string;
			content_hash: string;
			size_bytes: number;
			mime: string;
			content: JsonValue;
			text?: string;
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured: JsonValue;
	  };

export type SkillCatalogResourceReadCapability = (
	request: SkillCatalogResourceReadRequest,
) => Promise<SkillCatalogResourceReadCapabilityResult>;

export async function readSkillResource(
	input: ReadSkillResourceInput,
): Promise<SkillResourceReadResult> {
	const manifest = input.catalog.active_by_name[input.name];
	if (!manifest) {
		return failed("skill_not_found", `Skill not found: ${input.name}`, {
			skill_name: input.name,
		});
	}

	const normalized = normalizeResourcePath(input.relative_path);
	if (!normalized.ok) {
		return failed(
			"skill_resource_path_invalid",
			`Skill resource path is not a safe relative path: ${input.relative_path}`,
			{ skill_name: input.name, path: input.relative_path },
		);
	}

	const entry = manifest.resources.entries.find(
		(resource) => resource.relative_path === normalized.relative_path,
	);
	if (!entry) {
		return failed(
			"skill_resource_not_in_inventory",
			`Skill resource is not in the manifest inventory: ${normalized.relative_path}`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}

	const readableKind = readableResourceKind(entry);
	if (!readableKind) {
		return failed(
			"skill_resource_kind_denied",
			`Skill resource is not readable through this API: ${normalized.relative_path}`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}

	const absolutePath = resolve(manifest.skill_dir, normalized.relative_path);
	if (!isInside(manifest.skill_dir, absolutePath)) {
		return failed(
			"skill_resource_path_invalid",
			`Skill resource path escapes the skill directory: ${normalized.relative_path}`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}

	const fileStat = await stat(absolutePath).catch(() => undefined);
	if (!fileStat) {
		return failed(
			"skill_resource_missing",
			`Skill resource is missing from disk: ${normalized.relative_path}`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}
	if (!fileStat.isFile()) {
		return failed(
			"skill_resource_not_file",
			`Skill resource is not a file: ${normalized.relative_path}`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}

	const bytes = await readFile(absolutePath);
	const contentHash = sha256(bytes);
	if (
		input.expected_content_hash &&
		input.expected_content_hash !== contentHash
	) {
		return failed(
			"skill_resource_hash_mismatch",
			`Skill resource ${normalized.relative_path} content hash did not match expected hash.`,
			{ skill_name: input.name, path: normalized.relative_path },
		);
	}

	const mime = mimeForPath(normalized.relative_path, readableKind);
	return {
		ok: true,
		resource: {
			name: manifest.name,
			kind: readableKind,
			relative_path: normalized.relative_path,
			size_bytes: bytes.byteLength,
			content_hash: contentHash,
			mime,
			content: resourceContent(bytes, mime, readableKind),
		},
	};
}

export function createSkillCatalogResourceReadCapability(input: {
	catalog: ReadSkillResourceInput["catalog"];
}): SkillCatalogResourceReadCapability {
	return async (request) => {
		const read = await readSkillResource({
			catalog: input.catalog,
			name: request.name,
			relative_path: request.relative_path,
			expected_content_hash: request.expected_content_hash,
		});
		if (!read.ok) return failedCapabilityResult(read.diagnostic);
		const content = capabilityContent(read.resource.content);
		const manifest = input.catalog.active_by_name[request.name];
		if (!manifest) {
			return failedCapabilityResult({
				code: "skill_not_found",
				message: `Skill not found: ${request.name}`,
				skill_name: request.name,
			});
		}
		return {
			ok: true,
			skill_name: read.resource.name,
			skill_revision_id: skillRevisionId({
				skillName: manifest.name,
				contentHash: manifest.content_hash,
			}),
			resource_kind: read.resource.kind,
			relative_path: read.resource.relative_path,
			content_hash: read.resource.content_hash,
			size_bytes: read.resource.size_bytes,
			mime: read.resource.mime,
			content: assertJsonSafe(content, "Skill resource content"),
			...(read.resource.content.encoding === "utf8"
				? { text: read.resource.content.text }
				: {}),
		};
	};
}

function capabilityContent(content: SkillResourceContent): JsonValue {
	if (content.encoding === "utf8") return content.text;
	return {
		encoding: "base64",
		bytes_base64: content.bytes_base64,
	};
}

function normalizeResourcePath(
	path: string,
): { ok: true; relative_path: string } | { ok: false } {
	if (
		path.length === 0 ||
		path.includes("\0") ||
		path.includes("\\") ||
		path.startsWith("/") ||
		/^[a-zA-Z]:\//.test(path) ||
		/^[a-zA-Z]:\\/.test(path)
	) {
		return { ok: false };
	}
	const segments = path.split("/");
	if (
		segments.some((segment) => !segment || segment === "." || segment === "..")
	) {
		return { ok: false };
	}
	return { ok: true, relative_path: segments.join("/") };
}

function readableResourceKind(
	entry: SkillResourceSummary,
): ReadableSkillResourceKind | undefined {
	if (
		entry.kind === "reference" &&
		entry.relative_path.startsWith("references/")
	) {
		return "reference";
	}
	if (entry.kind === "asset" && entry.relative_path.startsWith("assets/")) {
		return "asset";
	}
	return undefined;
}

function isInside(baseDir: string, targetPath: string): boolean {
	const relativePath = relative(resolve(baseDir), targetPath);
	return (
		relativePath === "" ||
		(!relativePath.startsWith("..") && !isAbsolute(relativePath))
	);
}

function resourceContent(
	bytes: Buffer,
	mime: string,
	kind: ReadableSkillResourceKind,
): SkillResourceContent {
	const text = decodeUtf8(bytes);
	if (text !== undefined && (kind === "reference" || isTextMime(mime))) {
		return { encoding: "utf8", text };
	}
	return { encoding: "base64", bytes_base64: bytes.toString("base64") };
}

function decodeUtf8(bytes: Buffer): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

function isTextMime(mime: string): boolean {
	return (
		mime.startsWith("text/") ||
		mime === "application/json" ||
		mime === "application/yaml" ||
		mime === "application/xml" ||
		mime === "image/svg+xml"
	);
}

function mimeForPath(
	relativePath: string,
	kind: ReadableSkillResourceKind,
): string {
	switch (extname(relativePath).toLowerCase()) {
		case ".css":
			return "text/css";
		case ".csv":
			return "text/csv";
		case ".gif":
			return "image/gif";
		case ".htm":
		case ".html":
			return "text/html";
		case ".jpeg":
		case ".jpg":
			return "image/jpeg";
		case ".js":
		case ".mjs":
		case ".cjs":
			return "text/javascript";
		case ".json":
			return "application/json";
		case ".md":
		case ".mdx":
			return "text/markdown";
		case ".pdf":
			return "application/pdf";
		case ".png":
			return "image/png";
		case ".svg":
			return "image/svg+xml";
		case ".ts":
		case ".tsx":
			return "text/typescript";
		case ".txt":
			return "text/plain";
		case ".webp":
			return "image/webp";
		case ".yaml":
		case ".yml":
			return "application/yaml";
		default:
			return kind === "reference" ? "text/plain" : "application/octet-stream";
	}
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function failed(
	code: string,
	message: string,
	input: { skill_name: string; path?: string },
): SkillResourceReadResult {
	return {
		ok: false,
		diagnostic: diagnostic(code, message, input),
	};
}

function failedCapabilityResult(
	diagnostic: SkillDiagnostic,
): SkillCatalogResourceReadCapabilityResult {
	return {
		ok: false,
		code: diagnostic.code,
		message: diagnostic.message,
		structured: assertJsonSafe(
			{
				kind: "skill.resource_read_failed",
				code: diagnostic.code,
				message: diagnostic.message,
				...(diagnostic.path ? { path: diagnostic.path } : {}),
				...(diagnostic.skill_name ? { skill_name: diagnostic.skill_name } : {}),
			},
			"Skill resource read failure",
		),
	};
}

function diagnostic(
	code: string,
	message: string,
	input: { skill_name: string; path?: string },
): SkillDiagnostic {
	const manifestFields = {
		code,
		message,
		skill_name: input.skill_name,
		...(input.path ? { path: input.path } : {}),
	};
	return manifestFields;
}
