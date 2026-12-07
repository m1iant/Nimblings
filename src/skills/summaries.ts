import type { JsonValue } from "../core";
import type { SkillCatalog, SkillDefinition } from "./types";

export type SkillNamePolicy = {
	allow?: "*" | readonly string[];
	deny?: readonly string[];
};

export type SkillSummary = {
	name: string;
	summary: string;
	description: string;
	content_hash: string;
	frontmatter: Record<string, JsonValue>;
	resources: {
		has_scripts: boolean;
		has_references: boolean;
		has_assets: boolean;
		has_openai_agent_metadata: boolean;
	};
};

export type RenderSkillSummariesResult = {
	summaries: SkillSummary[];
	text: string;
};

export function renderSkillSummaries(input: {
	catalog: SkillCatalog;
	policy?: SkillNamePolicy;
}): RenderSkillSummariesResult {
	const summaries = activeSkills(input.catalog)
		.filter((manifest) => skillAllowed(manifest.name, input.policy))
		.map(skillSummary)
		.sort((left, right) => left.name.localeCompare(right.name));
	return {
		summaries,
		text:
			summaries.length === 0
				? "No skill summaries are visible."
				: summaries
						.map(
							(summary) =>
								`- ${summary.name}: ${oneLine(summary.description)} (hash ${summary.content_hash})`,
						)
						.join("\n"),
	};
}

export function skillSummary(manifest: SkillDefinition): SkillSummary {
	return {
		name: manifest.name,
		summary: manifest.frontmatter.description,
		description: manifest.frontmatter.description,
		content_hash: manifest.content_hash,
		frontmatter: manifest.frontmatter.optional,
		resources: {
			has_scripts: manifest.resources.has_scripts,
			has_references: manifest.resources.has_references,
			has_assets: manifest.resources.has_assets,
			has_openai_agent_metadata: manifest.resources.has_openai_agent_metadata,
		},
	};
}

export function activeSkills(catalog: SkillCatalog): SkillDefinition[] {
	return Object.values(catalog.active_by_name).sort((left, right) =>
		left.name.localeCompare(right.name),
	);
}

export function skillAllowed(
	name: string,
	policy: SkillNamePolicy | undefined,
): boolean {
	if (policy?.deny?.includes(name)) return false;
	if (!policy?.allow || policy.allow === "*") return true;
	return policy.allow.includes(name);
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}
