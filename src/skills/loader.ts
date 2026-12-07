import { assertJsonSafe, type JsonValue } from "../core";
import type { SkillCatalog, SkillDiagnostic, SkillLoadResult } from "./types";
import { skillRevisionId } from "../tools";

export type SkillCatalogLoadRequest = {
	name: string;
	expected_content_hash?: string;
};

export type SkillCatalogLoadCapabilityResult =
	| {
			ok: true;
			name: string;
			description: string;
			content_hash: string;
			skill_revision_id: string;
			instructions: string;
			frontmatter: JsonValue;
			resources: JsonValue;
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured: JsonValue;
	  };

export type SkillCatalogLoadCapability = (
	request: SkillCatalogLoadRequest,
) => SkillCatalogLoadCapabilityResult;

export function loadSkill(input: {
	catalog: SkillCatalog;
	name: string;
	expected_content_hash?: string;
}): SkillLoadResult {
	const manifest = input.catalog.active_by_name[input.name];
	if (!manifest) {
		return {
			ok: false,
			diagnostic: {
				code: "skill_not_found",
				message: `Skill not found: ${input.name}`,
				skill_name: input.name,
			},
		};
	}
	if (
		input.expected_content_hash &&
		input.expected_content_hash !== manifest.content_hash
	) {
		return {
			ok: false,
			diagnostic: {
				code: "skill_hash_mismatch",
				message: `Skill ${input.name} content hash did not match expected hash.`,
				path: manifest.skill_md_path,
				skill_name: input.name,
			},
		};
	}
	return {
		ok: true,
		manifest,
		instructions: manifest.body,
	};
}

export function createSkillCatalogLoadCapability(input: {
	catalog: SkillCatalog;
}): SkillCatalogLoadCapability {
	return (request) => {
		const loaded = loadSkill({
			catalog: input.catalog,
			name: request.name,
			expected_content_hash: request.expected_content_hash,
		});
		if (!loaded.ok) return failedCapabilityResult(loaded.diagnostic);
		return {
			ok: true,
			name: loaded.manifest.name,
			description: loaded.manifest.frontmatter.description,
			content_hash: loaded.manifest.content_hash,
			skill_revision_id: skillRevisionId({
				skillName: loaded.manifest.name,
				contentHash: loaded.manifest.content_hash,
			}),
			instructions: loaded.instructions,
			frontmatter: assertJsonSafe(
				loaded.manifest.frontmatter.optional,
				"Skill frontmatter",
			),
			resources: assertJsonSafe(loaded.manifest.resources, "Skill resources"),
		};
	};
}

function failedCapabilityResult(
	diagnostic: SkillDiagnostic,
): SkillCatalogLoadCapabilityResult {
	return {
		ok: false,
		code: diagnostic.code,
		message: diagnostic.message,
		structured: assertJsonSafe(
			{
				kind: "skill.load_failed",
				code: diagnostic.code,
				message: diagnostic.message,
				...(diagnostic.path ? { path: diagnostic.path } : {}),
				...(diagnostic.skill_name ? { skill_name: diagnostic.skill_name } : {}),
			},
			"Skill load failure",
		),
	};
}
