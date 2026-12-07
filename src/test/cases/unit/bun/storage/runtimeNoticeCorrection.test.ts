import { describe, expect, it, vi } from "vitest";
import * as confirmationText from "../../../../../storage/notices/runtimeNoticeEndConfirmation";
import { readUndeliveredRuntimeNoticesForTurnSync, deliverRuntimeNoticesIntoTurn, deliverCaptainRuntimeNoticeAsCaptainInput, applyQueuedCommand, confirmShellProcessEnded, readCommandQueueStateSync, recordShellProcessStopSucceeded, settleManagedShell, startTurn, submitQueueGuideCommand, submitQueueManagementCommand, terminalizeTurn } from "../../../../../storage";
import { appendRuntimeNoticeEndCorrectionsForTurn, readRuntimeNoticeCorrectionItemIdsSync, runtimeNoticeTextWithEndConfirmation } from "../../../../../storage/notices/runtimeNoticeEndConfirmation";
import { renderRuntimeNotice, deliverRuntimeNoticesForTurn } from "../../../../../execution/agents/captainRuntimeNotices";
import { deliverCaptainRuntimeNotices } from "../../../../../execution/agents/queuedNoticeInputs";
import { addTurn, endShell, finishTurn, modelToolCall, openIdleWorld, CAPTAIN_HANDLE, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import type { IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../../storage/notices/reminderFactOwner";
import { finishTool, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { readCaptainTurnProducedHistory } from "../../../../../server/captain/captainToolHistory";

const USER = "The user confirmed it had ended; this does not confirm that the stop attempt succeeded.";
function rows(world: IdleWorld) { return world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all(); }
function corrections(world: IdleWorld) {
	return world.db.sqlite.prepare("SELECT item_id,producer_turn_id,text_body FROM conversation_items WHERE item_kind='system' AND text_body LIKE '[Runtime notice correction,%' ORDER BY item_ordinal").all() as Array<{ item_id: string; producer_turn_id: string; text_body: string }>;
}
async function scene(count = 1, reminder = false, fixedClock = false, legacyRenderer = false) {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	if (fixedClock) world.tick = () => "2031-01-01T00:00:00.000Z";
	const caller = addTurn(world, CAPTAIN_HANDLE, "caller");
	const shells = Array.from({ length: count }, (_, i) => startAsyncShell(world, caller, `job_${i}`));
	if (reminder) {
		const tool = startTool(world, caller, "reminder", "tool:captain.reminder_set", { note: "keep reminder", delay_seconds: 1 });
		world.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: CAPTAIN_HANDLE.conversationId, turn_id: caller, note: "keep reminder", delay_seconds: 1, now: world.tick() }));
		finishTool(world, tool); recordDueRemindersFiredSync(world.db, "2032-01-01T00:00:00.000Z");
	}
	for (const shell of shells) endShell(world, shell.processRef, { code: "shell_stop_requested" });
	finishTurn(world, caller, CAPTAIN_HANDLE.conversationId);
	if (legacyRenderer) confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
	// Freeze only 92778b42's renderer behavior: all Item/Command/delivery/Event writes still use their real product owners.
	const oldRenderer = legacyRenderer ? vi.spyOn(confirmationText, "runtimeNoticeTextWithEndConfirmation").mockImplementation((ignoredSource, ignoredNotice, text) => text) : undefined;
	try { deliverCaptainRuntimeNotices(world.db, world.tick()); } finally { oldRenderer?.mockRestore(); }
	const command = world.db.sqlite.prepare("SELECT command_id,input_item_id,queue_scope FROM commands WHERE status='queued' ORDER BY queue_seq LIMIT 1").get() as { command_id: string; input_item_id: string; queue_scope: string };
	return { world, shells, command };
}
function apply(world: IdleWorld, commandId: string) {
	expect(applyQueuedCommand(world.db, commandId, { turn_id: "turn_notice" }, world.tick()).status).toBe("applied");
	startTurn(world.db, "turn_notice", world.tick());
	return "turn_notice";
}

describe("shell notice confirmation storage boundaries", () => {
	it("a confirmed host close replaces the unconfirmed stop's empty-output sentence", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const caller = addTurn(world, CAPTAIN_HANDLE, "closing_caller");
		const shell = startAsyncShell(world, caller, "close_empty");
		endShell(world, shell.processRef, { observation_kind: "stop_fence", cleanup_reason: "session_close" });
		const notice = readUndeliveredRuntimeNoticesForTurnSync(world.db, caller).find(row => row.notice_id === `shell_exit_${shell.toolInvocationId}`)!;
		const unconfirmed = renderRuntimeNotice(notice, world.tick());
		expect(unconfirmed).toContain("No output was captured in this notice. Check the process for final output.");
		expect(runtimeNoticeTextWithEndConfirmation(world.db, notice, unconfirmed)).toBe(unconfirmed);
		expect(recordShellProcessStopSucceeded(world.db, { process_ref: shell.processRef, at: world.tick() }).kind).toBe("recorded");
		expect(runtimeNoticeTextWithEndConfirmation(world.db, notice, unconfirmed)).toBe(
			`[Runtime notice, not a user message] Your background command ${shell.processRef} (your tool call model_close_empty_call) was ended because the host was shut down. The runtime confirmed that the process ended; this does not mean the command finished its task successfully. The command was not restarted.\nCommand: run-close_empty\nNo output was captured.`,
		);
	});
	for (const delivery of ["inline", "queued"] as const) for (const confirmation of ["none", "user", "system"] as const) {
		it(`session close/${delivery}/${confirmation}: use the exact process confirmation in the delivery snapshot, after the initial scan`, async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z"), caller = addTurn(world, CAPTAIN_HANDLE, "closing_caller");
			const own = startAsyncShell(world, caller, "own_close"), other = startAsyncShell(world, caller, "other_close");
			for (const shell of [own, other]) endShell(world, shell.processRef, { observation_kind: "stop_fence", cleanup_reason: "session_close" });
			const scanned = readUndeliveredRuntimeNoticesForTurnSync(world.db, caller).find(row => row.notice_id === `shell_exit_${own.toolInvocationId}`)!;
			expect(scanned).toBeDefined();
			const unconfirmed = renderRuntimeNotice(scanned, world.tick());
			expect(unconfirmed).toContain("it is not confirmed that the process has exited");
			// Another command's successful close must never confirm this one.
			expect(recordShellProcessStopSucceeded(world.db, { process_ref: other.processRef, at: world.tick() }).kind).toBe("recorded");
			if (confirmation === "user") confirmShellProcessEnded(world.db, { process_ref: own.processRef, at: world.tick() });
			if (confirmation === "system") recordShellProcessStopSucceeded(world.db, { process_ref: own.processRef, at: world.tick() });
			if (delivery === "queued") {
				finishTurn(world, caller, CAPTAIN_HANDLE.conversationId);
				expect(deliverCaptainRuntimeNoticeAsCaptainInput(world.db, { conversation_id: CAPTAIN_HANDLE.conversationId, notice_id: scanned.notice_id,
					render: () => unconfirmed, now: world.tick() }).kind).toBe("queued");
			} else expect(deliverRuntimeNoticesIntoTurn(world.db, { turn_id: caller, notice_ids: [scanned.notice_id], render: () => unconfirmed, at: world.tick() })).toEqual([scanned.notice_id]);
			const item = world.db.sqlite.prepare("SELECT item.text_body FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.notice_id=?").get(scanned.notice_id) as { text_body: string };
			const header = unconfirmed.split("\n")[0]!, identity = `[Runtime notice, not a user message] Your background command ${own.processRef} (your tool call model_own_close_call)`;
			const expected = confirmation === "none" ? unconfirmed : confirmation === "user" ? unconfirmed.replace(header, `${identity}: ${USER}`)
				: `${identity} was ended because the host was shut down. The runtime confirmed that the process ended; this does not mean the command finished its task successfully. The command was not restarted.\nCommand: run-own_close\nNo output was captured.`;
			expect(item.text_body).toBe(expected);
			expect(rows(world)).toHaveLength(1);
		});
	}
	for (const queued of [false, true]) it(`lost shell confirmed after queued=${queued}: preserve loss facts and output without inventing a stop`, async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const caller = addTurn(world, CAPTAIN_HANDLE, "lost_caller"), shell = startAsyncShell(world, caller, "lost");
		expect(settleManagedShell(world.db, { process_ref: shell.processRef, outcome: "unknown", exit_code: null,
			timed_out: false, stdout_bytes: 3, stderr_bytes: 3, stdout_truncated: false, stderr_truncated: false,
			stdout_tail: "out", stderr_tail: "err", terminal_at: world.tick(),
		})).toMatchObject({ kind: "settled" });
		finishTurn(world, caller, CAPTAIN_HANDLE.conversationId);
		if (queued) deliverCaptainRuntimeNotices(world.db, world.tick());
		const before = rows(world);
		const old = queued ? world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=(SELECT item_id FROM captain_runtime_notice_deliveries LIMIT 1)").get() : null;
		confirmShellProcessEnded(world.db, { process_ref: shell.processRef, at: world.tick() });
		if (!queued) deliverCaptainRuntimeNotices(world.db, world.tick());
		const command = world.db.sqlite.prepare("SELECT command_id,input_item_id FROM commands WHERE status='queued'").get() as { command_id: string; input_item_id: string };
		const turn = apply(world, command.command_id);
		deliverRuntimeNoticesForTurn(world.db, turn, world.tick());
		const identity = `${shell.processRef} (your tool call model_lost_call)`;
		if (queued) {
			expect(rows(world)).toEqual(before);
			expect(world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(command.input_item_id)).toEqual(old);
			expect(corrections(world).map(item => item.text_body)).toEqual([
				`[Runtime notice correction, not a user message]\nCorrection to the earlier runtime notice about your background command ${identity}.\nCommand: run-lost\nThe user confirmed it had ended.\nThis updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result.`,
			]);
			appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick());
			expect(corrections(world)).toHaveLength(1);
		} else {
			expect(world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(command.input_item_id)).toEqual({
				text_body: `[Runtime notice, not a user message] Your background command ${identity} was lost: the runtime no longer holds it (for example after a host restart), so it is not known whether it finished or how it ended. The user has confirmed that the process is no longer running. Look at what it wrote before relying on it; nothing was rerun.\nCommand: run-lost\nLast of stdout:\nout\nLast of stderr:\nerr`,
			});
			expect(corrections(world)).toEqual([]);
		}
	});
	it("Captain batch members retain order and all delivery rows; only one confirmed shell gets a correction", async () => {
		const { world, shells, command } = await scene(2, true);
		const before = rows(world); expect(before).toHaveLength(3);
		const old = world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(command.input_item_id);
		confirmShellProcessEnded(world.db, { process_ref: shells[1]!.processRef, at: world.tick() });
		const turn = apply(world, command.command_id);
		expect(deliverRuntimeNoticesForTurn(world.db, turn, world.tick())).toBe(0); // corrections do not claim a delivery
		expect(rows(world)).toEqual(before);
		expect(world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(command.input_item_id)).toEqual(old);
		const [item] = corrections(world); expect(corrections(world)).toHaveLength(1);
		expect(item!.text_body).toContain(`Correction to the earlier runtime notice about your background command ${shells[1]!.processRef} (your tool call model_job_1_call).`);
		expect(item!.text_body).not.toContain(`shell_exit_${shells[1]!.toolInvocationId}`);
		expect(item!.text_body).not.toContain(command.input_item_id);
		expect(item!.text_body).not.toContain(shells[0]!.processRef); expect(item!.text_body).not.toContain("keep reminder");
		const ready = world.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(turn) as { ready_event_seq: number };
		expect(readCaptainTurnProducedHistory(world.db, turn, ready.ready_event_seq).filter(i => i.itemId === item!.item_id).map(i => i.text)).toEqual([item!.text_body]);
	});
	for (const answered of [false, true]) it(`a failed correction carrier keeps history=${answered}; only a historyless attempt is carried again`, async () => {
		const { world, shells, command } = await scene();
		const notice = apply(world, command.command_id); finishTurn(world, notice, CAPTAIN_HANDLE.conversationId);
		confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
		const attempt = addTurn(world, CAPTAIN_HANDLE, "attempt");
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, attempt, world.tick());
		expect(corrections(world)).toHaveLength(1);
		if (answered) modelToolCall(world, attempt, "answer", "tool:test", {});
		terminalizeTurn(world.db, { turn_id: attempt, status: "failed", terminal_at: world.tick() });
		const next = addTurn(world, CAPTAIN_HANDLE, "next");
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, next, world.tick());
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, next, world.tick());
		expect(corrections(world)).toHaveLength(answered ? 1 : 2);
		expect(readRuntimeNoticeCorrectionItemIdsSync(world.db, next)).toEqual(answered ? [] : [corrections(world)[1]!.item_id]);
		expect(rows(world)).toHaveLength(1);
	});
	it("confirmation and use in the same millisecond cross real writer boundaries; first confirmation wins", async () => {
		const { world, shells, command } = await scene(1, false, true);
		const turn = apply(world, command.command_id);
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick()); expect(corrections(world)).toEqual([]);
		expect(confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() }).kind).toBe("confirmed");
		expect(recordShellProcessStopSucceeded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() }).kind).toBe("already_confirmed");
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick());
		expect(corrections(world)).toHaveLength(1); expect(corrections(world)[0]!.text_body).toContain(USER);
		const order = world.db.sqlite.prepare("SELECT event_type FROM events WHERE event_type IN ('shell_process.end_confirmed','conversation_item.published') ORDER BY event_seq").all() as Array<{ event_type: string }>;
		expect(order.slice(-2).map(e => e.event_type)).toEqual(["shell_process.end_confirmed", "conversation_item.published"]);
	});
	it("an old-version writer that rendered after confirmation still gets a correction; event order alone is not a read receipt", async () => {
		const { world, command } = await scene(1, false, true, true);
		const original = world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(command.input_item_id) as { text_body: string };
		expect(original.text_body).toContain("it is not confirmed that the process has exited");
		const sequence = world.db.sqlite.prepare("SELECT event_type FROM events WHERE event_type IN ('shell_process.end_confirmed','conversation_item.published') ORDER BY event_seq").all() as Array<{ event_type: string }>;
		expect(sequence.slice(-2).map(e => e.event_type)).toEqual(["shell_process.end_confirmed", "conversation_item.published"]);
		const turn = apply(world, command.command_id); deliverRuntimeNoticesForTurn(world.db, turn, world.tick());
		expect(corrections(world)).toHaveLength(1); expect(corrections(world)[0]!.text_body).toContain(USER);
		expect(world.db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(command.input_item_id)).toEqual(original);
	});
	it("a future queued notice is not pulled into an unrelated live Turn, nor does a cancelled unread notice acquire a correction", async () => {
		const { world, shells, command } = await scene();
		confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
		const turn = addTurn(world, CAPTAIN_HANDLE, "other");
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick()); expect(corrections(world)).toEqual([]);
		expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(command.command_id)).toEqual({ status: "queued" });
		expect(submitQueueManagementCommand(world.db, { command_type: "queue.item.cancel", client_command_id: "cancel_notice", queue_scope: command.queue_scope,
			now: world.tick(), target_command_id: command.command_id, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, command.queue_scope).snapshot_event_seq } as never)).toMatchObject({ kind: "accepted" });
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick()); expect(corrections(world)).toEqual([]);
	});
	it("a queued notice explicitly selected as Guide is corrected in its actual target Turn", async () => {
		const { world, shells, command } = await scene();
		const turn = addTurn(world, CAPTAIN_HANDLE, "guide_target");
		expect(submitQueueGuideCommand(world.db, { client_command_id: "guide_notice", queue_scope: command.queue_scope,
			target_command_id: command.command_id, expected_input_item_id: command.input_item_id, expected_turn_id: turn,
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, command.queue_scope).snapshot_event_seq, now: world.tick(),
		}, { modelBackedRuntime: true })).toMatchObject({ kind: "accepted" });
		confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick());
		expect(corrections(world)).toHaveLength(1); expect(corrections(world)[0]!.producer_turn_id).toBe(turn);
		expect(rows(world)).toHaveLength(1);
	});
	it("a failed historyless original is not resurrected; real redelivery writes a confirmed new notice and keeps both attempts", async () => {
		const { world, shells, command } = await scene();
		const failed = apply(world, command.command_id);
		terminalizeTurn(world.db, { turn_id: failed, status: "failed", terminal_at: world.tick() });
		confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
		const turn = addTurn(world, CAPTAIN_HANDLE, "later_message");
		appendRuntimeNoticeEndCorrectionsForTurn(world.db, turn, world.tick()); expect(corrections(world)).toEqual([]);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId); deliverCaptainRuntimeNotices(world.db, world.tick());
		expect(rows(world)).toHaveLength(2);
		const queued = world.db.sqlite.prepare("SELECT command_id,input_item_id FROM commands WHERE status='queued'").get() as { command_id: string; input_item_id: string };
		expect(world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(queued.input_item_id)).toMatchObject({ text_body: expect.stringContaining(USER) });
		expect(applyQueuedCommand(world.db, queued.command_id, { turn_id: "turn_redelivery" }, world.tick()).status).toBe("applied");
		startTurn(world.db, "turn_redelivery", world.tick()); deliverRuntimeNoticesForTurn(world.db, "turn_redelivery", world.tick());
		expect(corrections(world)).toEqual([]); expect(rows(world)).toHaveLength(2);
	});
	it("confirmation after a carrier was queued does not change the shell row, and an unconfirmed command stays byte-identical", async () => {
		const { world, shells, command } = await scene();
		const shell = world.db.sqlite.prepare("SELECT * FROM shell_processes WHERE process_ref=?").get(shells[0]!.processRef);
		const turn = apply(world, command.command_id); deliverRuntimeNoticesForTurn(world.db, turn, world.tick());
		expect(corrections(world)).toEqual([]);
		confirmShellProcessEnded(world.db, { process_ref: shells[0]!.processRef, at: world.tick() });
		expect(world.db.sqlite.prepare("SELECT * FROM shell_processes WHERE process_ref=?").get(shells[0]!.processRef)).toEqual(shell);
	});
	it("unknown confirmation does not assert empty output or a successful exit; known outcomes and unrelated output are unchanged", async () => {
		const { world, shells } = await scene();
		const process = shells[0]!.processRef;
		const unknown = `[Runtime notice, not a user message] Your background command ${process} was lost: the runtime no longer holds it (for example after a host restart), so it is not known whether it finished, how it ended, or whether the process is still running. Look at what it wrote and check for the process before relying on it; nothing was rerun.\nCommand: test`;
		const source = { source_kind: "shell_exit", process_ref: process };
		expect(runtimeNoticeTextWithEndConfirmation(world.db, source, unknown)).toBe(unknown);
		confirmShellProcessEnded(world.db, { process_ref: process, at: world.tick() });
		expect(runtimeNoticeTextWithEndConfirmation(world.db, source, unknown)).toBe(`[Runtime notice, not a user message] Your background command ${process} was lost: the runtime no longer holds it (for example after a host restart), so it is not known whether it finished or how it ended. The user has confirmed that the process is no longer running. Look at what it wrote before relying on it; nothing was rerun.\nCommand: test`);
		for (const text of ["ended with exit code 0", "was ended by signal SIGTERM", "timed out", "output: it is not confirmed that the process has exited"]) {
			expect(runtimeNoticeTextWithEndConfirmation(world.db, source, text)).toBe(text);
		}
	});
});
