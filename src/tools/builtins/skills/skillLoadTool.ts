import {
	SKILL_LOAD_TOOL_DESCRIPTION,
} from "../../../prompts";
import type { JsonValue } from "../../../core";
import { SKILL_LOAD_TOOL_ID } from "../../toolIds";
import type {
	AnyToolHandler,
	ToolExecutionContext,
	ToolHandler,
} from "../../types";
import { skillRevisionId } from "./skillRevisionIds";
import { objectArg, optionalString, requiredString } from "../toolInputReaders";
import { toolFailure } from "../toolActionResult";

export { SKILL_LOAD_TOOL_ID } from "../../toolIds";

export type SkillLoadRequest = {
	name: string;
	expected_content_hash?: string;
};

export type SkillLoadCapabilityResult =
	| {
			ok: true;
			name: string;
			description: string;
			content_hash: string;
			instructions: string;
			skill_revision_id?: string;
			frontmatter?: JsonValue;
			resources?: JsonValue;
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured?: JsonValue;
	  };

export type SkillLoadCapability = (
	input: SkillLoadRequest,
	context: ToolExecutionContext,
) => Promise<SkillLoadCapabilityResult> | SkillLoadCapabilityResult;

export function createSkillLoadToolHandlers(input: {
	loadSkill: SkillLoadCapability;
}): AnyToolHandler[] {
	return [skillLoadHandler(input.loadSkill)];
}

export function skillLoadHandler(
	loadSkill: SkillLoadCapability,
): ToolHandler<SkillLoadRequest> {
	return {
		spec: {
			tool_id: SKILL_LOAD_TOOL_ID,
			display_name: "Load Skill",
			description:
				SKILL_LOAD_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: ["name"],
				properties: {
					name: { type: "string" },
					expected_content_hash: { type: "string" },
				},
				additionalProperties: false,
			},
			kind: "skill_loader",
			mutating: false,
			spec_hash: "skillLoad",
			source: { component: "skills", ref: "skill.load" },
			annotations: { read_only: true, mutating: false },
		},
		validate(value) {
			const record = objectArg(value, SKILL_LOAD_TOOL_ID);
			return {
				name: requiredString(record, "name", SKILL_LOAD_TOOL_ID).trim(),
				expected_content_hash: optionalString(
					record,
					"expected_content_hash",
					SKILL_LOAD_TOOL_ID,
				),
			};
		},
		async execute(request, context) {
			const loaded = await loadSkill(request, context);
			if (!loaded.ok) {
				return toolFailure(loaded.code, loaded.message, loaded.structured);
			}
			const revisionId =
				loaded.skill_revision_id ??
				skillRevisionId({
					skillName: loaded.name,
					contentHash: loaded.content_hash,
				});
			const structured: Record<string, JsonValue> = {
				kind: "skill.loaded",
				skill_revision_id: revisionId,
				name: loaded.name,
				description: loaded.description,
				content_hash: loaded.content_hash,
			};
			if (loaded.frontmatter !== undefined)
				structured.frontmatter = loaded.frontmatter;
			if (loaded.resources !== undefined)
				structured.resources = loaded.resources;
			return {
				ok: true,
				summary: `Loaded skill ${loaded.name}.`,
				modelText: loaded.instructions,
				structured,
			};
		},
	};
}
