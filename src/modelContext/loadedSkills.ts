import { LOADED_SKILL_PROMPT } from "../prompts";
import {
	type EffectiveAbilityPolicy,
	matchesGenericPatternSet,
} from "../core";
import {
	POLICY_FILTERED_ABILITIES_LAYER_PRIORITY,
	type LoadedSkillFragmentSnapshot,
	type ModelInputItem,
} from "./types";

export type SelectLoadedSkillFragmentsInput = {
	loadedFragments?: readonly LoadedSkillFragmentSnapshot[];
	effectivePolicy: EffectiveAbilityPolicy;
};

const MAX_FRAGMENTS = 8;
const MAX_CODE_UNITS = 24_000;

export type SelectedLoadedSkillFragments = {
	fragments: LoadedSkillFragmentSnapshot[];
};

export function selectLoadedSkillFragments(
	input: SelectLoadedSkillFragmentsInput,
): SelectedLoadedSkillFragments {
	const selected: LoadedSkillFragmentSnapshot[] = [];
	const seen = new Set<string>();
	let usedCodeUnits = 0;

	for (const fragment of input.loadedFragments ?? []) {
		const key = `${fragment.name}:${fragment.content_hash}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (
			input.effectivePolicy.skills.load === "deny" ||
			!matchesGenericPatternSet(
				input.effectivePolicy.skills.skillNames,
				fragment.name,
			)
		)
			continue;
		if (
			selected.length >= MAX_FRAGMENTS ||
			usedCodeUnits + fragment.text.length > MAX_CODE_UNITS
		)
			continue;
		selected.push(fragment);
		usedCodeUnits += fragment.text.length;
	}

	return { fragments: selected };
}

export function renderLoadedSkillFragments(
	selection: SelectedLoadedSkillFragments,
): ModelInputItem[] {
	return selection.fragments.map((fragment, index) => ({
		kind: "context",
		role_hint: "developer",
		layer: "policy_filtered_abilities",
		...LOADED_SKILL_PROMPT({ name: fragment.name, contentHash: fragment.content_hash,
			revisionId: fragment.skill_revision_id, loadedAt: fragment.loaded_at,
			text: fragment.text, title: fragment.title }),
		provenance: {
			component: "skills",
			ref: fragment.skill_revision_id,
		},
		priority: POLICY_FILTERED_ABILITIES_LAYER_PRIORITY + (index + 1) / 100,
	}));
}
