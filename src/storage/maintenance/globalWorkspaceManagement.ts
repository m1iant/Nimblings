import { lstatSync, readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	readCredentialsFileSync, withCredentialsLock, writeCredentialsFileAtomic,
	resolveGlobalNimblingsPaths, resolveWorkspaceStoragePathsForId, type WorkspaceStoragePaths,
	assertValidWorkspaceId, isValidWorkspaceId, readWorkspaceIndex, removeWorkspaceIndexEntry,
} from "../../config";
import { defaultScratchBaseDir } from "../../tools";
import { DURABLE_SESSION_ID_PATTERN } from "../sessions/sessionDb";
import { createWorkspaceSessionCatalog, readWorkspaceSessionSummarySync } from "../sessions/workspaceSessionCatalog";
import { acquireSessionLifetimeLock, SessionDbLockedError, type SessionLifetimeLock } from "../sqlite/sessionLifetimeLock";

type Target = { nimblingsHome?: string; workspace_id: string };
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function directory(path: string) {
	const entry = stat(path);
	if (entry && !entry.isDirectory()) throw new Error("Unsafe storage directory: " + path);
	return !!entry;
}

// Count regular files once, including draft databases hard-linked during publication.
function bytes(path: string, seen = new Set<string>()): number {
	try {
		const entry = stat(path);
		if (!entry) return 0;
		if (entry.isDirectory()) return readdirSync(path).reduce((sum, name) => sum + bytes(join(path, name), seen), 0);
		if (!entry.isFile()) return 0;
		if (entry.nlink > 1) {
			const key = entry.dev + ":" + entry.ino;
			if (seen.has(key)) return 0;
			seen.add(key);
		}
		return entry.size;
	} catch { return 0; } // Live caches may disappear or be inaccessible during inspection.
}

function databases(paths: WorkspaceStoragePaths) {
	if (!directory(paths.sessionsDir)) return [];
	return readdirSync(paths.sessionsDir).filter(name => name.endsWith(".sqlite")).sort().map(name => {
		const path = join(paths.sessionsDir, name);
		if (!stat(path)?.isFile()) throw new Error("Unsafe Session database.");
		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			const lock = stat(path + ".lock" + suffix);
			if (lock && (!lock.isFile() || lock.nlink !== 1)) throw new Error("Unsafe Session lock.");
		}
		return { path, session_id: name.slice(0, -7) };
	});
}

function unsafeSidecar(path: string) {
	const entry = stat(path);
	return entry && (!entry.isFile() || entry.nlink !== 1);
}

function sessionsFor(paths: WorkspaceStoragePaths) {
	const catalog = createWorkspaceSessionCatalog({ project_root: paths.workspaceDir, allowWalSidecars: true, state_dir: paths.sessionsDir });
	return databases(paths).map(({ path, session_id }) => {
		let active_lock = false;
		try {
			acquireSessionLifetimeLock(path).release();
		} catch (error) {
			if (!(error instanceof SessionDbLockedError)) throw error;
			active_lock = true;
		}
		let title = "Session " + session_id;
		let schema_error: string | null = null;
		try {
			if (["-wal", "-shm", "-journal"].some(suffix => unsafeSidecar(path + suffix)))
				throw new Error("Unsafe Session database sidecar.");
			title = catalog.read(session_id, readWorkspaceSessionSummarySync)?.title || title;
		} catch (error) {
			schema_error = error instanceof Error ? error.message : String(error);
		}
		const dbBytes = ["", "-wal", "-shm", "-journal"].reduce((sum, suffix) => sum + bytes(path + suffix), 0);
		const artifactBytes = DURABLE_SESSION_ID_PATTERN.test(session_id) && stat(paths.artifactsDir)?.isDirectory() ? bytes(join(paths.artifactsDir, session_id)) : 0;
		return { session_id, title, active_lock, openable: schema_error === null, schema_error, total_bytes: dbBytes + artifactBytes };
	});
}

export function inspectGlobalWorkspaces(options: {
	nimblingsHome?: string;
	statfs?: (path: string) => { bavail: number; bsize: number };
} = {}) {
	const { home, workspacesDir, credentialsFile } = resolveGlobalNimblingsPaths(options);
	const entries = directory(workspacesDir) ? readdirSync(workspacesDir, { withFileTypes: true }) : [];
	const roots = new Map(Object.entries(readWorkspaceIndex(home).workspaces).map(([path, id]) => [id, path]));
	const credentials = readCredentialsFileSync(credentialsFile).value?.workspaces ?? {};
	const ids = new Set([...roots.keys(), ...Object.keys(credentials)]);
	for (const entry of entries) if (entry.isDirectory() && isValidWorkspaceId(entry.name)) ids.add(entry.name);
	const workspaces = [...ids].sort().map(workspace_id => {
		const paths = resolveWorkspaceStoragePathsForId(workspace_id, options);
		const project_root = roots.get(workspace_id) ?? null;
		let project_exists = false;
		try { project_exists = !!project_root && statSync(project_root).isDirectory(); } catch { /* Missing or inaccessible. */ }
		const has_data_dir = stat(paths.workspaceDir)?.isDirectory() === true;
		const sessions = has_data_dir ? sessionsFor(paths) : [];
		return {
			workspace_id, project_root, project_exists, indexed: roots.has(workspace_id), has_data_dir,
			has_credentials: Object.hasOwn(credentials, workspace_id),
			total_bytes: bytes(paths.workspaceDir), artifact_bytes: has_data_dir ? bytes(paths.artifactsDir) : 0,
			session_count: sessions.length, unopenable_session_count: sessions.filter(s => !s.openable).length,
			sessions, active_lock: sessions.some(s => s.active_lock),
		};
	});
	let free_disk_bytes: number | null = null;
	try {
		const { bavail, bsize } = (options.statfs ?? statfsSync)(home);
		if (Number.isFinite(bavail * bsize) && bavail * bsize >= 0) free_disk_bytes = bavail * bsize;
	} catch { /* Home may not exist yet. */ }
	const path = defaultScratchBaseDir();
	return { nimblings_home: home, total_bytes: bytes(home), free_disk_bytes, scratch_dir: { path, total_bytes: bytes(path) }, workspaces };
}

export type GlobalWorkspaceReport = ReturnType<typeof inspectGlobalWorkspaces>;

function withCredentialRemoval<T>(options: Target, remove: (found: boolean) => T) {
	const { workspace_id } = options;
	assertValidWorkspaceId(workspace_id);
	const { credentialsFile } = resolveGlobalNimblingsPaths(options);
	return withCredentialsLock(credentialsFile, () => {
		const { value } = readCredentialsFileSync(credentialsFile);
		if (!value) throw new Error("Cannot safely update unreadable credentials.");
		const found = !!value.workspaces && Object.hasOwn(value.workspaces, workspace_id);
		const result = remove(found);
		if (found && value.workspaces) {
			delete value.workspaces[workspace_id];
			writeCredentialsFileAtomic(credentialsFile, value);
		}
		return result;
	});
}

export function deleteWorkspaceCredentials(options: Target) {
	return withCredentialRemoval(options, credentials_removed => ({
		status: credentials_removed ? "ok" as const : "not_found" as const,
		workspace_id: options.workspace_id, credentials_removed,
	}));
}

export function deleteGlobalWorkspaceData(options: Target & { delete_credentials?: boolean }) {
	const { workspace_id } = options;
	const { home, workspacesDir } = resolveGlobalNimblingsPaths(options);
	const paths = resolveWorkspaceStoragePathsForId(workspace_id, options);
	const hasRoot = directory(workspacesDir);
	const locks: SessionLifetimeLock[] = [];
	try {
		if (hasRoot) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				if (unsafeSidecar(paths.workspaceDir + ".lock" + suffix)) throw new Error("Unsafe workspace lock.");
			locks.push(acquireSessionLifetimeLock(paths.workspaceDir));
		}
		const hasData = hasRoot && directory(paths.workspaceDir);
		if (hasData) {
			for (const db of databases(paths)) locks.push(acquireSessionLifetimeLock(db.path));
		}
		function remove(credentials_removed: boolean) {
			const freed_bytes = bytes(paths.workspaceDir);
			const indexed = hasRoot && removeWorkspaceIndexEntry(home, workspace_id, () => {
				if (hasData && directory(workspacesDir) && directory(paths.workspaceDir))
					rmSync(paths.workspaceDir, { recursive: true, force: true });
			});
			if (!indexed && !hasData && !credentials_removed) return { status: "not_found" as const };
			return { status: "ok" as const, workspace_id, freed_bytes, credentials_removed };
		}
		return options.delete_credentials ? withCredentialRemoval(options, remove) : remove(false);
	} catch (error) {
		if (!(error instanceof SessionDbLockedError)) throw error;
		return { status: "in_use" as const, reason: "Workspace has an active session open in another Nimblings process." };
	} finally {
		for (const lock of locks.reverse()) lock.release();
	}
}
