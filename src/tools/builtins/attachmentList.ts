import type { JsonValue } from "../../core";
import { ATTACHMENT_LIST_TOOL_DESCRIPTION } from "../../prompts";
import { ATTACHMENT_LIST_TOOL_ID } from "../toolIds";
import type { AccessibleArtifactQuery, ToolHandler } from "../types";
import { objectArg, optionalPositiveInteger, optionalString, toolInputError } from "./toolInputReaders";
import { toolFailure } from "./toolActionResult";

const messages: Record<string, string> = {
	attachment_not_accessible: "No accessible attachment with this ID in this Session.",
	attachment_content_missing: "The original is missing or expired. Ask the user to upload it again.",
	attachment_content_invalid: "Attachment integrity verification failed.",
	attachment_too_large: "The attachment exceeds the allowed size.",
	attachment_cursor_invalid: "Invalid cursor. Restart the attachment search.",
};
export function attachmentFailure(error?: unknown) {
	const key = (error as { code?: string } | undefined)?.code ?? "attachment_not_accessible";
	const code = Object.hasOwn(messages, key) ? key : "attachment_content_invalid";
	return toolFailure(code, messages[code]!);
}

export function validateAttachmentListInput(value: JsonValue): AccessibleArtifactQuery {
	const r = objectArg(value, ATTACHMENT_LIST_TOOL_ID);
	const get = (key: string) => optionalString(r, key, ATTACHMENT_LIST_TOOL_ID);
	const source = get("source");
	const limit = optionalPositiveInteger(r, "limit", 20);
	if (limit > 100 || (source !== undefined && source !== "user" && source !== "all" && source !== "generated"))
		throw toolInputError("Choose user, generated or all and a limit from 1 to 100.");
	return { source, limit, query: get("query"), mime_prefix: get("mime_prefix"), conversation_id: get("conversation_id"), cursor: get("cursor") };
}

export function attachmentListHandler(): ToolHandler<AccessibleArtifactQuery> {
	return {
		spec: {
			tool_id: ATTACHMENT_LIST_TOOL_ID, display_name: "List Attachments", kind: "file",
			description: ATTACHMENT_LIST_TOOL_DESCRIPTION, spec_hash: "attachmentList",
			annotations: { read_only: true, mutating: false },
			input_schema: { type: "object", additionalProperties: false, properties: {
				query: { type: "string" }, mime_prefix: { type: "string" }, conversation_id: { type: "string" },
				source: { type: "string", enum: ["user", "generated", "all"] },
				limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string" },
			} },
		},
		validate: validateAttachmentListInput,
		async execute(query, ctx) {
			if (!ctx.attachments) return attachmentFailure();
			try {
				const page = ctx.attachments.list(query);
				return { ok: true, summary: `Found ${page.items.length} attachments.`, structured: page, modelText: JSON.stringify(page) };
			} catch (error) { return attachmentFailure(error); }
		},
	};
}
