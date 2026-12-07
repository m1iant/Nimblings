import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import { readConversationPage, type AppServerContext } from "../../../../../server";
import { readCaptainQueueOwnedWork } from "../../../../../server/captain/captainMessageQueue";
import { deliverCaptainRuntimeNotices } from "../../../../../execution";
import {
	applyQueuedCommand,
	completeModelCall,
	interruptSettledTurnForRecovery,
	readSessionExecutionStateSync,
	recordDueRemindersFiredSync,
	scheduleReminderInTx,
	startModelCall,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { holdQueueInTx } from "../../../../../storage/commands/queueManagementFactOwner";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { completeAssistantTurn } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import {
	CAPTAIN_HANDLE,
	addTurn,
	finishTool,
	finishTurn,
	openIdleWorld,
	startTool,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// P10 (cleanup plan, decision D1): the host died while Captain's reply was running. Nothing resumes it by itself. A reminder that fell due
// and the user's own message both wait in Captain's queue behind the "Resume" the user must click; after Resume each runs once, in the
// order they arrived, and not while the Session is paused or the queue is held. The page says how many wait behind Resume.
// Every fact is written by the product's own functions. Clocks are in 2030.

const SESSION_CONFIG = (world: IdleWorld) => ({ db: world.db, sessionId: world.db.session.session_id, projectRoot: world.db.session.project_root });
const FIRST_RESPONSE_AT = "2030-01-01T00:30:00.000Z";

/** A due reminder notice and a user message queued behind a Captain Turn that a restart cut off (its model call is crashed/unknown). */
async function interruptedCaptainWithTwoQueued(): Promise<{ world: IdleWorld; interruptedTurnId: string; noticeCommandId: string; userCommandId: string }> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const earlier = addTurn(world, CAPTAIN_HANDLE, "rw");
	const toolId = startTool(world, earlier, "rw_reminder", "tool:captain.reminder_set", { delay_seconds: 600, note: "check the build" });
	finishTool(world, toolId, { reminder_id: toolId });
	const scheduled = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: earlier, note: "check the build", delay_seconds: 600, now: world.tick() }));
	if (scheduled.kind !== "scheduled") throw new Error("reminder not scheduled");
	finishTurn(world, earlier, CAPTAIN_HANDLE.conversationId);

	// The reply the host was running when it died.
	const interruptedTurnId = "turn_cut_off";
	const accepted = submitCommand(world.db, { client_command_id: "client_cut_off", command_type: "captain.send_message", conversation_id: "conversation_captain", input: { text: "work that was cut off" }, server_ids: { command_id: "command_cut_off", input_item_id: "item_cut_off" }, now: world.tick() });
	if (accepted.kind !== "accepted") throw new Error(`admission failed: ${accepted.kind}`);
	applyQueuedCommand(world.db, "command_cut_off", { turn_id: interruptedTurnId }, world.tick());
	startTurn(world.db, interruptedTurnId, world.tick());
	startModelCall(world.db, { model_call_id: "model_cut_off", turn_id: interruptedTurnId, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
	completeModelCall(world.db, { model_call_id: "model_cut_off", operation_status: "crashed", outcome: "unknown", terminal_at: world.tick() });
	interruptSettledTurnForRecovery(world.db, { turn_id: interruptedTurnId, terminal_at: world.tick() });

	// While it is down the reminder falls due, and the user types a message.
	recordDueRemindersFiredSync(world.db, scheduled.due_at);
	expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
	const noticeCommandId = (world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_%'").get() as { command_id: string }).command_id;
	const queued = submitCommand(world.db, { client_command_id: "client_user_waits", command_type: "captain.send_message", conversation_id: "conversation_captain", input: { text: "and then this" }, server_ids: { command_id: "command_user_waits", input_item_id: "item_user_waits" }, now: world.tick() });
	if (queued.kind !== "accepted") throw new Error(`queueing failed: ${queued.kind}`);
	return { world, interruptedTurnId, noticeCommandId, userCommandId: "command_user_waits" };
}

const startOf = (work: ReturnType<typeof readCaptainQueueOwnedWork>) => work?.coordinate.sourceCommandId;

describe("Captain interrupted by a host death, with a notice and a message queued behind it", () => {
	it("starts neither before Resume; after Resume runs each once in arrival order", async () => {
		const { world, interruptedTurnId, noticeCommandId, userCommandId } = await interruptedCaptainWithTwoQueued();
		const config = SESSION_CONFIG(world);
		// Nothing runs by itself: the cut-off reply waits for the user's Resume, and both queued commands are still queued.
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		const statuses = () => world.db.sqlite.prepare("SELECT command_id, status FROM commands WHERE command_id IN (?, ?)").all(noticeCommandId, userCommandId) as Array<{ command_id: string; status: string }>;
		expect(statuses().map((row) => row.status)).toEqual(["queued", "queued"]);

		// Resume: the cut-off reply runs again as a new Turn; the queue stays closed while it works.
		const resumed = submitCommand(world.db, { client_command_id: "client_resume", command_type: "turn.retry_interrupted", conversation_id: "conversation_captain", turn_id: interruptedTurnId, server_ids: { command_id: "command_resume", turn_id: "turn_resumed" }, now: world.tick() });
		expect(resumed).toMatchObject({ kind: "accepted", command: { applied_turn_id: "turn_resumed" } });
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		completeAssistantTurn(world.db, { turnId: "turn_resumed", modelCallId: "model_resumed", itemId: "item_resumed_output", text: "done", startedAt: FIRST_RESPONSE_AT, completedAt: "2030-01-01T00:31:00.000Z" });

		// Then the notice (queued first), then the message, one after the other, each exactly once.
		const first = readCaptainQueueOwnedWork(config, "conversation_captain");
		expect(startOf(first)).toBe(noticeCommandId);
		applyQueuedCommand(world.db, noticeCommandId, { turn_id: "turn_notice" }, world.tick());
		completeAssistantTurn(world.db, { turnId: "turn_notice", modelCallId: "model_notice", itemId: "item_notice_output", text: "noted", startedAt: "2030-01-01T00:32:00.000Z", completedAt: "2030-01-01T00:33:00.000Z" });
		const second = readCaptainQueueOwnedWork(config, "conversation_captain");
		expect(startOf(second)).toBe(userCommandId);
		applyQueuedCommand(world.db, userCommandId, { turn_id: "turn_user" }, world.tick());
		completeAssistantTurn(world.db, { turnId: "turn_user", modelCallId: "model_user", itemId: "item_user_output", text: "ok", startedAt: "2030-01-01T00:34:00.000Z", completedAt: "2030-01-01T00:35:00.000Z" });
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		expect(statuses().map((row) => row.status)).toEqual(["applied", "applied"]);
	});

	it("waits under Pause and under Queue Hold", async () => {
		const { world, interruptedTurnId, noticeCommandId } = await interruptedCaptainWithTwoQueued();
		const config = SESSION_CONFIG(world);
		submitCommand(world.db, { client_command_id: "client_resume2", command_type: "turn.retry_interrupted", conversation_id: "conversation_captain", turn_id: interruptedTurnId, server_ids: { command_id: "command_resume2", turn_id: "turn_resumed2" }, now: world.tick() });
		completeAssistantTurn(world.db, { turnId: "turn_resumed2", modelCallId: "model_resumed2", itemId: "item_resumed2_output", text: "done", startedAt: FIRST_RESPONSE_AT, completedAt: "2030-01-01T00:31:00.000Z" });
		// Paused: the Resume went through, the queue still does not start.
		submitCommand(world.db, { command_type: "session.pause", client_command_id: "pause_after_resume", expected_control_sequence: 0 });
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		submitCommand(world.db, { command_type: "session.continue", client_command_id: "continue_after_resume", expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence });
		expect(startOf(readCaptainQueueOwnedWork(config, "conversation_captain"))).toBe(noticeCommandId);
		// Held: nothing starts.
		const hold = world.db.transaction((tx) => holdQueueInTx(tx, { queue_scope: "conversation:conversation_captain", client_command_id: "hold_captain_queue", at: world.tick() }));
		expect(readCaptainQueueOwnedWork(config, "conversation_captain")).toBeUndefined();
		expect(hold.command_id).toBeTruthy();
	});

	it("tells the page how many wait behind Resume, and only when Resume is offered", async () => {
		const { world, interruptedTurnId } = await interruptedCaptainWithTwoQueued();
		const context = { sessionId: world.db.session.session_id, db: world.db } as AppServerContext;
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.retryable_interrupted_turn_id).toBe(interruptedTurnId);
		expect(page.queued_behind_resume_count).toBe(2);
		const render = (conversation: typeof page) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, { sessionId: context.sessionId, conversation, openTab: () => undefined })));
		const row = (html: string) => html.match(/<div class="input-control-row">[\s\S]*?<\/form>/)?.[0] ?? "";
		expect(row(render(page))).toContain('data-control-action="resume"');
		expect(row(render(page))).toContain("2 messages and notices are queued behind it");
		// One waiting: singular. None waiting: the Resume button says nothing extra.
		expect(row(render({ ...page, queued_behind_resume_count: 1 }))).toContain("1 message or notice is queued behind it");
		const { queued_behind_resume_count: ignoredCount, ...withoutCount } = page;
		expect(row(render(withoutCount))).toContain('data-control-action="resume"');
		expect(row(render(withoutCount))).not.toContain("queued behind");

		// Resumed: no Resume, no count.
		submitCommand(world.db, { client_command_id: "client_resume3", command_type: "turn.retry_interrupted", conversation_id: "conversation_captain", turn_id: interruptedTurnId, server_ids: { command_id: "command_resume3", turn_id: "turn_resumed3" }, now: world.tick() });
		const after = await readConversationPage(context, "conversation_captain");
		if (after?.status !== "ok") throw new Error("expected Conversation page");
		expect(after.retryable_interrupted_turn_id).toBeUndefined();
		expect(after.queued_behind_resume_count).toBeUndefined();
	});
});
