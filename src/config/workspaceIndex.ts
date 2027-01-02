import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const WORKSPACE_ID_PATTERN = /^ws_[a-f0-9]{16,32}$/u;

const INDEX_VERSION = 1;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 40;
const OWNER_FILE_PATTERN = /^owner-[a-f0-9]{24}\.json$/u;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export type WorkspaceIndexRecord = {
	version: 1;
	workspaces: Record<string, string>;
};

export type EnsureWorkspaceIdOptions = {
	projectRoot: string;
	nimblingsHome: string;
	lockTimeoutMs?: number;
};

type LockMetadata = {
	pid: number;
	token: string;
	created_at: number;
};

export class WorkspaceIndexError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.name = "WorkspaceIndexError";
		this.code = code;
	}
}

export function isValidWorkspaceId(workspaceId: string): boolean {
	return WORKSPACE_ID_PATTERN.test(workspaceId);
}

export function assertValidWorkspaceId(workspaceId: string): void {
	if (!isValidWorkspaceId(workspaceId)) {
		throw new WorkspaceIndexError(
			"invalid_workspace_id",
			`Workspace ID ${JSON.stringify(workspaceId)} must match ${WORKSPACE_ID_PATTERN.source}.`,
		);
	}
}

/**
 * Resolves a path to its canonical real path, resolving symlinks on the deepest
 * existing ancestor when the target does not exist on disk yet.
 */
export function canonicalWorkspacePath(targetPath: string): string {
	const resolved = resolve(targetPath);
	const trailing: string[] = [];
	let current = resolved;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return resolved;
		trailing.unshift(basename(current));
		current = parent;
	}
	const realBase = realpathSync(current);
	return trailing.length === 0 ? realBase : resolve(realBase, ...trailing);
}

/**
 * Rejects configurations where NIMBLINGS_HOME overlaps with the project worktree
 * so private runtime data can never be stored inside a user's Git repository.
 */
export function assertNimblingsHomeOutsideProject(
	nimblingsHome: string,
	projectRoot: string,
): void {
	const home = canonicalWorkspacePath(nimblingsHome);
	const project = canonicalWorkspacePath(projectRoot);
	if (isSameOrDescendant(project, home) || isSameOrDescendant(home, project)) {
		throw new WorkspaceIndexError(
			"nimblings_home_overlaps_project",
			`NIMBLINGS_HOME (${home}) must not overlap with project root (${project}). Open a specific project subdirectory or point NIMBLINGS_HOME outside the workspace.`,
		);
	}
}

function assertWorkspacesBoundary(nimblingsHome: string, projectRoot?: string): void {
	const home = canonicalWorkspacePath(nimblingsHome);
	const workspacesDir = canonicalWorkspacePath(join(resolve(nimblingsHome), "workspaces"));
	const indexPath = canonicalWorkspacePath(workspaceIndexFilePath(nimblingsHome));
	if (!isSameOrDescendant(home, workspacesDir) || !isSameOrDescendant(workspacesDir, indexPath)) {
		throw new WorkspaceIndexError(
			"workspace_index_boundary_escaped",
			`Workspace index path (${indexPath}) escaped NIMBLINGS_HOME (${home}).`,
		);
	}
	if (projectRoot !== undefined) {
		const project = canonicalWorkspacePath(projectRoot);
		if (
			isSameOrDescendant(project, workspacesDir) ||
			isSameOrDescendant(workspacesDir, project) ||
			isSameOrDescendant(project, indexPath)
		) {
			throw new WorkspaceIndexError(
				"nimblings_home_overlaps_project",
				`Workspace index (${indexPath}) must not overlap with project root (${project}).`,
			);
		}
	}
}

function isSameOrDescendant(parent: string, candidate: string): boolean {
	const rel = relative(parent, candidate);
	return (
		rel === "" ||
		(rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
	);
}

export function workspaceIndexFilePath(nimblingsHome: string): string {
	return join(resolve(nimblingsHome), "workspaces", "index.json");
}

/** Reads workspaces/index.json without creating any files or directories. */
export function readWorkspaceIndex(nimblingsHome: string): WorkspaceIndexRecord {
	assertWorkspacesBoundary(nimblingsHome);
	const indexPath = workspaceIndexFilePath(nimblingsHome);
	if (!existsSync(indexPath)) {
		return { version: INDEX_VERSION, workspaces: {} };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(indexPath, "utf8"));
	} catch (error) {
		throw new WorkspaceIndexError(
			"workspace_index_corrupt",
			`Failed to parse ${indexPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return parseWorkspaceIndex(raw, indexPath);
}

/** Read-only lookup; never creates directories or index.json. */
export function lookupWorkspaceId(input: {
	projectRoot: string;
	nimblingsHome: string;
}): string | undefined {
	assertNimblingsHomeOutsideProject(input.nimblingsHome, input.projectRoot);
	assertWorkspacesBoundary(input.nimblingsHome, input.projectRoot);
	const canonical = canonicalWorkspacePath(input.projectRoot);
	const index = readWorkspaceIndex(input.nimblingsHome);
	return index.workspaces[canonical];
}

/**
 * Registers a persistent random workspace_id for projectRoot under an exclusive
 * lock with atomic file replacement. Safe under concurrent first-start races.
 */
export function ensureWorkspaceId(input: EnsureWorkspaceIdOptions): string {
	assertNimblingsHomeOutsideProject(input.nimblingsHome, input.projectRoot);
	assertWorkspacesBoundary(input.nimblingsHome, input.projectRoot);
	const canonical = canonicalWorkspacePath(input.projectRoot);
	const existingFast = readWorkspaceIndex(input.nimblingsHome).workspaces[canonical];
	if (existingFast) return existingFast;

	const indexPath = workspaceIndexFilePath(input.nimblingsHome);
	const workspacesDir = dirname(indexPath);
	mkdirSync(workspacesDir, { recursive: true, mode: 0o700 });
	assertWorkspacesBoundary(input.nimblingsHome, input.projectRoot);

	return withIndexLock(
		workspacesDir,
		input.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
		() => {
			assertWorkspacesBoundary(input.nimblingsHome, input.projectRoot);
			const current = readWorkspaceIndex(input.nimblingsHome);
			const existing = current.workspaces[canonical];
			if (existing) return existing;

			const usedIds = new Set(Object.values(current.workspaces));
			let workspaceId = generateWorkspaceId();
			while (usedIds.has(workspaceId)) workspaceId = generateWorkspaceId();

			const next: WorkspaceIndexRecord = {
				version: INDEX_VERSION,
				workspaces: {
					...current.workspaces,
					[canonical]: workspaceId,
				},
			};
			writeIndexAtomically(indexPath, next);
			return workspaceId;
		},
	);
}

function generateWorkspaceId(): string {
	return `ws_${randomBytes(12).toString("hex")}`;
}

function parseWorkspaceIndex(
	raw: unknown,
	indexPath: string,
): WorkspaceIndexRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkspaceIndexError(
			"workspace_index_corrupt",
			`${indexPath} must contain a JSON object.`,
		);
	}
	const record = raw as Record<string, unknown>;
	if (record.version !== INDEX_VERSION) {
		throw new WorkspaceIndexError(
			"workspace_index_version_unsupported",
			`${indexPath} has unsupported version ${JSON.stringify(record.version)}.`,
		);
	}
	const entries = record.workspaces;
	if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
		throw new WorkspaceIndexError(
			"workspace_index_corrupt",
			`${indexPath} workspaces field must be an object.`,
		);
	}
	const workspaces: Record<string, string> = {};
	const seenIds = new Set<string>();
	for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
		if (!isAbsolute(key) || typeof value !== "string" || !isValidWorkspaceId(value)) {
			throw new WorkspaceIndexError(
				"workspace_index_corrupt",
				`${indexPath} contains an invalid entry for ${JSON.stringify(key)}.`,
			);
		}
		if (seenIds.has(value)) {
			throw new WorkspaceIndexError(
				"workspace_index_corrupt",
				`${indexPath} contains duplicate workspace_id ${JSON.stringify(value)}.`,
			);
		}
		seenIds.add(value);
		workspaces[key] = value;
	}
	return { version: INDEX_VERSION, workspaces };
}

function writeIndexAtomically(indexPath: string, data: WorkspaceIndexRecord): void {
	const dir = dirname(indexPath);
	const tmpPath = join(
		dir,
		`index.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const sortedWorkspaces = Object.fromEntries(
		Object.entries(data.workspaces).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);
	const payload = `${JSON.stringify({ version: data.version, workspaces: sortedWorkspaces }, null, "\t")}\n`;
	const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
	try {
		writeFileSync(fd, payload, "utf8");
		fsyncSync(fd);
	} catch (error) {
		try {
			closeSync(fd);
		} finally {
			tryUnlink(tmpPath);
		}
		throw error;
	}
	closeSync(fd);
	try {
		renameSync(tmpPath, indexPath);
	} catch (error) {
		tryUnlink(tmpPath);
		throw error;
	}
	fsyncDirectoryBestEffort(dir);
}

function withIndexLock<T>(
	workspacesDir: string,
	lockTimeoutMs: number,
	fn: () => T,
): T {
	const release = acquireDirectoryLock(workspacesDir, "index.json.lock", lockTimeoutMs);
	if (!release) throw new WorkspaceIndexError("workspace_index_lock_timeout",
		"Timed out waiting for workspace index lock at " + join(workspacesDir, "index.json.lock") + ".");
	try { return fn(); } finally { release(); }
}

/** Atomic directory publication with a unique owner token. Zero timeout never waits for live owners. */
export function acquireDirectoryLock(workspacesDir: string, name: "index.json.lock" | "attachment-sweep.lock", lockTimeoutMs = 0) {
	const lockDir = join(workspacesDir, name);
	const token = randomBytes(12).toString("hex");
	const ownerFileName = `owner-${token}.json`;
	const stageDir = createStagedLockDir(workspacesDir, token, ownerFileName, name);
	const deadline = Date.now() + lockTimeoutMs;
	let delayMs = LOCK_RETRY_MIN_MS;
	let acquired = false;

	try {
		while (!acquired) {
			try {
				// Atomic directory publish: fails with ENOTEMPTY/EEXIST whenever lockDir is a non-empty live lock.
				renameSync(stageDir, lockDir);
				acquired = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (
					code !== "EEXIST" &&
					code !== "ENOTEMPTY" &&
					code !== "ENOTDIR" &&
					code !== "EPERM"
				) {
					throw error;
				}
				if (tryReclaimDeadLockDir(lockDir)) continue;
				if (Date.now() >= deadline) {
					tryRemoveDirRecursive(stageDir);
					return undefined;
				}
				sleepSync(delayMs);
				delayMs = Math.min(LOCK_RETRY_MAX_MS, delayMs * 2);
			}
		}
	} catch (error) {
		tryRemoveDirRecursive(stageDir);
		throw error;
	}

	return () => releaseOwnedLockDir(lockDir, ownerFileName);
}

function createStagedLockDir(
	workspacesDir: string,
	token: string,
	ownerFileName: string,
	name: string,
): string {
	const stageDir = join(
		workspacesDir,
		`${name}.stage.${process.pid}.${token}`,
	);
	mkdirSync(stageDir, { mode: 0o700 });
	const ownerPath = join(stageDir, ownerFileName);
	try {
		const fd = openSync(
			ownerPath,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			0o600,
		);
		try {
			writeFileSync(
				fd,
				JSON.stringify({ pid: process.pid, token, created_at: Date.now() }),
				"utf8",
			);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		tryRemoveDirRecursive(stageDir);
		throw error;
	}
	return stageDir;
}

/**
 * Releases only this holder's unique owner file and removes lockDir iff empty.
 * Even if ownership was lost or metadata cannot be read, another live holder's
 * owner-<otherToken>.json is never touched and rmdir atomically fails with ENOTEMPTY.
 */
function releaseOwnedLockDir(lockDir: string, ownerFileName: string): void {
	tryUnlink(join(lockDir, ownerFileName));
	tryRmdirIfEmpty(lockDir);
}

/**
 * Reclaims dead owner files by exact token filename and removes lockDir only if
 * empty, eliminating multi-process stale-reclamation races without secondary locks.
 * Live owners are never evicted regardless of lock age.
 */
function tryReclaimDeadLockDir(lockDir: string): boolean {
	let lockStats: ReturnType<typeof lstatSync>;
	try {
		lockStats = lstatSync(lockDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
	if (lockStats.isSymbolicLink() || !lockStats.isDirectory()) {
		throw new WorkspaceIndexError(
			"workspace_index_corrupt",
			`Workspace index lock path must be a real directory, not a symlink or file: ${lockDir}`,
		);
	}

	let entries: string[];
	try {
		entries = readdirSync(lockDir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return true;
		throw error;
	}

	if (entries.length === 0) {
		tryRmdirIfEmpty(lockDir);
		return true;
	}

	let reclaimedAny = false;
	for (const entry of entries) {
		if (!OWNER_FILE_PATTERN.test(entry)) continue;
		const entryPath = join(lockDir, entry);
		if (isOwnerFileReclaimable(entryPath)) {
			tryUnlink(entryPath);
			reclaimedAny = true;
		}
	}
	if (reclaimedAny) {
		tryRmdirIfEmpty(lockDir);
	}
	return reclaimedAny;
}

function isOwnerFileReclaimable(ownerPath: string): boolean {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(ownerPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (stats.isSymbolicLink() || !stats.isFile()) return false;
	const meta = readLockMetadata(ownerPath);
	if (meta) {
		return !isProcessAlive(meta.pid);
	}
	return Date.now() - stats.mtimeMs > STALE_LOCK_MS;
}

function readLockMetadata(lockPath: string): LockMetadata | undefined {
	try {
		const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockMetadata>;
		if (
			typeof parsed.pid === "number" &&
			Number.isInteger(parsed.pid) &&
			parsed.pid > 0 &&
			typeof parsed.token === "string" &&
			parsed.token.length > 0 &&
			typeof parsed.created_at === "number"
		) {
			return parsed as LockMetadata;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function tryUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function tryRmdirIfEmpty(dir: string): void {
	try {
		rmdirSync(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			throw error;
		}
	}
}

function tryRemoveDirRecursive(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of a private staging directory.
	}
}

function fsyncDirectoryBestEffort(dir: string): void {
	try {
		const fd = openSync(dir, constants.O_RDONLY);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync is unsupported on some platforms/filesystems.
	}
}

/** Run storage removal after reading a valid index and before publishing its replacement. */
export function removeWorkspaceIndexEntry(nimblingsHome: string, workspaceId: string, removeData: () => void) {
	assertValidWorkspaceId(workspaceId);
	assertWorkspacesBoundary(nimblingsHome);
	const path = workspaceIndexFilePath(nimblingsHome);
	return withIndexLock(dirname(path), DEFAULT_LOCK_TIMEOUT_MS, () => {
		const index = readWorkspaceIndex(nimblingsHome);
		const root = Object.keys(index.workspaces).find(key => index.workspaces[key] === workspaceId);
		removeData();
		if (root === undefined) return false;
		delete index.workspaces[root];
		writeIndexAtomically(path, index);
		return true;
	});
}
