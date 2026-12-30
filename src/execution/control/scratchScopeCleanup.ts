import type { SessionDbHandle } from "../../storage";
import type { ScratchDirectoryManager } from "../../tools";
import { isTerminalTurnStatus } from "./turnStatus";

const TERMINAL_NODE_RUN_STATUSES = new Set([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);

/**
 * Ends any active Turn/NodeRun scratch scope whose durable owner has reached a terminal state.
 * Paused or waiting scopes remain intact for resume; pinned scopes stay alive until their
 * background process tree exits.
 */
export function reconcileTerminalScratchScopes(
	db: SessionDbHandle,
	scratchManager: ScratchDirectoryManager | undefined,
): void {
	if (!scratchManager) return;
	const activeKeys = scratchManager.listActiveScopeKeys();
	if (activeKeys.length === 0) return;
	for (const scopeKey of activeKeys) {
		try {
			if (scopeKey.startsWith("node_run:")) {
				const nodeRunId = scopeKey.slice("node_run:".length);
				const row = db.sqlite
					.prepare("SELECT status FROM node_runs WHERE node_run_id = ?")
					.get(nodeRunId) as { status: string } | undefined;
				if (row && TERMINAL_NODE_RUN_STATUSES.has(row.status)) {
					scratchManager.endScope(scopeKey);
				}
				continue;
			}
			if (scopeKey.startsWith("turn:")) {
				const turnId = scopeKey.slice("turn:".length);
				const row = db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id = ?")
					.get(turnId) as { status: string } | undefined;
				if (row && isTerminalTurnStatus(row.status)) {
					scratchManager.endScope(scopeKey);
				}
			}
		} catch {
			// Best effort: DB may be closing; Session close reconciles via disposeAll().
		}
	}
}
