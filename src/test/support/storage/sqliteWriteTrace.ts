import type { SqliteDatabase, SqliteParams, SqliteStatement, SqliteTransaction } from "../../../storage/sqlite/driverTypes";
import { CONTEXT_CHECKPOINT_KIND } from "../../../storage/conversations/contextCheckpoint";

type Scope = { id: number; depth: number; parent: number | null; savepoint?: string };
type Outcome = { status: "success"; returned: unknown } | { status: "threw"; error: unknown };
export type WriteTraceEntry = {
	sequence: number;
	kind: "write" | "boundary";
	action: string;
	/** Exact SQL for explicit SQL; native transaction boundaries are identified as driver-managed. */
	sql: string | null;
	method: string;
	bindings: SqliteParams[];
	prepareBindings: SqliteParams[];
	targets: Array<{ action: string; table: string }>;
	transaction: Scope | null;
	outcome: Outcome | null;
};

/** Synchronous pass-through. Install before constructing any owner/statement.
 * Driver-managed boundaries describe the transaction API, not invented internal SQL/savepoint names.
 * Explicit single boundary statements update the same scope stack. A multi-statement exec
 * remains one driver call; internal statement outcomes are not separately observable. */
export function traceSqliteWrites(connection: SqliteDatabase): {
	sqlite: SqliteDatabase;
	entries: WriteTraceEntry[];
	exportState(): { events: unknown[]; checkpoints: unknown[] };
} {
	const entries: WriteTraceEntry[] = [];
	const stack: Scope[] = [];
	let transactionId = 0;
	const active = () => stack.at(-1) ?? null;
	function entry(input: Pick<WriteTraceEntry, "kind" | "action" | "sql" | "method" | "bindings" | "prepareBindings" | "targets">, scope = active()) {
		const row: WriteTraceEntry = { sequence: entries.length + 1, ...input,
			bindings: structuredClone(input.bindings), prepareBindings: structuredClone(input.prepareBindings),
			transaction: scope ? { ...scope } : null, outcome: null };
		entries.push(row);
		return row;
	}
	function invoke<T>(row: WriteTraceEntry, run: () => T): T {
		try {
			const value = run();
			row.outcome = { status: "success", returned: structuredClone(value) };
			return value;
		} catch (error) {
			row.outcome = { status: "threw", error: traceError(error) };
			throw error;
		}
	}
	function sqlCall<T>(sql: string, method: string, bindings: SqliteParams[], initial: SqliteParams[], run: () => T): T {
		const targets = writeTargets(sql);
		const parsed = /^\s*(BEGIN|SAVEPOINT|RELEASE|COMMIT|END|ROLLBACK)\b([\s\S]*)/iu.exec(sql);
		const boundary = parsed?.[1]?.toUpperCase();
		if (!targets.length && !boundary) return run();
		const rest = parsed?.[2]?.trim().replace(/;\s*$/u, "") ?? "";
		const opening = boundary === "BEGIN" || boundary === "SAVEPOINT";
		const scope = opening ? { id: ++transactionId, depth: stack.length + 1, parent: active()?.id ?? null,
			...(boundary === "SAVEPOINT" ? { savepoint: rest } : {}) } : active();
		const result = invoke(entry({ kind: boundary ? "boundary" : "write", action: boundary ?? targets.map(t => t.action).join("+"),
			sql, method, bindings, prepareBindings: initial, targets }, scope), run);
		if (opening && scope) stack.push(scope);
		else if (boundary === "COMMIT" || boundary === "END" || boundary === "ROLLBACK" && !/^TO\b/iu.test(rest)) stack.length = 0;
		else if (boundary === "RELEASE" || boundary === "ROLLBACK") {
			const name = rest.replace(/^(?:TO\s+)?(?:SAVEPOINT\s+)?/iu, "");
			const index = stack.findLastIndex(item => item.savepoint === name);
			if (index >= 0) stack.length = index + (boundary === "ROLLBACK" ? 1 : 0);
		}
		return result;
	}
	function boundary(action: string, method: string, scope: Scope, outcome: Outcome | null) {
		const row = entry({ kind: "boundary", action, sql: null, method, bindings: [], prepareBindings: [], targets: [] }, scope);
		row.outcome = outcome;
		return row;
	}
	function transaction<TArgs extends unknown[], TReturn>(fn: (...args: TArgs) => TReturn): SqliteTransaction<TArgs, TReturn> {
		const calls: Array<{ scope: Scope; begin: WriteTraceEntry; entered: boolean; callbackFinished: boolean }> = [];
		// Construct the underlying callable at the same point as the unwrapped API.
		const native = connection.transaction((...inner: TArgs) => {
			const call = calls.at(-1)!;
			call.entered = true;
			call.begin.outcome = { status: "success", returned: undefined };
			stack.push(call.scope);
			try {
				const result = fn(...inner);
				call.callbackFinished = true;
				return result;
			} finally { stack.pop(); }
		});
		const run = (mode: "default" | "deferred" | "immediate" | "exclusive", args: TArgs): TReturn => {
			const parent = active();
			const scope: Scope = { id: ++transactionId, depth: stack.length + 1, parent: parent?.id ?? null };
			const begin = boundary(parent ? "SAVEPOINT" : "BEGIN", mode, scope, null);
			const call = { scope, begin, entered: false, callbackFinished: false };
			calls.push(call);
			try {
				const returned = mode === "default" ? native(...args) : native[mode](...args);
				boundary(parent ? "RELEASE" : "COMMIT", mode, scope, { status: "success", returned: undefined });
				return returned;
			} catch (error) {
				if (!call.entered) begin.outcome = { status: "threw", error: traceError(error) };
				else {
					// The native call owns rollback; we observe its completion by the synchronous throw.
					// A commit failure is distinct from a callback failure; do not label it a successful rollback.
					boundary(call.callbackFinished ? "COMMIT_OR_RELEASE_FAILED" : parent ? "ROLLBACK_TO_AND_RELEASE" : "ROLLBACK",
						mode, scope, { status: "threw", error: traceError(error) });
				}
				throw error;
			} finally { calls.pop(); }
		};
		return Object.assign((...args: TArgs) => run("default", args), {
			deferred: (...args: TArgs) => run("deferred", args),
			immediate: (...args: TArgs) => run("immediate", args),
			exclusive: (...args: TArgs) => run("exclusive", args),
		});
	}
	const sqlite = new Proxy(connection, {
		get(target, key) {
			if (key === "transaction") return transaction;
			if (key === "exec") return (sql: string, ...params: SqliteParams[]) => sqlCall(sql, "exec", params, [], () => target.exec(sql, ...params));
			if (key === "prepare") return (sql: string, initial?: SqliteParams): SqliteStatement => {
				const initialBindings = initial === undefined ? [] : structuredClone([initial]);
				let statement: SqliteStatement;
				try { statement = target.prepare(sql, initial); }
				catch (error) {
					// Invalid writes can fail at prepare, before an execution method is reached.
					if (writeTargets(sql).length) {
						const row = entry({ kind: "write", action: "prepare", sql, method: "prepare", bindings: [], prepareBindings: initialBindings, targets: writeTargets(sql) });
						row.outcome = { status: "threw", error: traceError(error) };
					}
					throw error;
				}
				return Object.fromEntries((["all", "get", "run", "values"] as const).map(method => [method,
					(...params: SqliteParams[]) => sqlCall(sql, method, params, initialBindings, () => statement[method](...params)),
				])) as SqliteStatement;
			};
			// Forward symbols too: the production connection-lifetime authority must survive this proxy.
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { sqlite, entries, exportState: () => ({
		events: connection.prepare("SELECT * FROM events ORDER BY event_seq").all(),
		// Full raw row, including untouched json_body, not a lossy projection through a reader.
		checkpoints: connection.prepare("SELECT * FROM conversation_items WHERE json_extract(json_body, '$.checkpoint_kind')=? ORDER BY conversation_id, item_ordinal")
			.all(CONTEXT_CHECKPOINT_KIND),
	}) };
}

/** Strip comments/literals before identifying writes; quoted identifiers remain identifiers.
 * Includes CTE writes, INSERT OR..., REPLACE, RETURNING methods and batches. All tables are retained.
 * Trigger-generated writes are not separate driver calls: their durable Events are in exportState(). */
function writeTargets(sql: string): Array<{ action: string; table: string }> {
	const tokens = [...sql.matchAll(/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[a-z_][a-z_0-9]*|\S/giu)]
		.map(match => match[0]).filter(token => !token.startsWith("--") && !token.startsWith("/*") && !token.startsWith("'"));
	const result: Array<{ action: string; table: string }> = [];
	for (let i = 0; i < tokens.length; i++) {
		const action = tokens[i]!.toUpperCase();
		let at = i + 1;
		if (tokens[at]?.toUpperCase() === "OR") at += 2;
		if (action === "INSERT" || action === "REPLACE") {
			if (tokens[at]?.toUpperCase() !== "INTO") continue;
			at++;
		} else if (action === "DELETE") {
			if (tokens[at]?.toUpperCase() !== "FROM") continue;
			at++;
		} else if (action !== "UPDATE") continue;
		if (tokens[at]?.toUpperCase() === "SET") continue; // UPSERT DO UPDATE SET is not a second table.
		if (tokens[at + 1] === ".") at += 2;
		const table = tokens[at];
		if (table) result.push({ action, table: table.replace(/^["`\[]|["`\]]$/gu, "") });
	}
	return result;
}

function traceError(error: unknown): unknown {
	if (!(error instanceof Error)) return structuredClone(error);
	return { name: error.name, ...Object.fromEntries(Object.getOwnPropertyNames(error).map(key => [key, structuredClone((error as unknown as Record<string, unknown>)[key])])) };
}
