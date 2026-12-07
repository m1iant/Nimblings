import { describe, expect, it } from "vitest";

import { flowRunActivePollInterval } from "../../../../../webUI/flowRuns/pageFlowRun";

describe("FlowRun live polling", () => {
	it("polls every Fresh nonterminal Flow status until terminal", () => {
		expect(flowRunActivePollInterval(undefined)).toBe(false);
		for (const flowRunStatus of [
			"queued",
			"running",
			"pausing",
			"paused",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
		]) {
			expect(
				flowRunActivePollInterval({
					status: "ok",
					flow_status: flowRunStatus,
				}),
			).toBe(500);
		}
		for (const flowRunStatus of [
			"waiting_interaction",
			"interrupted",
			"succeeded",
			"failed",
			"cancelled",
		]) {
			expect(
				flowRunActivePollInterval({
					status: "ok",
					flow_status: flowRunStatus,
				}),
			).toBe(false);
		}
		expect(
			flowRunActivePollInterval({
				status: "ok",
				flow_status: "running",
				control_state: "pausing",
			}),
		).toBe(500);
		expect(
			flowRunActivePollInterval({
				status: "not_found",
				flow_status: "running",
			}),
		).toBe(false);
	});

	it("converges across a lost waiting-agent push until the Flow is terminal", () => {
		const intervals = ["waiting_agent", "running", "succeeded"].map(
			(flowRunStatus) =>
				flowRunActivePollInterval({
					status: "ok",
					flow_status: flowRunStatus,
				}),
		);
		expect(intervals).toEqual([500, 500, false]);
	});
});
