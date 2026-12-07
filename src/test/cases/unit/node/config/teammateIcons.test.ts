import { describe, expect, it } from "vitest";
import {
	TEAMMATE_ICONS,
	TEAMMATE_ICON_IDS,
	TEAMMATE_ICON_MEANINGS,
	teammateIconCatalog,
	teammateIconMeaning,
	teammateIconMeaningError,
	defaultTeammateIcon,
	pickTeammateIcon,
} from "../../../../../teammateIcons";

const iconsOf = (meaning: string) => TEAMMATE_ICONS.filter(icon => icon.meaning === meaning).map(icon => icon.id);

describe("Teammate avatar meanings and picker", () => {
	it("gives every shared avatar one of seven meanings", () => {
		expect(TEAMMATE_ICON_MEANINGS.map(meaning => meaning.id)).toEqual(["implement", "test", "review", "research", "plan", "write", "general"]);
		expect(TEAMMATE_ICON_IDS).toHaveLength(48);
		expect(TEAMMATE_ICON_MEANINGS.flatMap(meaning => iconsOf(meaning.id)).sort()).toEqual([...TEAMMATE_ICON_IDS].sort());
		expect(iconsOf("implement")).toEqual(["wrench", "bulldozer", "robot", "bear", "ant"]);
		expect(iconsOf("test").sort()).toEqual(["caterpillar", "cockroach", "hedgehog", "ladybug"]);
		expect(iconsOf("write")).toEqual(["pencil", "set-square", "drawing-compass"]);
		expect(teammateIconMeaning("magnifying-glass")).toBe("research");
		expect(teammateIconMeaning("bee")).toBe("general");
		expect(teammateIconMeaning("rocket")).toBe("plan");
		expect(teammateIconMeaning("satellite")).toBe("research");
		expect(teammateIconMeaning("sports-car")).toBe("general");
		expect(defaultTeammateIcon("developer")).toBe("elephant");
	});

	it("picks different avatars of one meaning while that meaning has unused ones", () => {
		const used: string[] = [];
		for (const teammateId of ["builder_a", "builder_b", "builder_c", "builder_d", "builder_e"]) {
			const icon = pickTeammateIcon({ teammateId: teammateId, meaning: "implement", used });
			expect(iconsOf("implement")).toContain(icon);
			expect(used).not.toContain(icon);
			used.push(icon);
		}
		expect(new Set(used).size).toBe(5);
	});

	it("uses common research avatars before planets and uses the remaining research avatars before changing meaning", () => {
		const research = TEAMMATE_ICONS.filter(icon => icon.meaning === "research");
		let previousPriority = Number.POSITIVE_INFINITY;
		const used: string[] = [];
		for (const entry of research) {
			const id = pickTeammateIcon({ teammateId: `researcher_${entry.id}`, meaning: "research", used });
			const icon = research.find(candidate => candidate.id === id);
			expect(icon).toBeDefined();
			expect(used).not.toContain(id);
			expect(icon!.priority).toBeLessThanOrEqual(previousPriority);
			previousPriority = icon!.priority;
			used.push(id);
		}
		expect(used.slice(-4).sort()).toEqual(["jupiter", "mars", "moon", "saturn"]);
	});

	it("moves to another unused avatar when the meaning is used up, and reuses within the meaning only when every avatar is shown", () => {
		const planUsed = iconsOf("plan");
		const spill = pickTeammateIcon({ teammateId: "coordinator", meaning: "plan", used: planUsed });
		expect(planUsed).not.toContain(spill);
		expect(TEAMMATE_ICON_IDS).toContain(spill);
		const reused = pickTeammateIcon({ teammateId: "coordinator", meaning: "plan", used: TEAMMATE_ICON_IDS });
		expect(planUsed).toContain(reused);
		const withoutMeaning = pickTeammateIcon({ teammateId: "helper", used: TEAMMATE_ICON_IDS.filter(icon => icon !== "robot") });
		expect(withoutMeaning).toBe("robot");
		expect(TEAMMATE_ICON_IDS).toContain(pickTeammateIcon({ teammateId: "helper", used: TEAMMATE_ICON_IDS }));
	});

	it("repeats the same catalog choice for the same Teammate ID and used set", () => {
		const meanings = [undefined, ...TEAMMATE_ICON_MEANINGS.map(meaning => meaning.id)];
		for (let index = 0; index < 200; index++) {
			const teammateId = `teammate_${index}`;
			const meaning = meanings[index % meanings.length];
			const used = TEAMMATE_ICON_IDS.filter((_, position) => (position + index) % 3 === 0);
			const icon = pickTeammateIcon({ teammateId: teammateId, meaning, used });
			expect(TEAMMATE_ICON_IDS).toContain(icon);
			expect(pickTeammateIcon({ teammateId: teammateId, meaning, used: [...used].reverse() })).toBe(icon);
		}
	});

	it("lists meanings with their avatars, the Teammates showing each, and how to fix an unknown meaning", () => {
		const catalog = teammateIconCatalog([
			{ teammate_id: "qa", icon: "ladybug" },
			{ teammate_id: "qa_two", icon: "ladybug" },
			{ teammate_id: "old_file" },
		]);
		const icon = (id: string) => catalog.meanings.flatMap(meaning => meaning.icons).find(candidate => candidate.id === id);
		expect(icon("ladybug")?.used_by).toEqual(["qa", "qa_two"]);
		expect(icon(defaultTeammateIcon("old_file"))?.used_by).toContain("old_file");
		expect(catalog.meanings.find(meaning => meaning.id === "test")).toMatchObject({ label: "Test, find bugs, troubleshoot", description: expect.stringContaining("bugs") });
		expect(teammateIconMeaningError("review")).toBeUndefined();
		const error = teammateIconMeaningError("qa");
		for (const meaning of TEAMMATE_ICON_MEANINGS) expect(error).toContain(meaning.id);
	});
});
