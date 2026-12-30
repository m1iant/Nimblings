import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let ownedHomeDir: string | undefined;
let cleanupRegistered = false;

/**
 * Allocates a private, temporary NIMBLINGS_HOME for the current test worker
 * process so tests never read or mutate the developer's real ~/.nimblings/
 * directory and parallel workers never share one workspaces/index.json.
 * Child product processes spawned by the worker inherit process.env.NIMBLINGS_HOME.
 */
export function ensureIsolatedTestNimblingsHome(): string {
	if (ownedHomeDir) {
		process.env.NIMBLINGS_HOME = ownedHomeDir;
		return ownedHomeDir;
	}
	const dir = mkdtempSync(join(tmpdir(), "nimblings-test-home-"));
	process.env.NIMBLINGS_HOME = dir;
	ownedHomeDir = dir;
	if (!cleanupRegistered) {
		cleanupRegistered = true;
		process.once("exit", () => {
			if (!ownedHomeDir) return;
			try {
				rmSync(ownedHomeDir, { recursive: true, force: true });
			} catch {
				// Best-effort temp cleanup on worker exit.
			}
		});
	}
	return dir;
}

ensureIsolatedTestNimblingsHome();
