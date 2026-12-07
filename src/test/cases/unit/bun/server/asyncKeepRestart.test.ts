import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postShellProcessStopRoute, readSessionPage } from "../../../../../server";
import { submitSessionStop } from "../../../../../storage";
import { resumeRecoveredCaptainAndAgentWork, runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import type { ModelToolCall } from "../../../../../model";
import { waitUntil } from "../../../../support/common/wait";
import {
	AsyncKeepWorld, createKeepShellStopControl, keepPidAlive, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

// "Keep" cells of async-behavior-table.md section 3.1 that involve the host going away (E3 normal close, E4 restart after a hard
// kill) or a stop that does not settle (E5). The host is simulated without production hooks:
//  - E4 "same-database copy": the database of a running world is exported (VACUUM INTO) while a model call or command is in
//    flight, startup recovery runs on the copy and a new runtime is built on it; the original world is released and closed
//    normally. This is a simulation of a hard kill, named so in each title; it says nothing about the killed process itself.
//  - E5 stop failures come from the existing shell process controller seam (fail mode), not from a process that resists SIGKILL.
// External results only: the Turns and their states, Items on the conversation page, the Processes page, the requests the fake
// model received. Every world ends with the async invariant check.

const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const statuses = async (world: AsyncKeepWorld, conversation = "conversation_captain") => (await world.turns(conversation)).map((turn) => turn.status);
/** What the product host does after startup recovery, in its order: resume recovered work, then the startup deliveries and kicks. */
async function startLikeTheHost(world: AsyncKeepWorld): Promise<void> {
	await resumeRecoveredCaptainAndAgentWork(world.context, world.recovery);
	await runCaptainStartupDeliveries(world.context);
}

describe("async keep E4: restart after a hard kill (same-database copy)", () => {
	it("async keep E4/R6 (same-database copy): a foreground command cut by the restart leaves its Turn interrupted without Resume", async () => {
		await withAsyncKeepWorld({
			tag: "e4-r6",
			// Short: the original world's normal close does not stop Captain's foreground command (K13), it waits for it.
			script: (call) => call.turnRequest === 1 ? { tools: [shell("fg", "sh -c 'sleep 2'")] } : { text: "after the command" },
		}, async (world) => {
			const message = world.sendCaptain("run a long command");
			await waitUntil(async () => (await statuses(world))[0] === "waiting_tool",
				"the Turn waiting on its foreground command", { timeoutMs: 15_000 });
			const copy = await world.snapshotAndRecover();
			// Start the copy as the host would: resume recovered work, the startup deliveries and the queue kicks; then let it settle.
			await startLikeTheHost(copy);
			await copy.waitForCaptainIdle();
			await copy.waitForAgentsIdle();
			const [turn] = await copy.turns();
			expect(turn).toMatchObject({ status: "interrupted" });
			// The page offers Resume only through retryable_interrupted_turn_id; a Turn cut on a foreground tool has none.
			expect((await copy.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			// Nothing ran that Turn again: the copy's model got no request at all.
			expect(copy.model.requests).toEqual([]);
			void message.catch(() => undefined);
		});
	});

	it("async keep E4/R7 (same-database copy): a background command lost by the restart shows as unknown, and Captain's already completed Turn stays completed", async () => {
		await withAsyncKeepWorld({
			tag: "e4-r7",
			script: (call) => call.turnRequest === 1 && call.index === 0
				? { tools: [shell("bg", "sh -c 'sleep 30'", { mode: "background" })] }
				: { text: "runs in the background" },
		}, async (world) => {
			await world.sendCaptain("start a long job");
			await waitUntil(async () => (await statuses(world)).join() === "completed", "the Captain Turn", { timeoutMs: 15_000 });
			const copy = await world.snapshotAndRecover((call) => ({ text: keepRequestText(call).includes("was lost") ? "noted the loss" : "ok" }));
			expect(await statuses(copy)).toEqual(["completed"]);
			// Only this branch is covered: whether a Turn still open at the restart is left uninterrupted by the loss is not.
			const page = await copy.processes();
			if (page.status !== "ok") throw new Error(JSON.stringify(page));
			const lost = page.processes.find((entry) => entry.command.includes("sleep 30"));
			expect(lost).toMatchObject({ state: "unknown" });
		});
	});
});

describe("async keep E5: stops that do not settle", () => {
	it("async keep E5/R7: a background command whose stop fails is shown as stop failed and can be stopped again", async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({
			tag: "e5-r7",
			stopControl: control,
			script: (call) => call.index === 0 ? { tools: [shell("bg", "echo $$ > e5.pid; sleep 30", { mode: "background" })] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("start a long job");
			await waitUntil(async () => (await statuses(world)).join() === "completed", "the Captain Turn", { timeoutMs: 15_000 });
			const pidFile = join(world.db.session.project_root, "e5.pid");
			await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the command's pid", { timeoutMs: 15_000 });
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			const entry = async () => {
				const page = await world.processes();
				if (page.status !== "ok") throw new Error(JSON.stringify(page));
				const found = page.processes.find((process) => process.command.includes("e5.pid"));
				if (!found) throw new Error(`The process is not on the Processes page: ${JSON.stringify(page.processes)}`);
				return found;
			};
			const processRef = (await entry()).process_ref;
			control.modes.set(processRef, "fail");
			const failed = await postShellProcessStopRoute(world.context, { sessionId: world.context.sessionId, operationId: processRef }, killBody("e5_r7_stop"));
			expect(failed.body).toMatchObject({ status: "failed", error: { code: "shell_process_kill_failed" } });
			expect(await entry()).toMatchObject({ state: "stop_failed", can_stop: true });
			expect(keepPidAlive(pid)).toBe(true);
			control.modes.delete(processRef);
			const again = await postShellProcessStopRoute(world.context, { sessionId: world.context.sessionId, operationId: processRef }, killBody("e5_r7_stop_again"));
			expect(again.body).toMatchObject({ status: "completed" });
			await waitUntil(() => !keepPidAlive(pid), "the command really gone", { timeoutMs: 15_000 });
			await waitUntil(async () => (await entry()).end_confirmation === "stop_succeeded", "the stop confirmed", { timeoutMs: 15_000 });
			expect(await entry()).toMatchObject({ state: "stopped", end_confirmation: "stop_succeeded" });
		});
	});
});

describe("async keep E4: reminders across a hard kill (same-database copy)", () => {
	it("async keep E4/R9 (same-database copy): a reminder that came due while the host was down fires on start and says it is late", async () => {
		await withAsyncKeepWorld({
			tag: "e4-r9",
			script: (call) => call.index === 0
				? { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "REMIND-NINE" } }] }
				: { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("remind me");
			await waitUntil(async () => (await statuses(world)).join() === "completed", "the Captain Turn", { timeoutMs: 15_000 });
			// The due time as the reminder_set call answered it to the model.
			const due = /"due_at":"([^"]+)"/.exec(keepRequestText(world.model.requests[1]!))?.[1];
			expect(due).toBeDefined();
			// The copy starts two minutes later than the original's clock: the reminder's time passed while the host was down.
			world.clock.advanceBy(120_000);
			const copy = await world.snapshotAndRecover();
			// Uses two internal start functions (start.ts) to run the host's startup order; there is no public entry for it.
			await startLikeTheHost(copy);
			await waitUntil(() => copy.model.requests.some((call) => call.turnRequest === 1 && keepRequestText(call).includes("REMIND-NINE")), "the late reminder told", { timeoutMs: 15_000 });
			const notice = copy.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("REMIND-NINE"))!;
			const input = notice.request.input.map((item) => item.text ?? "").find((text) => text.includes("REMIND-NINE") && text.includes("[Runtime notice"));
			expect(input).toContain(`It was due at ${due} and is delivered late (the runtime was not watching this session at that time (for example the host was stopped)).`);
		});
	});
});

describe("async keep G4: a Kill whose cleanup the host never finished (same-database copy)", () => {
	it("async keep G4 cleanup, restart (same-database copy): the next start finishes the Kill first; the command not reached is unknown_after_restart, the Turn not_running", async () => {
		await withAsyncKeepWorld({
			tag: "g4-restart",
			script: (call) => call.index === 0 ? { tools: [shell("bg", "echo $$ > g4r.pid; sleep 30", { mode: "background" })] } : { text: "ok" },
		}, async (world) => {
			await world.sendCaptain("start a long job");
			await waitUntil(async () => (await statuses(world)).join() === "completed", "the first Turn", { timeoutMs: 15_000 });
			const pidFile = join(world.db.session.project_root, "g4r.pid");
			await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the command's pid", { timeoutMs: 15_000 });
			const running = world.model.holdRequest((call) => call.turnRequest === 1 && keepRequestText(call).includes("SECOND"));
			const second = world.sendCaptain("SECOND");
			const heldTurnId = (await running.entered).turnId!;
			// The Kill is written and the host dies before its cleanup: only the Kill's own transaction ran. (The original world's own
			// cleanup is never started, so its database keeps the Kill recorded; that is the state the copy is taken from.)
			const killed = submitSessionStop(world.db, { kind: "kill", client_command_id: "g4_restart_kill", requested_by: { kind: "user" }, now: world.now() });
			if (killed.kind !== "applied") throw new Error(JSON.stringify(killed));
			const action = killed.action;
			expect(action.phase).toBe("recorded");
			// The copy goes through the host's own startup sequence (runProductSessionStartupSequence): it finishes the Kill it did not
			// complete, then startup recovery; then resume and deliveries. The order itself is also pinned by session-kill-restart.test.ts.
			const copy = await world.snapshotAndRecover(() => ({ text: "after the restart" }));
			await startLikeTheHost(copy);
			await copy.waitForCaptainIdle();
			await copy.waitForAgentsIdle();
			const page = await readSessionPage(copy.context);
			if (page.status !== "ok") throw new Error(JSON.stringify(page));
			const shown = (page as { stop_actions?: Array<{ stop_action_id: string; phase: string; steps: Array<{ step_key: string; result: string }> }> }).stop_actions!
				.find((entry) => entry.stop_action_id === action.stop_action_id)!;
			expect(shown.phase).toBe("completed_with_failures");
			const result = (key: string) => shown.steps.find((step) => step.step_key === key)?.result;
			// The loops below check what the Kill's scope lists; pin the scope so they cannot run zero times.
			expect(action.scope.process_refs).toHaveLength(1);
			expect(action.scope.turn_ids).toContain(heldTurnId);
			for (const processRef of action.scope.process_refs) expect(result(`process:${processRef}`)).toBe("unknown_after_restart");
			for (const turnId of action.scope.turn_ids) expect(result(`turn:${turnId}`)).toBe("not_running");
			expect(result("reminders")).toBe("done");
			// The Session is free again on the copy: a real input opens a Turn and completes.
			await copy.sendCaptain("AFTER");
			await waitUntil(async () => (await statuses(copy)).at(-1) === "completed" && (await statuses(copy)).length === 3, "a Turn after the restart", { timeoutMs: 15_000 });
			// G4/R7 after the restart: the command the restart could not confirm stopped is not told on its own; the summary, its own
			// input Item of the real input's request, names it as not confirmed stopped.
			const [processRef] = action.scope.process_refs;
			const after = copy.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("AFTER"))!;
			const summary = after.request.input.find((item) => item.text.startsWith(`Session Kill requested`))?.text ?? "";
			expect(summary).toContain(`Background commands stopped: ${processRef}.`);
			expect(summary).toContain(`Not confirmed stopped: ${processRef} (unknown_after_restart).`);
			// The summary lifted the hold; once the runtimes are idle there is still no notice for the command and no new Turn.
			await copy.waitForCaptainIdle();
			await copy.waitForAgentsIdle();
			expect(await statuses(copy)).toHaveLength(3);
			expect(copy.model.requests.flatMap((call) => call.request.input).filter((item) => item.text.startsWith("[Runtime notice"))).toEqual([]);
			// The original world keeps the Kill it never finished; its check says so, as undecidable, not as a violation.
			world.expectedSoundness = { undecidable: [{ invariant: 4, code: "kill_cleanup_incomplete", subject_id: action.stop_action_id }] };
			running.release();
			await second.catch(() => undefined);
		});
	});
});
