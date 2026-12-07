import type { SqliteDatabase } from "./driverTypes";

export const SQLITE_CONNECTION_LIFETIME = Symbol("sqlite connection lifetime");

export type SqliteConnectionLifetime = {
	closed: boolean;
	cleanups: Set<() => void>;
};

/** A property, rather than wrapper identity, also survives SQL tracing proxies. */
export function sqliteConnectionLifetime(
	sqlite: SqliteDatabase,
): SqliteConnectionLifetime | undefined {
	return (
		sqlite as SqliteDatabase & {
			[SQLITE_CONNECTION_LIFETIME]?: SqliteConnectionLifetime;
		}
	)[SQLITE_CONNECTION_LIFETIME];
}
