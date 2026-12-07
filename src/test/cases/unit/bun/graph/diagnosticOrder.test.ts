import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import type { GraphDiagnostic } from "../../../../../graph/definition/diagnostics";
import { orderGraphDiagnostics } from "../../../../../graph/validation/diagnosticOrder";

const ts = { code: 'return "ok";' };
/** Only the IDs matter: the ordering tells nodes from edges by the draft. */
const draft = createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts).typeScriptNode("b2", ts)
	.typeScriptNode("outside", ts).typeScriptNode("join", ts).end("end")
	.edge("s", "start", "fork").edge("fb", "fork", "b2").edge("leave", "b2", "outside")
	.edge("oe", "outside", "end").edge("e", "join", "end").build();

const error = (code: GraphDiagnostic["code"], ref: GraphDiagnostic["ref"], details?: Record<string, unknown>): GraphDiagnostic =>
	({ severity: "error", code, message: `${code} message`, path: "$.edges", ref, ...(details ? { details } : {}) });

describe("Ordering graph diagnostics", () => {
	const loopLabel: GraphDiagnostic = { severity: "warning", code: "GRAPH_LOOP_LABEL_MISSING", message: "name the loop", path: "$.nodes", ref: { graph_node_id: "outside" } };
	const tooLarge: GraphDiagnostic = { severity: "warning", code: "GRAPH_FLOW_TOO_LARGE", message: "too many combinations", path: "$.edges", ref: { graph_node_id: "outside" } };
	const forkJoin = error("GRAPH_JOIN_MIXED", { graph_node_id: "fork" });
	const leaves = error("GRAPH_PARALLEL_BRANCH_LEAVES", { edge_id: "leave" }, { fork: "fork", join: "join", from: "b2", to: "outside" });
	const fanIn = error("GRAPH_FLOW_JOIN_STUCK", { graph_node_id: "outside" }, { ambiguous_edge_pairs: [["leave", "oe"]] });
	const ordered = orderGraphDiagnostics([loopLabel, forkJoin, fanIn, tooLarge, leaves], draft);

	it("puts the parallel structure error first and keeps every diagnostic", () => {
		expect(ordered.map((item) => item.code)).toEqual([
			"GRAPH_PARALLEL_BRANCH_LEAVES",
			"GRAPH_LOOP_LABEL_MISSING",
			"GRAPH_JOIN_MIXED",
			"GRAPH_FLOW_TOO_LARGE",
			"GRAPH_FLOW_JOIN_STUCK",
		]);
	});

	it("marks only an error at the same nodes or edges, not one that merely shares the section's fork", () => {
		expect(ordered.find((item) => item.code === "GRAPH_FLOW_JOIN_STUCK")?.message).toContain("probably follows from GRAPH_PARALLEL_BRANCH_LEAVES at edge leave");
		expect(ordered.find((item) => item.code === "GRAPH_JOIN_MIXED")).toEqual(forkJoin);
	});

	it("leaves warnings as they were, even at the same nodes", () => {
		expect(ordered.filter((item) => item.severity === "warning")).toEqual([loopLabel, tooLarge]);
	});

	it("changes nothing without a parallel structure error", () => {
		expect(orderGraphDiagnostics([loopLabel, forkJoin, fanIn], draft)).toEqual([loopLabel, forkJoin, fanIn]);
	});
});
