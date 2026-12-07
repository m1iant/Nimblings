import { describe, expect, it } from "vitest";

import { readIntrospectionQuery } from "../../../../../storage/repositoryReaders/introspectionQuery";

import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	readLatestEventSeq,
	markFlowRunRunning,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const AT = "2026-09-04T11:00:00.000Z";
const BODY_SECRET = "TIMELINE_BODY_MUST_NOT_ESCAPE";

describe("fixed-boundary timeline Introspection", () => {
	it("reads exact Flow timeline identity at S without S+1 events or event bodies", async () => {
		const db = await openTempSessionDb();
		const flowRunId = createFlowFixture(db);
		const snapshot = await readLatestEventSeq(db);
		const readAt = (boundary: number) =>
			db.transaction((tx) =>
				readIntrospectionQuery(tx, boundary, {
					view: "events",
					filter: { flow_run_id: flowRunId },
				}),
			);
		const captured = readAt(snapshot);
		const otherSession = await openTempSessionDb();
		expect(
			otherSession.transaction((tx) =>
				readIntrospectionQuery(tx, 0, {
					view: "events",
					filter: { flow_run_id: flowRunId },
				}),
			),
		).toMatchObject({ returned: 0, items: [] });
		expect(JSON.stringify(captured)).toContain(flowRunId);
		expect(JSON.stringify(captured)).not.toContain(BODY_SECRET);
		expect(JSON.stringify(captured)).not.toContain("payload");
		createNodeRun(db, {
			node_run_id: "node_after_capture",
			flow_run_id: flowRunId,
			graph_node_id: "typescript",
			status: "ready",
			created_at: AT,
		});
		expect(await readLatestEventSeq(db)).toBeGreaterThan(snapshot);
		expect(readAt(snapshot)).toEqual(captured);
		expect(JSON.stringify(captured)).not.toContain("node_after_capture");
		expect(JSON.stringify(readAt(await readLatestEventSeq(db)))).toContain(
			"node_after_capture",
		);
	});

});

function createFlowFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): string {
	const graph = createGraphFixtureBuilder()
		.start()
		.typeScriptNode("typescript", { label: BODY_SECRET, code: "return 1" })
		.end()
		.edge("start_typescript", "start", "typescript")
		.edge("typescript_end", "typescript", "end")
		.build();
	const stored = createGraphWithSnapshot(db, {
		graph_id: "graph_timeline_introspection",
		graph_snapshot_id: "snapshot_timeline_introspection",
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
		created_at: AT,
	});
	createFlowRun(db, {
		flow_run_id: "flow_timeline_introspection",
		graph_snapshot_id: stored.graph_snapshot_id,
		created_at: AT,
	});
	markFlowRunRunning(db, "flow_timeline_introspection", AT);
	return "flow_timeline_introspection";
}
