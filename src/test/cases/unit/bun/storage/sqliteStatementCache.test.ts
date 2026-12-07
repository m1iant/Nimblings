import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sqliteConnectionLifetime } from "../../../../../storage/sqlite/connectionLifetime";
import {
	STATEMENT_CACHE_MAX_ENTRIES,
	withStatementCache,
} from "../../../../../storage/sqlite/statementCache";
import type {
	SqliteDatabase,
	SqliteParams,
} from "../../../../../storage/sqlite/driverTypes";

const handles: SqliteDatabase[] = [];
afterEach(() => {
	for (const db of handles.splice(0)) db.close();
	vi.restoreAllMocks();
});

function fixture() {
	const raw = new Database(":memory:", { strict: true });
	const prepared: Array<Statement & { isFinalized: boolean }> = [];
	const nativePrepare = raw.prepare.bind(raw);
	vi.spyOn(raw, "prepare").mockImplementation((...args) => {
		const statement = nativePrepare(...args);
		prepared.push(statement as Statement & { isFinalized: boolean });
		return statement;
	});
	const db = withStatementCache(raw);
	handles.push(db);
	return { db, raw, prepared };
}

describe("connection-owned compiled SQLite programs", () => {
	it("reuses compilation across reads while isolating held handles and fresh NULL bindings", () => {
		const { db, prepared } = fixture();
		const first = db.prepare("SELECT ? AS value");
		const second = db.prepare("SELECT ? AS value");
		expect(first.get("first")).toEqual({ value: "first" });
		expect(second.get("second")).toEqual({ value: "second" });
		expect(first.get()).toEqual({ value: "first" });
		expect(second.values()).toEqual([["second"]]);
		expect(db.prepare("SELECT ? AS value").get()).toEqual({ value: null });
		expect(prepared).toHaveLength(1);
	});

	it("does not cache rows or write results; transactions, rollback and schema changes stay live", () => {
		const { db } = fixture();
		db.exec("CREATE TABLE example (a INTEGER)");
		const insert = db.prepare("INSERT INTO example VALUES (?)");
		const rows = db.prepare("SELECT * FROM example");
		expect(rows.all()).toEqual([]);
		expect(insert.run(1).changes).toBe(1);
		db.transaction(() => {
			insert.run(2);
			db.transaction(() => insert.run(3))();
		})();
		expect(() =>
			db
				.transaction(() => {
					insert.run(4);
					throw new Error("rollback");
				})
				.immediate(),
		).toThrow("rollback");
		expect(rows.all()).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
		db.exec("ALTER TABLE example ADD COLUMN b TEXT DEFAULT 'new'");
		expect(rows.get()).toEqual({ a: 1, b: "new" });
		db.prepare(
			"/* schema change */ ALTER TABLE example ADD COLUMN c INTEGER DEFAULT 4",
		).run();
		expect(db.prepare("SELECT * FROM example").get()).toEqual({
			a: 1,
			b: "new",
			c: 4,
		});
	});

	it("copies binary bindings per handle and avoids retaining large body programs", () => {
		const { db, prepared } = fixture();
		const statement = db.prepare("SELECT ? AS value");
		const value = Buffer.from([1, 2, 3]);
		statement.get(value);
		value[0] = 9;
		expect(statement.get()).toEqual({ value: new Uint8Array([1, 2, 3]) });
		const before = prepared.at(-1);
		statement.get("x".repeat(70_000));
		expect(before?.isFinalized).toBe(true);
		expect(db.prepare("SELECT ? AS value").get("small")).toEqual({
			value: "small",
		});
		expect(statement.get()).toEqual({ value: "x".repeat(70_000) });
	});

	it("drops metadata from rolled-back DDL including nested savepoints, but retains successful read reuse", () => {
		const { db, prepared } = fixture();
		db.exec(
			"CREATE TABLE rollback_data (a INTEGER); INSERT INTO rollback_data VALUES (1)",
		);
		const sql = "SELECT * FROM rollback_data";
		expect(() =>
			db.transaction(() => {
				db.exec(
					"ALTER TABLE rollback_data ADD COLUMN b TEXT DEFAULT 'temporary'",
				);
				expect(db.prepare(sql).get()).toEqual({ a: 1, b: "temporary" });
				throw new Error("rollback DDL");
			})(),
		).toThrow("rollback DDL");
		expect(db.prepare(sql).get()).toEqual({ a: 1 });
		db.transaction(() => {
			db.exec("ALTER TABLE rollback_data ADD COLUMN b TEXT DEFAULT 'outer'");
			expect(() =>
				db
					.transaction(() => {
						db.prepare(
							"ALTER TABLE rollback_data ADD COLUMN c INTEGER DEFAULT 3",
						).run();
						expect(db.prepare(sql).get()).toEqual({ a: 1, b: "outer", c: 3 });
						throw new Error("nested rollback");
					})
					.immediate(),
			).toThrow("nested rollback");
			expect(db.prepare(sql).get()).toEqual({ a: 1, b: "outer" });
		}).exclusive();
		const before = prepared.length;
		db.transaction(() => db.prepare(sql).all()).deferred();
		db.transaction(() => db.prepare(sql).all())();
		expect(prepared.length).toBe(before);
	});

	it("evicts idle programs, never invalidates escaped logical handles, and bounds retained count", () => {
		const { db, prepared } = fixture();
		const held = db.prepare("SELECT ? AS held");
		held.get("old");
		for (let n = 0; n < STATEMENT_CACHE_MAX_ENTRIES + 10; n++)
			db.prepare(`SELECT ${n}`).get();
		expect(prepared[0]?.isFinalized).toBe(true);
		expect(
			prepared.filter((statement) => !statement.isFinalized).length,
		).toBeLessThanOrEqual(STATEMENT_CACHE_MAX_ENTRIES);
		expect(held.get()).toEqual({ held: "old" });
	});

	it("also evicts for the byte budget below the entry limit", () => {
		const { db, prepared } = fixture();
		for (let n = 0; n < 24; n++)
			db.prepare(`SELECT ? AS value /* ${n} */`).get("x".repeat(28_000));
		expect(prepared).toHaveLength(24);
		expect(prepared[0]?.isFinalized).toBe(true);
		expect(
			prepared.filter((statement) => !statement.isFinalized).length,
		).toBeLessThan(24);
	});

	it("matches dedicated Bun for every admitted exceptional scalar binding", () => {
		const { db, raw } = fixture();
		const candidates = [
			undefined,
			NaN,
			Infinity,
			-Infinity,
			2n ** 100n,
			-(2n ** 100n),
			true,
			new Uint8Array(),
		];
		for (const value of candidates) {
			const sql = "SELECT ? AS a, ? AS b";
			const a = db.prepare(sql);
			const b = db.prepare(sql);
			const expected = raw.prepare(sql);
			a.get("A", "one");
			expected.get("A", "one");
			b.get("B", "two");
			const outcome = (fn: () => unknown) => {
				try {
					return { result: fn() };
				} catch (error) {
					return { error: String(error) };
				}
			};
			expect(outcome(() => a.get(value, "tail"))).toEqual(
				outcome(() => expected.get(value as SQLQueryBindings, "tail")),
			);
			expect(a.get()).toEqual(expected.get());
			expect(b.get()).toEqual({ a: "B", b: "two" });
			expected.finalize();
		}
	});

	it("invalidates prepared PRAGMA and ATTACH/DETACH through the returned connection", () => {
		const { db } = fixture();
		db.prepare("ATTACH DATABASE ':memory:' AS aux").run();
		db.prepare("CREATE TABLE aux.data (value TEXT)").run();
		db.prepare("INSERT INTO aux.data VALUES (?)").run("first");
		const read = db.prepare("SELECT * FROM aux.data");
		expect(read.get()).toEqual({ value: "first" });
		db.prepare("PRAGMA full_column_names = ON").run();
		db.prepare("PRAGMA short_column_names = OFF").run();
		expect(read.get()).toEqual({ "data.value": "first" });
		db.prepare("DETACH DATABASE aux").run();
		expect(() => read.get()).toThrow();
		db.exec(
			"ATTACH DATABASE ':memory:' AS aux; CREATE TABLE aux.data (new_value INTEGER); INSERT INTO aux.data VALUES (42)",
		);
		expect(read.get()).toEqual({ "data.new_value": 42 });
	});

	it.each([
		["SELECT ? a, ? b", ["A", "one"], ["B", "two"], ["missing"]],
		[
			"SELECT @a a, @b b",
			[{ a: "A", b: "one" }],
			[{ a: "B", b: "two" }],
			[{ a: "partial" }],
		],
		["SELECT ? a, ? b", ["A", "one"], ["B", "two"], [Symbol("invalid"), 2]],
	] as const)(
		"matches dedicated Bun binding failures for %s",
		(sql, first, second, invalid) => {
			const { db, raw } = fixture();
			const a = db.prepare(sql);
			const b = db.prepare(sql);
			const expected = raw.prepare(sql);
			a.get(...(first as unknown as SqliteParams[]));
			b.get(...(second as unknown as SqliteParams[]));
			expected.get(...first);
			expect(() => a.get(...(invalid as unknown as SqliteParams[]))).toThrow();
			expect(() =>
				expected.get(...(invalid as unknown as SQLQueryBindings[])),
			).toThrow();
			expect(a.get()).toEqual(expected.get());
			expect(b.get()).toEqual(
				Object.fromEntries([
					["a", "B"],
					["b", "two"],
				]),
			);
			expected.finalize();
		},
	);

	it("keeps named getter reentry and prepare-time binding behavior on separate native programs", () => {
		const { db } = fixture();
		const a = db.prepare("SELECT @a AS a");
		const b = db.prepare("SELECT @a AS a");
		const params = {
			get a() {
				expect(b.get({ a: "nested" })).toEqual({ a: "nested" });
				return "outer";
			},
		};
		expect(a.get(params)).toEqual({ a: "outer" });
		expect(a.get()).toEqual({ a: "outer" });
		expect(b.get()).toEqual({ a: "nested" });
		const initial = { a: "initial" };
		const statement = db.prepare("SELECT @a AS a", initial);
		initial.a = "mutated";
		expect(statement.get()).toEqual({ a: "initial" });
	});

	it("retains native failed-write behavior without replaying side effects", () => {
		const { db } = fixture();
		db.exec("CREATE TABLE unique_values (value INTEGER UNIQUE)");
		const statement = db.prepare(
			"INSERT OR FAIL INTO unique_values VALUES (?), (?)",
		);
		expect(() => statement.run(1, 1)).toThrow();
		expect(db.prepare("SELECT * FROM unique_values").all()).toEqual([
			{ value: 1 },
		]);
		expect(() => statement.run()).toThrow();
		expect(db.prepare("SELECT count(*) n FROM unique_values").get()).toEqual({
			n: 1,
		});
	});

	it("fails invalid SQL at prepare time and finalizes programs exactly when closing their connection", () => {
		const { db, prepared } = fixture();
		expect(() => db.prepare("SELECT missing FROM no_table")).toThrow();
		const held = db.prepare("SELECT ? AS value");
		held.get(1);
		const named = db.prepare("SELECT @a AS value");
		named.get({ a: "named" });
		const cleanup = vi.fn();
		sqliteConnectionLifetime(db)?.cleanups.add(cleanup);
		db.close();
		expect(prepared.every((statement) => statement.isFinalized)).toBe(true);
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(() => held.get()).toThrow("closed");
		expect(() => named.get()).toThrow("closed");
		expect(() => db.prepare("SELECT 1")).toThrow("closed");
		db.close();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("finishes connection cleanup even if a finalizer fails", () => {
		const { db, prepared } = fixture();
		db.prepare("SELECT 1").get();
		db.prepare("SELECT 2").get();
		const first = prepared[0];
		if (!first) throw new Error("missing native statement");
		const finalize = first.finalize.bind(first);
		vi.spyOn(first, "finalize").mockImplementation(() => {
			finalize();
			throw new Error("finalize fixture");
		});
		const cleanup = vi.fn();
		sqliteConnectionLifetime(db)?.cleanups.add(cleanup);
		expect(() => db.close()).toThrow("cleanup failed");
		expect(prepared.every((statement) => statement.isFinalized)).toBe(true);
		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});
