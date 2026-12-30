import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { postCaptainUserMessageRoute, startNimblingsServer, type StartedNimblingsServer } from "../../../../../server";
import { RestartModelAdapter } from "../../../../support/fixtures/server/restartHostModel.support";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";

describe("long reminder across a real host close and reopen", () => {
	it("arms the stored seven-day due time with the remaining delay and fires once", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-long-reminder-"));
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		const globalDir = join(root, "global");
		mkdirSync(globalDir, { recursive: true });
		writeFileSync(join(globalDir, "config.json"), "{}");
		let now = Date.parse("2030-01-01T00:00:00.000Z");
		let host: StartedNimblingsServer | undefined;
		const resources: Array<{ url: string; db: string }> = [];
		const timers: Array<{ delay: number; fire(): void }> = [];
		const nativeSetTimeout = globalThis.setTimeout;
		const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
			const timer = nativeSetTimeout(callback, delay, ...args);
			if (delay && delay >= 86_400_000) timers.push({ delay, fire: () => { clearTimeout(timer); callback(...args); } });
			return timer;
		});
		const start = async (adapter: RestartModelAdapter) => {
			const started = await startNimblingsServer({
			workspaceRoot: workspace, sessionId: "long_reminder", port: 0,
			liveProviderCalls: false, generateSessionTitles: false,
			globalConfigPath: join(globalDir, "config.json"), skillUserHome: join(root, "home"),
			modelAdapters: [adapter], model: { provider_id: "fake", model_id: "long-reminder" }, graphGeneratorModel: { provider_id: "fake", model_id: "long-reminder" },
			now: () => new Date(now).toISOString(),
			});
			resources.push({ url: started.url, db: started.db.session.db_path });
			return started;
		};
		try {
			const first = new RestartModelAdapter((call) => call.turnRequest === 1
				? { tools: [{ tool_call_id: "set_long", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 604800, note: "check the external job" } }] }
				: { text: "I set a seven-day reminder." });
			host = await start(first);
			expect((await postCaptainUserMessageRoute(host.context, { sessionId: host.sessionId }, {
				client_command_id: "set_seven_days", payload: { message_text: "Check the external job in seven days.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			})).body).toMatchObject({ status: "completed" });
			const reminder = host.db.sqlite.prepare("SELECT reminder_id, due_at, outcome FROM reminders").get() as { reminder_id: string; due_at: string; outcome: string | null } | null;
			expect(reminder).not.toBeNull();
			expect(reminder!.due_at).toBe("2030-01-08T00:00:00.000Z");
			expect(timers.some((timer) => timer.delay === 604_800_000)).toBe(true);
			await host.close(); host = undefined;

			now += 6 * 86_400_000;
			timers.length = 0;
			const next = new RestartModelAdapter(() => ({ text: "I checked the external job." }));
			host = await start(next);
			expect(host.db.sqlite.prepare("SELECT due_at, outcome FROM reminders").get()).toEqual({ due_at: reminder!.due_at, outcome: null });
			expect(next.requests).toHaveLength(0);
			const armed = timers.find((timer) => timer.delay === 86_400_000);
			expect(armed).toBeDefined();
			now = Date.parse(reminder!.due_at) - 1;
			armed!.fire();
			expect(host.db.sqlite.prepare("SELECT outcome FROM reminders").get()).toEqual({ outcome: null });
			expect(next.requests).toHaveLength(0);
			now += 1;
			armed!.fire();
			// plan-4 §1/§2: firing survives reopen, but notification waits for a real opening.
			expect(host.db.sqlite.prepare("SELECT outcome FROM reminders").get()).toEqual({ outcome: "fired" });
			expect(next.requests).toHaveLength(0);
			expect(host.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 0 });
			expect((await postCaptainUserMessageRoute(host.context, { sessionId: host.sessionId }, {
				client_command_id: "open_after_reopen", payload: { message_text: "Check now.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			})).body).toMatchObject({ status: "completed" });
			await waitUntil(() => next.requests.length === 1 && Boolean(host!.db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id='conversation_captain' AND turn_ordinal=2 AND status='completed'").get()), "the user opening with the long reminder", { timeoutMs: 15_000 });
			expect(host.db.sqlite.prepare("SELECT outcome, due_at FROM reminders").get()).toEqual({ outcome: "fired", due_at: reminder!.due_at });
			expect(host.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 1 });
			await host.close(); host = undefined;
			const final = new RestartModelAdapter(() => ({ text: "No duplicate." }));
			host = await start(final);
			expect(final.requests).toHaveLength(0);
			expect(host.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 1 });
		} finally {
			let closed = false;
			try { await host?.close(); closed = true; } finally {
				timerSpy.mockRestore(); rmSync(root, { recursive: true, force: true });
				console.info("long-reminder owned resources", JSON.stringify({ pid: process.pid, root, resources, closed }));
			}
		}
	}, testTime(90_000));
});
