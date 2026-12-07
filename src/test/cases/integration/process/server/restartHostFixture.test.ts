import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { waitUntil } from "../../../../support/common/wait";
import { isAlive, withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

// The restart fixture's own check (WP21 step 1): a real host process is killed with SIGKILL, a new host in this process takes the
// same Session at once (the killed process's lock is gone with it), recovery runs and the database reads; and SIGTERM goes
// through the public close() and exits 0.

describe("restart host fixture", { timeout: testTime(90_000) }, () => {
	it("reads complete child events while the next JSON line is being appended", async () => {
		await withRestartHost("smoke_close", async restart => {
			const eventsFile = join(restart.taskDir, "events.jsonl");
			const started = { kind: "started", at: 1 };
			writeFileSync(eventsFile, `${JSON.stringify(started)}\n{"kind":"rea`);
			expect(restart.events()).toEqual([started]);
			appendFileSync(eventsFile, 'dy","at":2}\n');
			expect(restart.events()).toEqual([started, { kind: "ready", at: 2 }]);
			appendFileSync(eventsFile, '{"kind":}\n');
			expect(() => restart.events()).toThrow(SyntaxError);
		});
	});

	it("restart fixture: a host killed with SIGKILL leaves a Session the next host opens, recovers and reads", async () => {
		await withRestartHost("smoke", async (restart) => {
			restart.startChild();
			await restart.waitForEvent("captain_done");
			expect(await restart.waitForChildExit()).toEqual({ code: null, signal: "SIGKILL" });
			const [commandPid] = restart.recordedCommandPids();
			expect(commandPid).toBeDefined();
			const host = await restart.startNextHost(() => ({ text: "noted" }));
			// The killed host's Turn had completed; the database is the one it wrote.
			expect(host.db!.sqlite.prepare("SELECT status FROM turns ORDER BY rowid LIMIT 1").get()).toEqual({ status: "completed" });
			// Its process remains unknown. Reopen alone sends nothing; a real message opens Captain for the held loss notice.
			const lost = (await restart.processes()).processes.find((entry) => entry.command.includes("smoke.pid"));
			expect(lost).toMatchObject({ state: "unknown" });
			expect(restart.model!.requests).toHaveLength(0);
			expect(host.db!.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries").all()).toEqual([]);
			await restart.sendCaptain("Report the lost background work", "smoke_opening");
			await waitUntil(() => restart.model!.requests.some((call) => call.request.input.some((item) => (item.text ?? "").includes("was lost"))),
				"the lost-command notice", { timeoutMs: 20_000 });
			await waitUntil(async () => (await restart.turns()).every((turn) => turn.status === "completed"), "Captain idle", { timeoutMs: 20_000 });
			expect((await restart.turns()).length).toBe(2);
			restart.assertSound();
			expect(isAlive(commandPid!)).toBe(true);
		});
	});

	it("restart fixture: when a scenario fails, cleanup still stops the command its killed host left running, process group included", async () => {
		let left: { pid: number; pgid: number } | undefined;
		await expect(withRestartHost("failing_after_command", async (restart) => {
			restart.startChild();
			try {
				await restart.waitForEvent("never-emitted");
			} finally {
				left = restart.recordedCommands().find((command) => command.name === "left");
			}
		})).rejects.toThrow(/planned scenario failure/);
		expect(left).toBeDefined();
		expect(left!.pgid).toBeGreaterThan(0);
		expect(isAlive(left!.pid)).toBe(false);
	});

	it("restart fixture: SIGTERM closes the host through close() and exits 0", async () => {
		await withRestartHost("smoke_close", async (restart) => {
			restart.startChild();
			await restart.waitForEvent("captain_done");
			restart.signalChild("SIGTERM");
			expect(await restart.waitForChildExit()).toEqual({ code: 0, signal: null });
			expect(restart.events().map((event) => event.kind)).toContain("close_succeeded");
			const host = await restart.startNextHost(() => ({ text: "again" }));
			expect(host.db!.sqlite.prepare("SELECT status FROM turns").all()).toEqual([{ status: "completed" }]);
			restart.assertSound();
		});
	});
});
