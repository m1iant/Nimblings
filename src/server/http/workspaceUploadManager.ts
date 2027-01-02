import { extractWorkspaceArchive } from "./workspaceArchiveExtract";
import { archiveSegment, type archiveLimits } from "./workspaceArchivePolicy";
import { publishDirectory } from "./workspaceDirectoryPublish";
import { computeFilePrefixDigest } from "../../storage";
import { randomUUID } from "node:crypto";
import { constants as fs, type Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { NIMBLINGS_GITIGNORE } from "../../config";
import { createWorkspacePathPolicy, fileVersion, serialize, serializeDirectories, siblingName, workspaceName, WorkspacePathError, workspaceSegments, type WorkspacePathInput } from "./workspacePathPolicy";

const defaults = {
	chunkSize: 4 * 1024 ** 2, maxActiveUploads: 8, maxTotalBytes: 2 * 1024 ** 3,
	incompleteTtlMs: 86400000, completedTtlMs: 600000,
};
export type UploadOptions = Partial<typeof defaults> & { archive?: Partial<typeof archiveLimits> };
const config = z.object({
	parent: z.string(), name: z.string(), total_bytes: z.int().nonnegative(),
	kind: z.enum(["file", "folder-zip"]).default("file"), archive_version: z.literal(1).optional(),
	skipped_count: z.int().nonnegative().default(0),
	client_upload_id: z.string().min(1).max(256).optional(),
});
const metadata = config.extend({ dev: z.number(), ino: z.number() });
const decision = z.strictObject({
	mode: z.enum(["create", "auto-rename", "replace"]).default("create"),
	expected_target_version: z.string().optional(),
});
const completed = z.object({
	kind: z.literal("directory").optional(), archive_bytes: z.number().optional(), extracted_bytes: z.number().optional(),
	file_count: z.number().optional(), directory_count: z.number().optional(), skipped_count: z.number().optional(),
	status: z.literal("completed"), path: z.string(), name: z.string(), size: z.number(), mtime_ms: z.number(),
});
type Task = z.infer<typeof metadata> & {
	result?: z.infer<typeof completed>;
	mode?: z.infer<typeof decision>["mode"];
	finished?: number;
};
const directoryJournal = z.object({
	dev: z.number(), ino: z.number(), mode: z.enum(["create", "auto-rename"]), result: completed,
});
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export class UploadError extends WorkspacePathError {
	constructor(status: number, code: string, readonly details: Record<string, unknown> = {}) {
		super(status, code, code.replaceAll("_", " "));
	}
}
function fail(code: string, status = 409, details?: Record<string, unknown>): never {
	throw new UploadError(status, code, details);
}
function errno(error: unknown, ...codes: string[]) {
	return error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code ?? "");
}
async function info(path: string) {
	try { return await lstat(path); }
	catch (error) { if (!errno(error, "ENOENT")) throw error; }
}
async function remove(path: string) {
	try { await unlink(path); }
	catch (error) { if (!errno(error, "ENOENT")) throw error; }
}
async function readJson(path: string): Promise<unknown> {
	const file = await open(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) fail("invalid_upload_metadata");
		return JSON.parse(await file.readFile("utf8"));
	} finally { await file.close(); }
}
async function record(path: string, value: unknown) {
	const temp = join(dirname(path), `${randomUUID()}.tmp`);
	const file = await open(temp, "wx", 0o600);
	try {
		try {
			await file.writeFile(JSON.stringify(value));
			await file.sync();
		} finally { await file.close(); }
		await rename(temp, path);
	} catch (error) {
		await remove(temp);
		throw error;
	}
}

// Publish a populated directory atomically. A contender can only remove the exact dead owner's file.
async function claim(dir: string) {
	const token = randomUUID();
	const lock = join(dir, "owner.lock");
	const stage = join(dir, `${token}.lock`);
	const name = `owner-${token}.json`;
	async function release(path: string, file: string) {
		await remove(join(path, file));
		try { await rmdir(path); }
		catch (error) { if (!errno(error, "ENOENT", "ENOTEMPTY", "EEXIST")) throw error; }
	}
	await mkdir(stage, 0o700);
	try {
		await record(join(stage, name), { pid: process.pid, token, created_at: Date.now() });
		for (;;) {
			try {
				await rename(stage, lock);
				return { path: join(lock, name), release: () => release(lock, name) };
			} catch (error) {
				if (!errno(error, "EEXIST", "ENOTEMPTY")) throw error;
			}
			const conflict = "upload_manager_owned_by_another_instance";
			try {
				if (!(await lstat(lock)).isDirectory()) fail(conflict);
				const [file, extra] = await readdir(lock);
				if (!file) continue;
				if (extra || !/^owner-[a-zA-Z0-9-]+\.json$/.test(file)) fail(conflict);
				const owner = z.object({ token: z.string(), pid: z.int().positive() }).safeParse(await readJson(join(lock, file)));
				if (!owner.success || file !== `owner-${owner.data.token}.json`) fail(conflict);
				let dead = false;
				try { process.kill(owner.data.pid, 0); }
				catch (error) { dead = errno(error, "ESRCH"); }
				if (!dead) fail(conflict);
				await release(lock, file);
			} catch (error) { if (!errno(error, "ENOENT")) throw error; }
		}
	} catch (error) {
		await release(stage, name);
		throw error;
	}
}

async function replacement(path: string, expected: string | undefined) {
	const target = await info(path);
	if (target?.isSymbolicLink()) fail("forbidden", 403);
	if (target && !target.isFile()) fail("not_regular_file");
	if (!target || fileVersion(target) !== expected) {
		fail("target_changed", 409, { target_version: target ? fileVersion(target) : null });
	}
	return target;
}
export function createWorkspaceUploadManager(input: WorkspacePathInput & { now?: () => number; uploads?: UploadOptions }) {
	const { chunkSize, maxActiveUploads, maxTotalBytes, incompleteTtlMs, completedTtlMs } = { ...defaults, ...input.uploads };
	const now = input.now ?? Date.now;
	const policy = createWorkspacePathPolicy(input);
	const tasks = new Map<string, Task>();
	const orphans = new Set<string>();
	const locks = new Map<string, Promise<void>>();
	let dir: string;
	let owner: Awaited<ReturnType<typeof claim>> | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let closing: Promise<void> | undefined;

	async function staging(create: boolean) {
		const paths = await policy();
		let path = await paths.directory([]);
		for (const segment of [".nimblings", "tmp", "file-uploads"]) {
			path = join(path, segment);
			if (segment !== "file-uploads" && paths.protectedPath(path)) fail("forbidden", 403);
			if (create) {
				try { await mkdir(path, 0o700); }
				catch (error) { if (!errno(error, "EEXIST")) throw error; }
			}
			const stat = await lstat(path);
			if (!stat.isDirectory()) fail("unsafe_upload_directory", 403);
			if (segment === "file-uploads") {
				if (process.getuid && stat.uid !== process.getuid()) fail("unsafe_upload_directory", 403);
				if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700);
			}
			if (create && segment === ".nimblings") {
				try { await writeFile(join(path, ".gitignore"), NIMBLINGS_GITIGNORE, { flag: "wx", mode: 0o600 }); }
				catch (error) { if (!errno(error, "EEXIST")) throw error; }
			}
		}
		return path;
	}

	async function restore(create = true) {
		try { dir = await staging(create); }
		catch (error) {
			if (!create && errno(error, "ENOENT")) return;
			throw error;
		}
		const holder = await claim(dir);
		try {
			const names = new Set(await readdir(dir));
			for (const name of names) {
				const id = name.split(".")[0];
				if (!uuid.test(id)) continue;
				const done = names.has(`${id}.completed.json`);
				if (name === `${id}.tmp` || (name === `${id}.part` && !names.has(`${id}.json`) && !done && !names.has(`${id}.publishing.json`))) {
					orphans.add(name);
				}
				if (name !== id + (done ? ".completed.json" : ".json")) continue;
				const path = join(dir, name);
				let task: Task;
				try {
					const raw = await readJson(path);
					task = metadata.parse(raw);
					if (done) {
						const receipt = z.object({ result: completed, mode: decision.shape.mode.optional() }).parse(raw);
						task.result = receipt.result;
						task.mode = receipt.mode;
					}
				} catch (error) {
					if (!(error instanceof SyntaxError || error instanceof z.ZodError ||
						(error instanceof UploadError && error.code === "invalid_upload_metadata"))) throw error;
					for (const suffix of [".part", ".publishing.json", ".tmp", ".json", ".completed.json"])
						await remove(join(dir, id + suffix));
					continue;
				}
				if (done) {
					task.finished = (await lstat(path)).mtimeMs;
					// A crash may leave both the durable receipt and the linked staging name.
					const part = await info(join(dir, `${id}.part`));
					if (part?.isFile() && part.dev === task.dev && part.ino === task.ino) await remove(join(dir, `${id}.part`));
					await remove(join(dir, `${id}.json`));
					await remove(join(dir, `${id}.publishing.json`));
				} else if (!names.has(`${id}.part`) && !names.has(`${id}.publishing.json`)) {
					await remove(path);
					continue;
				}
				if (task.kind === "folder-zip" && names.has(id + ".extracting")) {
					const base = join(dir,id);
					const stat = await lstat(base + ".extracting");
					if (!done && names.has(id + ".publishing.json")) {
						const marker = directoryJournal.safeParse(await readJson(base + ".publishing.json").catch(() => null));
						if (marker.success && marker.data.dev === stat.dev && marker.data.ino === stat.ino) await remove(base + ".publishing.json");
					}
					await rm(base + ".extracting", { recursive: true, force: true });
				}
				if (!done && task.kind === "folder-zip" && names.has(id + ".publishing.json")) {
					await recoverFolder(task, join(dir, id));
				}
				tasks.set(id, task);
			}
			for (const name of names) {
				const id = name.split(".")[0];
				if (!uuid.test(id) || tasks.has(id)) continue;
				if (name === id + ".extracting") await rm(join(dir,name), { recursive:true, force:true });
				if (name === id + ".publishing.json") {
					await remove(join(dir,name));
					if (!names.has(id + ".json")) orphans.add(id + ".part");
				}
			}
			await cleanExpired();
			owner = holder;
		} catch (error) {
			tasks.clear();
			orphans.clear();
			await holder.release();
			throw error;
		}
		timer = setInterval(() => {
			void sweep().catch(error => console.error("Upload cleanup failed", error));
		}, 60000);
		timer.unref();
	}

	async function ready() {
		if (!owner) await serialize(locks, "owner", async () => { if (!owner) await restore(); });
		if (!owner || await staging(false) !== dir || !(await lstat(dirname(owner.path))).isDirectory() ||
			!(await lstat(owner.path)).isFile()) fail("upload_owner_lost");
	}

	function run<T>(key: string, fn: () => Promise<T>) {
		if (closing) fail("closing", 503);
		return serialize(locks, key, async () => { await ready(); return fn(); });
	}
	function withTask<T>(id: string, fn: (task: Task, base: string) => Promise<T>) {
		if (!uuid.test(id)) fail("upload_not_found", 404);
		return run(id, async () => {
			const task = tasks.get(id);
			if (!task) fail("upload_not_found", 404);
			const base = join(dir, id);
			if (!task.result && task.kind === "folder-zip") await recoverFolder(task, base);
			return fn(task, base);
		});
	}
	function verify(task: Task, stat: Stats) {
		if (stat.nlink > 1) fail("publish_state_unknown");
		if (!stat.isFile() || stat.dev !== task.dev || stat.ino !== task.ino || stat.nlink !== 1 || stat.size > task.total_bytes) fail("invalid_upload_part");
		return stat;
	}
	async function part(task: Task, base: string) {
		if (task.result) fail("already_completed");
		if (await info(`${base}.publishing.json`)) fail("publish_state_unknown");
		return verify(task, await lstat(`${base}.part`));
	}
	async function destination(task: z.infer<typeof config>, name = task.name) {
		const paths = await policy();
		const parts = [...(task.parent ? workspaceSegments(task.parent) : []), workspaceName(name)];
		if (task.kind === "folder-zip") parts.forEach(archiveSegment);
		const target = await paths.target(parts);
		if ((await lstat(dirname(target))).dev !== (await lstat(dir)).dev) fail("cross_device_upload_unsupported");
		if (task.kind === "folder-zip" && paths.protectsSubtree(target)) fail("forbidden", 403);
		const existing = await info(target);
		if (existing && await paths.activeAlias(existing)) fail("forbidden", 403);
		return target;
	}
	async function prefixDigest(task: Task, base: string, length: number) {
		if (length <= 0) return "";
		const file = await open(`${base}.part`, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
		try {
			verify(task, await file.stat());
			return await computeFilePrefixDigest(file, length, chunkSize);
		} finally { await file.close(); }
	}
	async function head(id: string, options?: { digest?: boolean }) {
		return withTask(id, async (task, base) => {
			const offset = task.result ? task.total_bytes : (await part(task, base)).size;
			const digest = options?.digest && !task.result && offset > 0 ? await prefixDigest(task, base, offset) : undefined;
			return {
				upload_id: id, total_bytes: task.total_bytes, offset, kind: task.kind,
				state: task.result ? "completed" : "uploading", result: task.result,
				...(digest ? { digest } : {}),
			};
		});
	}
	async function init(value: unknown) {
		const parsed = config.safeParse(value);
		if (!parsed.success || parsed.data.total_bytes > maxTotalBytes) fail("invalid_upload", 400);
		const data = parsed.data;
		if (data.kind === "folder-zip") {
			data.archive_version ??= 1;
		} else if (data.archive_version !== undefined || data.skipped_count) fail("invalid_upload", 400);
		workspaceName(data.name);
		if (data.parent) workspaceSegments(data.parent);
		return run("init", async () => {
			let count = 0;
			let bytes = data.total_bytes;
			const limits = { chunk_size: chunkSize, max_total_bytes: maxTotalBytes };
			for (const [id, task] of tasks) {
				if (data.client_upload_id && task.client_upload_id === data.client_upload_id) {
					if (task.parent !== data.parent || task.name !== data.name || task.total_bytes !== data.total_bytes
						|| task.kind !== data.kind || task.archive_version !== data.archive_version || task.skipped_count !== data.skipped_count) fail("idempotency_conflict");
					return { ...await head(id), ...limits };
				}
				if (!task.result) { count++; bytes += task.total_bytes; }
			}
			if (count >= maxActiveUploads || bytes > maxTotalBytes) fail("upload_quota_exceeded");
			await destination(data);
			const upload_id = randomUUID();
			const base = join(dir, upload_id);
			const file = await open(`${base}.part`, "wx+", 0o600);
			try {
				const { dev, ino } = await file.stat();
				const task = { ...data, dev, ino };
				await record(`${base}.json`, task);
				tasks.set(upload_id, task);
			} catch (error) {
				await remove(`${base}.part`);
				throw error;
			} finally { await file.close(); }
			return { upload_id, kind: data.kind, offset: 0, total_bytes: data.total_bytes, ...limits };
		});
	}

	async function patch(id: string, offset: number, chunk: Uint8Array) {
		if (chunk.length > chunkSize) fail("payload_too_large", 413);
		if (!chunk.length || !Number.isSafeInteger(offset) || offset < 0) fail("invalid_chunk", 400);
		return withTask(id, async (task, base) => {
			const { total_bytes } = task;
			await part(task, base);
			const file = await open(`${base}.part`, fs.O_WRONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
			try {
				const stat = verify(task, await file.stat());
				if (offset !== stat.size) fail("offset_mismatch", 409, { offset: stat.size, total_bytes });
				if (offset + chunk.length > total_bytes) fail("upload_length_exceeded", 400);
				for (let written = 0; written < chunk.length;) {
					const { bytesWritten } = await file.write(chunk, written, chunk.length - written, offset + written);
					if (!bytesWritten) fail("storage_full", 507);
					written += bytesWritten;
				}
				return { upload_id: id, offset: offset + chunk.length, total_bytes };
			} finally { await file.close(); }
		});
	}

	async function finishFolder(task: Task, base: string, journal: z.infer<typeof directoryJournal>) {
		const { result, mode } = journal;
		await record(base + ".completed.json", { ...task, result, mode });
		Object.assign(task, { result, mode, finished: now() });
		await remove(base + ".part");
		await remove(base + ".json");
		await remove(base + ".publishing.json");
		return result;
	}

	async function recoverFolder(task: Task, base: string) {
		const marker = base + ".publishing.json";
		if (!await info(marker)) return;
		const parsed = directoryJournal.safeParse(await readJson(marker).catch(() => null));
		if (!parsed.success) return;
		const { dev, ino, result } = parsed.data;
		if (result.kind !== "directory" || result.path !== (task.parent ? task.parent + "/" : "") + result.name) return;
		const dest = await destination(task, result.name).then(info).catch(() => undefined);
		if (dest?.isDirectory() && dest.dev === dev && dest.ino === ino) {
			await finishFolder(task, base, parsed.data);
		}
	}

	async function completeFolder(id: string, task: Task, base: string, mode: "create" | "auto-rename") {
		const stage = base + ".extracting", marker = base + ".publishing.json";
		if ((await part(task,base)).size !== task.total_bytes) fail("upload_incomplete");
		await rm(stage, { recursive: true, force: true });
		const file = await open(base + ".part", fs.O_RDWR | fs.O_NOFOLLOW | fs.O_NONBLOCK);
		let summary: Awaited<ReturnType<typeof extractWorkspaceArchive>>;
		try {
			verify(task, await file.stat());
			await file.sync();
			summary = await extractWorkspaceArchive(file, task.name, stage, input.uploads?.archive);
		} catch (error) {
			if ((error instanceof WorkspacePathError && [400,403,413].includes(error.status)) ||
				errno(error,"EEXIST","ENAMETOOLONG","ENOTDIR","ELOOP")) await discard(id,base);
			throw error;
		} finally { await file.close(); }
		const { dev, ino } = await lstat(stage);
		const paths = await policy();
		const parent = await paths.directory(task.parent ? workspaceSegments(task.parent) : []);
		return serializeDirectories([await paths.directory([]), parent], async () => {
			const expectedParent = await lstat(parent);
			for (let i = 1; i <= 100; i++) {
				const name = mode === "create" ? task.name : siblingName(task.name, String(i), true);
				const dest = await destination(task, name);
				if (mode === "auto-rename" && await info(dest)) continue;
				const stat = await lstat(stage);
				if (await staging(false) !== dir || !stat.isDirectory() || stat.dev !== dev || stat.ino !== ino || dirname(dest) !== parent) fail("publish_state_unknown");
				const result = { ...summary, status: "completed" as const, kind: "directory" as const, name,
					path: task.parent ? task.parent + "/" + name : name, size: task.total_bytes,
					skipped_count: task.skipped_count, mtime_ms: stat.mtimeMs };
				const journal = { dev, ino, mode, result };
				await record(marker,journal);
				const collision = await publishDirectory(stage,dest,expectedParent).catch(async error => { await remove(marker); throw error; });
				if (!collision) return finishFolder(task,base,journal);
				await remove(marker);
				if (mode === "create") fail("already_exists", 409, { target_kind: collision });
			}
			fail("rename_exhausted");
		});
	}

	async function complete(id: string, value: unknown) {
		const parsed = decision.safeParse(value);
		if (!parsed.success) fail("invalid_decision", 400);
		const { mode, expected_target_version } = parsed.data;
		return withTask(id, async (task, base) => {
			if (task.kind === "folder-zip" && mode === "replace") fail("invalid_decision", 400);
			if (task.result) {
				if (task.mode && task.mode !== mode) fail("already_completed", 409, { result: task.result });
				return task.result;
			}
			if (task.kind === "folder-zip" && mode !== "replace") return completeFolder(id, task, base, mode);
			if (mode === "replace" && !expected_target_version) fail("missing_target_version", 400);
			const paths = await policy();
			const parent = await paths.directory(task.parent ? workspaceSegments(task.parent) : []);
			return serializeDirectories([await paths.directory([]), parent], async () => {
				const source = `${base}.part`;
				const marker = `${base}.publishing.json`;
				const stat = await part(task, base);
				if (stat.size !== task.total_bytes) fail("upload_incomplete");
				let name = task.name;
				const file = await open(source, fs.O_RDWR | fs.O_NOFOLLOW | fs.O_NONBLOCK);
				try {
					if (verify(task, await file.stat()).size !== task.total_bytes) fail("upload_incomplete");
					await file.sync();
					await record(marker, parsed.data);
					let permissionsChanged = false;
					// Only undo the marker for failures known to precede publication.
					try {
						verify(task, await lstat(source));
						if (mode === "replace") {
							const dest = await destination(task);
							const target = await replacement(dest, expected_target_version);
							await file.chmod(target.mode & 0o777);
							permissionsChanged = true;
							await replacement(dest, expected_target_version);
							await rename(source, dest);
						} else {
							for (let index = 1; ; index++) {
								if (mode === "auto-rename") {
									if (index > 100) fail("rename_exhausted");
									name = siblingName(task.name, String(index));
								}
								const dest = await destination(task, name);
								try { await link(source, dest); break; }
								catch (error) {
									if (!errno(error, "EEXIST")) throw error;
									if (mode === "auto-rename") continue;
									const target = await lstat(dest);
									const target_kind = target.isFile() ? "file" : target.isDirectory() ? "dir" : target.isSymbolicLink() ? "symlink" : "other";
									fail("already_exists", 409, { target_kind, target_version: target.isFile() ? fileVersion(target) : null });
								}
							}
						}
					} catch (error) {
						if (permissionsChanged) await file.chmod(0o600);
						await remove(marker);
						if (errno(error, "EXDEV")) fail("cross_device_upload_unsupported");
						throw error;
					}
					const result = {
						status: "completed" as const, name, path: task.parent ? `${task.parent}/${name}` : name,
						size: stat.size, mtime_ms: stat.mtimeMs,
					};
					await record(`${base}.completed.json`, { ...task, mode, result });
					task.result = result;
					task.mode = mode;
					task.finished = now();
					if (mode !== "replace") await unlink(source);
					await remove(`${base}.json`);
					await remove(marker);
					return result;
				} finally { await file.close(); }
			});
		});
	}

	async function discard(id: string, base: string) {
		await rm(base + ".extracting", { recursive: true, force: true });
		await remove(`${base}.part`);
		await remove(base + ".publishing.json");
		await remove(`${base}.json`);
		tasks.delete(id);
	}
	async function cancel(id: string) {
		return withTask(id, async (task, base) => {
			if (task.result) fail("already_completed", 409, { result: task.result });
			if (!await info(base + ".publishing.json")) await part(task, base);
			else {
				const stat = await info(base + ".part");
				if (stat && (stat.dev !== task.dev || stat.ino !== task.ino)) fail("invalid_upload_part");
			}
			await discard(id, base);
			return { upload_id: id, status: "cancelled" };
		});
	}
	async function sweep() {
		if (!owner || closing || locks.has("sweep")) return;
		await run("sweep", cleanExpired);
	}
	async function cleanExpired() {
		for (const name of orphans) {
			const path = join(dir, name);
			const stat = await info(path);
			if (!stat?.isFile() || stat.nlink !== 1) orphans.delete(name);
			else if (now() - stat.mtimeMs >= incompleteTtlMs) {
				await remove(path);
				orphans.delete(name);
			}
		}
		for (const [id, task] of tasks) {
			if (locks.has(id)) continue;
			await serialize(locks, id, async () => {
				const base = join(dir, id);
				if (task.finished !== undefined) {
					if (now() - task.finished >= completedTtlMs) {
						await remove(`${base}.completed.json`);
						tasks.delete(id);
					}
				} else {
					const stat = await info(`${base}.part`);
					const journal = await info(base + ".publishing.json");
					if (journal && now() - journal.mtimeMs < incompleteTtlMs) return;
					if (!stat) return discard(id, base);
					if (now() - stat.mtimeMs < incompleteTtlMs) return;
					if ((journal || stat.nlink === 1) && stat.isFile() && stat.dev === task.dev && stat.ino === task.ino) await discard(id, base);
				}
			});
		}
	}

	function close() {
		closing ??= (async () => {
			await Promise.all(locks.values());
			clearInterval(timer);
			if (owner && await staging(false) === dir && (await lstat(dirname(owner.path))).isDirectory()) await owner.release();
		})();
		return closing;
	}
	function restoreExisting() {
		return serialize(locks, "owner", async () => { if (!owner && !closing) await restore(false); });
	}
	return { init, head, patch, complete, cancel, sweep, close, chunkSize, restoreExisting };
}
