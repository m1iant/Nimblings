import { topLevelPaths } from "../../core";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, opendir, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type createWorkspacePathPolicy, fileVersion, serializeDirectories, siblingName, workspaceError, workspaceName, WorkspacePathError, workspaceSegments } from "./workspacePathPolicy";

function forbidden(): never {
	throw new WorkspacePathError(403, "forbidden", "Workspace path is protected or inaccessible.");
}

function invalidTarget(): never {
	throw new WorkspacePathError(400, "invalid_target", "Cannot move or copy a directory into itself.");
}

async function exists(path: string) {
	try { await lstat(path); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// POSIX rename replaces existing files. Reserve the name exclusively before committing.
async function move(source: string, target: string, directory: boolean) {
	if (directory) await mkdir(target);
	else await (await open(target, "wx")).close();
	try { await rename(source, target); }
	catch (error) {
		await (directory ? rmdir(target) : unlink(target));
		throw error;
	}
}

async function trash(source: string, name: string, directory: boolean, dir: string | null) {
	const unavailable = new WorkspacePathError(409, "trash_unavailable",
		"Trash is unavailable for this path. Confirm permanent deletion to remove it permanently.");
	if (!dir) throw unavailable;
	try {
		if (!(await lstat(dir)).isDirectory()) throw unavailable;
		for (let i = 1; ; i++) {
			const target = join(dir, i === 1 ? name : `${name} ${i}`);
			if (await exists(target)) continue;
			try { return await move(source, target, directory); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	} catch (error) {
		if (["EXDEV", "ENOENT", "EACCES", "EPERM", "ENOTDIR", "EROFS", "ENAMETOOLONG", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw unavailable;
		throw error;
	}
}

export async function explorerOperation(policy: ReturnType<typeof createWorkspacePathPolicy>, action: string, body: Record<string, unknown>, trashDir: string | null) {
	const deleting = action === "delete";
	const copying = action === "copy";
	const from = deleting ? body.path : body.from;
	if (typeof from !== "string") throw new WorkspacePathError(400, "invalid_path", "Expected a workspace path.");
	const parts = workspaceSegments(from);
	const original = parts[parts.length - 1];
	const { to_dir = parts.slice(0, -1).join("/"), new_name = original, mode = copying ? "auto-rename" : "create" } = body;
	if (typeof to_dir !== "string" || typeof new_name !== "string" || (mode !== "create" && mode !== "auto-rename")) {
		throw new WorkspacePathError(400, "invalid_request", "Expected a directory, name and valid conflict mode.");
	}
	const name = workspaceName(new_name);
	const parent = to_dir ? workspaceSegments(to_dir) : [];
	const initial = await policy();
	const root = await initial.directory([]);
	const source = await initial.target(parts);
	if (!deleting && (to_dir === from || to_dir.startsWith(`${from}/`))) invalidTarget();
	const dest = deleting ? dirname(source) : await initial.directory(parent);
	const locks = [root, dirname(source), dest];
	if (deleting && trashDir && body.permanent !== true) locks.push(trashDir);
	return serializeDirectories(locks, async () => {
		const paths = await policy();
		if (await paths.target(parts) !== source || (!deleting && await paths.directory(parent) !== dest)) forbidden();
		const info = await lstat(source);
		const directory = info.isDirectory();
		if (!directory && !info.isFile() && !(deleting && info.isSymbolicLink())) forbidden();
		if (!deleting && directory) {
			const canonical = await realpath(source);
			if (dest === canonical || dest.startsWith(`${canonical}/`)) invalidTarget();
		}
		const kind = directory ? "dir" : "file";
		let bytes = 0;
		let skipped = 0;
		const entries: { path: string; dir: boolean; version: string }[] = [];
		async function inspect(path: string, stat = info) {
			const file = join(source, path);
			if (paths.protectedPath(file) || await paths.activeAlias(stat)) forbidden();
			if (copying) {
				if (stat.isFile()) bytes += stat.size;
				if (entries.length + skipped >= 2000 || bytes > 256 * 1024 * 1024) {
					throw new WorkspacePathError(413, "copy_limit_exceeded", "Copy is limited to 2000 entries and 256 MiB.");
				}
				if (stat.isSymbolicLink()) { skipped++; return; }
				if (!stat.isDirectory() && !stat.isFile()) forbidden();
			}
			if (!deleting) entries.push({ path, dir: stat.isDirectory(), version: copying ? fileVersion(stat) : "" });
			if (!stat.isDirectory()) return;
			for await (const child of await opendir(file)) {
				await inspect(join(path, child.name), await lstat(join(file, child.name)));
			}
		}
		await inspect("");
		if (fileVersion(await lstat(source)) !== fileVersion(info)) forbidden();
		if (deleting) {
			if (body.permanent !== true) await trash(source, original, directory, trashDir);
			else if (directory) await rm(source, { recursive: true, force: false });
			else await unlink(source);
			return { path: from, trashed: body.permanent !== true };
		}
		for (let i = 0; ; i++) {
			const suffix = copying ? (i === 1 ? "copy" : `copy ${i}`) : String(i + 1);
			const next = i ? siblingName(name, suffix) : name;
			const target = join(dest, next);
			const result = { from, path: [...parent, next].join("/"), name: next, kind };
			if (!copying && source === target) return { ...result, moved: false };
			if (paths.protectedPath(target)) forbidden();
			if (!await exists(target)) {
				for (const entry of entries) if (paths.protectedPath(join(target, entry.path))) forbidden();
				let created = 0;
				try {
					if (!copying) {
						await move(source, target, directory);
						return { ...result, moved: true };
					}
					for (const entry of entries) {
						const output = join(target, entry.path);
						if (entry.dir) await mkdir(output);
						else {
							const input = join(source, entry.path);
							if (fileVersion(await lstat(input)) !== entry.version || await realpath(input) !== input) forbidden();
							await copyFile(input, output, constants.COPYFILE_EXCL);
						}
						created++;
					}
					return { ...result, entries_copied: created, skipped_symlinks: skipped };
				} catch (error) {
					if (created) {
						for (const entry of entries.slice(0, created).reverse()) {
							const output = join(target, entry.path);
							await (entry.dir ? rmdir(output) : unlink(output));
						}
						throw error;
					}
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "EXDEV") throw new WorkspacePathError(409, "cross_device", "Cannot move across filesystems.");
					if (code !== "EEXIST") throw error;
				}
			}
			if (mode === "create") return { code: "target_exists", message: "Destination already exists.", path: result.path };
		}
	});
}

export async function batchDelete(policy: ReturnType<typeof createWorkspacePathPolicy>, body: Record<string, unknown>, trashDir: string | null) {
	const { paths, permanent = false } = body;
	if (!Array.isArray(paths) || !paths.length || paths.length > 200 || typeof permanent !== "boolean") {
		throw new WorkspacePathError(400, "invalid_request", "Expected 1–200 paths and an optional permanent flag.");
	}
	const targets = topLevelPaths(paths.map(path => {
		if (typeof path !== "string") throw new WorkspacePathError(400, "invalid_path", "Expected a workspace path.");
		return workspaceSegments(path).join("/");
	}));
	const deleted: { path: string; trashed: boolean }[] = [];
	const failed: { path: string; code: string; message: string }[] = [];
	for (const path of targets) {
		try {
			await explorerOperation(policy, "delete", { path, permanent }, trashDir);
			deleted.push({ path, trashed: !permanent });
		} catch (error) {
			try {
				const { code, message } = workspaceError(error);
				failed.push({ path, code, message });
			} catch {
				failed.push({ path, code: "delete_failed", message: "Could not delete this item." });
			}
		}
	}
	return { deleted, failed };
}
