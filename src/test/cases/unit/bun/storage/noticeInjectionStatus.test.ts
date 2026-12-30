import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { holdQueueInTx } from "../../../../../storage/commands/queueManagementFactOwner";
import { makeScene } from "../../../../support/fixtures/storage/noticeRuleMatrix";

describe("Notice status during the current turn", () => {
	for (const source of ["background_shell", "reminder", "spawn"] as const) {
		it(`owed ${source} notice injectable into the currently running Turn does not falsely report queue_held or reply_running`, async () => {
			const scene = await makeScene(source, "captain");
			// The caller Turn is still actively running, and the conversation queue is held.
			scene.world.db.transaction((tx) =>
				holdQueueInTx(tx, {
					queue_scope: `conversation:${scene.owner.conversationId}`,
					client_command_id: `hold_${source}`,
					at: scene.world.tick(),
				}),
			);
			// The background source finishes while the caller Turn is still running.
			scene.end();

			const rows = storage.readBackgroundNoticeFactsSync(scene.world.db);
			expect(rows).toHaveLength(1);
			expect(rows[0]!.state).toBe("owed");
			const reasonKinds = rows[0]!.reasons.map((r) => r.kind);
			expect(reasonKinds).not.toContain("queue_held");
			expect(reasonKinds).not.toContain("reply_running");
			expect(reasonKinds).toContain("waiting_delivery");
		});
	}
});
