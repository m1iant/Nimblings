import { afterEach, describe, expect, it } from "vitest";

import { getSessionStopPreviewRoute, postSessionKillRetryRoute, postSessionStopRoute } from "../../../../../server";
import { readSessionStopAttention } from "../../../../../server/sessions/sessionStopAttention";
import { readSessionPageStopActions } from "../../../../../server/sessions/sessionStopCommands";
import { killBody, openKillHarness, stepResults, until, type KillHarness } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

// Clock: 2030-01-01 (the Session clock stamps everything).

let current: KillHarness | undefined;
afterEach(() => { current?.dispose(); current = undefined; });
async function harness(): Promise<KillHarness> { current = await openKillHarness(); return current; }
const kill = (h: KillHarness, id: string) => postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody(id));
const retry = (h: KillHarness, id: string) => postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: h.killAction().stop_action_id }, { client_command_id: id, payload: { requested_by: { actor_id: "actor_captain" } } });

/** Makes the nth write (a `db.transaction`) after `armOn` happens throw once each (a full disk, a busy file). */
function failWrites(h: KillHarness, failing: number[], armOn: "first_abort" | "first_stop") {
	const db = h.world.db as unknown as { transaction: (work: never) => unknown };
	const real = db.transaction.bind(db);
	let armed = false;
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
		if (armed) { seen += 1; if (failing.includes(seen)) throw new Error("disk full"); }
		return real(work as never);
	};
}

describe("RV3 item 1: a Kill the cleanup is still working on is told apart from one that stopped before it finished", () => {
	it("while the cleanup runs the Kill is `running` and a Retry is refused; once finished it carries no cleanup state", async () => {
		const h = await harness();
		const release = h.gateFlowAbort();
		const killing = kill(h, "kill_running_state");
		await until(() => h.log.some((entry) => entry.startsWith("flow_abort_start:")), "the Flow runtime's cleanup to begin");
		const [action] = readSessionPageStopActions(h.context);
		expect(action).toMatchObject({ kind: "kill", phase: "recorded", cleanup_state: "running" });
		expect(readSessionStopAttention(h.context).kills[0]).toMatchObject({ phase: "recorded", cleanup_state: "running" });
		const preview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "kill" });
		expect(preview.body).toMatchObject({ status: "ok", kill_in_progress: expect.anything() });
		expect((preview.body as { kill_stalled?: boolean }).kill_stalled).toBeUndefined();
		// Not retried concurrently.
		expect((await retry(h, "retry_while_running")).body).toMatchObject({ status: "failed", code: "session_kill_cleanup_running" });
		release();
		await killing;
		await h.settle();
		const [done] = readSessionPageStopActions(h.context);
		expect(done?.phase).toBe("completed");
		expect(done?.cleanup_state).toBeUndefined();
	});

	it("the cleanup's own failure write fails too: the Kill is `stalled` in the page's actions, the attention list and the preview, and Retry takes it up from the page's DTO", async () => {
		const h = await harness();
		failWrites(h, [2, 3], "first_stop");
		await kill(h, "kill_stalled_state");
		await h.settle();
		expect(h.killAction().phase).toBe("recorded");
		const [action] = readSessionPageStopActions(h.context);
		expect(action).toMatchObject({ kind: "kill", phase: "recorded", cleanup_state: "stalled" });
		expect(readSessionStopAttention(h.context).kills[0]).toMatchObject({ stop_action_id: action!.stop_action_id, cleanup_state: "stalled" });
		const preview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "kill" });
		expect(preview.body).toMatchObject({ status: "ok", kill_stalled: true });
		// The recovery entry the page offers is the same Retry route: it resumes the cleanup, and the Kill leaves `recorded`.
		expect((await retry(h, "retry_stalled")).body).toMatchObject({ status: "retry_started" });
		await h.settle();
		const [finished] = readSessionPageStopActions(h.context);
		expect(finished?.phase === "completed" || finished?.phase === "completed_with_failures").toBe(true);
		expect(finished?.cleanup_state).toBeUndefined();
		expect(readSessionStopAttention(h.context).kills.filter((entry) => entry.cleanup_state !== undefined)).toEqual([]);
	});
});

describe("RV3 item 1: a write failure before any command was asked says so, and the Turn steps say what the memory already did", () => {
	it("a failing first write: every command is failed `cleanup_write_failed` (never attempted); a Turn already aborted in memory is not recorded as not running", async () => {
		const h = await harness();
		failWrites(h, [1], "first_abort");
		await kill(h, "kill_first_write_fails");
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed_with_failures");
		expect(h.log.filter((entry) => entry.startsWith("stop:"))).toEqual([]);
		const processSteps = action.steps.filter((step) => step.step_key.startsWith("process:"));
		expect(processSteps.length).toBeGreaterThan(0);
		for (const step of processSteps) expect(step.detail, step.step_key).toMatchObject({ code: "cleanup_write_failed" });
		// The Captain's, Ada's and the Nimbling's Turns were all aborted in memory before the write failed.
		const turnSteps = action.steps.filter((step) => step.step_key.startsWith("turn:"));
		expect(turnSteps.length).toBe(3);
		expect(Object.values(stepResults({ ...action, steps: turnSteps }))).toEqual(["done", "done", "done"]);
		for (const step of turnSteps) expect(step.detail, step.step_key).toMatchObject({ reason: "cleanup_write_failed", aborted_in_memory: true });
	});
});
