import { describe, expect, it } from "vitest";

import {
	createFlowRun,
	createGraphWithSnapshot,
	markFlowRunRunning,
	submitCommand,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("storage public API: normalized core runs", () => {
	it("publishes Graph, Snapshot and Flow lifecycle facts through their exact owners", async () => {
		const db = await openTempSessionDb();
		createGraphWithSnapshot(db, {
			graph_id: "graph_core_current",
			graph_snapshot_id: "snapshot_core_current",
			graph_json: graphSnapshotDocument(structuralGraph()),
			created_at: "2026-05-16T00:00:00.000Z",
		});
		const flowRun = createFlowRun(db, {
			flow_run_id: "flow_core_current",
			graph_snapshot_id: "snapshot_core_current",
			created_at: "2026-05-16T00:00:01.000Z",
		});
		markFlowRunRunning(db, flowRun.flow_run_id, "2026-05-16T00:00:02.000Z");
		terminalizeFlowRun(db, {
			flow_run_id: flowRun.flow_run_id,
			status: "succeeded",
			terminal_at: "2026-05-16T00:00:03.000Z",
		});

		expect(
			db.sqlite
				.prepare(
					"SELECT graph_snapshot_id, status, started_at, terminal_at FROM flow_runs WHERE flow_run_id=?",
				)
				.get(flowRun.flow_run_id),
		).toEqual({
			graph_snapshot_id: "snapshot_core_current",
			status: "succeeded",
			started_at: "2026-05-16T00:00:02.000Z",
			terminal_at: "2026-05-16T00:00:03.000Z",
		});
		expect(
			(
				db.sqlite
					.prepare(
						"SELECT event_type FROM events WHERE subject_id=? ORDER BY event_seq",
					)
					.all(flowRun.flow_run_id) as Array<{ event_type: string }>
			).map((event) => event.event_type),
		).toEqual(["flow_run.created", "flow_run.running", "flow_run.terminal"]);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("keeps current Command idempotency independent of the Event history", async () => {
		const db = await openTempSessionDb();
		createGraphWithSnapshot(db, {
			graph_id: "graph_command_current",
			graph_snapshot_id: "snapshot_command_current",
			graph_json: graphSnapshotDocument(structuralGraph()),
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_command_current",
			command_type: "graph.run",
			graph_id: "graph_command_current",
			now: "2026-05-16T00:10:00.000Z",
		});
		const beforeRetry = factCounts(db);
		const retry = submitCommand(db, {
			client_command_id: "client_command_current",
			command_type: "graph.run",
			graph_id: "graph_command_current",
			now: "2026-05-16T00:10:01.000Z",
		});
		const conflict = submitCommand(db, {
			client_command_id: "client_command_current",
			command_type: "graph.run",
			graph_id: "graph_different",
			now: "2026-05-16T00:10:02.000Z",
		});
		expect(accepted.kind).toBe("accepted");
		expect(retry.kind).toBe("idempotent");
		expect(conflict.kind).toBe("conflict");
		expect(factCounts(db)).toEqual(beforeRetry);
	});

	it("does not expose retired projection rebuild or Event mutation as current core authority", async () => {
		const storage = await import("../../../../../storage");
		expect(storage).not.toHaveProperty("appendRuntimeEvent");
		expect(storage).not.toHaveProperty("rebuildProjections");
		expect(storage).not.toHaveProperty("insertGraphSync");
		expect(storage).not.toHaveProperty("putGraphSnapshotInTx");
		expect(storage).not.toHaveProperty("writeGraphPreview");
	});
});

function structuralGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.end("end")
		.edge("edge_start_end", "start", "end")
		.build();
}

function factCounts(db: Awaited<ReturnType<typeof openTempSessionDb>>) {
	return Object.fromEntries(
		["commands", "flow_runs", "events"].map((table) => [
			table,
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
					count: number;
				}
			).count,
		]),
	);
}
