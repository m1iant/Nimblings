import { describe, expect, it } from "vitest";
import { flowRunModelText } from "../../../../../server/captain/captainFlowRunWait";

describe("graph.run result for the model", () => {
	it("keeps the result handed to the EndNode out of the JSON string, as written", () => {
		const text = flowRunModelText({ execution_phase: "terminal", status: "succeeded",
			result: { from_node_id: "ask", from_label: "Ask", text: 'The user chose "plan B".\nKeep the hotel list.' } }, "Graph execution succeeded.");
		expect(text).toContain('"text":"<below>"');
		expect(text.endsWith('--- result text ---\nThe user chose "plan B".\nKeep the hotel list.')).toBe(true);
		expect(text).not.toContain('\\"');
	});

	it("stays plain JSON when there is no result text", () => {
		expect(JSON.parse(flowRunModelText({ status: "failed" }, "Graph execution failed."))).toEqual({ status: "failed", summary: "Graph execution failed." });
	});
});
