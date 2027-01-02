import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { lookupWorkspaceStoragePaths, resolveWorkspaceStoragePathsForId } from "../../config";
import { releaseInputUploadCache, uploadScope } from "../commands/inputUploadStaging";
import { acquireSessionLifetimeLock, SessionDbLockedError } from "../sqlite/sessionLifetimeLock";
import { assertNoCaseVariantCollision, lookupSessionDbRef } from "./sessionDb";

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function fileBytes(path: string, links: Map<string, number>): number {
	const entry = stat(path);
	if (!entry) return 0;
	if (entry.isDirectory())
		return readdirSync(path).reduce((total, name) => total + fileBytes(join(path, name), links), 0);
	// Publication can leave accepted.sqlite hard-linked to the final database.
	if (entry.nlink === 1) return entry.size;
	const key = `${entry.dev}:${entry.ino}`;
	const count = (links.get(key) ?? 0) + 1;
	links.set(key, count);
	return count === entry.nlink ? entry.size : 0;
}

/** Delete by exact storage identity, without opening or validating the Session database. */
export function deletePersistedSession(options: { session_id: string; nimblingsHome?: string } & (
	{ workspace_id: string; project_root?: string } | { project_root: string; workspace_id?: undefined }
)) {
	const { project_root, session_id } = options;
	const missing = { status: "not_found" as const, session_id };
	const paths = options.workspace_id !== undefined ? resolveWorkspaceStoragePathsForId(options.workspace_id, options)
		: lookupWorkspaceStoragePaths(options.project_root, options);
	if (!paths) return missing;
	const session = lookupSessionDbRef({ project_root: project_root ?? paths.workspaceDir, session_id, state_dir: paths.sessionsDir });
	if (!session) return missing;
	const db = session.db_path;
	const delivery = join(paths.sessionsDir, ".draft-delivery");
	const admission = join(paths.sessionsDir, ".draft-admission");
	const candidates = join(paths.sessionsDir, ".draft-candidates");
	// lstat every shared ancestor before inspecting children. Leaf links are
	// unlinked directly and neither accounting nor removal follows them.
	for (const root of [dirname(paths.workspaceDir), paths.workspaceDir, paths.sessionsDir,
		paths.artifactsDir, paths.inputUploadsDir, delivery, candidates, admission]) {
		const entry = stat(root);
		if (entry && !entry.isDirectory()) throw new Error("Unsafe Session storage directory.");
	}
	const uploads = uploadScope(session, paths.inputUploadsDir);
	const targets = [
		join(delivery, session_id), join(candidates, session_id), join(admission, session_id),
		paths.sessionArtifactsDir(session_id), uploads,
		db + ".model-selection.json", db + ".deleted-artifacts.json", db + ".archived-items.json", db + "-journal", db + "-wal", db + "-shm", db,
	];
	if (!targets.some(path => stat(path))) return missing;
	const locks = ["", "-wal", "-shm", "-journal"].map(suffix => db + ".lock" + suffix);
	assertNoCaseVariantCollision(db);
	// BEGIN EXCLUSIVE may create a transient rollback journal. Count only pre-existing lock files.
	let lockBytes = 0;
	for (const path of locks) {
		const entry = stat(path);
		lockBytes += entry?.size ?? 0;
		if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Unsafe Session lock file.");
	}
	mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
	let lock: ReturnType<typeof acquireSessionLifetimeLock>;
	try {
		lock = acquireSessionLifetimeLock(db);
	} catch (error) {
		if (!(error instanceof SessionDbLockedError)) throw error;
		return { status: "session_in_use" as const, session_id };
	}
	try {
		const links = new Map<string, number>();
		const freed_bytes = targets.reduce((sum, path) => sum + fileBytes(path, links), lockBytes);
		releaseInputUploadCache(session, uploads);
		for (const path of targets) rmSync(path, { recursive: true, force: true });
		return { status: "ok" as const, session_id, freed_bytes };
	} finally {
		try {
			for (const path of locks.reverse()) rmSync(path, { force: true });
		} finally { lock.release(); }
	}
}
