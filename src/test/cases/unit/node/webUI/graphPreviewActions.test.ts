import { describe, expect, it } from "vitest";

import { graphPreviewPrimaryAction } from "../../../../../webUI/graphs/graphRevisionCard";

describe("Graph preview actions", () => {
	it("runs only the latest valid revision and restores only a historical valid revision", () => {
		expect(
			graphPreviewPrimaryAction({
				status: "ok",
				is_latest_revision: true,
				validation_summary: { eligible_for_confirmation: true },
			}),
		).toBe("run_latest");
		expect(
			graphPreviewPrimaryAction({
				status: "ok",
				is_latest_revision: false,
				validation_summary: { eligible_for_confirmation: true },
			}),
		).toBe("restore");
		expect(
			graphPreviewPrimaryAction({
				status: "invalid",
				is_latest_revision: false,
				validation_summary: { eligible_for_confirmation: false },
			}),
		).toBeUndefined();
	});
});
