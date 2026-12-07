import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	createGraphSnapshot,
	createGraphWithSnapshot,
	selectGraphSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import {
	listGraphSnapshotsSync,
	readGraphSnapshotSync,
	readSelectedGraphSnapshotSync,
} from "../../../../../storage/graphs/graphSnapshotReader";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import type { SessionDbHandle } from "../../../../../storage/types";
import { stableJson } from "../../../../../storage/utils";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const roots: string[] = [];
const handles: SessionDbHandle[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Fresh GraphSnapshot document ownership", () => {
	it("publishes immutable revisions atomically and selects only on request", async () => {
		const db = await freshDb("snapshot_revisions");
		const first = document("First", "first");
		const second = document("Second", "second");

		createGraphWithSnapshot(db, {
			graph_id: "graph_a",
			graph_snapshot_id: "snapshot_a1",
			graph_json: first,
			created_at: "2026-09-03T00:00:00.000Z",
		});
		createGraphSnapshot(db, {
			graph_id: "graph_a",
			graph_snapshot_id: "snapshot_a2",
			graph_json: second,
			select: false,
			created_at: "2026-09-03T00:00:01.000Z",
		});

		expect(
			readSelectedGraphSnapshotSync(db, "graph_a")?.graph_snapshot_id,
		).toBe("snapshot_a1");
		expect(listGraphSnapshotsSync(db, "graph_a")).toEqual([
			expect.objectContaining({
				graph_snapshot_id: "snapshot_a1",
				revision_no: 1,
				document: first,
			}),
			expect.objectContaining({
				graph_snapshot_id: "snapshot_a2",
				revision_no: 2,
				document: second,
			}),
		]);

		selectGraphSnapshot(
			db,
			"graph_a",
			"snapshot_a2",
			"2026-09-03T00:00:02.000Z",
		);
		expect(readSelectedGraphSnapshotSync(db, "graph_a")?.document.name).toBe(
			"Second",
		);
		expect(readGraphSnapshotSync(db, "snapshot_a1")?.document).toEqual(first);
	});

	it("rejects payload-only, malformed, mismatched and cross-Graph facts with no growth", async () => {
		const db = await freshDb("snapshot_rejections");
		createGraphWithSnapshot(db, {
			graph_id: "graph_a",
			graph_snapshot_id: "snapshot_a",
			graph_json: document("A", "a"),
		});
		createGraphWithSnapshot(db, {
			graph_id: "graph_b",
			graph_snapshot_id: "snapshot_b",
			graph_json: document("B", "b"),
		});
		const before = counts(db);

		expect(() =>
			createGraphWithSnapshot(db, {
				graph_id: "payload_only",
				graph_json: graph("payload"),
			}),
		).toThrow("invalid_graph_snapshot");
		expect(() =>
			createGraphWithSnapshot(db, {
				graph_id: "blank_name",
				graph_json: { ...document("Valid", "blank"), name: " \t " },
			}),
		).toThrow("invalid_graph_snapshot");
		expect(() =>
			createGraphSnapshot(db, {
				graph_id: "graph_a",
				graph_json: { ...document("Bad", "bad"), extra: true },
			}),
		).toThrow("GRAPH_SCHEMA_UNKNOWN_FIELD");
		expect(() => selectGraphSnapshot(db, "graph_a", "snapshot_b")).toThrow(
			"graph_snapshot_not_owned",
		);
		expect(counts(db)).toEqual(before);
	});

	it("round-trips normalized name, profile, graph, selection and history after physical reopen", async () => {
		const { db, root } = await freshDbWithRoot("snapshot_reopen");
		const first = document("Reopen Graph", "one");
		const second = graphSnapshotDocument(graphPayloadFixture(graph("two")), {
			name: "Reopen Graph v2",
			execution_profile: {
				rerun: "conditional",
				recovery: "manual",
				reason: "Confirm externally",
			},
		});
		createGraphWithSnapshot(db, {
			graph_id: "graph_reopen",
			graph_snapshot_id: "snapshot_reopen_1",
			graph_json: first,
		});
		createGraphSnapshot(db, {
			graph_id: "graph_reopen",
			graph_snapshot_id: "snapshot_reopen_2",
			graph_json: second,
			select: true,
		});
		expect(
			(
				db.sqlite
					.prepare(
						"SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?",
					)
					.get("snapshot_reopen_2") as { graph_json: string }
			).graph_json,
		).toBe(stableJson(second));

		await closeTracked(db);
		const reopened = await openSessionDb({
			session_id: "snapshot_reopen",
			project_root: root,
			state_dir: root,
			create_if_missing: false,
		});
		handles.push(reopened.db);
		expect(readSelectedGraphSnapshotSync(reopened.db, "graph_reopen")).toEqual(
			expect.objectContaining({
				graph_snapshot_id: "snapshot_reopen_2",
				document: second,
			}),
		);
		expect(
			listGraphSnapshotsSync(reopened.db, "graph_reopen").map((row) => ({
				id: row.graph_snapshot_id,
				name: row.document.name,
			})),
		).toEqual([
			{ id: "snapshot_reopen_1", name: "Reopen Graph" },
			{ id: "snapshot_reopen_2", name: "Reopen Graph v2" },
		]);
	});
});

function graph(label: string) {
	return createGraphFixtureBuilder()
		.start("start", label)
		.end("end")
		.edge("edge_start_end", "start", "end")
		.build();
}

function document(name: string, label: string) {
	return graphSnapshotDocument(graphPayloadFixture(graph(label)), { name });
}

async function freshDb(name: string): Promise<SessionDbHandle> {
	return (await freshDbWithRoot(name)).db;
}

async function freshDbWithRoot(
	name: string,
): Promise<{ db: SessionDbHandle; root: string }> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-snapshot-document-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return { db: opened.db, root };
}

async function closeTracked(db: SessionDbHandle): Promise<void> {
	const index = handles.indexOf(db);
	if (index < 0) throw new Error("Snapshot fixture DB is not tracked.");
	handles.splice(index, 1);
	await closeSessionDb(db);
}

function counts(db: SessionDbHandle) {
	return {
		graphs: count(db, "graphs"),
		snapshots: count(db, "graph_snapshots"),
		events: count(db, "events"),
	};
}

function count(db: SessionDbHandle, table: string): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}
