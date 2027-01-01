import { createHash } from "node:crypto";
import { closeSync, constants, fstat, open, read, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";
import { concurrencyLimit } from "../../core";

const admit = concurrencyLimit(4);
const openFd = promisify(open),
	statFd = promisify(fstat),
	readFd = promisify(read);

/** Transfer ownership of the verified descriptor to the HTTP stream. */
export function verifyDownload(plan: { path: string; size: number; sha256: string }, signal: AbortSignal) {
	return admit(signal, async () => {
		const before = await lstat(plan.path);
		function check(info: Stats) {
			signal.throwIfAborted();
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				info.size !== plan.size ||
				info.dev !== before.dev ||
				info.ino !== before.ino ||
				info.mtimeMs !== before.mtimeMs ||
				info.ctimeMs !== before.ctimeMs
			)
				throw new Error("Invalid attachment identity");
		}
		check(before);
		const fd = await openFd(plan.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			check(await statFd(fd));
			const buffer = Buffer.allocUnsafe(Math.min(plan.size, 256 * 1024));
			const digest = createHash("sha256");
			for (let at = 0; at < plan.size; ) {
				const { bytesRead } = await readFd(fd, buffer, 0, Math.min(buffer.length, plan.size - at), at);
				signal.throwIfAborted();
				if (!bytesRead) throw new Error("Short attachment read");
				digest.update(buffer.subarray(0, bytesRead));
				at += bytesRead;
			}
			check(await statFd(fd));
			check(await lstat(plan.path));
			if (digest.digest("hex") !== plan.sha256) throw new Error("Invalid attachment digest");
			return fd;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	});
}
