import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type createWorkspacePathPolicy, fileVersion, serializeDirectories, siblingName, WorkspacePathError } from "./workspacePathPolicy";

type Paths = Awaited<ReturnType<ReturnType<typeof createWorkspacePathPolicy>>>;
const limit = 2 * 1024 * 1024;

async function changed(paths: Paths, parts: string[]) {
	const { file, stat } = await paths.regularFile(parts);
	try {
		const data = {
			code: "target_changed", message: "File changed on disk.", current_version: fileVersion(stat), disk_size: stat.size,
		};
		if (stat.size > limit) return { status: 409, data: { ...data, disk_too_large: true } };
		const bytes = Buffer.alloc(stat.size);
		const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== stat.size || fileVersion(await file.stat()) !== data.current_version) return { status: 409, data };
		return { status: 409, data: bytes.includes(0) || !isUtf8(bytes) ? { ...data, disk_binary: true } : { ...data, disk_content: bytes.toString() } };
	} finally {
		await file.close();
	}
}

export async function editWorkspaceFile(policy: ReturnType<typeof createWorkspacePathPolicy>, parts: string[], body: Record<string, unknown>) {
	const { content, mode = "save", expected_version: expected } = body;
	if (typeof content !== "string" || (mode !== "save" && mode !== "recreate" && mode !== "save-as-copy")
		|| (expected !== undefined && typeof expected !== "string") || (mode === "save" && !expected)) {
		throw new WorkspacePathError(400, "invalid_request", "Expected text, a valid save mode and a version for save.");
	}
	if (Buffer.byteLength(content) > limit) throw new WorkspacePathError(413, "payload_too_large", "Text exceeds 2 MiB.");
	if (content.includes("\0")) throw new WorkspacePathError(400, "invalid_content", "Text cannot contain NUL bytes.");
	function failure(error: NodeJS.ErrnoException): never {
		if (error.code === "ENOENT") throw new WorkspacePathError(409, "target_deleted", "File was deleted on disk.");
		if (error.code === "not_file" && mode === "recreate") throw new WorkspacePathError(409, "conflict", "Target is not a file.");
		throw error;
	}
	const initial = await policy();
	const root = await initial.directory([]);
	const target = await initial.target(parts).catch(failure);
	const directory = dirname(target);
	return serializeDirectories([root, directory], async () => {
		const paths = await policy();
		const parent = parts.slice(0, -1);
		const original = parts[parts.length - 1];
		let name = original;
		let dest = target;
		let permissions = 0o666;
		const temp = join(directory, `.nimblings-${randomUUID()}.tmp`);
		if (await paths.target(parts) !== target) throw new WorkspacePathError(403, "forbidden", "Directory changed.");
		if (mode !== "recreate") {
			const current = await paths.regularFile(parts).catch(error => {
				if (mode !== "save-as-copy" || error.code !== "ENOENT") throw error;
			});
			if (current) {
				await current.file.close();
				if (mode === "save" && fileVersion(current.stat) !== expected) return await changed(paths, parts);
				permissions = current.stat.mode & 0o777;
			}
		}
		const file = await open(temp, "wx", permissions);
		let renamed = false;
		let published: { dev: number; ino: number };
		try {
			try {
				await file.writeFile(content);
				if (mode === "save") await file.chmod(permissions);
				await file.sync();
				published = await file.stat();
			} finally {
				await file.close();
			}
			if (await paths.target(parts) !== target) throw new WorkspacePathError(403, "forbidden", "Directory changed.");
			if (mode === "save") {
				if (fileVersion(await lstat(target)) !== expected) return await changed(paths, parts);
				await rename(temp, target);
				renamed = true;
			} else {
				for (let i = 1; ; i++) {
					if (mode === "save-as-copy") {
						name = siblingName(original, i === 1 ? "edited" : `edited ${i}`);
						dest = await paths.target([...parent, name]);
					}
					try {
						await link(temp, dest);
						break;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST" || i >= 1000) throw error;
						if (mode === "recreate") return await changed(paths, parts);
					}
				}
			}
		} finally {
			if (!renamed) await unlink(temp);
		}
		// Removing the temporary hard link updates ctime, which is part of the version.
		const stat = await lstat(dest);
		if (stat.dev !== published.dev || stat.ino !== published.ino) return changed(paths, [...parent, name]);
		return { status: renamed ? 200 : 201, data: {
			path: [...parent, name].join("/"), ...(mode === "save-as-copy" && { name }),
			size: stat.size, mtime_ms: stat.mtimeMs, version: fileVersion(stat),
		} };
	}).catch(failure);
}
