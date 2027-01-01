import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { constants as os } from "node:os";
import { basename, dirname } from "node:path";
import { WorkspacePathError } from "./workspacePathPolicy";

function unsupported(): never {
	throw new WorkspacePathError(501, "unsupported_platform", "Exclusive directory rename unavailable.");
}

function exclusiveRename() {
	try {
		const { dlopen, read } = require("bun:ffi") as typeof import("bun:ffi");
		const signature = { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" } as const;
		const pointer = { args: [], returns: "ptr" } as const;
		const mac = process.platform === "darwin";
		if (!mac && process.platform !== "linux") unsupported();
		const [rename, errno] = mac
			? (() => {
					const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { renameatx_np: signature, __error: pointer });
					return [symbols.renameatx_np, symbols.__error] as const;
				})()
			: (() => {
					const { symbols } = dlopen("libc.so.6", { renameat2: signature, __errno_location: pointer });
					return [symbols.renameat2, symbols.__errno_location] as const;
				})();
		return (from: Buffer, parent: number, name: Buffer) => {
			const location = errno();
			if (!location) unsupported();
			return rename(mac ? -2 : -100, from, parent, name, mac ? 4 : 1) === 0 ? 0 : read.i32(location);
		};
	} catch {
		unsupported();
	}
}
let rename: ReturnType<typeof exclusiveRename> | undefined;

export async function publishDirectory(stage: string, dest: string, expected: { dev: number; ino: number }) {
	rename ??= exclusiveRename();
	const parent = await open(dirname(dest), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const current = await parent.stat();
		if (current.dev !== expected.dev || current.ino !== expected.ino)
			throw new WorkspacePathError(409, "parent_changed", "Upload destination changed.");
		const code = rename(Buffer.from(stage + "\0"), parent.fd, Buffer.from(basename(dest) + "\0"));
		const err = os.errno;
		if (!code) return;
		if (code === err.EEXIST || code === err.ENOTEMPTY) {
			const target = await lstat(dest).catch(() => undefined);
			return target?.isDirectory() ? "dir" : target?.isFile() ? "file" : target?.isSymbolicLink() ? "symlink" : "other";
		}
		if ([err.ENOSYS, err.ENOTSUP, err.EOPNOTSUPP, err.EINVAL].includes(code)) unsupported();
		if ([err.EACCES, err.EPERM, err.EROFS].includes(code))
			throw new WorkspacePathError(403, "forbidden", "Cannot publish directory.");
		if (code === err.ENOSPC || code === err.EDQUOT)
			throw new WorkspacePathError(507, "storage_full", "Insufficient storage.");
		if (code === err.EXDEV)
			throw new WorkspacePathError(409, "cross_device_upload_unsupported", "Cross-device upload unsupported.");
		throw new WorkspacePathError(500, "publish_failed", "Exclusive directory rename failed.");
	} finally {
		await parent.close();
	}
}
