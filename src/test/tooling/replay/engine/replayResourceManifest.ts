import type { BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { ReplayResourceManifestChange, ReplayWorkspaceToolDependency } from "./replayResourceContract";

const MAX_MANIFEST_ENTRIES = 8_192;
const MAX_REPORTED_CHANGES = 512;

type ReplayResourceManifestEntry = Readonly<{
	kind: "directory" | "file" | "symlink" | "other";
	size: number;
	digest: string | null;
}>;

export type ReplayResourceManifest = ReadonlyMap<
	string,
	ReplayResourceManifestEntry
>;

export type ReplayWorkspaceToolDependencyInput = Pick<ReplayWorkspaceToolDependency,
	"path" | "producer" | "source_package" | "source_version" | "reason">;

/** Exact provision inventory. Unregistered children are always ordinary workspace content. */
export class ReplayWorkspaceToolDependencies {
	private readonly entries = new Map<string, ReplayWorkspaceToolDependency>();
	constructor(private readonly root: string) {}

	async register(inputs: readonly ReplayWorkspaceToolDependencyInput[]) {
		// Registration finishes before runtime authority is exposed; never learn exclusions at cleanup.
		const pending: ReplayWorkspaceToolDependency[] = [];
		const seen = new Set(this.entries.keys());
		if (seen.size + inputs.length > MAX_MANIFEST_ENTRIES) throw new Error("Tool dependency entry limit exceeded.");
		for (const input of inputs) {
			if (!input.path || input.path.split("/").some(part => !part || part === "." || part === "..") || input.path.includes("\\") || input.path.startsWith("/")) {
				throw new Error("Invalid tool dependency path.");
			}
			const metadata = await lstat(join(this.root, input.path), { bigint: true });
			if (!metadata.isFile() && !metadata.isDirectory()) throw new Error("Tool dependencies must be plain files or directories.");
			if (seen.has(input.path)) throw new Error("Duplicate tool dependency registration.");
			seen.add(input.path);
			pending.push({ ...input, fingerprint: fingerprint(metadata), status: "unchanged", content_hash_excluded: metadata.isFile() });
		}
		for (const entry of pending) this.entries.set(entry.path, entry);
	}

	beginCapture() {
		for (const [path, entry] of this.entries) this.entries.set(path, { ...entry, status: "deleted", content_hash_excluded: false });
	}

	observe(path: string, metadata: BigIntStats): boolean {
		const entry = this.entries.get(path);
		if (!entry) return false;
		const current = fingerprint(metadata);
		const unchanged = Object.entries(entry.fingerprint).every(([key, value]) => current[key as keyof typeof current] === value);
		this.entries.set(path, { ...entry, status: unchanged ? "unchanged" : "modified", content_hash_excluded: unchanged && metadata.isFile() });
		return unchanged;
	}

	snapshot(): ReplayWorkspaceToolDependency[] {
		return [...this.entries.values()].map(entry => ({ ...entry, fingerprint: { ...entry.fingerprint } }));
	}

	changes(): ReplayResourceManifestChange[] {
		return this.snapshot().flatMap(entry => entry.status === "unchanged" ? [] : [{ path: entry.path, change: entry.status }]);
	}

	has(path: string): boolean { return this.entries.has(path); }
}

function fingerprint(metadata: BigIntStats): ReplayWorkspaceToolDependency["fingerprint"] {
	return {
		kind: metadata.isDirectory() ? "directory" : "file",
		dev: String(metadata.dev), ino: String(metadata.ino), mode: String(metadata.mode), size: String(metadata.size),
		mtime_ns: String(metadata.mtimeNs), ctime_ns: String(metadata.ctimeNs),
	};
}

type CaptureOperation = { phase: string; target_path: string; started_ms: number; process_id?: number; command?: readonly string[] };

/** Private diagnostic output only; never changes the resource report or capture result. */
export class ReplayManifestCaptureDiagnostics {
 private readonly started = Date.now();
 private readonly pending = new Set<CaptureOperation>();
 private readonly recent: (CaptureOperation & { elapsed_ms: number })[] = [];
 private failed?: CaptureOperation & { error: string };
 constructor(private readonly identity: { run_id: string; attempt_id: string }, private readonly processes: readonly unknown[] = []) {}

 begin(phase: string, targetPath: string, details: Pick<CaptureOperation, "process_id" | "command"> = {}) {
  const operation = { phase, target_path: targetPath, started_ms: Date.now(), ...details };
  this.pending.add(operation);
  return () => {
   this.pending.delete(operation);
   this.recent.push({ ...operation, elapsed_ms: Date.now() - operation.started_ms });
   if (this.recent.length > 8) this.recent.shift();
  };
 }

 noteFailure(phase: string, targetPath: string, error: unknown, details: Pick<CaptureOperation, "process_id" | "command"> = {}) {
  this.failed ??= { phase, target_path: targetPath, started_ms: Date.now(), error: String(error), ...details };
 }

 async measure<T>(phase: string, path: string, run: () => Promise<T>, ignoreMissing = false): Promise<T> {
  const end = this.begin(phase, path);
  try { return await run(); }
  catch (error) {
   const missing = ignoreMissing && error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
   if (!missing) this.noteFailure(phase, path, error);
   throw error;
  }
  finally { end(); }
 }

 watchBudget(milliseconds: number) {
		// Diagnostic threshold only; elapsed time cannot invalidate a completed capture.
  const timer = setTimeout(() => this.report("budget_elapsed"), milliseconds);
  timer.unref?.();
  return () => clearTimeout(timer);
 }

 report(reason: string, error?: unknown) {
  try {
   const now = Date.now();
   console.warn("[replay-manifest-capture] " + JSON.stringify({
    ...this.identity, reason, pid: process.pid, elapsed_ms: now - this.started,
    pending_count: this.pending.size,
    pending: [...this.pending].slice(0, 64).map(operation => ({ ...operation, elapsed_ms: now - operation.started_ms })),
    recent: this.recent, failed: this.failed, related_processes: this.processes,
    ...(error === undefined ? {} : { error: String(error) }),
   }));
  } catch { /* Diagnostics cannot change the existing verdict. */ }
 }
}

export async function captureReplayResourceManifest(
	root: string,
 diagnostics?: ReplayManifestCaptureDiagnostics,
	dependencies?: ReplayWorkspaceToolDependencies,
): Promise<ReplayResourceManifest> {
	const entries = new Map<string, ReplayResourceManifestEntry>();
	dependencies?.beginCapture();
	await walk(root, "", entries, diagnostics, dependencies, { entries: 0 });
	return entries;
}

export function compareReplayResourceManifests(
	before: ReplayResourceManifest,
	after: ReplayResourceManifest,
): ReplayResourceManifestChange[] {
	const paths = new Set<string>();
	for (const path of before.keys()) paths.add(path);
	for (const path of after.keys()) paths.add(path);
	const ordered = [...paths].sort((left, right) => left.localeCompare(right));
	const changes: ReplayResourceManifestChange[] = [];
	for (const path of ordered) {
		const previous = before.get(path);
		const current = after.get(path);
		if (!previous && current) {
			changes.push({ path, change: "created" });
		} else if (previous && !current) {
			changes.push({ path, change: "deleted" });
		} else if (
			previous &&
			current &&
			(previous.kind !== current.kind ||
				previous.size !== current.size ||
				previous.digest !== current.digest)
		) {
			changes.push({ path, change: "modified" });
		}
		if (changes.length >= MAX_REPORTED_CHANGES) break;
	}
	return changes;
}

async function walk(
	root: string,
	relativeDirectory: string,
	entries: Map<string, ReplayResourceManifestEntry>,
	diagnostics: ReplayManifestCaptureDiagnostics | undefined,
	dependencies: ReplayWorkspaceToolDependencies | undefined,
	budget: { entries: number },
): Promise<void> {
	const absoluteDirectory = relativeDirectory
		? join(root, relativeDirectory)
		: root;
	const directoryEntries = await (diagnostics?.measure("readdir", absoluteDirectory, () => readdir(absoluteDirectory, { withFileTypes: true }))
  ?? readdir(absoluteDirectory, { withFileTypes: true }));
	directoryEntries.sort((left, right) => left.name.localeCompare(right.name));
	for (const directoryEntry of directoryEntries) {
		if (++budget.entries > MAX_MANIFEST_ENTRIES) {
			throw new Error("Replay resource manifest entry limit exceeded.");
		}
		const absolutePath = join(absoluteDirectory, directoryEntry.name);
		const relativePath = toPosixRelative(relative(root, absolutePath));
		const metadata = await (diagnostics?.measure("lstat", absolutePath, () => lstat(absolutePath, { bigint: true })) ?? lstat(absolutePath, { bigint: true }));
		const unchangedToolEntry = dependencies?.observe(relativePath, metadata) ?? false;
		if (metadata.isDirectory()) {
			if (!unchangedToolEntry) entries.set(relativePath, {
				kind: "directory",
				size: Number(metadata.size),
				digest: null,
			});
			await walk(root, relativePath, entries, diagnostics, dependencies, budget);
			continue;
		}
		if (unchangedToolEntry) continue;
		if (metadata.isFile()) {
			const content = await (diagnostics?.measure("readFile", absolutePath, () => readFile(absolutePath)) ?? readFile(absolutePath));
			entries.set(relativePath, {
				kind: "file",
				size: Number(metadata.size),
				digest: createHash("sha256").update(content).digest("hex"),
			});
			continue;
		}
		if (metadata.isSymbolicLink()) {
			entries.set(relativePath, {
				kind: "symlink",
				size: Number(metadata.size),
				digest: createHash("sha256")
					.update(await (diagnostics?.measure("readlink", absolutePath, () => readlink(absolutePath)) ?? readlink(absolutePath)))
					.digest("hex"),
			});
			continue;
		}
		entries.set(relativePath, {
			kind: "other",
			size: Number(metadata.size),
			digest: null,
		});
	}
}

function toPosixRelative(value: string): string {
	return value.split(sep).join("/");
}
