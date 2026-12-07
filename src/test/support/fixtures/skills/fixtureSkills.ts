import type { SkillRoot } from "../../../../skills/types";

export function createFixtureSkillRoot(input: {
	absolute_path: string;
	root_id?: string;
	precedence?: number;
}): SkillRoot {
	return {
		root_id: input.root_id ?? "fixture",
		source: "fixture",
		absolute_path: input.absolute_path,
		precedence: input.precedence ?? 0,
		phase: "phase1",
	};
}
