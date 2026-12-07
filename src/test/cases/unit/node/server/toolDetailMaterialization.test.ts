import { describe, expect, it } from "vitest";
import { materializeUserVisibleToolJson } from "../../../../../server/operations/toolDetailMaterialization";

describe("Tool detail materialization", () => {
	it("shows keys whole up to 512 characters and counts what a longer key loses", () => {
		const shortKey = "k".repeat(512);
		expect(materializeUserVisibleToolJson({ [shortKey]: "value" })).toEqual({
			value: { [shortKey]: "value" }, omitted: false, omittedChars: 0, omittedRecords: 0,
		});
		const longKey = "k".repeat(600);
		const visible = materializeUserVisibleToolJson({ [longKey]: "value" });
		expect(visible.value).toEqual({ [`${"k".repeat(512)}…`]: "value" });
		expect(visible).toMatchObject({ omitted: true, omittedChars: 88, omittedRecords: 0 });
	});

	it("keeps two long keys that share a prefix apart and counts both cuts", () => {
		const first = `${"k".repeat(600)}A`;
		const second = `${"k".repeat(600)}B`;
		const visible = materializeUserVisibleToolJson({ [first]: 1, [second]: 2 });
		const cut = `${"k".repeat(512)}…`;
		expect(visible.value).toEqual({ [cut]: 1, [`${cut} (2)`]: 2 });
		expect(visible.omittedChars).toBe(2 * 89);
	});
});
