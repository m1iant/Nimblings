import { afterEach, describe, expect, it } from "vitest";

import { postSessionKillRetryRoute, postSessionStopRoute } from "../../../../../server";
import { readSessionPageStopActions } from "../../../../../server/sessions/sessionStopCommands";
import { killProgressView } from "../../../../../webUI/sessions/sessionStopView";
import { killBody, openKillHarness, stepResults, type KillHarness } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

// What a Kill's Retry answers, and what the cleanup's
// fallback records when its own writes fail. Clock: 2030-01-01 (the Session clock stamps everything).

let current: KillHarness | undefined;
afterEach(() => { current?.dispose(); current = undefined; });
async function harness(): Promise<KillHarness> { current = await openKillHarness(); return current; }
const kill = (h: KillHarness, id: string) => postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody(id));
const retry = async (h: KillHarness, id: string) => (await postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: h.killAction().stop_action_id }, { client_command_id: id, payload: { requested_by: { actor_id: "actor_captain" } } })).body as Record<string, unknown>;

/**
 * Makes the writes (`db.transaction`) after `armOn` throw: the ones numbered in `failing` (counted from 1 once armed), or, with `from`,
 * every one from that number on until `heal()` is called (a disk that stays full).
 */
function failWrites(h: KillHarness, options: { failing?: number[]; from?: number }, armOn: "first_abort" | "first_stop") {
	const db = h.world.db as unknown as { transaction: (work: never) => unknown };
	const real = db.transaction.bind(db);
	let armed = false;
	let healed = false;
	let seen = 0;
	if (armOn === "first_stop") {
		const controller = h.context.shellProcessController as unknown as { stop: (input: never) => Promise<unknown> };
		const realStop = controller.stop.bind(controller);
		controller.stop = async (input) => { const result = await realStop(input); armed = true; return result; };
	} else {
		const captainService = h.context.captainInteractionService as unknown as { abortFencedTurn: (turnId: string) => boolean };
		const realAbort = captainService.abortFencedTurn.bind(captainService);
		captainService.abortFencedTurn = (turnId) => { armed = true; return realAbort(turnId); };
	}
	db.transaction = (work) => {
		if (armed && !healed) {
			seen += 1;
			if (options.failing?.includes(seen) || (options.from !== undefined && seen >= options.from)) throw new Error("disk full");
		}
		return real(work as never);
	};
	return { heal: () => { healed = true; } };
}

describe("RV4 item 6: what a Retry of a Kill answers (Codex N1)", () => {
	it("a disk that stays full: Retry answers `still_stalled`, never a green `nothing to retry`; once the disk is fine Retry finishes the Kill and says what it did", async () => {
		const h = await harness();
		// Once armed (after the first command was stopped) a command's stop writes its facts and then its step: 1, 2 for the first command, 3, 4 for the second.
		const disk = failWrites(h, { from: 4 }, "first_stop");
		await kill(h, "kill_disk_full");
		await h.settle();
		expect(h.killAction().phase).toBe("recorded");
		const [refA, refB] = h.killAction().scope.process_refs as [string, string];
		// Still broken: the retry runs the cleanup, which cannot write, so the Kill stays recorded and the answer says so.
		const stuck = await retry(h, "retry_disk_full");
		expect(stuck).toMatchObject({ status: "retry_started", outcome: "still_stalled", phase: "recorded" });
		expect(stuck.steps_attempted).toEqual([]);
		expect(readSessionPageStopActions(h.context)[0]).toMatchObject({ phase: "recorded", cleanup_state: "stalled" });
		// The disk is fine again.
		disk.heal();
		const done = await retry(h, "retry_disk_fine");
		await h.settle();
		expect(done).toMatchObject({ status: "retry_started", outcome: "completed", unresolved: 0 });
		expect(done.steps_attempted).toEqual(expect.arrayContaining([`process:${refB}`, "reminders", "complete"]));
		expect(done.steps_attempted).not.toContain(`process:${refA}`);
		expect(done.retried).toBe(1);
		expect(h.killAction().phase).toBe("completed");
	});

	it("only the reminders and the completion were left: the Retry did that work and says so, instead of `nothing to retry`", async () => {
		const h = await harness();
		// Writes once armed: each command's facts and step are 1, 2 and 3, 4; the reminders and completion are 5 and the fallback's 6.
		failWrites(h, { failing: [5, 6] }, "first_stop");
		await kill(h, "kill_only_tail");
		await h.settle();
		expect(h.killAction().phase).toBe("recorded");
		const processSteps = h.killAction().steps.filter((step) => step.step_key.startsWith("process:"));
		expect(processSteps).toHaveLength(2);
		const body = await retry(h, "retry_only_tail");
		await h.settle();
		expect(body).toMatchObject({ status: "retry_started", outcome: "completed", phase: "completed", retried: 0, unresolved: 0 });
		expect(body.steps_attempted).toEqual(["reminders", "complete"]);
		expect(h.killAction().phase).toBe("completed");
	});

	it("a command that still does not stop: the Retry answers `still_failed` with what is left, not an ok", async () => {
		const h = await harness();
		const [ref] = [h.sw.captainShell.processRef];
		h.modes.set(ref, "fail");
		await kill(h, "kill_still_failing");
		await h.settle();
		expect(h.killAction().phase).toBe("completed_with_failures");
		const body = await retry(h, "retry_still_failing");
		expect(body).toMatchObject({ status: "retry_started", outcome: "still_failed", retried: 1, unresolved: 1 });
		expect(body.steps_attempted).toEqual([`process:${ref}`]);
		// Let it stop: the next Retry finishes it.
		h.modes.delete(ref);
		expect(await retry(h, "retry_now_works")).toMatchObject({ outcome: "completed", retried: 1, unresolved: 0 });
	});
});

describe("RV4 item 7: the fallback records what really happened before a write failed (Codex N2)", () => {
	it("a command already stopped when its step could not be written: the step says it stopped, not `did not try`; the command never reached says `not_attempted`", async () => {
		const h = await harness();
		failWrites(h, { failing: [2] }, "first_stop");
		await kill(h, "kill_stop_then_write_fails");
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed_with_failures");
		const [first, second] = action.scope.process_refs as [string, string];
		expect(h.log.filter((entry) => entry.startsWith("stop:")).map((entry) => entry.split(":")[1])).toEqual([first]);
		const steps = Object.fromEntries(action.steps.map((step) => [step.step_key, step]));
		expect(steps[`process:${first}`]!.result).toBe("done");
		expect(steps[`process:${first}`]!.detail).toMatchObject({ reason: "cleanup_write_failed", stop_called: true });
		expect((steps[`process:${first}`]!.detail as Record<string, unknown>).not_attempted).toBeUndefined();
		expect(steps[`process:${second}`]!.result).toBe("failed");
		expect(steps[`process:${second}`]!.detail).toMatchObject({ code: "cleanup_write_failed", not_attempted: true });
	});

	it("a stop that failed and whose step could not be written: the real failure is kept, with the note that the write failed too", async () => {
		const h = await harness();
		h.modes.set(h.sw.captainShell.processRef, "fail");
		h.modes.set(h.sw.adaShell.processRef, "fail");
		// A stop that fails writes no end confirmation, so the first write once armed is the step's.
		failWrites(h, { failing: [1] }, "first_stop");
		await kill(h, "kill_failed_stop_then_write_fails");
		await h.settle();
		const action = h.killAction();
		const first = h.log.find((entry) => entry.startsWith("stop:"))!.split(":")[1]!;
		const step = action.steps.find((entry) => entry.step_key === `process:${first}`)!;
		expect(step.result).toBe("failed");
		expect(step.detail).toMatchObject({ code: "shell_process_kill_failed", stop_called: true, write_failed: true });
		expect((step.detail as Record<string, unknown>).not_attempted).toBeUndefined();
	});

	it("a Turn the host did not run is `not_running` without `aborted_in_memory`; one it did abort keeps its `done` with the flag", async () => {
		const h = await harness();
		// Captain's host service reports it never ran the Captain Turn (false); Ada's and the Nimbling's Turns are aborted by the Agent runtime.
		const captainService = h.context.captainInteractionService as unknown as { abortFencedTurn: (turnId: string) => boolean };
		captainService.abortFencedTurn = (turnId) => { h.log.push(`abort_captain:${turnId}`); return false; };
		failWrites(h, { failing: [1] }, "first_abort");
		await kill(h, "kill_turn_not_running");
		await h.settle();
		const action = h.killAction();
		const turnSteps = action.steps.filter((step) => step.step_key.startsWith("turn:"));
		expect(turnSteps).toHaveLength(3);
		const captainStep = turnSteps.find((step) => step.step_key === `turn:${h.sw.captainTurn}`)!;
		expect(captainStep.result).toBe("not_running");
		expect(captainStep.detail).toMatchObject({ reason: "cleanup_write_failed" });
		expect((captainStep.detail as Record<string, unknown>).aborted_in_memory).toBeUndefined();
		for (const step of turnSteps.filter((entry) => entry !== captainStep)) {
			expect(step.result, step.step_key).toBe("done");
			expect(step.detail, step.step_key).toMatchObject({ reason: "cleanup_write_failed", aborted_in_memory: true });
		}
		expect(Object.keys(stepResults(action))).toContain(`turn:${h.sw.captainTurn}`);
	});
});

// The host's result of stopping a command and whether the end confirmation was written are kept apart.
describe("RV5 item 5: a command the host stopped whose end confirmation could not be written (Codex N1)", () => {
	const stopsOf = (h: KillHarness, ref: string) => h.log.filter((entry) => entry.startsWith(`stop:${ref}:`)).length;

	it("two confirmation writes in a row fail and the step write recovers: one signal, no `shell_process_kill_failed`, and the page says to check, not that the host still holds it", async () => {
		const h = await harness();
		// Once armed (after the first signal): the first confirmation write is 1. Old code signalled again and the second confirmation write (2) failed too.
		failWrites(h, { failing: [1, 2] }, "first_stop");
		await kill(h, "kill_confirmation_fails");
		await h.settle();
		const action = h.killAction();
		const first = h.log.find((entry) => entry.startsWith("stop:"))!.split(":")[1]!;
		expect(stopsOf(h, first)).toBe(1);
		const step = action.steps.find((entry) => entry.step_key === `process:${first}`)!;
		expect(step.detail).not.toMatchObject({ code: "shell_process_kill_failed" });
		expect(step.detail).toMatchObject({ code: "end_confirmation_not_written", host_stopped: true });
		const view = killProgressView(action as never)!;
		const failure = view.failures.find((entry) => entry.ref === first)!;
		expect(failure.reason).not.toMatch(/did not stop|host still holds/u);
		expect(failure.reason).toMatch(/could not be written down|check/iu);
	});

	it("a single confirmation write failure does not send a second signal either; Retry then writes the confirmation without any signal", async () => {
		const h = await harness();
		const disk = failWrites(h, { failing: [1] }, "first_stop");
		await kill(h, "kill_confirmation_fails_once");
		await h.settle();
		const first = h.log.find((entry) => entry.startsWith("stop:"))!.split(":")[1]!;
		expect(stopsOf(h, first)).toBe(1);
		disk.heal();
		const signalsBefore = h.log.filter((entry) => entry.startsWith("stop:")).length;
		const body = await retry(h, "retry_confirmation_write");
		await h.settle();
		expect(body).toMatchObject({ status: "retry_started", outcome: "completed", unresolved: 0 });
		expect(h.log.filter((entry) => entry.startsWith("stop:")).length).toBe(signalsBefore);
		const step = h.killAction().steps.filter((entry) => entry.step_key === `process:${first}`).at(-1)!;
		expect(step.result).toBe("already_ended");
	});

	it("a command the host no longer holds: nothing is signalled, `stop_called` is false, and a failed confirmation write is `end_confirmation_not_written`, not a failed stop", async () => {
		const h = await harness();
		const snapshots = h.context.shellProcessController as unknown as { snapshot?: (ref: string) => unknown };
		const realSnapshot = snapshots.snapshot?.bind(snapshots);
		// The first command of the Kill's list is the one the host no longer holds.
		const ref0 = h.sw.captainShell.processRef < h.sw.adaShell.processRef ? h.sw.captainShell.processRef : h.sw.adaShell.processRef;
		snapshots.snapshot = (ref: string) => (ref === ref0 ? undefined : realSnapshot?.(ref));
		// Once armed (the Turns were told): the confirmation write of the command the host no longer holds is the second write.
		failWrites(h, { failing: [2] }, "first_abort");
		await kill(h, "kill_stop_called_behavior");
		await h.settle();
		const step = h.killAction().steps.filter((entry) => entry.step_key === `process:${ref0}`).at(-1)!;
		expect(h.log.some((entry) => entry.startsWith(`stop:${ref0}:`))).toBe(false);
		expect(step.detail).toMatchObject({ code: "end_confirmation_not_written", stop_called: false });
		expect(step.detail).not.toMatchObject({ code: "shell_process_kill_failed" });
	});
});
