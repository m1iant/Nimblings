import { describe, expect, it } from "vitest";
import type { ConversationTurnSummaryDTO } from "../../../../../server";
import { statusClass } from "../../../../../webUI/components/statusClass";
import { guardRejectionsRepaired } from "../../../../../webUI/conversations/conversationTranscriptEntries";
import { runningHaloStyle } from "../../../../../webUI/graphs/graphCanvasNode";

const turn = (ordinal: number, extra: Partial<ConversationTurnSummaryDTO>) =>
	({ turn_id: `t${ordinal}`, turn_ordinal: ordinal, status: "completed", node_ref: { flow_run_id: "f", graph_node_id: "write", node_label: "Write" }, ...extra }) as ConversationTurnSummaryDTO;

describe("UI fixes found in the 2026-11-11 trial", () => {
	it("treats a Guard rejection as a step only when a repair attempt of the same node follows", () => {
		const rejected = { status: "failed" as const, failure: { category: "output_guard" as const, message: "missing line", recovery_hint: "" } };
		const repaired = guardRejectionsRepaired([
			turn(1, rejected),
			turn(2, { repair_context: { guard_id: "output_guard", target_label: "Write", source_label: "Write" } }),
			turn(3, rejected),
		]);
		// The last rejection has no repair after it: the node failed there.
		expect([...repaired]).toEqual(["t1"]);
		// A model error is a failure even when another attempt follows.
		expect(guardRejectionsRepaired([turn(1, { status: "failed", failure: { category: "model_error", message: "x", recovery_hint: "" } }),
			turn(2, { repair_context: { guard_id: "output_guard", target_label: "Write", source_label: "Write" } })]).size).toBe(0);
	});

	it("colours stopping on purpose purple and only failure red", () => {
		expect(statusClass("cancelled")).toBe("stopped");
		expect(statusClass("interrupted")).toBe("stopped");
		expect(statusClass("failed")).toBe("danger");
		expect(statusClass("error")).toBe("danger");
	});

	it("keeps the running glow strong when zoomed out and only a faint rim at reading size", () => {
		const read = (zoom: number) => {
			const style = runningHaloStyle(zoom) as Record<string, string>;
			return { spread: parseFloat(style["--running-halo-spread"]) * zoom, alpha: Number(style["--running-halo-alpha"]), fill: style["--running-halo-fill"] };
		};
		const far = read(.3);
		const near = read(1.2);
		expect(far.spread).toBeCloseTo(8, 0);
		expect(far.alpha).toBe(.65);
		expect(far.fill).toBe(".26");
		expect(near.spread).toBeCloseTo(1.5, 1);
		expect(near.alpha).toBe(.28);
		expect(near.fill).toBe("0");
		expect(read(.7).alpha).toBeGreaterThan(near.alpha);
		expect(read(.7).alpha).toBeLessThan(far.alpha);
	});
});
