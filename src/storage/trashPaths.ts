import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

/**
 * Moves paths to system Trash via /usr/bin/trash when available, falling back
 * to direct removal only when the binary itself is missing (ENOENT).
 * Non-ENOENT errors (including test-injected trash failures) are rethrown.
 */
export function trashPaths(paths: readonly string[]): void {
	if (paths.length === 0) return;
	try {
		execFileSync("/usr/bin/trash", [...paths], { stdio: "pipe" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
			throw error;
		}
		for (const target of paths) {
			rmSync(target, { recursive: true, force: true });
		}
	}
}
