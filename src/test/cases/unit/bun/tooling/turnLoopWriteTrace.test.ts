import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSessionDbHandle } from "../../../../../storage";
import { openSqliteDatabase } from "../../../../../storage/sqlite/connection";
import { sqliteConnectionLifetime } from "../../../../../storage/sqlite/connectionLifetime";
import { newStorageId, nowIso } from "../../../../../storage/utils";
import { testTime } from "../../../../support/common/testTime";
import { assertTraceEqual, createTracedIdSource, firstTraceDifference, traceBytes } from "../../../../support/common/turnLoopTrace";
import { traceSqliteWrites } from "../../../../support/storage/sqliteWriteTrace";
import { installTurnLoopSources } from "../../../../support/storage/turnLoopSources";
import { captureTeammateWriteTrace } from "../../../../support/fixtures/server/turnLoopWriteTrace.support";

describe("synchronous turn-loop write and ID evidence", () => {
	it("observes storage nested savepoints and rollback, forwarding values and the identical error", () => {
		const raw = openSqliteDatabase(":memory:");
		raw.exec("CREATE TABLE commands (id TEXT PRIMARY KEY, body BLOB)");
		const trace = traceSqliteWrites(raw);
		const db = createSessionDbHandle(trace.sqlite, { session_id: "trace", db_path: ":memory:", project_root: tmpdir() });
		const failure = new Error("rollback child");
		try {
			expect(sqliteConnectionLifetime(trace.sqlite)).toBe(sqliteConnectionLifetime(raw));
			const result = db.transactionImmediate!(tx => {
				tx.sqlite.prepare("INSERT INTO commands VALUES (?, ?)").run("outer", new Uint8Array([0, 255]));
				try {
					db.transaction(child => {
						child.sqlite.prepare("INSERT INTO commands VALUES (?, ?)").run("child", null);
						throw failure;
					});
				} catch (error) { expect(error).toBe(failure); }
				return 42;
			});
			expect(result).toBe(42);
			expect(raw.prepare("SELECT * FROM commands").all()).toEqual([{ id: "outer", body: new Uint8Array([0, 255]) }]);
			expect(trace.entries.filter(row => row.kind === "boundary").map(row => [row.action, row.transaction])).toEqual([
				["BEGIN", { id: 1, depth: 1, parent: null }],
				["SAVEPOINT", { id: 2, depth: 2, parent: 1 }],
				["ROLLBACK_TO_AND_RELEASE", { id: 2, depth: 2, parent: 1 }],
				["COMMIT", { id: 1, depth: 1, parent: null }],
			]);
			expect(trace.entries.find(row => row.action === "ROLLBACK_TO_AND_RELEASE")?.outcome).toMatchObject({ status: "threw", error: { message: failure.message } });
		} finally { db.close(); }
	});

	it("keeps raw prepare/run bindings, RETURNING, named parameters, repeated no-argument calls and write errors", () => {
		const raw = openSqliteDatabase(":memory:");
		raw.exec("CREATE TABLE operations (id TEXT PRIMARY KEY, body BLOB)");
		const trace = traceSqliteWrites(raw);
		try {
			const bytes = new Uint8Array([3, 1]);
			const initial = { id: "one", body: bytes };
			const statement = trace.sqlite.prepare("INSERT INTO operations VALUES ($id, $body) RETURNING id", initial);
			expect(statement.get()).toEqual({ id: "one" });
			bytes[0] = 99;
			expect(trace.entries[0]?.prepareBindings).toEqual([{ id: "one", body: new Uint8Array([3, 1]) }]);
			expect(trace.entries[0]?.bindings).toEqual([]);
			expect(() => statement.run()).toThrow();
			expect(trace.entries[1]?.outcome?.status).toBe("threw");
			trace.sqlite.prepare("/* UPDATE ignored SET x=1 */ WITH ids AS (SELECT 'DELETE FROM fake') UPDATE operations SET body=? WHERE id=? RETURNING id").all(null, "one");
			expect(trace.entries[2]?.targets).toEqual([{ action: "UPDATE", table: "operations" }]);
			trace.sqlite.prepare('DELETE FROM "operations" WHERE id=? RETURNING id').values("one");
			expect(trace.entries[3]?.targets).toEqual([{ action: "DELETE", table: "operations" }]);
			expect(() => trace.sqlite.prepare("INSERT INTO missing VALUES (?)")).toThrow();
			expect(trace.entries[4]).toMatchObject({ method: "prepare", outcome: { status: "threw" } });
		} finally { trace.sqlite.close(); }
	});

	it("retains explicit boundaries, every requested table and batch order without recording reads", () => {
		const raw = openSqliteDatabase(":memory:");
		const tables = ["model_calls", "operations", "tool_invocations", "conversation_items", "turns", "input_requests", "agent_spawns", "commands", "events"];
		for (const table of tables) raw.exec(`CREATE TABLE ${table} (id INTEGER)`);
		const trace = traceSqliteWrites(raw);
		try {
			trace.sqlite.exec("BEGIN");
			trace.sqlite.exec(tables.map(table => `INSERT INTO ${table} VALUES (1)`).join(";"));
			trace.sqlite.exec("ROLLBACK");
			trace.sqlite.prepare("SELECT 'INSERT INTO events VALUES (2)'").get();
			expect(trace.entries.map(row => row.action)).toEqual(["BEGIN", tables.map(() => "INSERT").join("+"), "ROLLBACK"]);
			expect(trace.entries[1]?.targets.map(target => target.table)).toEqual(tables);
			expect(trace.entries.map(row => row.transaction?.id)).toEqual([1, 1, 1]);
			trace.sqlite.exec("BEGIN");
			trace.sqlite.exec("SAVEPOINT named");
			trace.sqlite.prepare("INSERT INTO commands VALUES (?)").run(2);
			trace.sqlite.exec("ROLLBACK TO SAVEPOINT named");
			trace.sqlite.exec("RELEASE SAVEPOINT named");
			trace.sqlite.exec("COMMIT");
			expect(trace.entries.slice(3).map(row => row.transaction?.depth)).toEqual([1, 2, 2, 2, 2, 1]);
		} finally { trace.sqlite.close(); }
	});

	it("forwards all native transaction modes and successful nested releases", () => {
		const raw = openSqliteDatabase(":memory:");
		const trace = traceSqliteWrites(raw);
		try {
			const tx = trace.sqlite.transaction((value: number) => value + 1);
			expect(tx(1)).toBe(2);
			expect(tx.deferred(2)).toBe(3);
			expect(tx.immediate(3)).toBe(4);
			expect(tx.exclusive(4)).toBe(5);
			trace.sqlite.transaction(() => trace.sqlite.transaction(() => 1)())();
			expect(trace.entries.at(-2)?.action).toBe("RELEASE");
			expect(trace.entries.at(-1)?.action).toBe("COMMIT");
		} finally { trace.sqlite.close(); }
	});

	it("uses one sequence for interleaved next/fork calls, including default prefixes and repeated namespaces", () => {
		const trace = createTracedIdSource("ids");
		const child = trace.ids.fork("agent");
		const first = child.next("tool");
		trace.ids.next();
		const sibling = trace.ids.fork("agent");
		expect(sibling.next("tool")).toBe(first);
		expect(trace.entries.map(row => [row.sequence, row.action, row.namespace, row.prefix])).toEqual([
			[1, "fork", [], "agent"], [2, "next", ["agent"], "tool"], [3, "next", [], undefined],
			[4, "fork", [], "agent"], [5, "next", ["agent"], "tool"],
		]);
		expect(trace.entries[1]?.returned).toBe(first);
	});

	it("covers storage default ID/time calls through scoped Vitest spies and restores them", () => {
		const originalTime = nowIso;
		const source = installTurnLoopSources("storage");
		try {
			const id = newStorageId("command");
			expect(source.entries.at(-1)).toMatchObject({ action: "next", namespace: ["storage-default"], prefix: "command", returned: id });
			expect(nowIso()).toBe("2030-01-01T00:00:00.000Z");
			source.clock.advanceBy(1000);
			expect(new Date().toISOString()).toBe("2030-01-01T00:00:01.000Z");
			expect(nowIso()).toBe("2030-01-01T00:00:01.000Z");
		} finally { source.restore(); }
		expect(nowIso).toBe(originalTime);
	});

	it("reports the first raw path/value and preserves types, member order and absent values", () => {
		expect(firstTraceDifference({ ids: ["a", "b"] }, { ids: ["b", "a"] })).toEqual({ path: "$.ids[0]", left: "a", right: "b" });
		expect(() => assertTraceEqual({ id: 1n }, { id: "1" })).toThrow('Trace mismatch at $.id');
		for (const [a, b] of [[undefined, null], [-0, 0], [NaN, null], [{ a: 1, b: 2 }, { b: 2, a: 1 }], [new Uint8Array([1]), [1]], [Array(1), [undefined]]]) {
			expect(traceBytes(a)).not.toBe(traceBytes(b));
		}
	});

	it("captures Teammate direct chat twice with byte-identical writes, events, full checkpoints and ID/time traces", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-turn-loop-trace-"));
		const captures: Awaited<ReturnType<typeof captureTeammateWriteTrace>>[] = [];
		try {
			for (let index = 0; index < 2; index++) captures.push(await captureTeammateWriteTrace(join(root, "scene")));
			assertTraceEqual(captures[0], captures[1]);
			expect(traceBytes(captures[0])).toBe(traceBytes(captures[1]));
			expect(captures[0]!.checkpoints).toHaveLength(1);
			expect(captures[0]!.events.length).toBeGreaterThan(0);
			expect(captures[0]!.writes.some(row => row.transaction && row.transaction.depth > 1)).toBe(true);
			expect(captures[0]!.ids.some(row => row.prefix === "tool_invocation")).toBe(true);
		} finally { rmSync(root, { recursive: true, force: true }); }
	}, testTime(30_000));
});
