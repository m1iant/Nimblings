import { describe, expect, it } from "vitest";

import { statusClass } from "../../../../../webUI/components/statusClass";
import { runtimeCallResultClass } from "../../../../../webUI/operations/operationDetailContent";
import { flowRunShowsRunning } from "../../../../../webUI/flowRuns/runStatus";

// An AINode waiting for its Agent is still running; running is green.
describe("running is green wherever it shows", () => {
	it("colours running and the work waits that read as running green, never as success", () => {
		for (const status of ["running", "waiting_agent", "waiting_tool", "waiting_graph"]) {
			expect(statusClass(status)).toBe("is-running");
			expect(runtimeCallResultClass(status)).toBe("run");
		}
		expect(runtimeCallResultClass("started")).toBe("run");
	});

	it("keeps waiting for the user, pauses and unstarted work yellow, and endings their own colour", () => {
		expect(statusClass("waiting_input")).toBe("warning");
		expect(statusClass("paused")).toBe("neutral");
		expect(statusClass("queued")).toBe("warning");
		expect(statusClass("needs_recovery")).toBe("warning");
		expect(statusClass("succeeded")).toBe("success");
		expect(statusClass("failed")).toBe("danger");
		expect(runtimeCallResultClass("pending")).toBe("warn");
		expect(runtimeCallResultClass("succeeded")).toBe("ok");
	});

	it("keeps the pulse while the Flow waits on a tool, an Agent or the user, and drops it once paused or ended", () => {
		for (const status of ["queued", "running", "waiting_tool", "waiting_agent", "waiting_graph", "waiting_input", "waiting_interaction"])
			expect(flowRunShowsRunning(status)).toBe(true);
		for (const status of ["paused", "needs_recovery", "interrupted", "succeeded", "failed", "cancelled", undefined])
			expect(flowRunShowsRunning(status)).toBe(false);
	});
});
