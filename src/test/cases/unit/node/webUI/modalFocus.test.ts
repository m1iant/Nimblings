import { describe, expect, it } from "vitest";

import { modalFocusInAction, modalKeyAction, modalOutsideKeyAction } from "../../../../../webUI/components/modalFocus";

// The keyboard rules of a modal dialog, as a pure
// decision over the dialog's focusable elements. The real focus movement is the e2e case.

const items = ["cancel", "confirm"];

describe("keyboard rules of a modal dialog", () => {
	it("Escape closes it", () => {
		expect(modalKeyAction("Escape", false, items, "cancel")).toEqual({ kind: "escape" });
	});

	it("Tab from the last element goes to the first, and Shift+Tab from the first goes to the last", () => {
		expect(modalKeyAction("Tab", false, items, "confirm")).toEqual({ kind: "focus", target: "cancel" });
		expect(modalKeyAction("Tab", true, items, "cancel")).toEqual({ kind: "focus", target: "confirm" });
	});

	it("leaves Tab inside the dialog to the browser", () => {
		expect(modalKeyAction("Tab", false, items, "cancel")).toBeUndefined();
		expect(modalKeyAction("Tab", true, items, "confirm")).toBeUndefined();
	});

	it("pulls focus back in when it is somewhere outside the dialog", () => {
		expect(modalKeyAction("Tab", false, items, null)).toEqual({ kind: "focus", target: "cancel" });
		expect(modalKeyAction("Tab", true, items, "elsewhere")).toEqual({ kind: "focus", target: "confirm" });
	});

	it("holds focus where it is when nothing in the dialog can take it", () => {
		expect(modalKeyAction("Tab", false, [], null)).toEqual({ kind: "hold" });
	});

	it("ignores other keys", () => {
		expect(modalKeyAction("Enter", false, items, "cancel")).toBeUndefined();
		expect(modalKeyAction("a", false, items, "cancel")).toBeUndefined();
	});
});

describe("what the page does while the dialog is open: keys and focus that arrive from outside it (RV3)", () => {
	it("Escape from outside closes the dialog; the same key from inside is left to the dialog's own handler", () => {
		expect(modalOutsideKeyAction("Escape", false, items, false)).toEqual({ kind: "escape" });
		expect(modalOutsideKeyAction("Escape", false, items, true)).toBeUndefined();
	});

	it("Tab from outside goes to the first control, Shift+Tab to the last, and is held when the dialog has none", () => {
		expect(modalOutsideKeyAction("Tab", false, items, false)).toEqual({ kind: "focus", target: "cancel" });
		expect(modalOutsideKeyAction("Tab", true, items, false)).toEqual({ kind: "focus", target: "confirm" });
		expect(modalOutsideKeyAction("Tab", false, [], false)).toEqual({ kind: "hold" });
		expect(modalOutsideKeyAction("Tab", false, items, true)).toBeUndefined();
	});

	it("other keys from outside are left alone", () => {
		expect(modalOutsideKeyAction("Enter", false, items, false)).toBeUndefined();
	});

	it("focus that lands outside the dialog is pulled back in, focus inside is left", () => {
		expect(modalFocusInAction(false)).toBe("pull_in");
		expect(modalFocusInAction(true)).toBeUndefined();
	});
});

// The confirmation box reads its preview first. While it loads the box has only Cancel; Confirm appears when the
// preview arrives, and focus that is already on Cancel stays there. A Tab pressed before the preview arrives therefore does not reach
// Confirm: a test that wants Confirm must wait until it exists and is usable. The barrier below stands for the preview request.
describe("the confirmation box while its preview is loading (RV5 N3)", () => {
	function box() {
		let release!: () => void;
		const preview = new Promise<void>((resolve) => { release = resolve; });
		let loaded = false;
		void preview.then(() => { loaded = true; });
		let focus = "cancel";
		const focusables = () => (loaded ? ["cancel", "confirm"] : ["cancel"]);
		const tab = (shift = false) => {
			const action = modalKeyAction("Tab", shift, focusables(), focus);
			if (action?.kind === "focus") focus = action.target;
			else if (action === undefined) focus = focusables()[(focusables().indexOf(focus) + (shift ? -1 : 1) + focusables().length) % focusables().length]!;
		};
		return { tab, focus: () => focus, focusables, load: async () => { release(); await preview; } };
	}

	it("has only Cancel while loading: Tab and Shift+Tab keep focus on it", () => {
		const loading = box();
		expect(loading.focusables()).toEqual(["cancel"]);
		loading.tab();
		expect(loading.focus()).toBe("cancel");
		loading.tab(true);
		expect(loading.focus()).toBe("cancel");
	});

	it("Confirm is reached by the first Tab only after the preview arrived; a Tab pressed earlier does not move focus on to it", async () => {
		const early = box();
		early.tab();
		await early.load();
		// The Tab before the preview did nothing useful: focus is still on Cancel, and Confirm needs one more Tab.
		expect(early.focus()).toBe("cancel");
		early.tab();
		expect(early.focus()).toBe("confirm");
		const waited = box();
		await waited.load();
		waited.tab();
		expect(waited.focus()).toBe("confirm");
	});
});

