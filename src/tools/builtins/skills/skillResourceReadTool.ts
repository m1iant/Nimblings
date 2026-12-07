import {
	SKILL_RESOURCE_READ_TOOL_DESCRIPTION,
} from "../../../prompts";
import type { JsonValue } from "../../../core";
import { boundedUtf8TextPreview } from "../../outputPayloadPolicy";
import { SKILL_RESOURCE_READ_TOOL_ID } from "../../toolIds";
import type { ToolExecutionContext, ToolHandler } from "../../types";
import {
	skillResourceRevisionId,
	skillRevisionId,
} from "./skillRevisionIds";
import { objectArg, optionalString, requiredString, toolInputError } from "../toolInputReaders";
import { toolFailure } from "../toolActionResult";

export { SKILL_RESOURCE_READ_TOOL_ID } from "../../toolIds";

const DEFAULT_PREVIEW_BYTES = 16 * 1024;

export type SkillResourceReadRequest = {
	name: string;
	relative_path: string;
	expected_content_hash?: string;
};

export type SkillResourceReadCapabilityResult =
	| {
			ok: true;
			skill_name: string;
			resource_kind?: string;
			relative_path: string;
			content_hash: string;
			skill_revision_id?: string;
			skill_content_hash?: string;
			skill_resource_revision_id?: string;
			size_bytes: number;
			mime: string;
			content: JsonValue;
			text?: string;
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured?: JsonValue;
	  };

export type SkillResourceReadCapability = (
	input: SkillResourceReadRequest,
	context: ToolExecutionContext,
) =>
	| Promise<SkillResourceReadCapabilityResult>
	| SkillResourceReadCapabilityResult;

export type CreateSkillResourceReadToolHandlersInput = {
	readSkillResource: SkillResourceReadCapability;
};

export function createSkillResourceReadToolHandlers(
	input: CreateSkillResourceReadToolHandlersInput,
): ToolHandler<SkillResourceReadRequest>[] {
	return [skillResourceReadHandler(input.readSkillResource)];
}

export function skillResourceReadHandler(
	readSkillResource: SkillResourceReadCapability,
): ToolHandler<SkillResourceReadRequest> {
	return {
		spec: {
			tool_id: SKILL_RESOURCE_READ_TOOL_ID,
			display_name: "Read Skill Resource",
			description:
				SKILL_RESOURCE_READ_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: ["name", "relative_path"],
				properties: {
					name: { type: "string" },
					relative_path: { type: "string" },
					expected_content_hash: { type: "string" },
				},
				additionalProperties: false,
			},
			kind: "skill_loader",
			mutating: false,
			spec_hash: "skillResourceRead",
			source: { component: "skills", ref: "skill.resource.read" },
			annotations: { read_only: true, mutating: false },
		},
		validate(value) {
			const record = objectArg(value, SKILL_RESOURCE_READ_TOOL_ID);
			const relativePath = requiredString(
				record,
				"relative_path",
				SKILL_RESOURCE_READ_TOOL_ID,
				{ trim: true },
			);
			assertSafeRelativePath(relativePath);
			return {
				name: requiredString(record, "name", SKILL_RESOURCE_READ_TOOL_ID, { trim: true }),
				relative_path: relativePath,
				expected_content_hash: optionalString(
					record,
					"expected_content_hash",
					SKILL_RESOURCE_READ_TOOL_ID,
					{ trim: true },
				),
			};
		},
		async execute(request, context) {
			const result = await readSkillResource(request, context);
			if (!result.ok) {
				return toolFailure(result.code, result.message, result.structured);
			}

			if (
				request.expected_content_hash &&
				request.expected_content_hash !== result.content_hash
			) {
				return toolFailure(
					"skill_resource_hash_mismatch",
					`Skill resource hash mismatch for ${result.skill_name}:${result.relative_path}.`,
					{
						kind: "skill.resource_read",
						skill_name: result.skill_name,
						relative_path: result.relative_path,
						expected_content_hash: request.expected_content_hash,
						actual_content_hash: result.content_hash,
					},
				);
			}

			const text = textualContent(result);
			const preview =
				text !== undefined
					? boundedUtf8TextPreview(text, DEFAULT_PREVIEW_BYTES)
					: undefined;
			const revisionId =
				result.skill_revision_id ??
				skillRevisionId({
					skillName: result.skill_name,
					contentHash: result.skill_content_hash,
				});
			const resourceRevisionId =
				result.skill_resource_revision_id ??
				skillResourceRevisionId({
					skillRevisionId: revisionId,
					relativePath: result.relative_path,
					contentHash: result.content_hash,
				});
			const resourceKind = result.resource_kind === "asset" ? "asset" : "reference";
			const structured: Record<string, JsonValue> = {
				kind: "skill.resource_read",
				skill_resource_revision_id: resourceRevisionId,
				skill_revision_id: revisionId,
				skill_name: result.skill_name,
				relative_path: result.relative_path,
				content_hash: result.content_hash,
				size_bytes: result.size_bytes,
				mime: result.mime,
			};
			structured.resource_kind = resourceKind;
			if (preview) {
				structured.preview = preview.text;
				structured.truncated = preview.truncated;
			}
			return {
				ok: true,
				summary: `Read skill resource ${result.skill_name}:${result.relative_path}.`,
				modelText: preview?.text,
				structured,
			};
		},
	};
}

function textualContent(
	result: Extract<SkillResourceReadCapabilityResult, { ok: true }>,
): string | undefined {
	if (result.text !== undefined) return result.text;
	if (typeof result.content !== "string") return undefined;
	if (!isTextMime(result.mime)) return undefined;
	return result.content;
}

function isTextMime(mime: string): boolean {
	return (
		mime.startsWith("text/") ||
		mime === "application/json" ||
		mime.endsWith("+json") ||
		mime === "application/xml" ||
		mime.endsWith("+xml") ||
		mime === "application/javascript" ||
		mime === "application/typescript"
	);
}

function assertSafeRelativePath(relativePath: string): void {
	if (
		relativePath.startsWith("/") ||
		relativePath.startsWith("\\") ||
		/^[A-Za-z]:[\\/]/.test(relativePath)
	) {
		throw toolInputError(
			`${SKILL_RESOURCE_READ_TOOL_ID} relative_path must be relative.`,
		);
	}
	const parts = relativePath.split(/[\\/]/);
	if (
		parts.length === 0 ||
		parts.some((part) => part.length === 0 || part === "." || part === "..")
	) {
		throw toolInputError(
			`${SKILL_RESOURCE_READ_TOOL_ID} relative_path must not contain empty, current, or parent path segments.`,
		);
	}
}
