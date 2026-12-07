import { closeSync, fstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Owns only these files. Never close a descriptor that has been reused by another owner. */
export function openFdSentinels(directory: string, count = 8) {
	mkdirSync(directory, { recursive: true });
	const sentinels = Array.from({ length: count }, (_, index) => {
		const path = join(directory, `sentinel-${index}`);
		const fd = openSync(path, "w+");
		const identity = fstatSync(fd, { bigint: true });
		return { path, fd, dev: identity.dev, ino: identity.ino };
	});
	const failures = () => sentinels.flatMap(sentinel => {
		try {
			const current = fstatSync(sentinel.fd, { bigint: true });
			return current.dev === sentinel.dev && current.ino === sentinel.ino ? []
				: [`fd=${sentinel.fd} identity changed (${sentinel.path})`];
		} catch (error) { return [`fd=${sentinel.fd} ${(error as NodeJS.ErrnoException).code ?? String(error)} (${sentinel.path})`]; }
	});
	return {
		check(testTitle: string) {
			const broken = failures();
			if (broken.length) throw new Error(`FD sentinel failure after ${testTitle}: ${broken.join("; ")}`);
		},
		descriptors: sentinels.map(({ fd, path }) => ({ fd, path })),
		close() {
			for (const sentinel of sentinels) {
				try {
					const current = fstatSync(sentinel.fd, { bigint: true });
					if (current.dev === sentinel.dev && current.ino === sentinel.ino) closeSync(sentinel.fd);
				} catch (error) { if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error; }
			}
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
