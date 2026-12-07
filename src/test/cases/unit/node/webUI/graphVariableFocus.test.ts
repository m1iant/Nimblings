import { describe, expect, it } from "vitest";

import { graphVariableNamesForSelection } from "../../../../../webUI/graphs/graphFocus";

const variables = [
	{ name: "read_here", reader_graph_node_ids: ["node_a"], writer_graph_node_ids: [] },
	{ name: "written_here", reader_graph_node_ids: [], writer_graph_node_ids: ["node_a"] },
	{ name: "elsewhere", reader_graph_node_ids: ["node_b"], writer_graph_node_ids: [] },
];

describe("Graph sidebar variable focus", () => {
	it("keeps only variables read or written by the selected node", () => {
		expect(graphVariableNamesForSelection(variables, { kind: "node", id: "node_a" })).toEqual([
			"read_here", "written_here",
		]);
		expect(graphVariableNamesForSelection(variables, { kind: "guard", id: "node_a:in", nodeId: "node_a", port: "in" })).toEqual([
			"read_here", "written_here",
		]);
		expect(graphVariableNamesForSelection(variables, { kind: "node", id: "node_without_variables" })).toEqual([]);
	});

	it("keeps the clicked Watch variable and clears dimming with the canvas selection", () => {
		expect(graphVariableNamesForSelection(variables, { kind: "variable", id: "elsewhere" })).toEqual(["elsewhere"]);
		expect(graphVariableNamesForSelection(variables, null)).toBeUndefined();
		expect(graphVariableNamesForSelection(variables, { kind: "edge", id: "edge_a" })).toBeUndefined();
	});
});
