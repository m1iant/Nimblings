import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { reconcileTerminalScratchScopes } from "../../../../../execution";
import { interruptConversation } from "../../../../../execution/control/executionCommands";
import { settleReplaySessionCloseTasks } from "../../../../../server/bootstrap/serverResourceClose";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	createScratchDirectoryManager,
	nodeRunScratchScopeKey,
	turnScratchScopeKey,
} from "../../../../../tools";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Scratch scope close & terminal lifecycle reconciliation", () => {
	it("skips scratch disposal when replay shell cleanup fails and runs it when cleanup succeeds", async () => {
		const baseDir = join(makeTempDir("nimblings-m4-replay-"), "root");
		const manager = createScratchDirectoryManager({ baseDir, namespace: "m4-replay-ns" });
		const key = turnScratchScopeKey("turn_m4_replay");
		const scope = manager.ensureScope(key);

		await expect(
			settleReplaySessionCloseTasks({
				cancelFlowWork() {},
				stopDrainer: async () => "stopped",
				stopSubagents: async () => undefined,
				waitForSubagents: async () => undefined,
				cleanupShell: async () => {
					throw new Error("shell kill failed");
				},
				disposeScratch: () => manager.disposeAll(),
				closeDatabase: async () => undefined,
			}),
		).rejects.toThrow(/failed to close/i);
		expect(existsSync(scope.rootDir)).toBe(true);

		const releasePin = manager.pin(key, "live_proc");
		await settleReplaySessionCloseTasks({
			cancelFlowWork() {},
			stopDrainer: async () => "stopped",
			stopSubagents: async () => undefined,
			waitForSubagents: async () => undefined,
			cleanupShell: async () => undefined,
			disposeScratch: () => manager.disposeAll(),
			closeDatabase: async () => undefined,
		});
		expect(existsSync(scope.rootDir)).toBe(true);
		expect(existsSync(manager.namespaceDir)).toBe(true);

		releasePin();
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(existsSync(manager.namespaceDir)).toBe(false);
	});

	it("reconciles cancelled/interrupted Turn & NodeRun scopes while preserving paused/running and pinned scopes", () => {
		const baseDir = join(makeTempDir("nimblings-m5-reconcile-"), "root");
		const scratchManager = createScratchDirectoryManager({ baseDir, namespace: "m5-reconcile-ns" });
		const turnStatuses = new Map<string, string>([
			["turn_paused", "waiting_interaction"],
			["turn_cancelled", "cancelled"],
			["turn_interrupted_pinned", "interrupted"],
		]);
		const nodeStatuses = new Map<string, string>([
			["node_paused", "paused"],
			["node_cancelled", "cancelled"],
		]);
		const fakeDb = {
			sqlite: {
				prepare(sql: string) {
					return {
						get(id: string) {
							if (sql.includes("FROM turns")) {
								const status = turnStatuses.get(id);
								return status ? { status } : undefined;
							}
							const status = nodeStatuses.get(id);
							return status ? { status } : undefined;
						},
					};
				},
			},
		} as unknown as Parameters<typeof reconcileTerminalScratchScopes>[0];

		const pausedTurnScope = scratchManager.ensureScope(turnScratchScopeKey("turn_paused"));
		const cancelledTurnScope = scratchManager.ensureScope(turnScratchScopeKey("turn_cancelled"));
		const pinnedTurnScope = scratchManager.ensureScope(turnScratchScopeKey("turn_interrupted_pinned"));
		const pausedNodeScope = scratchManager.ensureScope(nodeRunScratchScopeKey("node_paused"));
		const cancelledNodeScope = scratchManager.ensureScope(nodeRunScratchScopeKey("node_cancelled"));
		const releasePinned = scratchManager.pin(turnScratchScopeKey("turn_interrupted_pinned"), "bg_1");

		reconcileTerminalScratchScopes(fakeDb, scratchManager);

		expect(existsSync(pausedTurnScope.rootDir)).toBe(true);
		expect(existsSync(pausedNodeScope.rootDir)).toBe(true);
		expect(existsSync(cancelledTurnScope.rootDir)).toBe(false);
		expect(existsSync(cancelledNodeScope.rootDir)).toBe(false);
		expect(existsSync(pinnedTurnScope.rootDir)).toBe(true);

		releasePinned();
		expect(existsSync(pinnedTurnScope.rootDir)).toBe(false);
		scratchManager.disposeAll();
	});

	it("real interruptConversation command reconciles and removes the interrupted Turn scratch scope", async () => {
		const db = await openTempSessionDb("scratch-interrupt-integration");
		const baseDir = join(makeTempDir("nimblings-m5-real-db-"), "root");
		const scratchManager = createScratchDirectoryManager({ baseDir, namespace: "m5-real-db" });
		const { actor_id: actorId, conversation_id: conversationId } = ensureCaptainActorConversation(db, {
			created_at: "2026-01-01T00:00:00.000Z",
		});
		const msg = submitCommand(db, {
			client_command_id: "cmd_msg_scratch_1",
			command_type: "captain.send_message",
			conversation_id: conversationId,
			input: { text: "hello scratch" },
			now: "2026-01-01T00:00:01.000Z",
		});
		expect(msg.kind).toBe("accepted");
		if (msg.kind !== "accepted") return;
		const turnId = "turn_real_interrupt_1";
		applyQueuedCommand(db, msg.command.command_id, { turn_id: turnId }, "2026-01-01T00:00:01.200Z");
		startTurn(db, turnId, "2026-01-01T00:00:01.500Z");
		const scopeKey = turnScratchScopeKey(turnId);
		const scope = scratchManager.ensureScope(scopeKey);
		expect(existsSync(scope.scratchDir)).toBe(true);

		const res = await interruptConversation(
			{
				db,
				scratchManager,
				now: () => "2026-01-01T00:00:02.000Z",
			} as Parameters<typeof interruptConversation>[0],
			{
				clientCommandId: "cmd_interrupt_scratch_1",
				conversationId,
				expectedTurnId: turnId,
				requestedBy: { actorId },
			},
		);
		expect(res.status).toBe("completed");
		expect(existsSync(scope.rootDir)).toBe(false);
		expect(scratchManager.hasScope(scopeKey)).toBe(false);
		scratchManager.disposeAll();
	});
});
