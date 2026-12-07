import { describe, expect, it } from "vitest";

import { statusClass } from "../../../../../webUI/components/statusClass";

describe("Flow node execution-state display", () => {
	it("keeps not-run and ran neutral while completion and failure retain meaning", () => {
		expect(statusClass("not_run")).toBe("neutral");
		expect(statusClass("ran")).toBe("neutral");
		expect(statusClass("completed")).toBe("success");
		expect(statusClass("failed")).toBe("danger");
	});

});
