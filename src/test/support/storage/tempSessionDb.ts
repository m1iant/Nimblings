import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { requestCaptureDirectory } from "../../tooling/turnRuntime/requestCaptureWorkspace";
import { captureDatabase } from "../../tooling/turnRuntime/requestCaptureTrace";

import {
	closeSessionDb,
	openSessionDb,
	openSessionDbSync,
	type SessionDbHandle,
} from "../../../storage";

/**
 * The one registry of temporary Session databases opened by tests. It does not
 * import vitest: `temp-session-db-hooks.ts` registers the per-case cleanup that
 * calls `closeTempSessionDbsOfCase` and `removeClosedTempSessionDirs`.
 */
const handles: SessionDbHandle[] = [];
const tempDirs: string[] = [];
// A case's directories are removed after the file, once every handle from that case has closed.
const closedTempDirs: string[] = [];

const TEMP_DIR_PREFIX = "nimblings-test-session-";

function newTempDir(): string {
	const dir = requestCaptureDirectory("session") ?? mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
	tempDirs.push(dir);
	return dir;
}

export async function openTempSessionDb(
	sessionId = "session_test",
): Promise<SessionDbHandle> {
	const dir = newTempDir();
	const result = await openSessionDb({
		session_id: sessionId,
		project_root: dir,
		state_dir: dir,
	});
	const db = captureDatabase(result.db);
	handles.push(db);
	return db;
}

export function openTempSessionDbSync(
	sessionId = "session_test",
): SessionDbHandle {
	const dir = newTempDir();
	const result = openSessionDbSync({
		session_id: sessionId,
		project_root: dir,
		state_dir: dir,
	});
	const db = captureDatabase(result.db);
	handles.push(db);
	return db;
}

export async function reopenTempSessionDb(
	db: SessionDbHandle,
): Promise<SessionDbHandle> {
	const handleIndex = handles.indexOf(db);
	if (handleIndex < 0)
		throw new Error("Temp Session DB handle is not tracked.");
	handles.splice(handleIndex, 1);
	await closeSessionDb(db);
	const result = await openSessionDb({
		session_id: db.session.session_id,
		project_root: db.session.project_root,
		state_dir: dirname(db.session.db_path),
		create_if_missing: false,
	});
	const reopened = captureDatabase(result.db);
	handles.push(reopened);
	return reopened;
}

/** Closes one tracked database now and removes its directory. Not idempotent. */
export function closeTempSessionDb(db: SessionDbHandle): void {
	const handleIndex = handles.indexOf(db);
	const dir = dirname(db.session.db_path);
	const dirIndex = tempDirs.indexOf(dir);
	if (handleIndex < 0 || dirIndex < 0) {
		throw new Error("Temp Session DB handle is not tracked.");
	}
	db.close();
	handles.splice(handleIndex, 1);
	rmSync(dir, { recursive: true, force: true });
	tempDirs.splice(dirIndex, 1);
}

/** Per-case cleanup: closes every database the case opened; directories wait for the file. */
export async function closeTempSessionDbsOfCase(): Promise<void> {
	const dirs = tempDirs.splice(0).filter((dir) => dir.length > 0);
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	closedTempDirs.push(...dirs);
}

/** Per-file cleanup: removes the directories of databases already closed. */
export function removeClosedTempSessionDirs(): void {
	if (closedTempDirs.length > 0) {
		closedTempDirs.forEach((path) => rmSync(path, { recursive: true, force: true }));
		closedTempDirs.length = 0;
	}
}
