import { describe, expect, it } from "vitest";

import { getSessionStopPreviewRoute, postSessionStopRoute, type AppServerContext } from "../../../../../server";
import { deliverCaptainRuntimeNotices } from "../../../../../execution";
import { submitCommand } from "../../../../../storage";
import { addTurn, endShell, finishTurn, openIdleWorld, CAPTAIN_HANDLE, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { STOP_CLOCK } from "../../../../support/fixtures/storage/sessionStopFixture";

// The confirmation box and the summary count queued notices the same
// way, by queued command (the thing the person sees in a queue; one command may report several notices). Clock: 2030-01-01.

describe("the preview's queued_notices and the summary's counts.folded_notices are one number", () => {
	it("a command that reports two notices is one queued notice in both", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const turn = addTurn(world, CAPTAIN_HANDLE, "owed_two");
		const first = startAsyncShell(world, turn, "owed_a");
		const second = startAsyncShell(world, turn, "owed_b");
		endShell(world, first.processRef);
		endShell(world, second.processRef);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		deliverCaptainRuntimeNotices(world.db, world.tick());
		const commands = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE queue_scope='conversation:conversation_captain' AND status='queued'").all() as Array<{ command_id: string }>;
		const notices = world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get() as { n: number };
		// The case is only worth running when one command carries more notices than one.
		expect(commands).toHaveLength(1);
		expect(notices.n).toBe(2);
		addTurn(world, CAPTAIN_HANDLE, "captain_open_for_stop");

		const context = { sessionId: world.db.session.session_id, db: world.db, now: () => world.tick() } as unknown as AppServerContext;
		const preview = await getSessionStopPreviewRoute(context, { sessionId: context.sessionId, kind: "stop" });
		if (preview.body.status !== "ok") throw new Error("preview did not read");
		const applied = await postSessionStopRoute(context, { sessionId: context.sessionId, action: "stop" }, { client_command_id: "stop_counts", payload: { requested_by: { actor_id: "actor_captain" } } });
		if (applied.body.status !== "applied") throw new Error(`not applied: ${applied.body.status}`);
		expect(applied.body.action.scope.counts.folded_notices).toBe(1);
		expect(preview.body.queued_notices).toBe(applied.body.action.scope.counts.folded_notices);
	});

	// The Stop plan tells a queued notice command from a person's queued message by whether the command's input Item is a delivered notice.
	// If that test (isNoticeCommand in session-stop-fact-owner.ts) were wrong either way, one of the numbers below would change:
	// always false would leave the notice out of queued_notices and count it as a held input; always true would take the message too.
	it("one queued notice command is recognised as a notice, and a queued user message is not", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const turn = addTurn(world, CAPTAIN_HANDLE, "notice_and_message");
		const shell = startAsyncShell(world, turn, "owed_one");
		endShell(world, shell.processRef);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		deliverCaptainRuntimeNotices(world.db, world.tick());
		addTurn(world, CAPTAIN_HANDLE, "captain_open_for_recognition");
		const sent = submitCommand(world.db, {
			client_command_id: "client_user_message", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "a message from the person" }, server_ids: { command_id: "command_user_message", input_item_id: "item_user_message" }, now: world.tick(),
		});
		expect(sent.kind).toBe("accepted");
		const queued = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE queue_scope='conversation:conversation_captain' AND status='queued' ORDER BY queue_seq").all() as Array<{ command_id: string }>;
		expect(queued).toHaveLength(2);

		const context = { sessionId: world.db.session.session_id, db: world.db, now: () => world.tick() } as unknown as AppServerContext;
		const preview = await getSessionStopPreviewRoute(context, { sessionId: context.sessionId, kind: "stop" });
		if (preview.body.status !== "ok") throw new Error("preview did not read");
		expect(preview.body.queued_notices).toBe(1);
		// Only the person's message is a queued input that needs a hold.
		expect(preview.body.held_queues).toEqual([{ queue_scope: "conversation:conversation_captain", queued_count: 1 }]);
	});
});
