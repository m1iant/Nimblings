import { teammateAvatarId } from "../components/identityAvatarPolicy";
import { parseTeammateUi } from "../../teammateIcons";
import type { TeammateDetailDTO, TeammateSummaryDTO } from "../../server";
import type { TeammateDefaultAbilityRequest, TeammateDefinition, TeammatePatternSet } from "../../config";

export type TeammateEditorDraft = {
	name: string;
	icon: string;
	ui: TeammateDefinition["ui"];
	description: string;
	prompt: string;
	tagsText: string;
	maxTurnsText: string;
	model: string;
	reasoningEffort: NonNullable<TeammateDefinition["reasoningEffort"]>;
	toolsAllowText: string;
	toolsDenyText: string;
	skillsAllowText: string;
	skillsDenyText: string;
	mcpAllowText: string;
	mcpDenyText: string;
};

type AbilityDraftKey = "toolsAllowText" | "toolsDenyText" | "skillsAllowText" | "skillsDenyText" | "mcpAllowText" | "mcpDenyText";

export const ABILITY_SECTIONS: ReadonlyArray<{ key: keyof TeammateDefaultAbilityRequest; label: string; allow: AbilityDraftKey; deny: AbilityDraftKey; placeholder: string }> = [
	{ key: "tools", label: "Tools", allow: "toolsAllowText", deny: "toolsDenyText", placeholder: "tool:file.read, tool:search.grep" },
	{ key: "skills", label: "Skills", allow: "skillsAllowText", deny: "skillsDenyText", placeholder: "*" },
	{ key: "mcpServers", label: "MCP servers", allow: "mcpAllowText", deny: "mcpDenyText", placeholder: "review-server" },
];

/** Authored allow lists keep their meaning in the text field: `*` allows everything, `none` is an empty allow list (nothing allowed), empty text means not authored (inherit). */
const ALLOW_NONE = "none";

function patternText(value: TeammatePatternSet["allow"] | TeammatePatternSet["deny"]): string {
	if (value === "*") return "*";
	if (value === undefined) return "";
	return value.length === 0 ? ALLOW_NONE : value.join(", ");
}

export function teammateToDraft(
	teammate: TeammateDetailDTO | TeammateSummaryDTO | null,
): TeammateEditorDraft {
	const ability = teammate?.default_ability_request;
	return {
		name: teammate?.name ?? "",
		icon: teammate ? teammateAvatarId(teammate.teammate_id, teammate.ui?.icon) : "",
		ui: teammate?.ui,
		description: teammate?.description ?? "",
		prompt: teammate && "prompt" in teammate ? teammate.prompt : "",
		tagsText: teammate?.tags?.join(", ") ?? "",
		maxTurnsText: teammate?.max_turns ? String(teammate.max_turns) : "",
		model: teammate?.model ?? "inherit",
		reasoningEffort: teammate?.reasoning_effort ?? "inherit",
		toolsAllowText: patternText(ability?.tools?.allow),
		toolsDenyText: patternText(ability?.tools?.deny),
		skillsAllowText: patternText(ability?.skills?.allow),
		skillsDenyText: patternText(ability?.skills?.deny),
		mcpAllowText: patternText(ability?.mcpServers?.allow),
		mcpDenyText: patternText(ability?.mcpServers?.deny),
	};
}

/** Comma/newline separated ids; `*` alone allows everything; empty means "not authored" (inherit). */
function idList(text: string): string[] {
	return text.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
}

function abilityFromDraft(draft: TeammateEditorDraft): { ok: true; value: TeammateDefaultAbilityRequest | null } | { ok: false; error: string } {
	const request: TeammateDefaultAbilityRequest = {};
	for (const section of ABILITY_SECTIONS) {
		const allowText = draft[section.allow].trim();
		const deny = idList(draft[section.deny]);
		const set: TeammatePatternSet = {};
		if (allowText === "*") set.allow = "*";
		else if (allowText === ALLOW_NONE) set.allow = [];
		else if (allowText) {
			const allow = idList(allowText);
			if (allow.includes("*") || allow.includes(ALLOW_NONE)) return { ok: false, error: `${section.label} allow: use * alone to allow everything, none alone to allow nothing, or list ids.` };
			set.allow = allow;
		}
		if (deny.includes("*") || deny.includes(ALLOW_NONE)) return { ok: false, error: `${section.label} deny: list the ids to deny; * and none are not deny patterns.` };
		if (deny.length) set.deny = deny;
		if (set.allow !== undefined || set.deny) request[section.key] = set;
	}
	return { ok: true, value: Object.keys(request).length ? request : null };
}

export function normalizeTeammateDraft(draft: TeammateEditorDraft):
	| {
			ok: true;
			name: string;
			ui: NonNullable<TeammateDefinition["ui"]>;
			description: string;
			prompt: string;
			tags: string[];
			maxTurns: number | null;
			model: string;
			reasoningEffort: TeammateEditorDraft["reasoningEffort"];
			/** null: no default ability request authored (inherit everything). */
			defaultAbilityRequest: TeammateDefaultAbilityRequest | null;
	  }
	| { ok: false; error: string } {
	const name = draft.name.trim();
	const description = draft.description.trim();
	const prompt = draft.prompt.trim();
	if (!name) return { ok: false, error: "Name is required." };
	if (!description) return { ok: false, error: "Description is required." };
	if (!prompt) return { ok: false, error: "Prompt is required." };
	if (!draft.model.trim())
		return {
			ok: false,
			error: "Enter a model ID or select Inherit.",
		};
	const maxTurnsText = draft.maxTurnsText.trim();
	const maxTurns = maxTurnsText ? Number(maxTurnsText) : null;
	if (maxTurns !== null && (!Number.isInteger(maxTurns) || maxTurns < 1)) {
		return { ok: false, error: "Max turns must be a positive whole number." };
	}
	const ability = abilityFromDraft(draft);
	if (!ability.ok) return ability;
	const ui = parseTeammateUi({ ...draft.ui, icon: draft.icon });
	if (!ui.ok) return { ok: false, error: ui.message };
	return {
		ok: true,
		name,
		ui: ui.value ?? {},
		description,
		prompt,
		tags: draft.tagsText
			.split(",")
			.map((tag) => tag.trim())
			.filter(Boolean),
		maxTurns,
		model: draft.model.trim(),
		reasoningEffort: draft.reasoningEffort,
		defaultAbilityRequest: ability.value,
	};
}
