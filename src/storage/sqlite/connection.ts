import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { Database } from "bun:sqlite";
import type { SqliteDatabase } from "./driverTypes";
import { withStatementCache } from "./statementCache";

export function openSqliteDatabase(
	dbPath: string,
	options: { journal_mode?: "wal" | "unchanged" } = {},
): SqliteDatabase {
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true });
	}

	const sqlite = new Database(dbPath, { strict: true });
	sqlite.exec("PRAGMA foreign_keys = ON");
	sqlite.exec("PRAGMA recursive_triggers = ON");
	if ((options.journal_mode ?? "wal") === "wal") {
		sqlite.exec("PRAGMA journal_mode = WAL");
	}
	sqlite.exec("PRAGMA busy_timeout = 5000");
	return withStatementCache(sqlite);
}

/** Catalog reads never create files, take the writer lifetime lock or change journaling. */
export function openReadonlySqliteDatabase(dbPath: string): SqliteDatabase {
	const sqlite = new Database(dbPath, { strict: true, readonly: true });
	sqlite.exec("PRAGMA query_only = ON");
	sqlite.exec("PRAGMA busy_timeout = 5000");
	return withStatementCache(sqlite);
}

export function enableWriteAheadLogging(sqlite: SqliteDatabase): void {
	sqlite.exec("PRAGMA journal_mode = WAL");
}

export function closeSqliteDatabase(sqlite: SqliteDatabase): void {
	sqlite.close();
}
