import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute, readSessionPage } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { postSessionKillRetryRoute } from "../../../../../server/sessions/sessionStopCommands";
import type { ModelToolCall } from "../../../../../model";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, createKeepShellStopControl, keepPidAlive, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

// "Keep" cells of async-behavior-table.md section 3.3, G4 (the Session-wide Kill) and the table "after each cleanup step fails":
// the current behavior, by external results only (Turns and their states, the requests the fake model received, the Processes
// page, live pids, the Kill and Retry answers). A command that cannot be stopped is the existing shell process controller seam
// in fail mode, not a process that resists SIGKILL. Every world ends with the async invariant check.

const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 });
const statuses = async (world: AsyncKeepWorld) => (await world.turns()).map((turn) => turn.status);
const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const kill = (world: AsyncKeepWorld, id: string) =>
	postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody(id));
/** The newest Stop or Kill action as the Session page shows it. */
async function latestAction(world: AsyncKeepWorld) {
	const page = await readSessionPage(world.context);
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	return (page as { stop_actions?: Array<{ stop_action_id: string; phase: string; steps: Array<{ step_key: string; result: string }> }> }).stop_actions?.[0];
}
const killComplete = async (world: AsyncKeepWorld) => {
	const phase = (await latestAction(world))?.phase;
	return phase === "recorded" ? undefined : phase;
};
async function processEntry(world: AsyncKeepWorld, needle: string) {
	const page = await world.processes();
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	const found = page.processes.find((entry) => entry.command.includes(needle));
	if (!found) throw new Error(`No process with ${needle} on the Processes page`);
	return found;
}
const pidCommand = (name: string) => `echo $$ > ${name}.pid; sleep 30`;
async function pidOf(world: AsyncKeepWorld, name: string): Promise<number> {
	const file = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", `${name} pid`);
	return Number(readFileSync(file, "utf8").trim());
}

describe("async keep G4: the Session-wide Kill", () => {
	it("async keep G4/R6: a foreground command ends with its Turn; it is not one of the Kill's process steps", async () => {
		await withAsyncKeepWorld({
			tag: "g4-r6",
			script: (call) => call.index === 0 ? { tools: [shell("fg", pidCommand("g4fg"))] } : { text: "ok" },
		}, async (world) => {
			const sent = world.sendCaptain("run");
			const pid = await pidOf(world, "g4fg");
			expect((await kill(world, "g4_r6_kill")).body).toMatchObject({ status: "applied" });
			await sent.catch(() => undefined);
			await until(async () => (await killComplete(world)) !== undefined, "the Kill cleanup completed");
			expect(await killComplete(world)).toBe("completed");
			await until(() => !keepPidAlive(pid), "the foreground command gone");
			expect(await statuses(world)).toEqual(["cancelled"]);
			expect((await latestAction(world))!.steps.filter((step) => step.step_key.startsWith("process:"))).toEqual([]);
		});
	});

	it("async keep G4/R9, G4/R13: a pending reminder is removed and never told, and the next real input's summary counts it", async () => {
		await withAsyncKeepWorld({
			tag: "g4-r9",
			script: (call) => call.index === 0
				? { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "KILLED-REMINDER" } }] }
				: { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("remind me");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			expect((await kill(world, "g4_r9_kill")).body).toMatchObject({ status: "applied" });
			await until(async () => (await killComplete(world)) === "completed", "the Kill cleanup completed");
			world.clock.advanceBy(120_000);
			checkCaptainReminders(world.context);
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(world.model.requests.some((call) => keepRequestText(call).includes("[Runtime notice"))).toBe(false);
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world)).join() === "completed,completed", "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"))!;
			// The summary counts the reminder and does not carry its note (the note shows only in the history of the call that set it).
			// The summary is its own input Item of that request.
			const summary = next.request.input.find((item) => item.text.startsWith("Session Kill requested"))?.text ?? "";
			expect(summary).toContain("Reminders removed: 1.");
			expect(summary).not.toContain("KILLED-REMINDER");
		});
	});

	it("async keep G4/R9 (came due and already told): a delivered reminder keeps its outcome under the Kill; only the pending one is removed and counted", async () => {
		const reminder = (id: string, delay: number, note: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delay, note } });
		await withAsyncKeepWorld({
			tag: "g4-r9-due",
			script: (call) => call.index === 0 ? { tools: [reminder("early", 60, "EARLY"), reminder("late", 600, "LATE")] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("remind me twice");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			const reminders = async () => new Map((await world.tools()).flatMap((row) => row.reminder ? [[row.reminder.note, row.reminder] as const] : []));
			const early = (await reminders()).get("EARLY")!;
			const late = (await reminders()).get("LATE")!;
			world.clock.advanceBy(61_000);
			checkCaptainReminders(world.context);
			await until(async () => (await statuses(world)).join() === "completed,completed", "the early reminder told");
			const dueState = (await reminders()).get("EARLY")!.state;
			// Its notice Turn has completed, so it is delivered; that is the branch covered here.
			expect(dueState).toBe("delivered");
			expect((await kill(world, "g4_r9_due_kill")).body).toMatchObject({ status: "applied" });
			await until(async () => (await killComplete(world)) === "completed", "the Kill cleanup completed");
			const after = await reminders();
			expect(after.get("EARLY")).toMatchObject({ reminder_id: early.reminder_id, state: dueState });
			expect(after.get("LATE")).toMatchObject({ reminder_id: late.reminder_id, state: "cancelled" });
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world)).at(-1) === "completed" && (await statuses(world)).length === 3, "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"))!;
			const summary = next.request.input.find((item) => item.text.startsWith("Session Kill requested"))?.text ?? "";
			expect(summary).toContain("Reminders removed: 1.");
		});
	});

	it("async keep G4/R9 (came due, its notice Turn still running): the Kill ends that Turn, the reminder stays fired, and it is told once after the summary", async () => {
		await withAsyncKeepWorld({
			tag: "g4-r9-due-untold",
			script: (call) => call.index === 0 ? { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "DUE-UNTOLD" } }] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("remind me");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			const state = async () => (await world.tools()).find((row) => row.reminder)!.reminder!.state;
			// The reminder comes due; its notice Turn's model call is held, so the notice has not reached the model.
			const telling = world.model.holdRequest((call) => call.turnRequest === 1 && call.request.input.some((item) => item.text.startsWith("[Runtime notice")));
			world.clock.advanceBy(61_000);
			checkCaptainReminders(world.context);
			const told = await telling.entered;
			const firstNotice = told.request.input.find((item) => item.text.startsWith("[Runtime notice"))!.provenance!.ref;
			try {
				expect((await kill(world, "g4_r9_untold_kill")).body).toMatchObject({ status: "applied" });
			} finally { telling.release(); }
			await until(async () => (await killComplete(world)) !== undefined, "the Kill cleanup completed");
			expect(await killComplete(world)).toBe("completed");
			// The notice Turn is cancelled; the reminder is not removed, it stays fired (still owed).
			expect(await statuses(world)).toEqual(["completed", "cancelled"]);
			expect(await state()).toBe("fired");
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world))[2] === "completed", "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"))!;
			const summary = next.request.input.find((item) => item.text.startsWith("Session Kill requested"))?.text ?? "";
			expect(summary).toContain("Reminders removed: 0.");
			// Held until the summary is delivered: the real input's request carries no notice.
			expect(next.request.input.filter((item) => item.text.startsWith("[Runtime notice"))).toEqual([]);
			// Then it is told once: one more Turn, whose input is a new notice Item for this reminder; the cancelled Turn's Item is not reused.
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			const turns = await world.turns();
			expect(turns.map((turn) => turn.status)).toEqual(["completed", "cancelled", "completed", "completed"]);
			const retold = turns[3]!.input_item_id;
			expect(retold).not.toBe(firstNotice);
			const carrier = world.model.requests.find((call) => call.turnId === turns[3]!.turn_id)!;
			const item = carrier.request.input.find((entry) => entry.provenance?.ref === retold)!;
			expect(item.text.startsWith("[Runtime notice")).toBe(true);
			expect(item.text).toContain("DUE-UNTOLD");
			expect(world.model.requests.filter((call) => call.request.input.some((entry) => entry.provenance?.ref === firstNotice)).map((call) => call.turnId)).toEqual([told.turnId]);
			expect(await state()).toBe("delivered");
		});
	});

	it("async keep G4 Retry (the table lists still_running): a Retry while the cleanup is still stopping a command is refused by the route as running; the Kill completes on its own", async () => {
		// The case's own stop control holds the cleanup's stop of the command (a gate, not a time window); the stop itself is real.
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({
			tag: "g4-retry-running",
			stopControl: control,
			script: (call) => call.index === 0 ? { tools: [shell("bg", pidCommand("g4slow"), { mode: "background" })] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("start");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			const pid = await pidOf(world, "g4slow");
			const processRef = (await processEntry(world, "g4slow.pid")).process_ref;
			const held = control.gate(processRef);
			try {
				const killed = await kill(world, "g4_retry_running_kill");
				expect(killed.body).toMatchObject({ status: "applied" });
				const stopActionId = (killed.body as { action: { stop_action_id: string } }).action.stop_action_id;
				await held.entered;
				// Give the cleanup every chance to move on while its stop is held: it must still be running.
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(await killComplete(world)).toBeUndefined();
				const retry = (id: string) => postSessionKillRetryRoute(world.context, { sessionId: world.context.sessionId, stopActionId }, killBody(id));
				// The table lists still_running among Retry's answers; what the person gets is the route's refusal while the cleanup runs,
				// and that is the behavior kept (answers-keep.md, question 2). The still_running race inside the cleanup service is not built.
				expect((await retry("g4_retry_running_1")).body).toMatchObject({ status: "failed", code: "session_kill_cleanup_running" });
				held.release();
				await until(async () => (await killComplete(world)) !== undefined, "the Kill cleanup completed");
				expect(await killComplete(world)).toBe("completed");
				await until(() => !keepPidAlive(pid), "the command gone");
				expect((await retry("g4_retry_running_2")).body).toMatchObject({ status: "failed", code: "session_kill_nothing_to_retry" });
			} finally { held.release(); }
		});
	});

	it("async keep G4 cleanup: a command that cannot be stopped ends the Kill with failures, the Session is free, and Retry answers still_failed, completed, nothing_to_retry", async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({
			tag: "g4-retry",
			stopControl: control,
			script: (call) => call.index === 0 ? { tools: [shell("bg", pidCommand("g4bg"), { mode: "background" })] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("start");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			const pid = await pidOf(world, "g4bg");
			const processRef = (await processEntry(world, "g4bg.pid")).process_ref;
			control.modes.set(processRef, "fail");
			const killed = await kill(world, "g4_retry_kill");
			expect(killed.body).toMatchObject({ status: "applied" });
			const stopActionId = (killed.body as { action: { stop_action_id: string } }).action.stop_action_id;
			await until(async () => (await killComplete(world)) !== undefined, "the Kill cleanup completed");
			expect(await killComplete(world)).toBe("completed_with_failures");
			expect(keepPidAlive(pid)).toBe(true);
			// The Session is free again: a real input opens a Turn.
			await world.sendCaptain("FREE");
			await until(async () => (await statuses(world)).join() === "completed,completed", "a Turn after the Kill");
			const retry = (id: string) => postSessionKillRetryRoute(world.context, { sessionId: world.context.sessionId, stopActionId }, killBody(id));
			expect((await retry("g4_retry_1")).body).toMatchObject({ status: "retry_started", outcome: "still_failed" });
			expect(await processEntry(world, "g4bg.pid")).toMatchObject({ state: "stop_failed" });
			control.modes.delete(processRef);
			expect((await retry("g4_retry_2")).body).toMatchObject({ status: "retry_started", outcome: "completed" });
			await until(() => !keepPidAlive(pid), "the command gone after the Retry");
			expect((await retry("g4_retry_3")).body).toMatchObject({ status: "retry_started", outcome: "nothing_to_retry" });
		});
	});
});
