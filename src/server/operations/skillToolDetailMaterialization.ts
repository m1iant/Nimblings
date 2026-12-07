import { asJsonObject, stringField, type JsonValue } from "../../core";
import {
	SKILL_LOAD_TOOL_ID,
	type SKILL_RESOURCE_READ_TOOL_ID,
} from "../../tools";
import {
	materializeUserVisibleToolText,
	type UserVisibleToolTextMaterialization,
} from "./toolDetailMaterialization";

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SKILL_REVISION_ID = /^skill_revision_[0-9a-f]{64}$/u;
const SKILL_RESOURCE_REVISION_ID = /^skill_resource_revision_[0-9a-f]{64}$/u;
const ERROR_CODE = /^[a-z][a-z0-9._-]{0,127}$/u;
const MIME_TYPE =
	/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/iu;

type MaterializedSkillToolFields = {
	skill_action: "load" | "resource_read";
	skill_name?: string;
	skill_name_omitted?: boolean;
	skill_name_omitted_chars?: number;
	expected_content_hash?: string;
	content_hash?: string;
	actual_content_hash?: string;
	skill_revision_id?: string;
	skill_resource_revision_id?: string;
	resource_kind?: "reference" | "asset";
	size_bytes?: number;
	mime?: string;
	artifact_id?: string;
	content_refs?: string[];
	error_code?: string;
	error_message?: string;
	error_message_omitted?: boolean;
	error_message_omitted_chars?: number;
	retryable?: boolean;
};

/**
 * Projection for specialized Skill presentation.
 * Prose is materialized by the shared public-text owner; machine fields are
 * emitted byte-exact only when they satisfy their normalized contract.
 */
export function materializeSkillToolFields(
	input: {
		toolId: typeof SKILL_LOAD_TOOL_ID | typeof SKILL_RESOURCE_READ_TOOL_ID;
		inputJson?: JsonValue;
		resultJson?: JsonValue;
		errorJson?: JsonValue;
		linkedArtifactIds: readonly string[];
	},
): MaterializedSkillToolFields {
	const request = asJsonObject(input.inputJson);
	const result = asJsonObject(input.resultJson);
	const structured = asJsonObject(result?.structured);
	const error = asJsonObject(input.errorJson) ?? asJsonObject(result?.error);
	const skillName = visibleText(
		stringField(structured, "skill_name") ??
			stringField(structured, "name") ??
			stringField(request, "name"),
	);
	const errorMessage = visibleText(
		stringField(error, "message") ?? stringField(structured, "message"),
	);
	const linkedArtifactIds = [...new Set(input.linkedArtifactIds)];
	const structuredArtifactId = stringField(structured, "artifact_id");
	const artifactId = linkedArtifactIds.find(
		(contentRef) => contentRef === structuredArtifactId,
	);
	return {
		skill_action:
			input.toolId === SKILL_LOAD_TOOL_ID ? "load" : "resource_read",
		skill_name: skillName?.text,
		skill_name_omitted: skillName?.omitted || undefined,
		skill_name_omitted_chars: skillName?.omittedChars || undefined,
		expected_content_hash: sha256Field(
			stringField(request, "expected_content_hash") ??
				stringField(structured, "expected_content_hash"),
		),
		content_hash: sha256Field(stringField(structured, "content_hash")),
		actual_content_hash: sha256Field(
			stringField(structured, "actual_content_hash"),
		),
		skill_revision_id: normalizedField(
			stringField(structured, "skill_revision_id"),
			SKILL_REVISION_ID,
		),
		skill_resource_revision_id: normalizedField(
			stringField(structured, "skill_resource_revision_id"),
			SKILL_RESOURCE_REVISION_ID,
		),
		resource_kind: resourceKindField(
			stringField(structured, "resource_kind"),
		),
		size_bytes: nonnegativeSafeInteger(structured?.size_bytes),
		mime: normalizedField(stringField(structured, "mime"), MIME_TYPE),
		artifact_id: artifactId,
		content_refs:
			linkedArtifactIds.length > 0 ? linkedArtifactIds : undefined,
		error_code: normalizedField(
			stringField(error, "code") ?? stringField(structured, "code"),
			ERROR_CODE,
		),
		error_message: errorMessage?.text,
		error_message_omitted: errorMessage?.omitted || undefined,
		error_message_omitted_chars: errorMessage?.omittedChars || undefined,
		retryable:
			typeof error?.retryable === "boolean" ? error.retryable : undefined,
	};
}

export function normalizedPublicErrorCode(value: string | undefined): string | undefined {
	return normalizedField(value, ERROR_CODE);
}

function visibleText(
	value: string | undefined,
): UserVisibleToolTextMaterialization | undefined {
	return value === undefined
		? undefined
		: materializeUserVisibleToolText(value);
}

function sha256Field(value: string | undefined): string | undefined {
	return normalizedField(value, SHA256_HEX);
}

function normalizedField(
	value: string | undefined,
	contract: RegExp,
): string | undefined {
	return value !== undefined && contract.test(value) ? value : undefined;
}

function resourceKindField(
	value: string | undefined,
): "reference" | "asset" | undefined {
	return value === "reference" || value === "asset" ? value : undefined;
}

function nonnegativeSafeInteger(value: JsonValue | undefined): number | undefined {
	return typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0
		? value
		: undefined;
}
