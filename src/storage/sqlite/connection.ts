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

/** Ordinary catalog reads use a read-only handle. Management can opt into WAL sidecar creation. */
export function openReadonlySqliteDatabase(dbPath: string, allowWalSidecars = false): SqliteDatabase {
	let sqlite = new Database(dbPath, { strict: true, readonly: true });
	if (allowWalSidecars) {
		// macOS SQLite can require a writable handle to recreate absent WAL/SHM
		// files after a clean close. Never create a database or allow SQL writes.
		try {
			sqlite.exec("SELECT 1 FROM sqlite_master LIMIT 1");
		} catch (error) {
			sqlite.close();
			if ((error as { code?: string }).code !== "SQLITE_CANTOPEN") throw error;
			sqlite = new Database(dbPath, { strict: true, readwrite: true, create: false });
		}
	}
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
