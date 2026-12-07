import { afterEach, describe, expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import { readSessionStopAttention, sessionStopAttention } from "../../../../../server/sessions/sessionStopAttention";
import { readSessionPageStopActions, SESSION_PAGE_STOP_ACTION_LIMIT } from "../../../../../server/sessions/sessionStopCommands";
import type { SessionStopActionDto } from "../../../../../storage";
import { killBody, openKillHarness, type KillHarness } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

// What still needs the user (a Kill with something unresolved, a queue a
// Stop or Kill still holds, a summary nobody read) is read from every action, not from the newest ten the page lists as history.
// Clock: all fixed dates are 2030-01-01.

const AT = "2030-01-01T00:00:00.000Z";
const scope = { turn_ids: [], stopped_turns: [], flow_run_ids: [], recovery_flow_run_ids: [], process_refs: [], reminder_ids: [], folded_notice_commands: [], held_queues: [], receivers: [], retained: { background_shells: 0, reminders: 0 }, counts: {} };

function action(id: string, over: Partial<SessionStopActionDto> = {}): SessionStopActionDto {
	return {
		stop_action_id: id, client_command_id: `cmd_${id}`, kind: "stop", requested_by: { kind: "user" }, session_paused: false, requested_at: AT,
		phase: "completed", scope, steps: [], resolution: { unresolved: 0, retryable: 0, needs_confirmation: 0 }, receivers: [], held_queues: [], ...over,
	} as unknown as SessionStopActionDto;
}

describe("the attention list is not cut to the newest ten", () => {
	it("keeps an old unresolved Kill, an old held queue and an old exhausted summary after eleven newer actions", () => {
		const oldKill = action("kill_old", {
			kind: "kill", phase: "completed_with_failures", resolution: { unresolved: 1, retryable: 1, needs_confirmation: 0 },
			held_queues: [{ queue_scope: "conversation:old_queue", hold_command_id: "h1", queued_count: 2, hold_in_effect: true, queue_held_now: true }],
			receivers: [{ conversation_id: "conversation_ada", summary: "exhausted", attempts: 3 }],
		});
		const newer = Array.from({ length: 11 }, (_, index) => action(`stop_${index}`));
		const all = [...newer, oldKill]; // newest first
		const attention = sessionStopAttention(all);
		expect(attention.kills.map((kill) => kill.stop_action_id)).toEqual(["kill_old"]);
		expect(attention.held_queue_scopes).toEqual(["conversation:old_queue"]);
		expect(attention.exhausted_summaries).toEqual([{ stop_action_id: "kill_old", kind: "kill", conversation_id: "conversation_ada" }]);
	});

	it("lists every Kill that is running or unresolved, newest first, and none that finished clean or whose problem is confirmed", () => {
		const attention = sessionStopAttention([
			action("kill_running", { kind: "kill", phase: "recorded" }),
			action("kill_clean", { kind: "kill" }),
			action("kill_confirmed", { kind: "kill", phase: "completed_with_failures", resolution: { unresolved: 0, retryable: 0, needs_confirmation: 0 } }),
			action("kill_unknown", { kind: "kill", phase: "completed_with_failures", resolution: { unresolved: 2, retryable: 0, needs_confirmation: 2 } }),
		]);
		expect(attention.kills.map((kill) => kill.stop_action_id)).toEqual(["kill_running", "kill_unknown"]);
	});

	it("names a held queue once and only while a hold is in effect", () => {
		const held = (scopeName: string, inEffect: boolean, now = true) => ({ queue_scope: scopeName, hold_command_id: "h", queued_count: 1, hold_in_effect: inEffect, queue_held_now: now });
		const attention = sessionStopAttention([
			action("a", { held_queues: [held("conversation:x", true), held("conversation:y", false), held("conversation:z", true, false)] }),
			action("b", { held_queues: [held("conversation:x", true)] }),
		]);
		expect(attention.held_queue_scopes).toEqual(["conversation:x"]);
	});

	it("does not count a delivered or pending summary as exhausted", () => {
		const attention = sessionStopAttention([
			action("a", { receivers: [{ conversation_id: "c1", summary: "pending", attempts: 1 }, { conversation_id: "c2", summary: "delivered", attempts: 1, item_id: "i" }] }),
		]);
		expect(attention.exhausted_summaries).toEqual([]);
	});
});

describe("the Session page carries the attention list beside the ten recent actions", () => {
	let current: KillHarness | undefined;
	afterEach(() => { current?.dispose(); current = undefined; });

	it("a Kill that left a command it could not stop is in the attention list, read from the stored actions", async () => {
		current = await openKillHarness();
		const h = current;
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody("kill_attention"));
		await h.settle();
		const attention = readSessionStopAttention(h.context);
		expect(attention.kills).toHaveLength(1);
		expect(attention.kills[0]?.resolution.retryable).toBe(1);
		expect(readSessionPageStopActions(h.context).length).toBeLessThanOrEqual(SESSION_PAGE_STOP_ACTION_LIMIT);
	});
});
