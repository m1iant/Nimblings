import { parseGraphSnapshot } from "./graphSnapshotCodec";
import {
	sqliteConnectionLifetime,
	type SqliteConnectionLifetime,
} from "../sqlite/connectionLifetime";
import type { GraphSnapshotRecord } from "../types";
import type { SqliteDatabase } from "../sqlite/driverTypes";

export type GraphSnapshotSqlRow = {
	graph_snapshot_id: string;
	graph_id: string;
	revision_no: number;
	graph_json: string;
	created_at: string;
};

// Estimated retained payload, including raw UTF-16 JSON and parsed object/string
// overhead; this is not a measurement or hard bound on the JS engine's heap.
export const GRAPH_SNAPSHOT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const GRAPH_SNAPSHOT_CACHE_MAX_ENTRIES = 32;
const MAX_ENTRY_BYTES = 1024 * 1024;
type Entry = {
	row: GraphSnapshotSqlRow;
	record: GraphSnapshotRecord;
	bytes: number;
};
type Cache = { entries: Map<string, Entry>; bytes: number };
const caches = new WeakMap<SqliteConnectionLifetime, Cache>();

/** Called only AFTER the current row was selected. Event admission and public
 * redaction remain the reader's responsibility and are never cached here. */
export function validatedGraphSnapshotFromRow(
	sqlite: SqliteDatabase,
	row: GraphSnapshotSqlRow,
): GraphSnapshotRecord {
	const cache = connectionCache(sqlite);
	const hit = cache?.entries.get(row.graph_snapshot_id);
	if (hit && sameRow(hit.row, row)) {
		cache?.entries.delete(row.graph_snapshot_id);
		cache?.entries.set(row.graph_snapshot_id, hit);
		return structuredClone(hit.record);
	}
	if (hit && cache) {
		cache.entries.delete(row.graph_snapshot_id);
		cache.bytes -= hit.bytes;
	}
	let input: unknown;
	try {
		input = JSON.parse(row.graph_json);
	} catch {
		throw new Error(
			`stored_graph_snapshot_json_invalid: ${row.graph_snapshot_id}`,
		);
	}
	const record: GraphSnapshotRecord = {
		graph_snapshot_id: row.graph_snapshot_id,
		graph_id: row.graph_id,
		revision_no: row.revision_no,
		document: parseGraphSnapshot(input),
		created_at: row.created_at,
	};
	if (!cache) return record;
	const bytes = retainedBytes(row) + retainedBytes(record);
	if (bytes > MAX_ENTRY_BYTES) return record;
	cache.entries.set(row.graph_snapshot_id, { row: { ...row }, record, bytes });
	cache.bytes += bytes;
	for (const [id, entry] of cache.entries) {
		if (
			cache.entries.size <= GRAPH_SNAPSHOT_CACHE_MAX_ENTRIES &&
			cache.bytes <= GRAPH_SNAPSHOT_CACHE_MAX_BYTES
		)
			break;
		cache.entries.delete(id);
		cache.bytes -= entry.bytes;
	}
	// Neither the cached record nor any of its nested fields escapes.
	return structuredClone(record);
}

function connectionCache(sqlite: SqliteDatabase): Cache | undefined {
	const lifetime = sqliteConnectionLifetime(sqlite);
	if (!lifetime) return undefined;
	if (lifetime.closed) throw new Error("SQLite database is closed");
	let cache = caches.get(lifetime);
	if (!cache) {
		cache = { entries: new Map(), bytes: 0 };
		caches.set(lifetime, cache);
		const owned = cache;
		lifetime.cleanups.add(() => {
			owned.entries.clear();
			owned.bytes = 0;
			caches.delete(lifetime);
		});
	}
	return cache;
}

function sameRow(a: GraphSnapshotSqlRow, b: GraphSnapshotSqlRow): boolean {
	return (
		a.graph_snapshot_id === b.graph_snapshot_id &&
		a.graph_id === b.graph_id &&
		a.revision_no === b.revision_no &&

		a.graph_json === b.graph_json &&
		a.created_at === b.created_at
	);
}

function retainedBytes(value: unknown): number {
	if (typeof value === "string") return 32 + value.length * 2;
	if (value === null || typeof value !== "object") return 16;
	if (Array.isArray(value))
		return (
			64 + value.reduce((bytes, item) => bytes + 8 + retainedBytes(item), 0)
		);
	let bytes = 64;
	for (const [key, item] of Object.entries(value))
		bytes += 32 + key.length * 2 + retainedBytes(item);
	return bytes;
}
