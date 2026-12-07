import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	createGraphWithSnapshot,
	readCommandByClientIdSync,
	submitCommand,
} from "../../../../../storage";
import { graphPayloadFixture, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Phase 2 normalized cleanup command boundary", () => {
	it("uses typed normalized Command effects instead of serialized result or diagnostic columns", async () => {
		const db = await openTempSessionDb();
		createGraphWithSnapshot(db, {
			graph_id: "graph_cleanup_boundary",
			graph_snapshot_id: "snapshot_cleanup_boundary",
			graph_json: graphSnapshotDocument(graphPayloadFixture(minimalGraph())),
			created_at: "2026-09-01T00:00:00.000Z",
		});
		const submitted = submitCommand(db, {
			client_command_id: "client_cleanup_boundary",
			command_type: "graph.run",
			graph_id: "graph_cleanup_boundary",
			now: "2026-09-01T00:00:01.000Z",
		});
		if (submitted.kind !== "accepted") {
			throw new Error(`Expected accepted Command, got ${submitted.kind}.`);
		}
		const applied = applyQueuedCommand(
			db,
			submitted.command.command_id,
			{ flow_run_id: "flow_cleanup_boundary" },
			"2026-09-01T00:00:02.000Z",
		);

		expect(applied).toMatchObject({
			command_type: "graph.run",
			status: "applied",
			applied_flow_run_id: "flow_cleanup_boundary",
			failure_code: null,
			failure_json: null,
		});
		expect(Object.hasOwn(applied, "result_ref_json")).toBe(false);
		expect(Object.hasOwn(applied, "diagnostics_json")).toBe(false);
		expect(readCommandByClientIdSync(db, "client_cleanup_boundary")).toEqual(
			applied,
		);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});
});

function minimalGraph() {
	return {
		nodes: [
			{ graph_node_id: "start", kind: "StartNode", config: {} },
			{ graph_node_id: "end", kind: "EndNode", config: {} },
		],
		edges: [
			{ edge_id: "edge_start_end", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "end" } },
		],
		contract: { variables: [], teammate_refs: [] },
	};
}
