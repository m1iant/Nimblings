import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeSessionDb, openSessionDb } from "../src/storage/sessions/sessionDb";
import type {
	SessionDbHandle,
} from "../src/storage/types";
import type {
	SqliteDatabase,
	SqliteParams,
} from "../src/storage/sqlite/driverTypes";

export const EXPECTED_DATABASE_CATALOG_TOTALS = {
	tables: 42,
	views: 0,
	columns: 309,
	foreign_key_constraints: 99,
	foreign_key_endpoints: 104,
	indexes: 136,
	named_indexes: 74,
	auto_indexes: 62,
	unique_indexes: 89,
	partial_indexes: 45,
	checks: 235,
	defaults: 5,
	triggers: 171,
	strict_tables: 42,
	generated_columns: 0,
} as const;

export type DatabaseCatalogColumn = {
	cid: number;
	name: string;
	type: string;
	not_null: boolean;
	default_sql: string | null;
	primary_key_ordinal: number;
	hidden: number;
};

export type DatabaseCatalogIndexField = {
	sequence: number;
	column_id: number;
	name: string | null;
	descending: boolean;
	collation: string | null;
	is_key: boolean;
};

export type DatabaseCatalogIndex = {
	name: string;
	unique: boolean;
	origin: string;
	partial: boolean;
	fields: DatabaseCatalogIndexField[];
	sql: string | null;
};

export type DatabaseCatalogCheck = {
	ordinal: number;
	expression: string;
};

export type DatabaseCatalogTrigger = {
	name: string;
	sql: string;
};

export type DatabaseCatalogTable = {
	name: string;
	sql: string;
	strict: boolean;
	columns: DatabaseCatalogColumn[];
	indexes: DatabaseCatalogIndex[];
	checks: DatabaseCatalogCheck[];
	triggers: DatabaseCatalogTrigger[];
};

export type DatabaseCatalogForeignKeyEndpoint = {
	sequence: number;
	source_column: string;
	target_column: string;
};

export type DatabaseCatalogForeignKey = {
	key: string;
	pragma_id: number;
	source_table: string;
	target_table: string;
	endpoints: DatabaseCatalogForeignKeyEndpoint[];
	on_update: string;
	on_delete: string;
	match: string;
	child_min: 0 | 1;
	child_max: 1;
	parent_min: 0;
	parent_max: "one" | "many" | "one_when_predicate";
	unique_basis: string | null;
	conditional_unique_predicate: string | null;
};

export type DatabaseCatalogTotals = {
	tables: number;
	views: number;
	columns: number;
	foreign_key_constraints: number;
	foreign_key_endpoints: number;
	indexes: number;
	named_indexes: number;
	auto_indexes: number;
	unique_indexes: number;
	partial_indexes: number;
	checks: number;
	defaults: number;
	triggers: number;
	strict_tables: number;
	generated_columns: number;
};

export type DatabaseCatalog = {
	schema_version: 1;
	tables: DatabaseCatalogTable[];
	views: { name: string; sql: string | null }[];
	foreign_keys: DatabaseCatalogForeignKey[];
	totals: DatabaseCatalogTotals;
	integrity_check: string[];
	foreign_key_check: unknown[][];
	digest: string;
};

type SqliteSchemaRow = {
	type: string;
	name: string;
	tbl_name: string;
	rootpage: number;
	sql: string | null;
};

type TableXinfoRow = {
	cid: number;
	name: string;
	type: string;
	is_not_null: number;
	dflt_value: string | null;
	pk: number;
	hidden: number;
};

type IndexListRow = {
	seq: number;
	name: string;
	unique: number;
	origin: string;
	partial: number;
};

type IndexXinfoRow = {
	seqno: number;
	cid: number;
	name: string | null;
	desc: number;
	coll: string | null;
	key: number;
};

type ForeignKeyListRow = {
	id: number;
	seq: number;
	table: string;
	from: string;
	to: string;
	on_update: string;
	on_delete: string;
	match: string;
};

type CatalogWithoutDigest = Omit<DatabaseCatalog, "digest">;

export type CatalogHooks = {
	on_temporary_root?: (absoluteRoot: string) => void;
	testing_cleanup?: {
		/** The real close has completed before this deterministic failure seam runs. */
		after_database_close?: () => void;
		/** The exact root has been removed before this deterministic failure seam runs. */
		after_temporary_root_removal?: () => void;
	};
};

type CatalogOperationFailure =
	| { operationFailed: false }
	| { operationFailed: true; operationError: unknown };

export class DatabaseCatalogResourceCleanupError extends AggregateError {
	readonly operationFailed: boolean;
	readonly operationError: unknown;
	readonly cleanupErrors: readonly unknown[];

	constructor(
		operationFailure: CatalogOperationFailure,
		cleanupErrors: readonly unknown[],
	) {
		const errors = operationFailure.operationFailed
			? [operationFailure.operationError, ...cleanupErrors]
			: [...cleanupErrors];
		super(
			errors,
			operationFailure.operationFailed
				? `Fresh catalog operation failed and cleanup also failed (${cleanupErrors.length} cleanup errors)`
				: `Fresh catalog cleanup failed (${cleanupErrors.length} errors)`,
		);
		this.name = "FreshDatabaseCatalogResourceCleanupError";
		this.operationFailed = operationFailure.operationFailed;
		this.operationError = operationFailure.operationFailed
			? operationFailure.operationError
			: undefined;
		this.cleanupErrors = [...cleanupErrors];
	}
}

function allRows<T>(
	db: SqliteDatabase,
	sql: string,
	...params: SqliteParams[]
): T[] {
	return db.prepare(sql).all(...params) as T[];
}

function firstColumnRows(db: SqliteDatabase, sql: string): string[] {
	return db
		.prepare(sql)
		.values()
		.map((row) => String(row[0]));
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

export function digestDatabaseCatalog(
	catalog: CatalogWithoutDigest | DatabaseCatalog,
): string {
	const { digest: ignoredDigest, ...stable } = catalog as DatabaseCatalog;
	return createHash("sha256").update(stableJson(stable)).digest("hex");
}

function quotedStateAt(
	sql: string,
	index: number,
): "'" | '"' | "`" | "]" | null {
	let quote: "'" | '"' | "`" | "]" | null = null;
	for (let cursor = 0; cursor < index; cursor += 1) {
		const character = sql[cursor];
		if (quote === null) {
			if (character === "'" || character === '"' || character === "`")
				quote = character;
			else if (character === "[") quote = "]";
			continue;
		}
		if (character !== quote) continue;
		if (sql[cursor + 1] === quote && quote !== "]") cursor += 1;
		else quote = null;
	}
	return quote;
}

export function extractCheckExpressions(createTableSql: string): string[] {
	const expressions: string[] = [];
	const keyword = /\bCHECK\b/giu;
	for (
		let match = keyword.exec(createTableSql);
		match;
		match = keyword.exec(createTableSql)
	) {
		if (quotedStateAt(createTableSql, match.index) !== null) continue;
		let cursor = keyword.lastIndex;
		while (/\s/u.test(createTableSql[cursor] ?? "")) cursor += 1;
		if (createTableSql[cursor] !== "(") continue;
		const expressionStart = cursor + 1;
		let depth = 1;
		let quote: "'" | '"' | "`" | "]" | null = null;
		for (cursor += 1; cursor < createTableSql.length; cursor += 1) {
			const character = createTableSql[cursor];
			if (quote !== null) {
				if (character === quote) {
					if (createTableSql[cursor + 1] === quote && quote !== "]")
						cursor += 1;
					else quote = null;
				}
				continue;
			}
			if (character === "'" || character === '"' || character === "`") {
				quote = character;
				continue;
			}
			if (character === "[") {
				quote = "]";
				continue;
			}
			if (character === "(") depth += 1;
			if (character === ")") depth -= 1;
			if (depth !== 0) continue;
			expressions.push(createTableSql.slice(expressionStart, cursor).trim());
			keyword.lastIndex = cursor + 1;
			break;
		}
		if (depth !== 0)
			throw new Error("Unbalanced CHECK expression in sqlite_schema SQL");
	}
	return expressions;
}

function extractWherePredicate(indexSql: string | null): string | null {
	if (!indexSql) return null;
	const match = /\bWHERE\b([\s\S]*)$/iu.exec(indexSql);
	return match?.[1]?.trim() ?? null;
}

function sameOrderedColumns(
	index: DatabaseCatalogIndex,
	columns: readonly string[],
): boolean {
	const keys = index.fields.filter((field) => field.is_key);
	return (
		keys.length === columns.length &&
		keys.every((field, ordinal) => field.name === columns[ordinal])
	);
}

function deriveForeignKeyCardinality(
	source: DatabaseCatalogTable,
	sourceColumns: readonly string[],
): Pick<
	DatabaseCatalogForeignKey,
	"parent_max" | "unique_basis" | "conditional_unique_predicate"
> {
	const uniqueIndex = source.indexes.find(
		(index) =>
			index.unique &&
			!index.partial &&
			sameOrderedColumns(index, sourceColumns),
	);
	if (uniqueIndex) {
		return {
			parent_max: "one",
			unique_basis: uniqueIndex.name,
			conditional_unique_predicate: null,
		};
	}
	const conditionalIndex = source.indexes.find(
		(index) =>
			index.unique && index.partial && sameOrderedColumns(index, sourceColumns),
	);
	if (conditionalIndex) {
		return {
			parent_max: "one_when_predicate",
			unique_basis: conditionalIndex.name,
			conditional_unique_predicate: extractWherePredicate(conditionalIndex.sql),
		};
	}
	return {
		parent_max: "many",
		unique_basis: null,
		conditional_unique_predicate: null,
	};
}

function inspectTable(
	db: SqliteDatabase,
	schema: SqliteSchemaRow,
	triggersByTable: ReadonlyMap<string, DatabaseCatalogTrigger[]>,
): DatabaseCatalogTable {
	if (!schema.sql)
		throw new Error(`Table ${schema.name} has no sqlite_schema SQL`);
	const columns = allRows<TableXinfoRow>(
		db,
		'SELECT cid, name, type, "notnull" AS is_not_null, dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
		schema.name,
	).map((column) => ({
		cid: column.cid,
		name: column.name,
		type: column.type,
		not_null: column.is_not_null === 1,
		default_sql: column.dflt_value,
		primary_key_ordinal: column.pk,
		hidden: column.hidden,
	}));
	const indexSqlByName = new Map(
		allRows<Pick<SqliteSchemaRow, "name" | "sql">>(
			db,
			"SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? ORDER BY name",
			schema.name,
		).map((row) => [row.name, row.sql]),
	);
	const indexes = allRows<IndexListRow>(
		db,
		'SELECT seq, name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name',
		schema.name,
	)
		.map((index) => ({
			name: index.name,
			unique: index.unique === 1,
			origin: index.origin,
			partial: index.partial === 1,
			fields: allRows<IndexXinfoRow>(
				db,
				'SELECT seqno, cid, name, "desc", coll, key FROM pragma_index_xinfo(?) ORDER BY seqno',
				index.name,
			).map((field) => ({
				sequence: field.seqno,
				column_id: field.cid,
				name: field.name,
				descending: field.desc === 1,
				collation: field.coll,
				is_key: field.key === 1,
			})),
			sql: indexSqlByName.get(index.name) ?? null,
		}))
		.sort((left, right) => left.name.localeCompare(right.name));
	return {
		name: schema.name,
		sql: schema.sql,
		strict: /\)\s*STRICT\s*$/iu.test(schema.sql),
		columns,
		indexes,
		checks: extractCheckExpressions(schema.sql).map((expression, ordinal) => ({
			ordinal: ordinal + 1,
			expression,
		})),
		triggers: [...(triggersByTable.get(schema.name) ?? [])],
	};
}

export function inspectDatabaseCatalog(db: SqliteDatabase): DatabaseCatalog {
	const schemaRows = allRows<SqliteSchemaRow>(
		db,
		"SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
	);
	const triggersByTable = new Map<string, DatabaseCatalogTrigger[]>();
	for (const trigger of schemaRows.filter((row) => row.type === "trigger")) {
		if (!trigger.sql) throw new Error(`Trigger ${trigger.name} has no SQL`);
		const items = triggersByTable.get(trigger.tbl_name) ?? [];
		items.push({ name: trigger.name, sql: trigger.sql });
		triggersByTable.set(trigger.tbl_name, items);
	}
	for (const items of triggersByTable.values())
		items.sort((left, right) => left.name.localeCompare(right.name));
	const tables = schemaRows
		.filter((row) => row.type === "table")
		.map((schema) => inspectTable(db, schema, triggersByTable))
		.sort((left, right) => left.name.localeCompare(right.name));
	const tableByName = new Map(tables.map((table) => [table.name, table]));
	const foreignKeys: DatabaseCatalogForeignKey[] = [];
	for (const source of tables) {
		const groups = new Map<number, ForeignKeyListRow[]>();
		for (const row of allRows<ForeignKeyListRow>(
			db,
			'SELECT id, seq, "table", "from", "to", on_update, on_delete, "match" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
			source.name,
		)) {
			const rows = groups.get(row.id) ?? [];
			rows.push(row);
			groups.set(row.id, rows);
		}
		for (const [pragmaId, rows] of groups) {
			rows.sort((left, right) => left.seq - right.seq);
			const targetTable = rows[0]?.table;
			if (!targetTable || !tableByName.has(targetTable))
				throw new Error(
					`Foreign key ${source.name}:${pragmaId} has an unknown target`,
				);
			const sourceColumns = rows.map((row) => row.from);
			const endpoints = rows.map((row) => ({
				sequence: row.seq,
				source_column: row.from,
				target_column: row.to,
			}));
			const childMin: 0 | 1 = sourceColumns.every((name) => {
				const column = source.columns.find(
					(candidate) => candidate.name === name,
				);
				return (
					column?.not_null === true || (column?.primary_key_ordinal ?? 0) > 0
				);
			})
				? 1
				: 0;
			const cardinality = deriveForeignKeyCardinality(source, sourceColumns);
			foreignKeys.push({
				key: `${source.name}(${sourceColumns.join(",")}) -> ${targetTable}(${rows
					.map((row) => row.to)
					.join(",")})`,
				pragma_id: pragmaId,
				source_table: source.name,
				target_table: targetTable,
				endpoints,
				on_update: rows[0]?.on_update ?? "NO ACTION",
				on_delete: rows[0]?.on_delete ?? "NO ACTION",
				match: rows[0]?.match ?? "NONE",
				child_min: childMin,
				child_max: 1,
				parent_min: 0,
				...cardinality,
			});
		}
	}
	foreignKeys.sort((left, right) => left.key.localeCompare(right.key));
	const views = schemaRows
		.filter((row) => row.type === "view")
		.map((row) => ({ name: row.name, sql: row.sql }))
		.sort((left, right) => left.name.localeCompare(right.name));
	const totals: DatabaseCatalogTotals = {
		tables: tables.length,
		views: views.length,
		columns: tables.reduce((sum, table) => sum + table.columns.length, 0),
		foreign_key_constraints: foreignKeys.length,
		foreign_key_endpoints: foreignKeys.reduce(
			(sum, foreignKey) => sum + foreignKey.endpoints.length,
			0,
		),
		indexes: tables.reduce((sum, table) => sum + table.indexes.length, 0),
		named_indexes: tables.reduce(
			(sum, table) =>
				sum + table.indexes.filter((index) => index.sql !== null).length,
			0,
		),
		auto_indexes: tables.reduce(
			(sum, table) =>
				sum + table.indexes.filter((index) => index.sql === null).length,
			0,
		),
		unique_indexes: tables.reduce(
			(sum, table) =>
				sum + table.indexes.filter((index) => index.unique).length,
			0,
		),
		partial_indexes: tables.reduce(
			(sum, table) =>
				sum + table.indexes.filter((index) => index.partial).length,
			0,
		),
		checks: tables.reduce((sum, table) => sum + table.checks.length, 0),
		defaults: tables.reduce(
			(sum, table) =>
				sum +
				table.columns.filter((column) => column.default_sql !== null).length,
			0,
		),
		triggers: tables.reduce((sum, table) => sum + table.triggers.length, 0),
		strict_tables: tables.filter((table) => table.strict).length,
		generated_columns: tables.reduce(
			(sum, table) =>
				sum + table.columns.filter((column) => column.hidden > 0).length,
			0,
		),
	};
	const withoutDigest: CatalogWithoutDigest = {
		schema_version: 1,
		tables,
		views,
		foreign_keys: foreignKeys,
		totals,
		integrity_check: firstColumnRows(db, "PRAGMA integrity_check"),
		foreign_key_check: db.prepare("PRAGMA foreign_key_check").values(),
	};
	return { ...withoutDigest, digest: digestDatabaseCatalog(withoutDigest) };
}

function removeExactTemporaryRoot(absoluteRoot: string): void {
	rmSync(absoluteRoot, { recursive: true, force: true });
}

export async function withDatabaseCatalog<T>(
	consume: (catalog: DatabaseCatalog) => T | Promise<T>,
	hooks: CatalogHooks = {},
): Promise<T> {
	const temporaryRoot = mkdtempSync(join(tmpdir(), "nimblings-database-erd-"));
	let handle: SessionDbHandle | undefined;
	let consumerOutcome:
		| { status: "fulfilled"; value: T }
		| { status: "rejected"; reason: unknown };
	try {
		hooks.on_temporary_root?.(temporaryRoot);
		const opened = await openSessionDb({
			session_id: "database-erd-catalog",
			project_root: temporaryRoot,
			state_dir: temporaryRoot,
		});
		handle = opened.db;
		consumerOutcome = {
			status: "fulfilled",
			value: await consume(inspectDatabaseCatalog(handle.sqlite)),
		};
	} catch (error) {
		consumerOutcome = { status: "rejected", reason: error };
	}

	const cleanupErrors: unknown[] = [];
	try {
		if (handle) {
			await closeSessionDb(handle);
			hooks.testing_cleanup?.after_database_close?.();
		}
	} catch (error) {
		cleanupErrors.push(error);
	}
	try {
		removeExactTemporaryRoot(temporaryRoot);
		hooks.testing_cleanup?.after_temporary_root_removal?.();
	} catch (error) {
		cleanupErrors.push(error);
	}

	if (consumerOutcome.status === "rejected") {
		if (cleanupErrors.length > 0)
			throw new DatabaseCatalogResourceCleanupError(
				{
					operationFailed: true,
					operationError: consumerOutcome.reason,
				},
				cleanupErrors,
			);
		throw consumerOutcome.reason;
	}
	if (cleanupErrors.length === 1) throw cleanupErrors[0];
	if (cleanupErrors.length > 1)
		throw new DatabaseCatalogResourceCleanupError(
			{ operationFailed: false },
			cleanupErrors,
		);
	return consumerOutcome.value;
}

export async function loadDatabaseCatalog(
	hooks: CatalogHooks = {},
): Promise<DatabaseCatalog> {
	return withDatabaseCatalog((catalog) => catalog, hooks);
}

export function assertExpectedDatabaseCatalogTotals(
	catalog: DatabaseCatalog,
): void {
	for (const [key, expected] of Object.entries(
		EXPECTED_DATABASE_CATALOG_TOTALS,
	)) {
		const actual = catalog.totals[key as keyof DatabaseCatalogTotals];
		if (actual !== expected)
			throw new Error(
				`Fresh catalog total ${key}: expected ${expected}, received ${actual}`,
			);
	}
	if (catalog.integrity_check.join("\n") !== "ok")
		throw new Error(
			`Fresh catalog integrity_check failed: ${catalog.integrity_check.join(", ")}`,
		);
	if (catalog.foreign_key_check.length !== 0)
		throw new Error(
			`Fresh catalog foreign_key_check returned ${catalog.foreign_key_check.length} row(s)`,
		);
}
