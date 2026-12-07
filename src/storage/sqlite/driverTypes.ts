/** Shape of the bun:sqlite driver objects storage code relies on. */
export type SqliteBindValue =
	| string
	| number
	| bigint
	| boolean
	| null
	| undefined
	| Uint8Array;

export type SqliteNamedParams = Record<string, SqliteBindValue>;
export type SqliteParams = SqliteBindValue | SqliteNamedParams;

export type SqliteRunResult = {
	changes: number;
	lastInsertRowid: number | bigint;
};

export type SqliteStatement = {
	all(...params: SqliteParams[]): unknown[];
	get(...params: SqliteParams[]): unknown | null;
	run(...params: SqliteParams[]): SqliteRunResult;
	values(...params: SqliteParams[]): unknown[][];
};

export type SqliteTransaction<TArgs extends unknown[], TReturn> = {
	(...args: TArgs): TReturn;
	deferred(...args: TArgs): TReturn;
	immediate(...args: TArgs): TReturn;
	exclusive(...args: TArgs): TReturn;
};

export type SqliteDatabase = {
	exec(sql: string, ...params: SqliteParams[]): SqliteRunResult;
	prepare(sql: string, params?: SqliteParams): SqliteStatement;
	transaction<TArgs extends unknown[], TReturn>(
		fn: (...args: TArgs) => TReturn,
	): SqliteTransaction<TArgs, TReturn>;
	close(): void;
};
