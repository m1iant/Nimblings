import { Database } from "bun:sqlite";

export type SessionLifetimeLock = {
	readonly lock_path: string;
	release(): void;
};

export class SessionDbLockedError extends Error {
	readonly code = "session_db_locked";
	readonly dbPath: string;
	readonly lockPath: string;

	constructor(dbPath: string, lockPath: string, cause?: unknown) {
		super(`session_db_locked: Session database is already owned: ${dbPath}`, {
			cause,
		});
		this.name = "SessionDbLockedError";
		this.dbPath = dbPath;
		this.lockPath = lockPath;
	}
}

export function acquireSessionLifetimeLock(
	dbPath: string,
): SessionLifetimeLock {
	const lockPath = `${dbPath}.lock`;
	const sqlite = new Database(lockPath, { strict: true });
	let held = false;
	try {
		sqlite.exec("PRAGMA busy_timeout = 0");
		sqlite.exec("PRAGMA journal_mode = DELETE");
		sqlite.exec("BEGIN EXCLUSIVE");
		held = true;
	} catch (error) {
		sqlite.close();
		throw new SessionDbLockedError(dbPath, lockPath, error);
	}

	let released = false;
	return {
		lock_path: lockPath,
		release() {
			if (released) return;
			released = true;
			try {
				if (held) sqlite.exec("ROLLBACK");
			} finally {
				held = false;
				sqlite.close();
			}
		},
	};
}
