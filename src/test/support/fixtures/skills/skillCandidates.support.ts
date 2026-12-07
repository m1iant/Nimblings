import {
	activeSkills,
	skillAllowed,
	skillSummary,
	type SkillCatalog,
	type SkillNamePolicy,
} from "../../../../skills";

/** Skill candidates for a test fixture: skills asked for by name, or whose name or description the text mentions. */
export function selectSkillCandidatesForTest(input: {
	catalog: SkillCatalog;
	requestedNames?: readonly string[];
	mentionText?: string;
	policy?: SkillNamePolicy;
}) {
	const requested = new Set(input.requestedNames ?? []);
	const mentionText = input.mentionText?.toLowerCase() ?? "";
	return activeSkills(input.catalog)
		.filter((manifest) => skillAllowed(manifest.name, input.policy))
		.flatMap((manifest) => {
			if (requested.has(manifest.name)) {
				return [{ ...skillSummary(manifest), match_reason: "requested_by_name" }];
			}
			if (
				mentionText.includes(manifest.name) ||
				mentionText.includes(manifest.frontmatter.description.toLowerCase())
			) {
				return [{ ...skillSummary(manifest), match_reason: "matched_mention_text" }];
			}
			return [];
		})
		.sort((left, right) => left.name.localeCompare(right.name));
}
