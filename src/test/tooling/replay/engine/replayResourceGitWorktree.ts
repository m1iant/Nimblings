import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { ReplayResourceManifestChange } from "./replayResourceContract";
import type { ReplayManifestCaptureDiagnostics } from "./replayResourceManifest";

const MAX_GIT_PATHS = 32_768;
const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_REPORTED_CHANGES = 512;
const MAX_FILE_DIGEST_CACHE_ENTRIES = 65_536;
const DEFAULT_GIT_CONTROL_TIMEOUT_MS = 2_000;
const fileDigestCache = new Map<string, string>();

export const REPLAY_GIT_CONTROL_OWNER = "replay_harness_control" as const;

export type ReplayGitControlPolicy = Readonly<{
	owner: typeof REPLAY_GIT_CONTROL_OWNER;
	timeout_ms: number;
	abort_signal?: AbortSignal;
}>;

const DEFAULT_GIT_CONTROL_POLICY: ReplayGitControlPolicy = Object.freeze({
	owner: REPLAY_GIT_CONTROL_OWNER,
	timeout_ms: DEFAULT_GIT_CONTROL_TIMEOUT_MS,
});

type GitWorktreeEntry = Readonly<{
	kind: "file" | "symlink" | "other" | "missing" | "git_state";
	size: number;
	digest: string;
}>;

export type ReplayResourceGitWorktreeSnapshot = ReadonlyMap<
	string,
	GitWorktreeEntry
>;

export async function discoverReplayRepositoryRoot(
	control: ReplayGitControlPolicy = DEFAULT_GIT_CONTROL_POLICY,
): Promise<string> {
	const sourceDirectory = dirname(fileURLToPath(import.meta.url));
	const root = (await runGit(
		sourceDirectory,
		["rev-parse", "--show-toplevel"],
		control,
	)).trim();
	if (!isAbsolute(root) || resolve(root) !== root) {
		throw new Error("Replay repository root discovery failed.");
	}
	return root;
}

export async function captureReplayGitWorktreeSnapshot(input: {
	repository_root: string;
	excluded_paths?: readonly string[];
	generated_paths?: readonly string[];
	artifact_root?: string;
	control?: ReplayGitControlPolicy;
	diagnostics?: ReplayManifestCaptureDiagnostics;
}): Promise<ReplayResourceGitWorktreeSnapshot> {
	const diagnostics = input.diagnostics;
	const repositoryRoot = await (diagnostics?.measure("realpath", input.repository_root, () => realpath(input.repository_root)) ?? realpath(input.repository_root));
	const control = normalizeControlPolicy(input.control);
	if (input.artifact_root) {
		const artifactRoot = await resolveThroughExistingAncestor(input.artifact_root);
		if (sameOrWithin(artifactRoot, repositoryRoot)) {
			throw new Error(
				"Replay artifact root must not equal, contain, or alias the repository.",
			);
		}
	}
	for (const generatedPath of input.generated_paths ?? []) {
		if (await pathExists(generatedPath)) {
			throw new Error("Replay generated destination already exists.");
		}
	}
	const exclusions = await Promise.all(
		(input.excluded_paths ?? []).map((path) =>
			resolveThroughExistingAncestor(path),
		),
	);
	if (exclusions.some((excluded) => sameOrWithin(excluded, repositoryRoot))) {
		throw new Error("Replay Git exclusion must not equal or contain the repository.");
	}
	const [listedOutput, stageByPath, headOutput] = await Promise.all([
		runGit(repositoryRoot, [
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
		], control, false, diagnostics),
		gitStageMetadata(repositoryRoot, control, diagnostics),
		runGit(
			repositoryRoot,
			["rev-parse", "--verify", "HEAD"],
			control,
			true,
			diagnostics,
		),
	]);
	const listed = splitNul(listedOutput);
	if (listed.length > MAX_GIT_PATHS) {
		throw new Error("Replay Git worktree path limit exceeded.");
	}
	const paths = listed.sort((left, right) => left.localeCompare(right));
	const captured = await Promise.all(paths.map(async (path) => {
		if (!validGitRelativePath(path)) {
			throw new Error("Replay Git worktree path is invalid.");
		}
		const absolutePath = resolve(repositoryRoot, path);
		if (exclusions.some((excluded) => sameOrWithin(excluded, absolutePath))) {
			return undefined;
		}
		const stage = stageByPath.get(path) ?? "untracked";
		const entry = await captureEntry(absolutePath, stage, diagnostics);
		return entry.kind === "missing" ? undefined : [path, entry] as const;
	}));
	const entries = new Map<string, GitWorktreeEntry>(
		captured.filter(
			(entry): entry is readonly [string, GitWorktreeEntry] => entry !== undefined,
		),
	);
	entries.set("@git/HEAD", {
		kind: "git_state",
		size: 0,
		digest: sha256(
			headOutput.trim() ||
				"unborn",
		),
	});
	return entries;
}

export function compareReplayGitWorktreeSnapshots(
	before: ReplayResourceGitWorktreeSnapshot,
	after: ReplayResourceGitWorktreeSnapshot,
): ReplayResourceManifestChange[] {
	const paths = new Set([...before.keys(), ...after.keys()]);
	const changes: ReplayResourceManifestChange[] = [];
	for (const path of [...paths].sort((left, right) => left.localeCompare(right))) {
		const previous = before.get(path);
		const current = after.get(path);
		if (!previous && current) changes.push({ path, change: "created" });
		else if (previous && !current) changes.push({ path, change: "deleted" });
		else if (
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

async function captureEntry(
	absolutePath: string,
	stage: string,
	diagnostics?: ReplayManifestCaptureDiagnostics,
): Promise<GitWorktreeEntry> {
	try {
		const metadata = await (diagnostics?.measure("lstat", absolutePath, () => lstat(absolutePath), true) ?? lstat(absolutePath));
		if (metadata.isFile()) {
			const contentDigest = await digestRegularFile(absolutePath, metadata, diagnostics);
			return {
				kind: "file",
				size: metadata.size,
				digest: sha256Parts([stage, String(metadata.mode), contentDigest]),
			};
		}
		if (metadata.isSymbolicLink()) {
			return {
				kind: "symlink",
				size: metadata.size,
				digest: sha256Parts([
					stage,
					String(metadata.mode),
					await (diagnostics?.measure("readlink", absolutePath, () => readlink(absolutePath), true) ?? readlink(absolutePath)),
				]),
			};
		}
		return {
			kind: "other",
			size: metadata.size,
			digest: sha256Parts([stage, String(metadata.mode)]),
		};
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		return { kind: "missing", size: 0, digest: sha256(stage) };
	}
}

async function digestRegularFile(
	absolutePath: string,
	metadata: Readonly<{
		dev: number;
		ino: number;
		mode: number;
		size: number;
		mtimeMs: number;
		ctimeMs: number;
	}>,
	diagnostics?: ReplayManifestCaptureDiagnostics,
): Promise<string> {
	const signature = fileSignature(absolutePath, metadata);
	const cached = fileDigestCache.get(signature);
	if (cached) return cached;
	const content = await (diagnostics?.measure("readFile", absolutePath, () => readFile(absolutePath), true) ?? readFile(absolutePath));
	const afterRead = await (diagnostics?.measure("lstat_after_read", absolutePath, () => lstat(absolutePath), true) ?? lstat(absolutePath));
	if (fileSignature(absolutePath, afterRead) !== signature) {
		const error = new Error("Replay Git worktree file changed during capture.");
  diagnostics?.noteFailure("file_signature", absolutePath, error);
  throw error;
	}
	const digest = sha256(content);
	if (fileDigestCache.size >= MAX_FILE_DIGEST_CACHE_ENTRIES) {
		fileDigestCache.clear();
	}
	fileDigestCache.set(signature, digest);
	return digest;
}

function fileSignature(
	absolutePath: string,
	metadata: Readonly<{
		dev: number;
		ino: number;
		mode: number;
		size: number;
		mtimeMs: number;
		ctimeMs: number;
	}>,
): string {
	return [
		absolutePath,
		metadata.dev,
		metadata.ino,
		metadata.mode,
		metadata.size,
		metadata.mtimeMs,
		metadata.ctimeMs,
	].join("\0");
}

async function gitStageMetadata(
	repositoryRoot: string,
	control: ReplayGitControlPolicy,
	diagnostics?: ReplayManifestCaptureDiagnostics,
): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	for (const record of splitNul(await runGit(
		repositoryRoot,
		["ls-files", "-z", "--stage"],
		control,
		false,
		diagnostics,
	))) {
		const separator = record.indexOf("\t");
		if (separator < 1) throw new Error("Replay Git index metadata is invalid.");
		const metadata = record.slice(0, separator);
		const path = record.slice(separator + 1);
		if (!validGitRelativePath(path)) {
			throw new Error("Replay Git index path is invalid.");
		}
		result.set(path, metadata);
	}
	return result;
}

export function readReplayGitHead(
	repositoryRoot: string,
control: ReplayGitControlPolicy = DEFAULT_GIT_CONTROL_POLICY,
): Promise<string> {
	return runGit(repositoryRoot, ["rev-parse", "HEAD"], control).then((value) =>
		value.trim()
	);
}

function runGit(
	repositoryRoot: string,
	args: readonly string[],
	control: ReplayGitControlPolicy,
	allowFailure = false,
	diagnostics?: ReplayManifestCaptureDiagnostics,
): Promise<string> {
	const policy = normalizeControlPolicy(control);
	return new Promise<string>((resolvePromise, rejectPromise) => {
		let settled = false;
		let terminalError: Error | undefined;
		let terminationRequested = false;
		let stdoutBytes = 0;
		const stdout: Buffer[] = [];
		const child = spawn("git", ["-C", repositoryRoot, ...args], {
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "ignore"],
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				LANG: "C",
				LC_ALL: "C",
			},
		});
		const details = { process_id: child.pid, command: ["git", "-C", repositoryRoot, ...args] };
		const endObservation = diagnostics?.begin("git", repositoryRoot, details);
		const terminate = () => {
			if (terminationRequested) return;
			terminationRequested = true;
			if (child.pid && process.platform !== "win32") {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			} else {
				child.kill("SIGKILL");
			}
		};
		const finish = (value?: string, error?: Error) => {
			if (settled) return;
			settled = true;
			if (error) diagnostics?.noteFailure("git", repositoryRoot, error, details);
			endObservation?.();
			clearTimeout(timer);
			policy.abort_signal?.removeEventListener("abort", onAbort);
			if (error) rejectPromise(error);
			else resolvePromise(value ?? "");
		};
		const onAbort = () => {
			terminalError ??= new Error("Replay Git control process was cancelled.");
			terminate();
		};
		const timer = setTimeout(() => {
			terminalError ??= new Error("Replay Git control process exceeded its budget.");
			terminate();
		}, policy.timeout_ms);
		if (policy.abort_signal?.aborted) onAbort();
		else policy.abort_signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled || terminalError) return;
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > MAX_GIT_OUTPUT_BYTES) {
				terminalError = new Error("Replay Git worktree output limit exceeded.");
				terminate();
				return;
			}
			stdout.push(chunk);
		});
		child.once("error", () => {
			terminalError ??= new Error("Replay Git worktree capture failed.");
		});
		child.once("close", (code) => {
			if (terminalError) {
				finish(undefined, terminalError);
			} else if (code === 0) {
				finish(Buffer.concat(stdout).toString("utf8"));
			} else if (allowFailure) {
				finish("");
			} else {
				finish(undefined, new Error("Replay Git worktree capture failed."));
			}
		});
	});
}

function splitNul(value: string): string[] {
	return value.split("\0").filter((entry) => entry.length > 0);
}

function validGitRelativePath(value: string): boolean {
	return value.length > 0 &&
		!isAbsolute(value) &&
		value !== ".." &&
		!value.startsWith(`..${sep}`) &&
		!value.includes("\0");
}

function sameOrWithin(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return value === "" ||
		(!isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

async function resolveThroughExistingAncestor(path: string): Promise<string> {
	let current = resolve(path);
	const missing: string[] = [];
	while (true) {
		try {
			await lstat(current);
			return resolve(await realpath(current), ...missing.reverse());
		} catch (error) {
			if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") {
				throw error;
			}
			const parent = dirname(current);
			if (parent === current) throw error;
			missing.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
			current = parent;
		}
	}
}

function normalizeControlPolicy(
	value: ReplayGitControlPolicy | undefined,
): ReplayGitControlPolicy {
	const policy = value ?? DEFAULT_GIT_CONTROL_POLICY;
	if (
		policy.owner !== REPLAY_GIT_CONTROL_OWNER ||
		!Number.isSafeInteger(policy.timeout_ms) ||
		policy.timeout_ms < 1 ||
		policy.timeout_ms > 30_000
	) {
		throw new Error("Replay Git control process policy is invalid.");
	}
	return policy;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
			return false;
		}
		throw error;
	}
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function sha256Parts(parts: readonly (string | Buffer)[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		const content = Buffer.isBuffer(part) ? part : Buffer.from(part, "utf8");
		hash.update(String(content.length));
		hash.update(":");
		hash.update(content);
	}
	return hash.digest("hex");
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}
