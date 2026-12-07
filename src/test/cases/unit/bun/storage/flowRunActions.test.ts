import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	submitCommand,
} from "../../../../../storage/commands/commandStore";
import {
	createGraphSnapshot,
	createGraphWithSnapshot,
	selectGraphSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("normalized FlowRun Command storage contract", () => {
	it("queues a selected selector and binds the selected immutable Snapshot only at application", async () => {
		const db = await freshDb("graph_run_selected_storage");
		createGraphWithSnapshot(db, {
			graph_id: "graph_selected",
			graph_snapshot_id: "snapshot_selected_1",
			graph_json: graph("one"),
		});
		createGraphSnapshot(db, {
			graph_id: "graph_selected",
			graph_snapshot_id: "snapshot_selected_2",
			graph_json: graph("two"),
		});
		selectGraphSnapshot(db, "graph_selected", "snapshot_selected_1");
		const admitted = submitCommand(db, {
			client_command_id: "client_selected_storage",
			command_type: "graph.run",
			graph_id: "graph_selected",
		});
		expect(admitted.kind).toBe("accepted");
		if (admitted.kind !== "accepted") throw new Error("admission failed");
		expect(admitted.command).toMatchObject({
			status: "queued",
			target_graph_id: "graph_selected",
			target_graph_snapshot_id: null,
		});
		selectGraphSnapshot(db, "graph_selected", "snapshot_selected_2");
		const applied = applyQueuedCommand(db, admitted.command.command_id);
		expect(applied).toMatchObject({ status: "applied" });
		expect(
			db.sqlite
				.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?")
				.get(applied.applied_flow_run_id),
		).toEqual({ graph_snapshot_id: "snapshot_selected_2" });
	});

	it("rejects a cross-Graph exact selector with zero Command or Flow mutation", async () => {
		const db = await freshDb("graph_run_exact_storage");
		for (const suffix of ["a", "b"]) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_${suffix}`,
				graph_snapshot_id: `snapshot_${suffix}`,
				graph_json: graph(suffix),
			});
		}
		const rejected = submitCommand(db, {
			client_command_id: "client_cross_storage",
			command_type: "graph.run",
			graph_id: "graph_a",
			graph_snapshot_id: "snapshot_b",
		});
		expect(rejected).toMatchObject({ kind: "rejected", code: "graph_stale" });
		expect(count(db, "commands")).toBe(0);
		expect(count(db, "flow_runs")).toBe(0);
	});
});

async function freshDb(name: string): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase2c-storage-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

function graph(label: string) {
	return graphSnapshotDocument(
		graphPayloadFixture(
			createGraphFixtureBuilder()
				.start("start", label)
				.end("end")
				.edge("edge", "start", "end")
				.build(),
		),
		{ name: `Graph ${label}` },
	);
}

function count(db: SessionDbHandle, table: string): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as {
			total: number;
		}
	).total;
}
