import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createStorageIntrospectionReadFacade,
	openSessionDbSync,
	type SessionDbHandle,
	type SqliteParams,
	type StorageTransaction,
} from "../../../../storage";

export type SqlWorkFixtureSession = {
	db: SessionDbHandle;
	dispose: () => void;
};

export function openSqlWorkFixtureSession(): SqlWorkFixtureSession {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-sql-work-"));
	let db: SessionDbHandle;
	try {
		db = openSessionDbSync({
			session_id: "session_test",
			project_root: dir,
			state_dir: dir,
		}).db;
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return {
		db,
		dispose: () => {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export type CapturedSqlExecution = {
	sql: string;
	params: SqliteParams[];
	rows: unknown[];
};

export type SystemSqlMeasurement = {
	rows: Array<Record<string, unknown>>;
	vmSteps: number;
};

export type CapturedSqlRequestMeasurement = {
	vmSteps: number;
	parityFailures: string[];
};

export type BoundedSqlContinuationWorkFact = {
	page: number;
	sql_owner: string;
	rows_parity: boolean;
	vm_steps: number;
	vm_bound: number;
};

export type BoundedSqlContinuationResult = {
	ids: string[];
	pages: number;
	emptyPages: number;
	violations: string[];
	workFacts: BoundedSqlContinuationWorkFact[];
};

type ModelContinuationBoundary = {
	kind: "event_seq";
	direction: "ascending" | "descending";
	event_seq: number;
};

export type SqlWorkPlanFamily = "operation" | "conversation" | "turn" | "agent";

export type SqlWorkMeasurement = {
	vmSteps: number;
	queryPlan: string[];
};

type CapturedSqlWorkGroup = {
	name: string;
	executions: CapturedSqlExecution[];
};

type BoundedSqlContinuationPage<TItem, TBoundary> = {
	items: readonly TItem[];
	inspected_count: number;
	search_exhausted: boolean;
	next_scan_boundary?: TBoundary;
};

type BoundedSqlContinuationOptions<TItem, TBoundary> = {
	readPage: (
		tx: StorageTransaction,
		boundary: TBoundary | undefined,
	) => BoundedSqlContinuationPage<TItem, TBoundary>;
	itemId: (item: TItem) => string;
	boundaryValue: (boundary: TBoundary) => number;
	boundaryDirection: "ascending" | "descending";
	validBoundary: (boundary: TBoundary) => boolean;
	ownerName: string;
	ownerSqlFragments: readonly string[];
	limit: number;
	vmBound: number;
	maxPages: number;
	measureWork?: boolean;
};

export function collectBoundedSqlContinuationWork<TItem, TBoundary>(
	db: SessionDbHandle,
	options: BoundedSqlContinuationOptions<TItem, TBoundary>,
): BoundedSqlContinuationResult {
	const capturedGroups: CapturedSqlExecution[][] = [];
	const enumerated = db.transaction((tx) => {
		const ids: string[] = [];
		let pages = 0;
		let emptyPages = 0;
		const violations: string[] = [];
		let boundary: TBoundary | undefined;
		let previousBoundary =
			options.boundaryDirection === "descending"
				? Number.POSITIVE_INFINITY
				: Number.NEGATIVE_INFINITY;
		for (;;) {
			const captured: CapturedSqlExecution[] = [];
			const page = options.readPage(
				options.measureWork === false
					? tx
					: instrumentSqlExecutions(tx, captured),
				boundary,
			);
			if (options.measureWork !== false) {
				const owners = captured.filter((execution) =>
					options.ownerSqlFragments.every((fragment) =>
						execution.sql.includes(fragment),
					),
				);
				capturedGroups.push(owners.length > 0 ? owners : captured);
			}
			pages += 1;
			if (page.inspected_count > options.limit) {
				violations.push(
					`page ${pages}: inspected_count=${page.inspected_count} exceeds limit=${options.limit}`,
				);
			}
			if (page.items.length > options.limit) {
				violations.push(
					`page ${pages}: items=${page.items.length} exceeds limit=${options.limit}`,
				);
			}
			if (page.items.length === 0) emptyPages += 1;
			ids.push(...page.items.map(options.itemId));
			if (page.search_exhausted) break;
			const nextBoundary = page.next_scan_boundary;
			if (!nextBoundary || !options.validBoundary(nextBoundary)) {
				throw new Error("Continuation page omitted a valid scan boundary.");
			}
			const nextValue = options.boundaryValue(nextBoundary);
			const advances =
				options.boundaryDirection === "descending"
					? nextValue < previousBoundary
					: nextValue > previousBoundary;
			if (!advances) {
				throw new Error(
					`Continuation boundary is not strictly ${options.boundaryDirection}.`,
				);
			}
			previousBoundary = nextValue;
			boundary = nextBoundary;
			if (pages > options.maxPages) {
				throw new Error(
					`Continuation did not exhaust within ${options.maxPages} pages.`,
				);
			}
		}
		return { ids, pages, emptyPages, violations };
	});
	if (options.measureWork === false) {
		return { ...enumerated, workFacts: [] };
	}
	const measurements = measureCapturedSqlRequestGroups(
		db.session.db_path,
		capturedGroups,
	);
	const workFacts = capturedGroups.map((executions, index) => {
		const measurement = measurements[index] as CapturedSqlRequestMeasurement;
		const ownerCount = executions.filter((execution) =>
			options.ownerSqlFragments.every((fragment) =>
				execution.sql.includes(fragment),
			),
		).length;
		if (ownerCount !== 1) {
			enumerated.violations.push(
				`page ${index + 1}: bounded SQL owner count=${ownerCount}`,
			);
		}
		if (measurement.parityFailures.length > 0) {
			enumerated.violations.push(...measurement.parityFailures);
		}
		if (measurement.vmSteps > options.vmBound) {
			enumerated.violations.push(
				`page ${index + 1}: ${measurement.vmSteps} VM steps > ${options.vmBound}`,
			);
		}
		return {
			page: index + 1,
			sql_owner: ownerCount === 1 ? options.ownerName : "invalid",
			rows_parity: measurement.parityFailures.length === 0,
			vm_steps: measurement.vmSteps,
			vm_bound: options.vmBound,
		};
	});
	return { ...enumerated, workFacts };
}

export function collectBoundedModelContinuationWork(
	db: SessionDbHandle,
	snapshotEventSeq: number,
	filter: Record<string, string>,
	measureWork = true,
): BoundedSqlContinuationResult {
	let fixedSnapshotFacade:
		| ReturnType<typeof createStorageIntrospectionReadFacade>
		| undefined;
	return collectBoundedSqlContinuationWork<
		{ model_call_id: string },
		ModelContinuationBoundary
	>(db, {
		readPage: (tx, scanBoundary) => {
			let facade: ReturnType<typeof createStorageIntrospectionReadFacade>;
			if (measureWork) {
				facade = createStorageIntrospectionReadFacade(tx, { snapshotEventSeq });
			} else {
				fixedSnapshotFacade ??= createStorageIntrospectionReadFacade(tx, {
					snapshotEventSeq,
				});
				facade = fixedSnapshotFacade;
			}
			const result = facade.listModelCalls?.({
				filter,
				limit: 1,
				include_content: "none",
				include_debug_refs: false,
				...(scanBoundary ? { scan_boundary: scanBoundary } : {}),
			});
			if (!result || result instanceof Promise || Array.isArray(result)) {
				throw new Error(
					"ModelCall continuation did not return a synchronous page.",
				);
			}
			return result as {
				items: readonly { model_call_id: string }[];
				inspected_count: number;
				search_exhausted: boolean;
				next_scan_boundary?: ModelContinuationBoundary;
			};
		},
		itemId: (item) => {
			if (
				typeof item.model_call_id !== "string" ||
				item.model_call_id.length === 0
			) {
				throw new Error("ModelCall page item omitted model_call_id.");
			}
			return item.model_call_id;
		},
		boundaryValue: (boundary) => boundary.event_seq,
		boundaryDirection: "descending",
		validBoundary: (boundary) =>
			boundary.kind === "event_seq" && boundary.direction === "descending",
		ownerName: "events_operation_lifecycle_page_idx",
		ownerSqlFragments: [
			"FROM events INDEXED BY events_operation_lifecycle_page_idx",
			"LIMIT @scan_limit",
		],
		limit: 1,
		vmBound: 6_000,
		maxPages: 2_000,
		measureWork,
	});
}

export function readSystemSqliteVersion(): string {
	return execFileSync("sqlite3", ["--version"], {
		encoding: "utf8",
	})
		.trim()
		.split(/\s+/u)[0] as string;
}

export function instrumentSqlExecutions(
	tx: StorageTransaction,
	captured: CapturedSqlExecution[],
): StorageTransaction {
	const sqlite = new Proxy(tx.sqlite, {
		get(target, property) {
			if (property !== "prepare") {
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return (sql: string, preparedParams?: SqliteParams) => {
				const statement = target.prepare(sql, preparedParams);
				return new Proxy(statement, {
					get(statementTarget, statementProperty) {
						if (statementProperty !== "all") {
							const value = Reflect.get(
								statementTarget,
								statementProperty,
								statementTarget,
							);
							return typeof value === "function"
								? value.bind(statementTarget)
								: value;
						}
						return (...invocationParams: SqliteParams[]) => {
							const rows = statementTarget.all(...invocationParams);
							captured.push({
								sql,
								params:
									preparedParams === undefined
										? invocationParams
										: [preparedParams, ...invocationParams],
								rows,
							});
							return rows;
						};
					},
				});
			};
		},
	});
	return { ...tx, sqlite };
}

export function runSystemSqliteBatch(
	dbPath: string,
	executions: CapturedSqlExecution[],
): SystemSqlMeasurement[] {
	const script = executions
		.map(
			(execution, index) => `.print __NIMBLINGS_SQL_BEGIN_${index}__
.parameter clear
${sqliteParameterScript(execution.params)}
.mode json
.stats vmstep
${trimSql(execution.sql)};
.stats off
.print __NIMBLINGS_SQL_END_${index}__`,
		)
		.join("\n");
	const output = execFileSync("sqlite3", ["-readonly", dbPath], {
		encoding: "utf8",
		input: script,
		maxBuffer: 64 * 1024 * 1024,
	});
	return executions.map((_, index) => {
		const begin = `__NIMBLINGS_SQL_BEGIN_${index}__`;
		const end = `__NIMBLINGS_SQL_END_${index}__`;
		const beginIndex = output.indexOf(begin);
		const endIndex = output.indexOf(end, beginIndex + begin.length);
		if (beginIndex < 0 || endIndex < 0) {
			throw new Error(
				`System SQLite omitted batch markers for query ${index}.`,
			);
		}
		const segment = output.slice(beginIndex + begin.length, endIndex).trim();
		const statsStart = segment.lastIndexOf("VM-steps:");
		if (statsStart < 0) {
			throw new Error(`System SQLite omitted stats for query ${index}.`);
		}
		const json = segment.slice(0, statsStart).trim();
		const stats = segment.slice(statsStart);
		const vmSteps = /VM-steps:\s*(\d+)/u.exec(stats)?.[1];
		if (!vmSteps) {
			throw new Error(`System SQLite omitted VM steps for query ${index}.`);
		}
		return {
			rows: json ? (JSON.parse(json) as Array<Record<string, unknown>>) : [],
			vmSteps: Number(vmSteps),
		};
	});
}

export function measureCapturedSqlRequestGroups(
	dbPath: string,
	groups: readonly (readonly CapturedSqlExecution[])[],
): CapturedSqlRequestMeasurement[] {
	const system = runSystemSqliteBatch(
		dbPath,
		groups.flatMap((group) => group),
	);
	let offset = 0;
	return groups.map((group, groupIndex) => {
		let vmSteps = 0;
		const parityFailures: string[] = [];
		for (const [statementIndex, execution] of group.entries()) {
			const measured = system[offset] as SystemSqlMeasurement;
			offset += 1;
			vmSteps += measured.vmSteps;
			if (
				JSON.stringify(normalizeSqlRows(measured.rows)) !==
				JSON.stringify(normalizeSqlRows(execution.rows))
			) {
				parityFailures.push(
					`request=${groupIndex + 1} statement=${statementIndex + 1}`,
				);
			}
		}
		return { vmSteps, parityFailures };
	});
}

export function normalizeSqlRows(rows: unknown[]): unknown[] {
	return rows.map((value) => {
		const row = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.entries(row)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([key, field]) => [key, field]),
		);
	});
}

export function measureCapturedSqlWorkGroups(
	db: SessionDbHandle,
	groups: CapturedSqlWorkGroup[],
): SqlWorkMeasurement[] {
	const executions = groups.flatMap((group) => group.executions);
	const system = runSystemSqliteBatch(db.session.db_path, executions);
	let offset = 0;
	const parityFailures: string[] = [];
	const results = groups.map((group) => {
		const measurements = system.slice(offset, offset + group.executions.length);
		offset += group.executions.length;
		let vmSteps = 0;
		const queryPlan: string[] = [];
		for (const [index, execution] of group.executions.entries()) {
			const measured = measurements[index] as SystemSqlMeasurement;
			const systemRows = normalizeSqlRows(measured.rows);
			const bunRows = normalizeSqlRows(execution.rows);
			if (JSON.stringify(systemRows) !== JSON.stringify(bunRows)) {
				parityFailures.push(
					`${group.name} statement=${index}: system=${JSON.stringify(systemRows)} bun=${JSON.stringify(bunRows)}`,
				);
			}
			vmSteps += measured.vmSteps;
			const planRows = db.sqlite
				.prepare(`EXPLAIN QUERY PLAN ${execution.sql}`)
				.all(...execution.params) as Array<{ detail: string }>;
			queryPlan.push(...planRows.map((row) => row.detail));
		}
		return { vmSteps, queryPlan };
	});
	if (parityFailures.length > 0) {
		throw new Error(
			`System/Bun SQLite row parity failures:\n${parityFailures.join("\n")}`,
		);
	}
	return results;
}

export function assertPageFirstQueryPlan(
	family: SqlWorkPlanFamily,
	queryPlan: string[],
): void {
	const plan = queryPlan.join("\n");
	const violations: string[] = [];
	if (
		(plan.includes("candidate_lineage") || plan.includes("admitted_")) &&
		!plan.includes("MATERIALIZE page")
	) {
		violations.push(
			"selected-row hydration did not materialize its bounded page",
		);
	}
	if (plan.includes("candidate_operations")) {
		violations.push(
			"retired whole-population candidate_operations plan returned",
		);
	}
	if (family === "operation") {
		if (
			!/(?:events_operation_(?:lifecycle|active_state|terminal_state|terminal_outcome(?:_only)?)_page_idx|tool_invocations_(?:model_source|direct_(?:node|turn)|tool)_idx|operations_(?:kind|status)_idx|model_calls_(?:provider|model|provider_model)_idx|turns_(?:actor|conversation|node)_ordinal_idx|node_runs_(?:flow_status|graph_node)_idx|sqlite_autoindex_operations_1 \(operation_id=\?\))/u.test(
				plan,
			)
		) {
			violations.push("Operation plan has no accepted indexed admission owner");
		}
		if (
			plan.includes("events_operation_lifecycle_page_idx") &&
			!plan.includes(
				"events_operation_seq_idx (operation_id=? AND event_seq>?)",
			)
		) {
			violations.push(
				"latest-Operation scan lacks keyed newer-Event rejection",
			);
		}
		if (plan.includes("MATERIALIZE candidate_lineage")) {
			violations.push(
				"Operation lineage is materialized before the selected page",
			);
		}
		const lifecycleAt = queryPlan.indexOf("MATERIALIZE operation_lifecycle");
		if (lifecycleAt >= 0) {
			const pageAt = queryPlan.findIndex(
				(detail, index) => index > lifecycleAt && detail === "SCAN page",
			);
			const eventAt = queryPlan.findIndex(
				(detail, index) =>
					index > pageAt &&
					detail.includes("events_operation_seq_idx (operation_id=?)"),
			);
			if (pageAt <= lifecycleAt) {
				violations.push("bounded page does not drive lifecycle reconstruction");
			}
			if (eventAt <= pageAt) {
				violations.push("lifecycle Events are not keyed by selected page ID");
			}
		}
		if (plan.includes("MATERIALIZE node_kind")) {
			violations.push(
				"Graph-node kind is materialized before the selected page",
			);
		}
	}
	if (family === "conversation") {
		if (
			!/(?:events_conversation_closed_page_idx|events_event_type_seq_idx|conversations_owner_idx|sqlite_autoindex_conversations_1)/u.test(
				plan,
			)
		) {
			violations.push(
				"Conversation plan has no accepted indexed admission owner",
			);
		}
	}
	if (family === "turn") {
		if (
			!/(?:events_subject_state_page_idx|events_event_type_seq_idx|turns_(?:actor|conversation|node)_ordinal_idx|sqlite_autoindex_turns_1)/u.test(
				plan,
			)
		) {
			violations.push("Turn plan has no accepted indexed admission owner");
		}
		if (plan.includes("MATERIALIZE state")) {
			violations.push("Turn state is materialized before the selected page");
		}
	}
	if (family === "agent") {
		if (
			!/(?:events_actor_lifecycle_page_idx|events_event_type_seq_idx|actors_(?:parent|kind)_idx|sqlite_autoindex_actors_1)/u.test(
				plan,
			)
		) {
			violations.push("Agent plan has no accepted indexed admission owner");
		}
		if (plan.includes("MATERIALIZE candidate")) {
			violations.push(
				"Agent candidate rows are materialized before the selected page",
			);
		}
		if (plan.includes("MATERIALIZE ancestor")) {
			violations.push(
				"Agent ancestry is materialized before the selected page",
			);
		}
	}
	if (violations.length > 0) {
		throw new Error(
			`${family} page-first query-plan violations:\n${violations.join("\n")}\n${plan}`,
		);
	}
}

function sqliteParameterScript(params: SqliteParams[]): string {
	const lines = [".parameter init"];
	if (params.length === 1 && isNamedSqlParams(params[0])) {
		for (const [key, value] of Object.entries(params[0])) {
			const name = /^[$:@]/u.test(key) ? key : `@${key}`;
			lines.push(`.parameter set ${name} ${sqliteLiteral(value)}`);
		}
		return lines.join("\n");
	}
	params.forEach((value, index) => {
		if (isNamedSqlParams(value)) {
			throw new Error("Cannot mix positional and named SQLite parameters.");
		}
		lines.push(`.parameter set ?${index + 1} ${sqliteLiteral(value)}`);
	});
	return lines.join("\n");
}

function isNamedSqlParams(
	value: SqliteParams,
): value is Extract<SqliteParams, Record<string, unknown>> {
	return (
		typeof value === "object" &&
		value !== null &&
		!(value instanceof Uint8Array)
	);
}

function sqliteLiteral(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
	if (typeof value === "boolean") return value ? "1" : "0";
	if (typeof value === "number" || typeof value === "bigint") {
		return String(value);
	}
	if (value instanceof Uint8Array) {
		return `X'${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}'`;
	}
	return `'${String(value).replaceAll("'", "''")}'`;
}

function trimSql(sql: string): string {
	return sql.trim().replace(/;+$/u, "");
}
