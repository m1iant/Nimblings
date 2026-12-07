import { executeCaptainTurnControl } from "../../../../../server/captain/captainTurnControlService";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getSessionStopPreviewRoute,
	postSessionKillRetryRoute,
	postSessionStopRoute,
	readSessionPage,
} from "../../../../../server";
import {
	cancelSessionKillRemindersInTx,
	listSessionStopActionsSync,
	recordSessionStopStepInTx,
	completeSessionKillInTx,
	submitCommand,
	type SessionStopActionDto,
} from "../../../../../storage";
import { readCaptainQueueOwnedWork } from "../../../../../server/captain/captainMessageQueue";
import type { IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { openStopWorld, pauseSession, queueCaptainMessage, type StopWorld } from "../../../../support/fixtures/storage/sessionStopFixture";

// The Session-wide Stop and Kill routes. The storage transaction is covered by
// session-stop-scope.test.ts; here are the route's own rules: the envelope, who may ask, the answer for each outcome, the preview,
// and what the host is told after the commit. Clock: 2030-01-01 (the Session page stamps nothing with the real time here).

type Harness = {
	sw: StopWorld;
	world: IdleWorld;
	context: AppServerContext;
	aborted: { captain: string[]; agents: string[]; flows: string[] };
	cleanup: { run: string[]; retry: string[] };
};

async function harness(options: { cleanup?: boolean } = {}): Promise<Harness> {
	const sw = await openStopWorld();
	const aborted: Harness["aborted"] = { captain: [], agents: [], flows: [] };
	const cleanup: Harness["cleanup"] = { run: [], retry: [] };
	const context = {
		sessionId: sw.world.db.session.session_id,
		db: sw.world.db,
		now: () => sw.world.tick(),
		captainInteractionService: { abortFencedTurn: (id: string) => { aborted.captain.push(id); } },
		agentRuntime: { abortFencedTurns: (ids: readonly string[]) => { aborted.agents.push(...ids); return ids.length; } },
		wakeFlowRuntime: (id: string) => { aborted.flows.push(id); },
		...(options.cleanup ? { sessionKillCleanupService: {
			run: async (id: string) => { cleanup.run.push(id); },
			retry: async (id: string) => { cleanup.retry.push(id); return { retried: 1 }; },
		} } : {}),
	} as unknown as AppServerContext;
	return { sw, world: sw.world, context, aborted, cleanup };
}

const body = (id: string, requestedBy: Record<string, unknown> = { actor_id: "actor_captain" }) => ({ client_command_id: id, payload: { requested_by: requestedBy } });
const stop = (h: Harness, id: string, params: Partial<{ sessionId: string; action: "stop" | "kill" }> = {}, payload: unknown = body(id)) =>
	postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "stop", ...params }, payload);
const kill = (h: Harness, id: string, payload: unknown = body(id)) => stop(h, id, { action: "kill" }, payload);
const actions = (h: Harness): SessionStopActionDto[] => listSessionStopActionsSync(h.world.db);
const rowCount = (h: Harness, table: string) => (h.world.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("POST /sessions/:id/stop and /kill", () => {
	it("applies a Stop for the Session's owner, returns the action, and tells the host to abort what it stopped", async () => {
		const h = await harness();
		const response = await stop(h, "stop_one");
		expect(response.http_status).toBe(200);
		expect(response.body).toMatchObject({ status: "applied", kind: "stop", action: { kind: "stop", phase: "completed", requested_by: { kind: "user" }, session_paused: false } });
		const action = actions(h)[0] as SessionStopActionDto;
		expect(action.scope.turn_ids.length).toBeGreaterThan(0);
		// Every Turn the transaction ended is aborted in memory too, and the cancelled Flow is told.
		expect([...h.aborted.captain].sort()).toEqual([...action.scope.turn_ids].sort());
		expect([...h.aborted.agents].sort()).toEqual([...action.scope.turn_ids].sort());
		expect(h.aborted.flows).toEqual([h.sw.flowRunId]);
		// A Stop has no cleanup phase.
		expect(h.cleanup.run).toEqual([]);
	});

	it("answers the same client command id with already_applied and the first record, and writes nothing", async () => {
		const h = await harness();
		await stop(h, "stop_same");
		const again = await stop(h, "stop_same");
		expect(again.body).toMatchObject({ status: "already_applied", kind: "stop", action: { client_command_id: "stop_same" } });
		expect(rowCount(h, "session_stop_actions")).toBe(1);
	});

	it("answers one client command id used for another request with command_conflict", async () => {
		const h = await harness();
		await stop(h, "stop_reused");
		const other = await kill(h, "stop_reused");
		expect(other.body).toMatchObject({ status: "command_conflict", reason: "request_hash_mismatch", existing_stop_action_id: (actions(h)[0] as SessionStopActionDto).stop_action_id });
		expect(rowCount(h, "session_stop_actions")).toBe(1);
	});

	it("starts the cleanup of a Kill after the commit, and records it as recorded until the cleanup finishes", async () => {
		const h = await harness({ cleanup: true });
		const response = await kill(h, "kill_one");
		expect(response.body).toMatchObject({ status: "applied", kind: "kill", action: { kind: "kill", phase: "recorded" } });
		const action = actions(h)[0] as SessionStopActionDto;
		expect(h.cleanup.run).toEqual([action.stop_action_id]);
		// The second tab: another client command id is refused with the first Kill's id; the first id still reads back.
		const second = await kill(h, "kill_two");
		expect(second.body).toMatchObject({ status: "session_kill_in_progress", code: "session_kill_in_progress", stop_action_id: action.stop_action_id });
		const stopDuring = await stop(h, "stop_during_kill");
		expect(stopDuring.body).toMatchObject({ status: "session_kill_in_progress", stop_action_id: action.stop_action_id });
		const first = await kill(h, "kill_one");
		expect(first.body).toMatchObject({ status: "already_applied", action: { stop_action_id: action.stop_action_id } });
		expect(rowCount(h, "session_stop_actions")).toBe(1);
		expect(h.cleanup.run).toEqual([action.stop_action_id]);
	});

	it("keeps Captain's queue from handing out work while a Kill is under way, and hands it out once the cleanup finished", async () => {
		const h = await harness();
		await kill(h, "kill_queue");
		const action = actions(h)[0] as SessionStopActionDto;
		const sent = submitCommand(h.world.db, {
			client_command_id: "client_captain_after_kill", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "after the kill" }, server_ids: { command_id: "command_captain_after_kill", input_item_id: "item_captain_after_kill" }, now: h.world.tick(),
		});
		expect(sent.kind).toBe("accepted");
		const config = { db: h.world.db, sessionId: h.context.sessionId, projectRoot: "/unused" };
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		h.world.db.transaction((tx) => {
			cancelSessionKillRemindersInTx(tx, action.stop_action_id, h.world.tick());
			completeSessionKillInTx(tx, action.stop_action_id, h.world.tick());
		});
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeDefined();
	});

	it("leaves a Kill under way when no cleanup service is installed, and says so in the answer", async () => {
		const h = await harness();
		const response = await kill(h, "kill_no_cleanup");
		expect(response.body).toMatchObject({ status: "applied", cleanup: "not_started" });
	});

	it("answers nothing_to_stop and nothing_to_kill without writing a row", async () => {
		const h = await harness();
		await stop(h, "stop_first");
		// Only a background command and a reminder are left, and a Stop leaves them alone.
		const second = await stop(h, "stop_second");
		expect(second.body).toMatchObject({ status: "nothing_to_stop", code: "nothing_to_stop" });
		expect(rowCount(h, "session_stop_actions")).toBe(1);
		const killed = await kill(h, "kill_after_stop");
		expect(killed.body).toMatchObject({ status: "applied", kind: "kill" });
		const action = actions(h)[0] as SessionStopActionDto;
		// The cleanup phase removes the reminders, then writes the completion step.
		h.world.db.transaction((tx) => {
			cancelSessionKillRemindersInTx(tx, action.stop_action_id, h.world.tick());
			completeSessionKillInTx(tx, action.stop_action_id, h.world.tick());
		});
		const nothing = await kill(h, "kill_again");
		expect(nothing.body).toMatchObject({ status: "nothing_to_kill", code: "nothing_to_kill" });
		expect(rowCount(h, "session_stop_actions")).toBe(2);
	});

	it("keeps a paused Session paused, holds the queue that had a person's message, and does not hold an empty one", async () => {
		const h = await harness();
		queueCaptainMessage(h.world, "waiting");
		pauseSession(h.world);
		const response = await stop(h, "stop_paused");
		expect(response.body).toMatchObject({ status: "applied", action: { session_paused: true } });
		const action = actions(h)[0] as SessionStopActionDto;
		expect(action.held_queues.map((held) => held.queue_scope)).toEqual(["conversation:conversation_captain"]);
		const control = h.world.db.sqlite.prepare("SELECT command_type FROM commands WHERE queue_scope='session:execution-control' AND status='applied' ORDER BY queue_seq").all();
		expect(control).toEqual([{ command_type: "session.pause" }]);
	});

	it("refuses an actor that is not the Session's Captain owner, and a body without the envelope", async () => {
		const h = await harness();
		expect((await stop(h, "stop_stranger", {}, body("stop_stranger", { actor_id: "actor_somebody" }))).body).toMatchObject({ status: "failed", code: "session_stop_not_authorized" });
		expect((await stop(h, "stop_no_requester", {}, { client_command_id: "stop_no_requester", payload: {} })).http_status).toBe(400);
		expect((await stop(h, "stop_no_id", {}, { payload: { requested_by: { actor_id: "actor_captain" } } })).body).toMatchObject({ status: "invalid_request" });
		expect(rowCount(h, "session_stop_actions")).toBe(0);
		expect((await postSessionStopRoute(h.context, { sessionId: "foreign", action: "stop" }, body("stop_foreign"))).http_status).toBe(404);
	});
});

describe("GET /sessions/:id/stop-preview", () => {
	it("reads the plan the transaction then uses, writes nothing, and says its numbers may differ", async () => {
		const h = await harness();
		queueCaptainMessage(h.world, "preview_waiting");
		const before = { actions: rowCount(h, "session_stop_actions"), events: rowCount(h, "events") };
		const stopPreview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "stop" });
		const killPreview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "kill" });
		expect({ actions: rowCount(h, "session_stop_actions"), events: rowCount(h, "events") }).toEqual(before);
		expect(stopPreview.http_status).toBe(200);
		expect(stopPreview.body).toMatchObject({
			status: "ok", kind: "stop",
			turns: { captain: 1, teammate: 1, nimbling: 1, total: 3 },
			flow_run_ids: [h.sw.flowRunId],
			background_shells: 0, reminders: 0,
			held_queues: [{ queue_scope: "conversation:conversation_captain", queued_count: 1 }],
			retained: { background_shells: 2, reminders: 1 },
			session_paused: false,
			numbers_may_differ: true,
		});
		expect(killPreview.body).toMatchObject({ kind: "kill", background_shells: 2, reminders: 1, retained: { background_shells: 0, reminders: 0 } });
		// The transaction then handles what the preview said, when nothing changed in between.
		const response = await stop(h, "stop_after_preview");
		const action = (response.body as { action: SessionStopActionDto }).action;
		expect(action.scope.counts).toMatchObject({ captain_turns: 1, teammate_turns: 1, nimbling_turns: 1, flows: 1, held_queues: 1, queued_inputs: 1 });
	});

	it("shows a Kill under way, a paused Session, and refuses an unknown kind or another Session", async () => {
		const h = await harness();
		pauseSession(h.world);
		await kill(h, "kill_for_preview");
		const preview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "stop" });
		expect(preview.body).toMatchObject({ session_paused: true, kill_in_progress: { stop_action_id: (actions(h)[0] as SessionStopActionDto).stop_action_id } });
		expect((await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "pause" })).http_status).toBe(400);
		expect((await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId })).http_status).toBe(400);
		expect((await getSessionStopPreviewRoute(h.context, { sessionId: "foreign", kind: "stop" })).http_status).toBe(404);
	});
});

describe("POST /sessions/:id/kill/:stopActionId/retry", () => {
	async function killWithFailure(h: Harness): Promise<SessionStopActionDto> {
		await kill(h, "kill_for_retry");
		const action = actions(h)[0] as SessionStopActionDto;
		h.world.db.transaction((tx) => {
			recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `process:${action.scope.process_refs[0]}`, result: "failed", detail: { reason: "kill_failed" }, at: h.world.tick() });
			completeSessionKillInTx(tx, action.stop_action_id, h.world.tick());
		});
		return actions(h)[0] as SessionStopActionDto;
	}
	const retry = (h: Harness, stopActionId: string, id = "retry_one", payload: unknown = body(id)) =>
		postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId }, payload);

	it("hands a finished Kill with a failed step to the cleanup service, and answers what it did", async () => {
		const h = await harness({ cleanup: true });
		const action = await killWithFailure(h);
		expect(action.phase).toBe("completed_with_failures");
		const response = await retry(h, action.stop_action_id);
		expect(response.http_status).toBe(200);
		expect(response.body).toMatchObject({ status: "retry_started", stop_action_id: action.stop_action_id, retried: 1 });
		expect(h.cleanup.retry).toEqual([action.stop_action_id]);
	});

	it("says the cleanup is not implemented when no service is installed, and refuses what cannot be retried", async () => {
		const h = await harness();
		const action = await killWithFailure(h);
		expect((await retry(h, action.stop_action_id)).body).toMatchObject({ status: "failed", code: "session_kill_cleanup_unavailable" });
		expect((await retry(h, "stop_action_missing")).http_status).toBe(404);
		const h2 = await harness({ cleanup: true });
		await kill(h2, "kill_running");
		const running = actions(h2)[0] as SessionStopActionDto;
		expect((await retry(h2, running.stop_action_id)).body).toMatchObject({ status: "failed", code: "session_kill_cleanup_running" });
		const h3 = await harness({ cleanup: true });
		await stop(h3, "stop_only");
		expect((await retry(h3, (actions(h3)[0] as SessionStopActionDto).stop_action_id)).body).toMatchObject({ status: "failed", code: "session_stop_not_a_kill" });
		expect((await retry(h, action.stop_action_id, "retry_bad", { client_command_id: "retry_bad", payload: {} })).http_status).toBe(400);
		expect(h2.cleanup.retry).toEqual([]);
	});

	it("answers nothing_to_retry for a Kill whose steps all succeeded", async () => {
		const h = await harness({ cleanup: true });
		await kill(h, "kill_clean");
		const action = actions(h)[0] as SessionStopActionDto;
		h.world.db.transaction((tx) => completeSessionKillInTx(tx, action.stop_action_id, h.world.tick()));
		expect((await retry(h, action.stop_action_id)).body).toMatchObject({ status: "failed", code: "session_kill_nothing_to_retry" });
	});
});

describe("what the Session page reads", () => {
	it("carries the actions and the number of notices that wait for the next message, only when there are some", async () => {
		const h = await harness();
		const quiet = await readSessionPage(h.context);
		expect(JSON.stringify(quiet)).not.toContain("stop_actions");
		await stop(h, "stop_for_page");
		const page = await readSessionPage(h.context);
		expect(page.stop_actions?.map((action) => action.kind)).toEqual(["stop"]);
		expect(page.stop_actions?.[0]).toMatchObject({ phase: "completed", receivers: expect.any(Array) });
		// Captain's command and Nimbling end later, by themselves: their notices are owed and wait for the next message.
		expect(page.notices_awaiting_next_message?.total ?? 0).toBeGreaterThanOrEqual(1);
	});
});


// Captain's internal dynamic action boundary is ours; HTTP/client removal is owned by the page squad.
it("rejects a retired dynamic Captain stop action before writing or invoking runtime abort", async () => {
	const h = await harness();
	const read = () => ({ commands: h.world.db.sqlite.prepare("SELECT * FROM commands ORDER BY queue_seq").all(),
		events: h.world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all(), turns: h.world.db.sqlite.prepare("SELECT * FROM turns ORDER BY turn_id").all() });
	const before = read();
	const result = await executeCaptainTurnControl({ context: h.context, authorityConfig: { db: h.world.db, sessionId: h.context.sessionId, projectRoot: h.world.db.session.project_root, now: h.world.tick },
		executionControl: {} as Parameters<typeof executeCaptainTurnControl>[0]["executionControl"], activeCaptainTurns: new Map(),
		input: { conversationId: "conversation_captain", turnId: h.sw.captainTurn, clientCommandId: "retired_captain_stop", action: "stop" as never,
			requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } },
	} as Parameters<typeof executeCaptainTurnControl>[0]);
	expect(result).toMatchObject({ status: "failed", error: { code: expect.stringMatching(/invalid|unsupported|retired/) } });
	expect(read()).toEqual(before); expect(h.aborted).toEqual({ captain: [], agents: [], flows: [] });
});
