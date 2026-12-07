import { lstat, realpath } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	relative,
	resolve,
	sep,
	win32,
} from "node:path";

import type { ReplayFileMutationBoundary } from "../../../../tools/builtins/filesystemToolSupport";

export class ReplayFileMutationBoundaryError extends Error {
	readonly code = "replay_file_path_not_allowed";
	readonly retryable = false;

	constructor() {
		super("Replay File mutation path is outside the owned workspace.");
		this.name = "ReplayFileMutationBoundaryError";
	}
}

export async function createReplayFileMutationBoundary(
	workspace: string,
): Promise<ReplayFileMutationBoundary> {
	if (
		!isAbsolute(workspace) ||
		resolve(workspace) !== workspace ||
		workspace === resolve("/")
	) {
		throw new ReplayFileMutationBoundaryError();
	}
	const workspaceRealPath = await realpath(workspace);
	if (workspaceRealPath === resolve("/")) {
		throw new ReplayFileMutationBoundaryError();
	}
	return Object.freeze({
		async resolveSearchCwd(input) {
			const requested = input.cwd ?? ".";
			assertRelativeSearchCwd(requested);
			const candidate = resolve(workspace, requested);
			if (!isWithin(workspace, candidate)) {
				throw new ReplayFileMutationBoundaryError();
			}
			const resolvedCandidate = await resolveThroughExistingAncestor(candidate);
			if (!isWithin(workspaceRealPath, resolvedCandidate)) {
				throw new ReplayFileMutationBoundaryError();
			}
			return candidate;
		},
		async resolveMutationPath(input) {
			assertRelativeMutationPath(input.path);
			const base = mutationBase(
				workspace,
				input.cwd,
				input.default_cwd,
			);
			const candidate = resolve(base, input.path);
			if (!isWithin(workspace, candidate)) {
				throw new ReplayFileMutationBoundaryError();
			}
			const resolvedCandidate = await resolveThroughExistingAncestor(candidate);
			if (!isWithin(workspaceRealPath, resolvedCandidate)) {
				throw new ReplayFileMutationBoundaryError();
			}
			return candidate;
		},
	});
}

function assertRelativeSearchCwd(cwd: string): void {
	if (isAbsolute(cwd) || win32.isAbsolute(cwd) || cwd.includes("\0")) {
		throw new ReplayFileMutationBoundaryError();
	}
	const segments = cwd.replaceAll("\\", "/").split("/");
	if (segments.some((segment) => segment === "..")) {
		throw new ReplayFileMutationBoundaryError();
	}
}

function mutationBase(
	workspace: string,
	cwd: string | undefined,
	defaultCwd: string | undefined,
): string {
	const requested = cwd ?? defaultCwd ?? workspace;
	assertNoDotSegments(requested);
	const base = isAbsolute(requested) || win32.isAbsolute(requested)
		? resolve(requested)
		: resolve(workspace, requested);
	if (!isWithin(workspace, base)) {
		throw new ReplayFileMutationBoundaryError();
	}
	return base;
}

function assertRelativeMutationPath(path: string): void {
	if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\0")) {
		throw new ReplayFileMutationBoundaryError();
	}
	assertNoDotSegments(path);
}

function assertNoDotSegments(path: string): void {
	const segments = path.replaceAll("\\", "/").split("/");
	if (segments.some((segment) => segment === "." || segment === "..")) {
		throw new ReplayFileMutationBoundaryError();
	}
}

async function resolveThroughExistingAncestor(candidate: string): Promise<string> {
	let current = candidate;
	const missingSegments: string[] = [];
	while (true) {
		let exists = false;
		try {
			await lstat(current);
			exists = true;
		} catch (error) {
			const code =
				typeof error === "object" && error !== null && "code" in error
					? (error as { code?: string }).code
					: undefined;
			if (code !== "ENOENT") throw new ReplayFileMutationBoundaryError();
			const parent = dirname(current);
			if (parent === current) throw new ReplayFileMutationBoundaryError();
			missingSegments.push(basename(current));
			current = parent;
		}
		if (exists) {
			try {
				const existingRealPath = await realpath(current);
				return resolve(existingRealPath, ...missingSegments.reverse());
			} catch {
				throw new ReplayFileMutationBoundaryError();
			}
		}
	}
}

function isWithin(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return (
		value === "" ||
		(!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value))
	);
}
