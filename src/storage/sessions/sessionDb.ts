import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import {
	enableWriteAheadLogging,
	closeSqliteDatabase,
	openSqliteDatabase,
} from "../sqlite/connection";
import {
	installOrValidateSchema,
	validateSchema,
} from "../sqlite/schema/schemaInstaller";
import {
	acquireSessionLifetimeLock,
	type SessionLifetimeLock,
} from "../sqlite/sessionLifetimeLock";
import { runConnectionStorageTransaction } from "../transactionLifecycle";
import type {
	OpenSessionDbInput,
	OpenSessionDbResult,
	SessionDbHandle,
	SessionDbRef,
	StorageTransaction,
} from "../types";

export const DURABLE_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/u;

export class InvalidDurableSessionIdError extends Error {
	readonly code = "invalid_durable_session_id";
	readonly sessionId: string;

	constructor(sessionId: string) {
		super(
			`invalid_durable_session_id: Session ID must match ${DURABLE_SESSION_ID_PATTERN.source}`,
		);
		this.name = "InvalidDurableSessionIdError";
		this.sessionId = sessionId;
	}
}

export class SessionPathIdentityError extends Error {
	readonly code = "session_path_identity_conflict";
	readonly dbPath: string;
	readonly conflictingName: string;

	constructor(dbPath: string, conflictingName: string) {
		super(
			`session_path_identity_conflict: ${conflictingName} collides with normalized Session path ${dbPath}`,
		);
		this.name = "SessionPathIdentityError";
		this.dbPath = dbPath;
		this.conflictingName = conflictingName;
	}
}

export async function openSessionDb(
	input: OpenSessionDbInput,
): Promise<OpenSessionDbResult> {
	return openSessionDbSync(input);
}

export function openSessionDbSync(
	input: OpenSessionDbInput,
): OpenSessionDbResult {
	const session = resolveSessionDbRef(input);
	const createIfMissing = input.create_if_missing ?? true;

	if (!createIfMissing && !existsSync(session.db_path)) {
		throw new Error(`Session DB does not exist: ${session.db_path}`);
	}

	const stateDir = dirname(session.db_path);
	if (existsSync(stateDir)) assertNoCaseVariantCollision(session.db_path);
	else if (!createIfMissing)
		throw new Error(`Session DB does not exist: ${session.db_path}`);
	else mkdirSync(stateDir, { recursive: true });

	let lifetimeLock: SessionLifetimeLock | undefined;
	let sqlite: SessionDbHandle["sqlite"] | undefined;
	try {
		lifetimeLock = acquireSessionLifetimeLock(session.db_path);
		sqlite = openSqliteDatabase(session.db_path, { journal_mode: "unchanged" });
		if (createIfMissing)
			installOrValidateSchema(sqlite, session.session_id);
		else validateSchema(sqlite, session.session_id);
		enableWriteAheadLogging(sqlite);
		const db = createSessionDbHandle(sqlite, session, lifetimeLock);
		return { db, session };
	} catch (error) {
		if (sqlite) closeSqliteDatabase(sqlite);
		lifetimeLock?.release();
		throw error;
	}
}

export async function closeSessionDb(db: SessionDbHandle): Promise<void> {
	db.close();
}

export function createSessionDbHandle(
	sqlite: SessionDbHandle["sqlite"],
	session: SessionDbRef,
	lifetimeLock?: SessionLifetimeLock,
): SessionDbHandle {
	const runTransaction = <T>(
		mode: "deferred" | "immediate",
		fn: (tx: StorageTransaction) => T,
	): T => runConnectionStorageTransaction(sqlite, session, mode, fn);
	let closed = false;
	return {
		sqlite,
		session,
		transaction<T>(fn: (tx: StorageTransaction) => T): T {
			return runTransaction("deferred", fn);
		},
		transactionImmediate<T>(fn: (tx: StorageTransaction) => T): T {
			return runTransaction("immediate", fn);
		},
		close() {
			if (closed) return;
			closed = true;
			try {
				closeSqliteDatabase(sqlite);
			} finally {
				lifetimeLock?.release();
			}
		},
	};
}

export function resolveSessionDbRef(input: OpenSessionDbInput): SessionDbRef {
	assertDurableSessionId(input.session_id);
	const projectRoot = resolve(input.project_root);
	const stateDir = input.state_dir
		? isAbsolute(input.state_dir)
			? resolve(input.state_dir)
			: resolve(projectRoot, input.state_dir)
		: resolve(projectRoot, ".nimblings", "sessions");
	return {
		session_id: input.session_id,
		project_root: projectRoot,
		db_path: resolve(stateDir, `${input.session_id}.sqlite`),
	};
}

function assertDurableSessionId(sessionId: string): void {
	if (!DURABLE_SESSION_ID_PATTERN.test(sessionId)) {
		throw new InvalidDurableSessionIdError(sessionId);
	}
}

export function assertNoCaseVariantCollision(dbPath: string): void {
	const stateDir = dirname(dbPath);
	if (!existsSync(stateDir)) return;
	const expectedName = dbPath.slice(stateDir.length + 1);
	const conflictingName = readdirSync(stateDir).find(
		(name) =>
			name !== expectedName &&
			name.toLowerCase() === expectedName.toLowerCase(),
	);
	if (conflictingName)
		throw new SessionPathIdentityError(dbPath, conflictingName);
}
