import { describe, expect, it, vi } from "vitest";
import { waitUntil } from "../../../../support/common/wait";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

describe("K13 normal close keeps unresolved writers and errors observable", () => {
	it("E01/E07: an abort-ignoring provider keeps the original DB open until its actual writer exits", async () => {
		await withRestartHost("smoke_close", async (run) => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => { release = resolve; });
			let lateRead: unknown;
			const host = await run.startNextHost(async () => {
				await held;
				lateRead = db.sqlite.prepare("SELECT 1 AS still_open").get();
				return { text: "The provider finally completed." };
			});
			const db = host.db!;
			const context = host.context!;
			const observer = context.shellProcessExitObserver;
			const observerClose = observer ? vi.spyOn(observer, "close") : undefined;
			const pending = run.sendCaptain("Wait for this real provider boundary.", "ignored_abort").catch(() => undefined);
			try {
				await waitUntil(() => run.model!.requests.length === 1, "the active provider");
				await expect(host.close()).rejects.toThrow(/database stays open.*Captain/s);
				expect(run.model!.requests[0]?.cancellation).toMatchObject({ aborted: true, reason: "shutdown" });
				expect(host.getSessionDb(host.sessionId!)).toBe(db);
				expect(db.sqlite.prepare("SELECT 1 AS open").get()).toEqual({ open: 1 });
				expect(observerClose?.mock.calls ?? []).toEqual([]);
				release();
				await pending;
				await context.captainInteractionService!.waitForIdle!();
				expect(lateRead).toEqual({ still_open: 1 });
				run.assertSound();
				await host.close();
			} finally { release(); await pending; observerClose?.mockRestore(); }
		});
	}, testTime(60_000));

	it("E02: independent Captain and Agent join errors are both collected and close can retry", async () => {
		await withRestartHost("smoke_close", async (run) => {
			const host = await run.startNextHost(() => ({ text: "Completed before shutdown." }));
			await run.sendCaptain("Finish a turn first.", "before_join_errors");
			const context = host.context!;
			const captainService = vi.spyOn(context.captainInteractionService!, "waitForIdle").mockRejectedValue(new Error("owned-captain-join-failure"));
			const agent = vi.spyOn(context.agentRuntime!, "stop").mockRejectedValue(new Error("owned-agent-join-failure"));
			try {
				await expect(host.close()).rejects.toThrow(/owned-captain-join-failure.*owned-agent-join-failure/s);
				expect(captainService).toHaveBeenCalledTimes(1);
				expect(agent).toHaveBeenCalledTimes(1);
				expect(host.db!.sqlite.prepare("SELECT 1 AS open").get()).toEqual({ open: 1 });
				run.assertSound();
			} finally { captainService.mockRestore(); agent.mockRestore(); }
			await host.close();
		});
	}, testTime(60_000));
});
