import catalog from "./teammate-icons.json";

/** Shared file-backed vocabulary for tools, registry validation and the editor. */
export const TEAMMATE_ICON_MEANINGS = catalog.meanings;
export const TEAMMATE_ICON_MEANING_IDS = TEAMMATE_ICON_MEANINGS.map(meaning => meaning.id);
export const TEAMMATE_ICONS = catalog.icons;
export const TEAMMATE_ICON_IDS = TEAMMATE_ICONS.map(icon => icon.id);
const defaultTeammateIconCount = 36;
export const CAPTAIN_ICON_IDS = Array.from({ length: 16 }, (_, index) =>
	`captain-${String(index + 1).padStart(2, "0")}`);
export const NIMBLING_ICON_IDS = [
	"nimbling-lantern-helper", "nimbling-lantern-wave", "nimbling-lookout", "nimbling-lantern-glide",
	"nimbling-wrench", "nimbling-books", "nimbling-map-search", "nimbling-telescope",
	"nimbling-blueprint", "nimbling-laptop", "nimbling-broom", "nimbling-nap",
	"nimbling-writing", "nimbling-checklist", "nimbling-headset", "nimbling-paintbrush",
] as const;

/** The model reads meanings, not single avatars: used_by lists the Teammates each avatar is shown for now. */
export function teammateIconCatalog(teammates: readonly { teammate_id: string; icon?: string }[] = []) {
	const usedBy = new Map<string, string[]>();
	for (const teammate of teammates) {
		const icon = displayedTeammateIcon(teammate.teammate_id, teammate.icon);
		usedBy.set(icon, [...usedBy.get(icon) ?? [], teammate.teammate_id]);
	}
	return {
		kind: "teammate.icons",
		source: "builtin:src/teammateIcons/teammate-icons.json",
		instructions: catalog.instructions,
		meanings: TEAMMATE_ICON_MEANINGS.map(meaning => ({
			...meaning,
			icons: TEAMMATE_ICONS.filter(icon => icon.meaning === meaning.id)
				.map(icon => ({ id: icon.id, label: icon.label, used_by: usedBy.get(icon.id) ?? [] })),
		})),
	};
}

// Keep the icon pools in sheet order so identities stay stable when reopened.
function identityIndex(identity: string, length: number): number {
	let hash = 2166136261;
	for (let index = 0; index < identity.length; index++) hash = Math.imul(hash ^ identity.charCodeAt(index), 16777619);
	return (hash >>> 0) % length;
}

export function defaultTeammateIcon(teammateId: string): string {
	// Existing definitions omit ui.icon and derive their displayed avatar from this fixed pool.
	return TEAMMATE_ICON_IDS[identityIndex(teammateId, defaultTeammateIconCount)];
}

/** The avatar a Teammate is shown with: its saved Teammate icon, otherwise the one its ID maps to. */
export function displayedTeammateIcon(teammateId: string, icon?: string): string {
	return icon && TEAMMATE_ICON_IDS.includes(icon) ? icon : defaultTeammateIcon(teammateId);
}

export function teammateIconMeaning(icon: string): string | undefined {
	return TEAMMATE_ICONS.find(candidate => candidate.id === icon)?.meaning;
}

/**
 * Prefer unused icons of the requested meaning, then other unused icons, before reusing one.
 * Choose the highest priority in that pool and use the Teammate ID to break ties.
 */
export function pickTeammateIcon(input: { teammateId: string; meaning?: string; used: Iterable<string> }): string {
	const used = new Set(input.used);
	const unused = (icons: typeof TEAMMATE_ICONS) => icons.filter(icon => !used.has(icon.id));
	const meaningIcons = TEAMMATE_ICONS.filter(icon => icon.meaning === input.meaning);
	const pool = [unused(meaningIcons), unused(TEAMMATE_ICONS), meaningIcons, TEAMMATE_ICONS]
		.find(icons => icons.length > 0) ?? TEAMMATE_ICONS;
	const priority = Math.max(...pool.map(icon => icon.priority));
	const best = pool.filter(icon => icon.priority === priority);
	return best[identityIndex(input.teammateId, best.length)].id;
}

export function assignedNimblingIcon(conversationId: string): typeof NIMBLING_ICON_IDS[number] {
	return NIMBLING_ICON_IDS[identityIndex(conversationId, NIMBLING_ICON_IDS.length)];
}

export function assignedCaptainIcon(sessionId: string): string {
	return CAPTAIN_ICON_IDS[identityIndex(sessionId, CAPTAIN_ICON_IDS.length)];
}

export function teammateIconMeaningError(value: unknown): string | undefined {
	if (typeof value === "string" && TEAMMATE_ICON_MEANING_IDS.includes(value)) return undefined;
	return `ui.icon_meaning ${JSON.stringify(value)} is not an avatar meaning. Use one of: ${
		TEAMMATE_ICON_MEANINGS.map(meaning => `${meaning.id} (${meaning.label})`).join(", ")
	}; the program then picks an avatar of that meaning that no other Teammate shows.`;
}

export function parseTeammateUi(value: unknown):
	| { ok: true; value?: { color?: string; icon?: string } }
	| { ok: false; code: string; message: string } {
	if (value === undefined) return { ok: true };
	if (!value || typeof value !== "object" || Array.isArray(value))
		return { ok: false, code: "teammate.ui.invalid", message: "ui must be an object with optional color and icon strings." };
	const ui = value as Record<string, unknown>;
	if (Object.keys(ui).some(key => key !== "color" && key !== "icon") ||
		(ui.color !== undefined && typeof ui.color !== "string"))
		return { ok: false, code: "teammate.ui.invalid", message: "ui accepts only color and icon strings." };
	if (ui.icon !== undefined && ui.icon !== "" && !TEAMMATE_ICON_IDS.includes(ui.icon as string)) {
		return { ok: false, code: "teammate.ui.icon_invalid",
			message: `ui.icon ${JSON.stringify(ui.icon)} is not a catalog avatar. Use one of: ${TEAMMATE_ICON_IDS.join(", ")}; or omit it to let the program pick one no other Teammate shows.` };
	}
	return { ok: true, value: {
		...(typeof ui.color === "string" && ui.color ? { color: ui.color } : {}),
		...(typeof ui.icon === "string" && ui.icon ? { icon: ui.icon } : {}),
	} };
}
