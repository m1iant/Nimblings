import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { SqliteDatabase, SqliteParams, SqliteStatement } from "./driverTypes";
import {
	SQLITE_CONNECTION_LIFETIME,
	type SqliteConnectionLifetime,
} from "./connectionLifetime";

// Bound both retained program count and SQL/binding payload. SQLite's native
// program overhead is driver-owned; SQL length also bounds unusually large plans.
export const STATEMENT_CACHE_MAX_ENTRIES = 128;
export const STATEMENT_CACHE_MAX_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024;

type Program = {
	sql: string;
	statement: Statement;
	bytes: number;
	busy: boolean;
};

/** Cache compiled programs only. Each public prepare owns independent bindings;
 * native programs never escape, and every execution rebinds all values. */
export function withStatementCache(raw: Database): SqliteDatabase {
	const lifetime: SqliteConnectionLifetime = {
		closed: false,
		cleanups: new Set(),
	};
	const programs = new Map<string, Program>();
	const dedicated = new Set<WeakRef<Statement>>();
	const finalizers = new FinalizationRegistry<WeakRef<Statement>>((ref) =>
		dedicated.delete(ref),
	);
	let bytes = 0;
	let executing = 0;
	function assertOpen() {
		if (lifetime.closed) throw new Error("SQLite database is closed");
	}
	function remove(program: Program, finalize = true) {
		if (programs.get(program.sql) === program) {
			programs.delete(program.sql);
			bytes -= program.bytes;
		}
		if (finalize) program.statement.finalize();
	}
	function trim() {
		for (const program of programs.values()) {
			if (
				programs.size <= STATEMENT_CACHE_MAX_ENTRIES &&
				bytes <= STATEMENT_CACHE_MAX_BYTES
			)
				break;
			if (!program.busy) remove(program);
		}
	}
	function invalidatePrograms() {
		// Bun caches returned column metadata on a Statement. SQLite's automatic
		// schema recompile alone does not refresh that metadata after SELECT *.
		for (const program of programs.values()) remove(program, !program.busy);
	}
	function acquire(sql: string): Program {
		assertOpen();
		const cached = programs.get(sql);
		if (cached && !cached.busy) {
			programs.delete(sql);
			programs.set(sql, cached);
			cached.busy = true;
			return cached;
		}
		const program: Program = {
			sql,
			statement: raw.prepare(sql),
			bytes: sql.length * 2 + 256,
			busy: true,
		};
		if (!cached && program.bytes <= MAX_ENTRY_BYTES) {
			programs.set(sql, program);
			bytes += program.bytes;
		}
		return program;
	}
	function release(program: Program) {
		program.busy = false;
		if (
			programs.get(program.sql) !== program ||
			program.bytes > MAX_ENTRY_BYTES
		)
			remove(program);
		trim();
	}
	function own(statement: Statement): Statement {
		const ref = new WeakRef(statement);
		dedicated.add(ref);
		finalizers.register(statement, ref);
		return statement;
	}
	function prepare(sql: string, initial?: SqliteParams): SqliteStatement {
		assertOpen();
		// Bun binds prepare-time parameters immediately. Keep this uncommon form
		// dedicated so later object mutation and binding errors retain native behavior.
		let exclusive =
			initial === undefined
				? undefined
				: own(raw.prepare(sql, initial as SQLQueryBindings));
		if (!exclusive) release(acquire(sql)); // Preserve prepare-time SQL errors.
		let bound: SqliteParams[] | undefined;
		function invoke(
			method: "all" | "get" | "run" | "values",
			params: SqliteParams[],
		): unknown {
			assertOpen();
			executing++;
			if (exclusive) {
				try {
					return exclusive[method](...params);
				} finally {
					if (mayChangeSchema(sql)) invalidatePrograms();
					executing--;
				}
			}
			let program: Program | undefined;
			try {
				program = acquire(sql);
				// Named bindings and invalid argument shapes have native partial-error
				// behavior. Give them a dedicated program BEFORE touching bindings,
				// restoring only this handle's prior values without executing the SQL.
				if (
					params.length &&
					(params.length !== program.statement.paramsCount ||
						params.some((value) => !isScalarBinding(value)))
				) {
					exclusive = own(
						raw.prepare(sql, bound as SQLQueryBindings[] | undefined),
					);
					return exclusive[method](...params);
				}
				// Snapshot per logical handle, not in the program cache. Fresh handles
				// see NULL bindings; repeated no-argument calls retain their own values.
				const bindings = params.length
					? copyBindings(params)
					: (bound ?? Array<null>(program.statement.paramsCount).fill(null));
				assertOpen();
				let result: unknown;
				try {
					result = program.statement[method](...bindings);
				} catch (error) {
					// Native failed binding can leave a partial binding state. Preserve it
					// only for this caller, never hand it to another logical statement.
					remove(program, false);
					exclusive = own(program.statement);
					program = undefined;
					throw error;
				}
				bound = bindings;
				if (programs.get(sql) === program) {
					bytes -= program.bytes;
					// Bun retains the last native bindings until rebind/finalize. Account
					// for that payload, and do not retain large bound bodies in the pool.
					program.bytes = sql.length * 2 + bindingBytes(bindings) + 256;
					bytes += program.bytes;
				}
				return result;
			} finally {
				if (mayChangeSchema(sql)) invalidatePrograms();
				if (program) release(program);
				executing--;
			}
		}
		return {
			all: (...params) => invoke("all", params) as unknown[],
			get: (...params) => invoke("get", params),
			run: (...params) =>
				invoke("run", params) as ReturnType<SqliteStatement["run"]>,
			values: (...params) => invoke("values", params) as unknown[][],
		};
	}
	return new Proxy(raw, {
		get(target, key) {
			if (key === SQLITE_CONNECTION_LIFETIME) return lifetime;
			if (key === "prepare") return prepare;
			if (key === "transaction")
				return (fn: (...args: unknown[]) => unknown) => {
					assertOpen();
					const native = raw.transaction(fn);
					const run =
						(method: (...args: unknown[]) => unknown) =>
						(...args: unknown[]) => {
							assertOpen();
							try {
								return method(...args);
							} catch (error) {
								// Driver-managed rollback/savepoint statements bypass proxy exec.
								// Discard metadata compiled against any rolled-back schema.
								invalidatePrograms();
								throw error;
							}
						};
					return Object.assign(run(native), {
						deferred: run(native.deferred),
						immediate: run(native.immediate),
						exclusive: run(native.exclusive),
					});
				};
			if (key === "exec" || key === "run")
				return (...args: Parameters<Database["exec"]>) => {
					assertOpen();
					try {
						return raw.exec(...args);
					} finally {
						invalidatePrograms();
					}
				};
			if (key === "close")
				return () => {
					if (lifetime.closed) return;
					if (executing)
						throw new Error("Cannot close SQLite during statement execution");
					lifetime.closed = true;
					const errors: unknown[] = [];
					const attempt = (fn: () => void) => {
						try {
							fn();
						} catch (error) {
							errors.push(error);
						}
					};
					for (const program of programs.values())
						attempt(() => program.statement.finalize());
					programs.clear();
					bytes = 0;
					for (const ref of dedicated) attempt(() => ref.deref()?.finalize());
					dedicated.clear();
					attempt(() => raw.close());
					for (const cleanup of lifetime.cleanups) attempt(cleanup);
					lifetime.cleanups.clear();
					if (errors.length)
						throw new AggregateError(
							errors,
							"SQLite connection cleanup failed",
						);
				};
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as unknown as SqliteDatabase;
}

function copyBindings(params: SqliteParams[]): SqliteParams[] {
	return params.map((value) => {
		if (value instanceof Uint8Array) return new Uint8Array(value);
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					key,
					item instanceof Uint8Array ? item.slice() : item,
				]),
			);
		return value;
	});
}

function isScalarBinding(value: SqliteParams): boolean {
	return (
		value === null ||
		value === undefined ||
		["string", "number", "bigint", "boolean"].includes(typeof value) ||
		value instanceof Uint8Array
	);
}

function mayChangeSchema(sql: string): boolean {
	return !/^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|EXPLAIN)\b/i.test(
		sql,
	);
}

function bindingBytes(params: SqliteParams[]): number {
	let bytes = 0;
	for (const value of params) {
		if (typeof value === "string") bytes += value.length * 2;
		else if (value instanceof Uint8Array) bytes += value.byteLength;
		else if (value && typeof value === "object") {
			bytes += 64;
			for (const [key, item] of Object.entries(value))
				bytes += key.length * 2 + 32 + bindingBytes([item]);
		} else bytes += 16;
	}
	return bytes;
}
