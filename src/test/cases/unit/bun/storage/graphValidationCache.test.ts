import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createGraphWithSnapshot,
	createGraphSnapshotInTx,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import {
	listGraphSnapshotsSync,
	readGraphSnapshotSync,
	readSelectedGraphSnapshotSync,
} from "../../../../../storage/graphs/graphSnapshotReader";
import { readGraphVersionAtEventSeqSync } from "../../../../../storage/repositoryReaders/graphVersions";
import {
	closeSessionDb,
	openSessionDb,
} from "../../../../../storage/sessions/sessionDb";
import { openSqliteDatabase } from "../../../../../storage/sqlite/connection";
import { sqliteConnectionLifetime } from "../../../../../storage/sqlite/connectionLifetime";
import type {
	SessionDbHandle,
} from "../../../../../storage/types";
import type {
	SqliteDatabase,
} from "../../../../../storage/sqlite/driverTypes";
import {
	GRAPH_SNAPSHOT_CACHE_MAX_ENTRIES,
	validatedGraphSnapshotFromRow,
	type GraphSnapshotSqlRow,
} from "../../../../../storage/graphs/validatedGraphSnapshotCache";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const roots: string[] = [];
const handles: Array<SessionDbHandle | SqliteDatabase> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const db of handles.splice(0)) {
		if ("sqlite" in db) await closeSessionDb(db);
		else db.close();
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function row(name = "Graph", id = "snapshot"): GraphSnapshotSqlRow {
	const graph = createGraphFixtureBuilder()
		.start("start")
		.end("end")
		.edge("edge", "start", "end")
		.build();
	return {
		graph_snapshot_id: id,
		graph_id: "graph",
		revision_no: 1,
		graph_json: JSON.stringify(
			graphSnapshotDocument(graphPayloadFixture(graph), { name }),
		),
		created_at: "2026-09-24T00:00:00.000Z",
	};
}
function memory() {
	const db = openSqliteDatabase(":memory:");
	handles.push(db);
	return db;
}
async function session() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-graph-cache-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: "cache_session",
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return { root, db: opened.db };
}

describe("validated immutable GraphSnapshot cache", () => {
	it("validates once per exact connection/row and gives each caller independently mutable nested values", () => {
		const db = memory();
		const source = row();
		const parse = vi.spyOn(JSON, "parse");
		const first = validatedGraphSnapshotFromRow(db, source);
		first.document.name = "caller change";
		first.document.graph.nodes.length = 0;
		const proxy = new Proxy(db, {});
		const next = validatedGraphSnapshotFromRow(proxy, { ...source });
		expect(next.document.name).toBe("Graph");
		expect(next.document.graph.nodes).toHaveLength(2);
		expect(
			parse.mock.calls.filter(([input]) => input === source.graph_json),
		).toHaveLength(1);
		source.graph_id = "different_graph";
		expect(validatedGraphSnapshotFromRow(db, source).graph_id).toBe(
			"different_graph",
		);
		expect(
			parse.mock.calls.filter(([input]) => input === source.graph_json),
		).toHaveLength(2);
		const other = memory();
		expect(
			validatedGraphSnapshotFromRow(other, row("Other")).document.name,
		).toBe("Other");
	});

	it("rejects every first invalid row and revalidates changed raw JSON without negative caching", () => {
		const db = memory();
		const source = row();
		expect(() =>
			validatedGraphSnapshotFromRow(db, { ...source, graph_json: "{" }),
		).toThrow("stored_graph_snapshot_json_invalid");
		expect(() =>
			validatedGraphSnapshotFromRow(db, { ...source, graph_json: "{}" }),
		).toThrow("invalid_graph_snapshot");
		expect(validatedGraphSnapshotFromRow(db, source).document.name).toBe(
			"Graph",
		);
		expect(validatedGraphSnapshotFromRow(db, row("New")).document.name).toBe(
			"New",
		);
		const invalid = JSON.parse(source.graph_json);
		invalid.graph.edges = [];
		expect(() =>
			validatedGraphSnapshotFromRow(db, {
				...source,
				graph_json: JSON.stringify(invalid),
			}),
		).toThrow("invalid_graph_snapshot");
	});

	it("evicts by entry budget, refuses oversized rows, and clears ownership at close", () => {
		const db = memory();
		const first = row("First", "first");
		const parse = vi.spyOn(JSON, "parse");
		validatedGraphSnapshotFromRow(db, first);
		for (let index = 0; index < GRAPH_SNAPSHOT_CACHE_MAX_ENTRIES; index++)
			validatedGraphSnapshotFromRow(db, row(`Graph ${index}`, `s_${index}`));
		validatedGraphSnapshotFromRow(db, first);
		expect(
			parse.mock.calls.filter(([input]) => input === first.graph_json),
		).toHaveLength(2);
		const large = row("x".repeat(600_000));
		validatedGraphSnapshotFromRow(db, large);
		validatedGraphSnapshotFromRow(db, large);
		expect(
			parse.mock.calls.filter(([input]) => input === large.graph_json),
		).toHaveLength(2);
		const lifetime = sqliteConnectionLifetime(db);
		expect(lifetime?.cleanups.size).toBe(1);
		db.close();
		expect(lifetime?.cleanups.size).toBe(0);
		expect(() => validatedGraphSnapshotFromRow(db, first)).toThrow("closed");
	});

	it("evicts estimated payload bytes below the entry limit", () => {
		const db = memory();
		const first = row("first", "first");
		const parse = vi.spyOn(JSON, "parse");
		validatedGraphSnapshotFromRow(db, first);
		for (let index = 0; index < 20; index++)
			validatedGraphSnapshotFromRow(
				db,
				row(`${index}${"x".repeat(80_000)}`, `large_${index}`),
			);
		validatedGraphSnapshotFromRow(db, first);
		expect(
			parse.mock.calls.filter(([input]) => input === first.graph_json),
		).toHaveLength(2);
	});

	it("retains SQL row existence, selected revision, rollback, fixed-event admission and physical reopen", async () => {
		const { db, root } = await session();
		const initial = row("Initial", "initial");
		createGraphWithSnapshot(db, {
			graph_id: "graph",
			graph_snapshot_id: "initial",
			graph_json: JSON.parse(initial.graph_json),
		});
		const parse = vi.spyOn(JSON, "parse");
		const first = readGraphSnapshotSync(db, "initial");
		expect(readSelectedGraphSnapshotSync(db, "graph")).toEqual(first);
		expect(listGraphSnapshotsSync(db, "graph")).toEqual([first]);
		const created = db.sqlite
			.prepare(
				"SELECT event_seq FROM events WHERE subject_id=? AND event_type='graph.snapshot_created'",
			)
			.get("initial") as { event_seq: number };
		expect(
			readGraphVersionAtEventSeqSync(db, "initial", created.event_seq - 1),
		).toBeNull();
		expect(
			readGraphVersionAtEventSeqSync(db, "initial", created.event_seq)?.name,
		).toBe("Initial");
		// Normalized writer inside a real rolled-back transaction, no raw row injection.
		expect(() =>
			db.transaction((tx) => {
				createGraphSnapshotInTx(tx, {
					graph_id: "graph",
					graph_snapshot_id: "rolled_back",
					graph_json: JSON.parse(row("Temporary").graph_json),
					select: true,
				});
				expect(readGraphSnapshotSync(tx, "rolled_back")?.document.name).toBe(
					"Temporary",
				);
				throw new Error("rollback fixture");
			}),
		).toThrow("rollback fixture");
		expect(readGraphSnapshotSync(db, "rolled_back")).toBeNull();
		expect(readSelectedGraphSnapshotSync(db, "graph")?.document.name).toBe(
			"Initial",
		);
		db.transaction((tx) =>
			createGraphSnapshotInTx(tx, {
				graph_id: "graph",
				graph_snapshot_id: "rolled_back",
				graph_json: JSON.parse(row("Committed").graph_json),
				select: true,
			}),
		);
		expect(readGraphSnapshotSync(db, "rolled_back")?.document.name).toBe(
			"Committed",
		);
		expect(readSelectedGraphSnapshotSync(db, "graph")?.document.name).toBe(
			"Committed",
		);
		await closeSessionDb(db);
		const reopened = await openSessionDb({
			session_id: "cache_session",
			project_root: root,
			state_dir: root,
			create_if_missing: false,
		});
		handles.push(reopened.db);
		const before = parse.mock.calls.length;
		expect(readGraphSnapshotSync(reopened.db, "initial")).toEqual(first);
		expect(parse.mock.calls.length).toBeGreaterThan(before);
	});
});
