import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { resolveNimblingsHome } from "../../config";

export function fileVersion(stat: Stats) {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export async function serialize<T>(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
	const previous = locks.get(key);
	const { promise: tail, resolve: release } = Promise.withResolvers<void>();
	locks.set(key, tail);
	await previous;
	try { return await fn(); }
	finally {
		if (locks.get(key) === tail) locks.delete(key);
		release();
	}
}

const directories = new Map<string, Promise<void>>();

export function serializeDirectory<T>(path: string, fn: () => Promise<T>) {
	return serialize(directories, path.toLowerCase(), fn);
}

export function serializeDirectories<T>(directories: string[], run: () => Promise<T>): Promise<T> {
	const keys = [...new Set(directories.map(path => path.toLowerCase()))].sort();
	return keys.reduceRight<() => Promise<T>>((next, key) => () => serializeDirectory(key, next), run)();
}

export function siblingName(name: string, suffix: string, directory = false) {
	const extension = directory ? "" : extname(name);
	const tag = ` (${suffix})`;
	let remaining = 255 - Buffer.byteLength(tag);
	function fitBytes(value: string) {
		let result = "";
		for (const char of value) {
			const bytes = Buffer.byteLength(char);
			if (bytes > remaining) break;
			result += char;
			remaining -= bytes;
		}
		return result;
	}
	const ext = fitBytes(extension);
	return workspaceName(fitBytes(name.slice(0, name.length - extension.length)) + tag + ext);
}

export class WorkspacePathError extends Error {
	constructor(readonly status: number, readonly code: string, message: string) {
		super(message);
	}
}

export function workspaceError(error: unknown): WorkspacePathError {
	if (error instanceof WorkspacePathError) return error;
	switch ((error as NodeJS.ErrnoException).code) {
		case "ENOENT": case "ENOTDIR": return new WorkspacePathError(404, "not_found", "Workspace path not found.");
		case "ELOOP": case "EACCES": case "EPERM": case "EROFS": return forbidden();
		case "ENXIO": case "ENODEV": case "ENAMETOOLONG": case "EISDIR": return invalid();
		case "EEXIST": return new WorkspacePathError(409, "already_exists", "The destination already exists.");
		case "ENOSPC": case "EDQUOT": return new WorkspacePathError(507, "storage_full", "Insufficient storage.");
		default: throw error;
	}
}

function forbidden() {
	return new WorkspacePathError(403, "forbidden", "Workspace path is protected or inaccessible.");
}

function invalid() {
	return new WorkspacePathError(400, "invalid_path", "Invalid workspace path or file type.");
}

export function workspaceName(name: string): string {
	if (!name || name === "." || name === ".." || /[\\/]/.test(name) || Buffer.byteLength(name) > 255) throw invalid();
	for (const character of name) {
		const code = character.charCodeAt(0);
		if (code < 32 || code === 127) throw invalid();
	}
	return name;
}

// Query parameters and JSON already contain literal names. Only raw URL paths need decoding.
export function workspaceSegments(path: string, encoded = false): string[] {
	return path.split("/").map(segment => {
		try {
			return workspaceName(encoded ? decodeURIComponent(segment) : segment);
		} catch (error) {
			if (error instanceof URIError) throw invalid();
			throw error;
		}
	});
}

function contained(root: string, path: string) {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Missing companions still need the canonical prefix (e.g. /var -> /private/var).
async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
		return join(await canonical(dirname(path)), basename(path));
	}
}

async function stagingLinks(root: string, files: Stats[]) {
	let path = root;
	try {
		for (const segment of [".nimblings", "tmp", "file-uploads"]) {
			path = join(path, segment);
			if (!(await lstat(path)).isDirectory()) return;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	async function collect(dir: string) {
		for (const name of await readdir(dir)) {
			const child = join(dir, name);
			try {
				const entry = await lstat(child);
				if (entry.isFile() && entry.nlink > 1) files.push(entry);
				if (entry.isDirectory() && (dir !== path || name.endsWith(".lock") || name.endsWith(".extracting"))) await collect(child);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	await collect(path);
}

export type WorkspacePathInput = {
	projectRoot: string;
	activeDbPaths?: () => readonly string[];
};

export function createWorkspacePathPolicy(input: WorkspacePathInput) {
	const home = resolveNimblingsHome();
	let pinnedRoot: string | undefined;
	return async () => {
		pinnedRoot ??= await realpath(input.projectRoot);
		const root = pinnedRoot;
		const runtime = await canonical(home);
		const privateDirs = [runtime, join(root, ".nimblings/tmp/file-uploads")].map(path => path.toLowerCase());
		const databases = new Set<string>();
		const active = input.activeDbPaths?.() ?? [];
		const suffixes = ["", "-wal", "-shm", "-journal"];
		for (const db of active) {
			// SQLite companions can use the opened name even when the file resolves to an alias.
			const opened = join(await canonical(dirname(db)), basename(db));
			for (const file of [opened, await canonical(db)]) {
				for (const suffix of suffixes) databases.add(file.toLowerCase() + suffix);
			}
		}
		// Check hard links before opening a live SQLite inode under another name.
		let linkedFiles: Promise<Stats[]> | undefined;
		async function activeAlias(info: Stats) {
			if (!info.isFile() || info.nlink < 2) return false;
			linkedFiles ??= (async () => {
				const files: Stats[] = [];
				await stagingLinks(root, files);
				for (const db of active) {
					for (const suffix of suffixes) {
						try {
							files.push(await stat(db + suffix));
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
						}
					}
				}
				return files;
			})();
			return (await linkedFiles).some(file => sameFile(info, file));
		}
		function protectsSubtree(path: string) {
			const key = path.normalize("NFC").toLowerCase();
			return [...databases, ...privateDirs].some(item => contained(key, item.normalize("NFC")));
		}
		function protectedPath(path: string) {
			const key = path.toLowerCase();
			return databases.has(key) || privateDirs.some(dir => contained(dir, key));
		}
		function check(path: string) {
			if (!contained(root, path) || protectedPath(path)) throw forbidden();
			return path;
		}
		async function directory(segments: readonly string[]) {
			let path = check(root);
			for (const segment of segments) {
				path = check(join(path, workspaceName(segment)));
				const info = await lstat(path);
				if (info.isSymbolicLink()) throw forbidden();
				if (!info.isDirectory()) throw new WorkspacePathError(404, "not_found", "Directory not found.");
			}
			return check(await realpath(path));
		}
		async function target(segments: readonly string[]) {
			const name = segments.at(-1);
			if (!name) throw invalid();
			return check(join(await directory(segments.slice(0, -1)), workspaceName(name)));
		}
		async function regularFile(segments: string[], legacyBlocked?: (parts: string[]) => boolean) {
			// Existing Markdown references may point through an in-workspace alias.
			if (legacyBlocked) {
				const resolved = check(await realpath(check(join(root, ...segments))));
				segments = relative(root, resolved).split(sep);
				if (legacyBlocked(segments)) throw forbidden();
			}
			const path = await target(segments);
			const before = await lstat(path);
			if (before.isSymbolicLink() || await activeAlias(before)) throw forbidden();
			if (!before.isFile()) throw new WorkspacePathError(legacyBlocked ? 404 : 400, "not_file", "Expected a regular file.");
			const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = await file.stat();
				if (!stat.isFile() || !sameFile(before, stat)) throw forbidden();
				return { file, stat };
			} catch (error) {
				await file.close();
				throw error;
			}
		}
		return { runtimeDirectory: contained(root, runtime) ? relative(root, runtime) : undefined, protectedPath, protectsSubtree, activeAlias, directory, target, regularFile };
	};
}

function sameFile(before: Stats, after: Stats) {
	return before.dev === after.dev && before.ino === after.ino;
}
