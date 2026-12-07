import { describe, expect, it } from "vitest";

import {
	shouldSubmitComposerOnKeyDown,
} from "../../../../../webUI/conversations/input/orderedInputEditor";

describe("message composer keyboard handling", () => {
	it("does not submit the Enter key used to commit an IME composition", () => {
		expect(
			shouldSubmitComposerOnKeyDown({
				key: "Enter",
				shiftKey: false,
				isComposing: true,
			}),
		).toBe(false);
		expect(
			shouldSubmitComposerOnKeyDown({
				key: "Enter",
				shiftKey: false,
				keyCode: 229,
			}),
		).toBe(false);
		expect(
			shouldSubmitComposerOnKeyDown({
				key: "Enter",
				shiftKey: false,
				isComposing: false,
				keyCode: 13,
			}),
		).toBe(true);
	});

});
