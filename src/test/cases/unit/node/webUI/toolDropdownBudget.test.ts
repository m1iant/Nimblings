import { describe, expect, it } from "vitest";
import {
	exceedsDropdownBudget,
	DROPDOWN_BUDGET_LIMITS,
	ToolDropdownBudget,
} from "../../../../../webUI/operations/toolDropdownBudget";

describe("ToolDropdownBudget", () => {
	it("shares one record budget across independent fields", () => {
		const budget = new ToolDropdownBudget();
		for (let index = 0; index < DROPDOWN_BUDGET_LIMITS.records; index += 1) {
			expect(budget.takeText(`record ${index}`, { record: true }).text).toBe(
				`record ${index}`,
			);
		}
		expect(budget.takeText("sixth", { record: true })).toEqual({
			truncated: true,
		});
		expect(budget.omission()).toMatchObject({ records: 1 });
	});

	it("enforces one shared line and character ceiling with truthful omission", () => {
		const budget = new ToolDropdownBudget();
		const thirteenLines = Array.from({ length: 13 }, (_, index) =>
			String(index + 1),
		).join("\n");
		const selected = budget.takeText(thirteenLines, { record: true });
		expect(selected.text?.split("\n")).toHaveLength(DROPDOWN_BUDGET_LIMITS.lines);
		expect(selected.truncated).toBe(true);
		expect(budget.takeText("after", { record: true }).text).toBeUndefined();
		expect(budget.omission()).toMatchObject({ records: 1, lines: 2 });

		const characterBudget = new ToolDropdownBudget();
		const long = "x".repeat(DROPDOWN_BUDGET_LIMITS.characters + 17);
		expect(characterBudget.takeText(long).text).toHaveLength(
			DROPDOWN_BUDGET_LIMITS.characters,
		);
		expect(characterBudget.omission()).toMatchObject({ characters: 17 });
	});

	it("counts real top-level array and object records across one shared budget", () => {
		const budget = new ToolDropdownBudget();
		const selectedObject = budget.takeStructured({
			one: 1,
			two: 2,
			three: 3,
			four: 4,
		});
		expect(selectedObject.text).toContain("four: 4");
		const selectedArray = budget.takeStructured([
			{ id: "five" },
			{ id: "six" },
			{ id: "seven" },
		]);
		expect(selectedArray.text).toContain("id: five");
		expect(selectedArray.text).not.toContain("id: six");
		expect(selectedArray.truncated).toBe(true);
		expect(budget.omission()).toMatchObject({ records: 2 });
	});

	it("uses strict greater-than behavior for complete presentation summaries", () => {
		expect(
			exceedsDropdownBudget({
				record_count: DROPDOWN_BUDGET_LIMITS.records,
				line_count: DROPDOWN_BUDGET_LIMITS.lines,
				char_count: DROPDOWN_BUDGET_LIMITS.characters,
			}),
		).toBe(false);
		expect(
			exceedsDropdownBudget({
				record_count: DROPDOWN_BUDGET_LIMITS.records + 1,
				line_count: 1,
				char_count: 1,
			}),
		).toBe(true);
	});
});
