import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	openSync,
	fstatSync,
	fchmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmdirSync,
	rmSync,
	type Stats,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ToolExecutionProvenance } from "../types";

export const NIMBLINGS_SCRATCH_DIR_ENV = "NIMBLINGS_SCRATCH_DIR";

export type ScratchScopeKey = string;

export type ManagedScratchScope = Readonly<{
	scopeKey: ScratchScopeKey;
	rootDir: string;
	scratchDir: string;
	spillDir: string;
	runDir?: string;
}>;

export type CreateScratchDirectoryManagerInput = {
	/** Override base directory (defaults to `<tmpdir>/nimblings-<uid>`). */
	baseDir?: string;
	/** Per-session/host namespace inside baseDir; created exclusively so managers never collide. */
	namespace?: string;
};

export type ScratchDirectoryManager = {
	readonly baseDir: string;
	readonly namespaceDir: string;
	/** Lazily creates and returns the 0700 scope directories (`scratch/` and `spill/`). */
	ensureScope(scopeKey: ScratchScopeKey): ManagedScratchScope;
	/** Returns an existing active scope without creating directories. */
	lookupScope(scopeKey: ScratchScopeKey): ManagedScratchScope | undefined;
	hasScope(scopeKey: ScratchScopeKey): boolean;
	/** Returns all scope keys currently tracked by this manager. */
	listActiveScopeKeys(): readonly ScratchScopeKey[];
	/** Verifies managed ancestor, scope root, and spill directory identities without mutating the filesystem. */
	verifySpillDirectory(scopeKey: ScratchScopeKey): boolean;
	verifyActiveScope(scopeKey: ScratchScopeKey): boolean;
	protectInbox(scopeKey: ScratchScopeKey, directories: readonly string[]): void;
	unprotectInbox(scopeKey: ScratchScopeKey): void;
	/** Pins a scope with reference counting so `endScope`/`disposeAll` defer cleanup until released. */
	pin(scopeKey: ScratchScopeKey, pinId: string): () => void;
	release(scopeKey: ScratchScopeKey, pinId: string): void;
	activePins(scopeKey: ScratchScopeKey): readonly string[];
	/** Marks the owner Turn/NodeRun as finished; removes the scope directory immediately unless pinned. */
	endScope(scopeKey: ScratchScopeKey): void;
	/** Marks all scopes ended and removes every unpinned scope; pinned scopes clean up when their final pin releases. */
	disposeAll(): void;
};

type DirIdentity = Readonly<{ dev: number; ino: number }>;

type ScopeEntry = {
	scope?: ManagedScratchScope;
	rootIdentity?: DirIdentity;
	scratchIdentity?: DirIdentity;
	spillIdentity?: DirIdentity;
	runIds?: DirIdentity[];
	inbox?: Map<string, DirIdentity>;
	pins: Map<string, number>;
	ended: boolean;
};

export function nodeRunScratchScopeKey(nodeRunId: string): ScratchScopeKey {
	return `node_run:${nodeRunId}`;
}

export function turnScratchScopeKey(turnId: string): ScratchScopeKey {
	return `turn:${turnId}`;
}

export function invocationScratchScopeKey(
	toolInvocationId: string,
): ScratchScopeKey {
	return `invocation:${toolInvocationId}`;
}

export function scratchScopeKeyFromProvenance(
	provenance: ToolExecutionProvenance | undefined,
	fallbackToolInvocationId?: string,
): ScratchScopeKey | undefined {
	if (provenance?.node_run_id)
		return nodeRunScratchScopeKey(provenance.node_run_id);
	if (provenance?.turn_id) return turnScratchScopeKey(provenance.turn_id);
	if (fallbackToolInvocationId)
		return invocationScratchScopeKey(fallbackToolInvocationId);
	return undefined;
}

export function defaultScratchBaseDir(): string {
	return join(tmpdir(), `nimblings-${processUserTag()}`);
}

export function createScratchDirectoryManager(
	input: CreateScratchDirectoryManagerInput = {},
): ScratchDirectoryManager {
	const baseDir = resolve(input.baseDir ?? defaultScratchBaseDir());
	const namespace = sanitizePathSegment(
		input.namespace ?? `pid-${process.pid}-${randomBytes(4).toString("hex")}`,
		"ns",
	);
	const namespaceDir = join(baseDir, namespace);
	const scopes = new Map<ScratchScopeKey, ScopeEntry>();
	let baseIdentity: DirIdentity | undefined;
	let namespaceIdentity: DirIdentity | undefined;
	let namespacePrepared = false;
	let disposing = false;

	const verifyManagedAncestors = (): boolean => {
		if (!namespacePrepared || !baseIdentity || !namespaceIdentity) return false;
		try {
			const baseStat = safeLstat(baseDir);
			if (
				!baseStat ||
				!isSecureDirectoryStat(baseStat) ||
				!sameIdentity(baseStat, baseIdentity)
			) {
				return false;
			}
			const nsStat = safeLstat(namespaceDir);
			if (
				!nsStat ||
				!isSecureDirectoryStat(nsStat) ||
				!sameIdentity(nsStat, namespaceIdentity)
			) {
				return false;
			}
			return isPathStrictlyInside(baseDir, namespaceDir);
		} catch {
			return false;
		}
	};

	const verifySubdirIfPresent = (
		dirPath: string,
		expected: DirIdentity | undefined,
	): boolean => {
		const stat = safeLstat(dirPath);
		if (!stat) return true;
		return (
			expected !== undefined &&
			isSecureDirectoryStat(stat) &&
			sameIdentity(stat, expected)
		);
	};

	const assertManagedAncestors = (): void => {
		if (!verifyManagedAncestors()) {
			throw new Error(
				`Managed scratch ancestor identity changed or became unsafe: ${namespaceDir}`,
			);
		}
	};

	const ensureNamespaceDir = (): void => {
		if (namespacePrepared) {
			assertManagedAncestors();
			return;
		}
		const baseStat = ensureSecureDirectory(baseDir);
		// Exclusive creation guarantees two managers with the same namespace never take over each other's directory.
		try {
			mkdirSync(namespaceDir, { mode: 0o700 });
		} catch (error) {
			if (errorCode(error) === "EEXIST") {
				throw new Error(
					`Scratch namespace already exists and is owned by another manager: ${namespaceDir}`,
				);
			}
			throw error;
		}
		const nsStat = lstatSync(namespaceDir);
		assertSecureDirectoryStat(namespaceDir, nsStat);
		tightenDirectoryMode(namespaceDir, nsStat);
		baseIdentity = identityOf(baseStat);
		namespaceIdentity = identityOf(nsStat);
		namespacePrepared = true;
		disposing = false;
	};

	const entryFor = (scopeKey: ScratchScopeKey): ScopeEntry => {
		const existing = scopes.get(scopeKey);
		if (existing) return existing;
		const created: ScopeEntry = { pins: new Map(), ended: false };
		scopes.set(scopeKey, created);
		return created;
	};

	const maybeCleanupDisposedNamespace = (): void => {
		if (!disposing || scopes.size > 0 || !namespacePrepared) return;
		if (!verifyManagedAncestors()) {
			// Ancestor was replaced externally; drop tracking without touching an untrusted path.
			namespacePrepared = false;
			namespaceIdentity = undefined;
			baseIdentity = undefined;
			return;
		}
		try {
			// Remove namespace ONLY when empty so any unknown or externally swapped entry is never deleted recursively.
			rmdirSync(namespaceDir);
			namespacePrepared = false;
			namespaceIdentity = undefined;
			baseIdentity = undefined;
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT") {
				namespacePrepared = false;
				namespaceIdentity = undefined;
				baseIdentity = undefined;
			}
			// ENOTEMPTY/EEXIST or transient errors preserve remaining contents safely.
		}
	};

	const cleanupEntryIfReady = (
		scopeKey: ScratchScopeKey,
		entry: ScopeEntry,
	): void => {
		if (!entry.ended || entry.pins.size > 0) return;
		if (entry.scope) {
			if (
				!isPathStrictlyInside(namespaceDir, entry.scope.rootDir) ||
				!verifyManagedAncestors()
			) {
				// Refuse recursive deletion when managed boundary or ancestor identity no longer matches.
				scopes.delete(scopeKey);
				maybeCleanupDisposedNamespace();
				return;
			}
			let rootStat: Stats | undefined;
			let subdirsVerified = false;
			try {
				rootStat = safeLstat(entry.scope.rootDir);
				if (rootStat) {
					subdirsVerified =
						isSecureDirectoryStat(rootStat) &&
						entry.rootIdentity !== undefined &&
						sameIdentity(rootStat, entry.rootIdentity) &&
						verifySubdirIfPresent(
							entry.scope.scratchDir,
							entry.scratchIdentity,
						) &&
						verifySubdirIfPresent(entry.scope.spillDir, entry.spillIdentity) &&
						(!entry.scope.runDir ||
							runPaths(entry.scope.runDir).every((path, i) =>
								verifySubdirIfPresent(path, entry.runIds?.[i]),
							));
				}
			} catch {
				// Preserve ended entry on transient stat errors so cleanup remains retryable without throwing.
				return;
			}
			if (rootStat) {
				if (!subdirsVerified) {
					// Scope root or one of its managed subdirectories was replaced; never recursively delete it.
					scopes.delete(scopeKey);
					maybeCleanupDisposedNamespace();
					return;
				}
				try {
					const inboxEntries = [...(entry.inbox ?? [])].sort(
						([a], [b]) => a.length - b.length,
					);
					for (const [dir, id] of inboxEntries) {
						try {
							setInboxMode(dir, id, 0o700);
						} catch {
							// Best-effort chmod per directory so one failure does not block sibling/parent cleanup.
						}
					}
					rmSync(entry.scope.rootDir, { recursive: true, force: true });
				} catch {
					// Preserve ended entry so a later retry/disposeAll can clean it up without throwing from callbacks.
					return;
				}
			}
		}
		scopes.delete(scopeKey);
		maybeCleanupDisposedNamespace();
	};

	return {
		baseDir,
		namespaceDir,

		ensureScope(scopeKey) {
			ensureNamespaceDir();
			const entry = entryFor(scopeKey);
			entry.ended = false;
			if (!entry.scope) {
				const rootDir = join(namespaceDir, scopeDirectorySegment(scopeKey));
				if (!isPathStrictlyInside(namespaceDir, rootDir)) {
					throw new Error(
						`Refusing to create scratch scope outside namespace: ${rootDir}`,
					);
				}
				const scratchDir = join(rootDir, "scratch");
				const spillDir = join(rootDir, "spill");
				entry.scope = Object.freeze({
					scopeKey,
					rootDir,
					scratchDir,
					spillDir,
					...(scopeKey.startsWith("node_run:")
						? { runDir: join(rootDir, "run") }
						: {}),
				});
			}
			entry.rootIdentity = ensureOrVerifyDirectoryIdentity(
				entry.scope.rootDir,
				entry.rootIdentity,
			);
			entry.scratchIdentity = ensureOrVerifyDirectoryIdentity(
				entry.scope.scratchDir,
				entry.scratchIdentity,
			);
			entry.spillIdentity = ensureOrVerifyDirectoryIdentity(
				entry.scope.spillDir,
				entry.spillIdentity,
			);
			if (entry.scope.runDir)
				entry.runIds = runPaths(entry.scope.runDir).map((path, i) =>
					ensureOrVerifyDirectoryIdentity(path, entry.runIds?.[i]),
				);
			return entry.scope;
		},

		lookupScope(scopeKey) {
			return scopes.get(scopeKey)?.scope;
		},

		hasScope(scopeKey) {
			return Boolean(scopes.get(scopeKey)?.scope);
		},

		listActiveScopeKeys() {
			return [...scopes.keys()];
		},

		protectInbox(scopeKey, directories) {
			if (process.platform === "win32") return;
			const run = this.ensureScope(scopeKey).runDir;
			const entry = scopes.get(scopeKey);
			if (!run || !entry?.runIds) throw new Error("Missing NodeRun scope");
			const inbox = join(run, "in");
			entry.inbox ??= new Map([[inbox, entry.runIds[1]]]);
			const tracked = entry.inbox;
			for (const dir of directories) {
				if (!isPathStrictlyInside(inbox, dir))
					throw new Error("Invalid inbox directory");
				if (!tracked.has(dir)) tracked.set(dir, identityOf(lstatSync(dir)));
			}
			const descending = [...tracked].sort(([a], [b]) => b.length - a.length);
			for (const [dir, id] of descending) setInboxMode(dir, id, 0o500);
		},
		unprotectInbox(scopeKey) {
			if (process.platform === "win32") return;
			const entry = scopes.get(scopeKey);
			if (!entry?.inbox) return;
			const ascending = [...entry.inbox].sort(([a], [b]) => a.length - b.length);
			for (const [dir, id] of ascending) {
				try {
					setInboxMode(dir, id, 0o700);
				} catch {
					// Best-effort restore for re-entry; verified before writes.
				}
			}
		},
		verifyActiveScope(scopeKey) {
			const entry = scopes.get(scopeKey);
			if (!entry?.scope || entry.ended || !this.verifySpillDirectory(scopeKey))
				return false;
			const matches = (path: string, id?: DirIdentity) => {
				const stat = safeLstat(path);
				return (
					!!stat &&
					!!id &&
					isSecureDirectoryStat(stat) &&
					sameIdentity(stat, id)
				);
			};
			return (
				matches(entry.scope.scratchDir, entry.scratchIdentity) &&
				(!entry.scope.runDir ||
					runPaths(entry.scope.runDir).every((p, i) =>
						matches(p, entry.runIds?.[i]),
					))
			);
		},
		verifySpillDirectory(scopeKey) {
			const entry = scopes.get(scopeKey);
			if (!entry?.scope || !entry.rootIdentity || !entry.spillIdentity)
				return false;
			if (!verifyManagedAncestors()) return false;
			if (!isPathStrictlyInside(namespaceDir, entry.scope.rootDir))
				return false;
			if (!isPathStrictlyInside(entry.scope.rootDir, entry.scope.spillDir))
				return false;
			try {
				const rootStat = safeLstat(entry.scope.rootDir);
				if (
					!rootStat ||
					!isSecureDirectoryStat(rootStat) ||
					!sameIdentity(rootStat, entry.rootIdentity)
				) {
					return false;
				}
				const spillStat = safeLstat(entry.scope.spillDir);
				if (
					!spillStat ||
					!isSecureDirectoryStat(spillStat) ||
					!sameIdentity(spillStat, entry.spillIdentity)
				) {
					return false;
				}
				return true;
			} catch {
				return false;
			}
		},

		pin(scopeKey, pinId) {
			const entry = entryFor(scopeKey);
			entry.pins.set(pinId, (entry.pins.get(pinId) ?? 0) + 1);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				this.release(scopeKey, pinId);
			};
		},

		release(scopeKey, pinId) {
			const entry = scopes.get(scopeKey);
			if (!entry) return;
			const count = entry.pins.get(pinId);
			if (count === undefined) return;
			if (count <= 1) entry.pins.delete(pinId);
			else entry.pins.set(pinId, count - 1);
			cleanupEntryIfReady(scopeKey, entry);
		},

		activePins(scopeKey) {
			const entry = scopes.get(scopeKey);
			return entry ? [...entry.pins.keys()] : [];
		},

		endScope(scopeKey) {
			const entry = scopes.get(scopeKey);
			if (!entry) return;
			entry.ended = true;
			cleanupEntryIfReady(scopeKey, entry);
		},

		disposeAll() {
			disposing = true;
			for (const [scopeKey, entry] of [...scopes.entries()]) {
				entry.ended = true;
				cleanupEntryIfReady(scopeKey, entry);
			}
			maybeCleanupDisposedNamespace();
		},
	};
}

export function ensureSecureDirectory(dirPath: string): Stats {
	let stat = safeLstat(dirPath);
	if (!stat) {
		try {
			mkdirSync(dirPath, { recursive: true, mode: 0o700 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
		stat = lstatSync(dirPath);
	}
	// Verify type, non-symlink, and ownership BEFORE adjusting permissions.
	assertSecureDirectoryStat(dirPath, stat);
	tightenDirectoryMode(dirPath, stat);
	return stat;
}

function ensureOrVerifyDirectoryIdentity(
	dirPath: string,
	expected: DirIdentity | undefined,
): DirIdentity {
	if (expected) {
		const existing = safeLstat(dirPath);
		if (!existing) {
			throw new Error(
				`Managed scratch directory disappeared unexpectedly: ${dirPath}`,
			);
		}
		assertSecureDirectoryStat(dirPath, existing);
		if (!sameIdentity(existing, expected)) {
			throw new Error(`Managed scratch directory identity changed: ${dirPath}`);
		}
		tightenDirectoryMode(dirPath, existing);
		return expected;
	}
	const created = ensureSecureDirectory(dirPath);
	return identityOf(created);
}

function tightenDirectoryMode(dirPath: string, stat: Stats): void {
	if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
		chmodSync(dirPath, 0o700);
	}
}

function setInboxMode(path: string, id: DirIdentity, mode: number) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		const stat = fstatSync(fd);
		assertSecureDirectoryStat(path, stat);
		if (!sameIdentity(stat, id)) throw new Error("Inbox directory replaced");
		fchmodSync(fd, mode);
	} finally {
		closeSync(fd);
	}
}
function runPaths(dir: string) {
	return [dir, join(dir, "in"), join(dir, "out")];
}
function identityOf(stat: Stats): DirIdentity {
	return { dev: stat.dev, ino: stat.ino };
}

function sameIdentity(stat: Stats, expected: DirIdentity): boolean {
	return stat.dev === expected.dev && stat.ino === expected.ino;
}

function isSecureDirectoryStat(stat: Stats): boolean {
	if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
	if (
		process.platform !== "win32" &&
		typeof process.getuid === "function" &&
		stat.uid !== process.getuid()
	) {
		return false;
	}
	return true;
}

function assertSecureDirectoryStat(dirPath: string, stat: Stats): void {
	if (stat.isSymbolicLink()) {
		throw new Error(`Refusing to use symlinked scratch directory: ${dirPath}`);
	}
	if (!stat.isDirectory()) {
		throw new Error(`Scratch path is not a directory: ${dirPath}`);
	}
	if (
		process.platform !== "win32" &&
		typeof process.getuid === "function" &&
		stat.uid !== process.getuid()
	) {
		throw new Error(
			`Scratch directory is not owned by the current user: ${dirPath}`,
		);
	}
}

function isPathStrictlyInside(
	parentDir: string,
	candidatePath: string,
): boolean {
	const rel = relative(resolve(parentDir), resolve(candidatePath));
	return (
		rel.length > 0 &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel)
	);
}

function safeLstat(targetPath: string): Stats | undefined {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error && "code" in error
		? (error as { code?: string }).code
		: undefined;
}

export function scopeDirectorySegment(scopeKey: ScratchScopeKey): string {
	const hash = createHash("sha256").update(scopeKey).digest("hex").slice(0, 12);
	const prefix = sanitizePathSegment(scopeKey, "scope").slice(0, 48);
	return `${prefix}-${hash}`;
}

function sanitizePathSegment(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/^[._-]+|[._-]+$/g, "");
	return cleaned.length > 0 ? cleaned : fallback;
}

function processUserTag(): string {
	if (process.platform !== "win32" && typeof process.getuid === "function") {
		return String(process.getuid());
	}
	try {
		return sanitizePathSegment(userInfo().username, "user");
	} catch {
		return "user";
	}
}

function scratchOwnerAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (errorCode(error) === "ESRCH") return false;
		if (errorCode(error) === "EPERM") return true;
		throw error;
	}
}

function prepareScratchRemoval(path: string, stat: Stats): number {
	if (!isSecureDirectoryStat(stat)) throw new Error("Unsafe scratch directory: " + path);
	// Protected inboxes are 0500. Change permissions on the verified descriptor only.
	setInboxMode(path, identityOf(stat), 0o700);
	let bytes = 0;
	for (const name of readdirSync(path)) {
		const child = join(path, name);
		const entry = lstatSync(child);
		if (entry.isDirectory()) bytes += prepareScratchRemoval(child, entry);
		else if (entry.isFile() && entry.nlink === 1) bytes += entry.size;
	}
	return bytes;
}

export function cleanupDeadScratchNamespaces(input?: {
	baseDir?: string;
	excludeNamespace?: string;
	isProcessAlive?: (pid: number) => boolean;
}) {
	const removedNamespaces: string[] = [];
	const skippedAlive: string[] = [];
	const errors: string[] = [];
	let freedBytes = 0;
	try {
		const base = resolve(input?.baseDir ?? defaultScratchBaseDir());
		const stat = safeLstat(base);
		if (stat && !isSecureDirectoryStat(stat)) throw new Error("Unsafe scratch base: " + base);
		for (const name of stat ? readdirSync(base) : []) {
			const match = /^pid-([1-9]\d*)-[a-f0-9]+$/u.exec(name);
			if (!match || name === input?.excludeNamespace) continue;
			try {
				const pid = Number(match[1]);
				if (pid === process.pid || (input?.isProcessAlive ?? scratchOwnerAlive)(pid)) {
					skippedAlive.push(name);
					continue;
				}
				const path = join(base, name);
				const bytes = prepareScratchRemoval(path, lstatSync(path));
				rmSync(path, { recursive: true, force: true });
				removedNamespaces.push(name);
				freedBytes += bytes;
			} catch (error) {
				errors.push(name + ": " + String(error));
			}
		}
	} catch (error) {
		errors.push(String(error));
	}
	return { removedNamespaces, skippedAlive, freedBytes, errors };
}
