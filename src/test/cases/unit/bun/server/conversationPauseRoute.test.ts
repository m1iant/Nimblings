import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { postConversationPauseRoute, readConversationPage } from "../../../../../server";
import { type AdapterStreamInput, type ModelStreamEvent } from "../../../../../model";
import { ensureTeammateConversation, submitCommand } from "../../../../../storage";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { SteerAdapter, steerGate, steerCaptainContext, steerSend } from "../../../../support/fixtures/steerRuntime.support";
/** Each held call ends `interrupted` when its cancellation was aborted, like a provider honoring abort. */
async function* heldReply(input: AdapterStreamInput, gate: Promise<void>, text: string): AsyncIterable<ModelStreamEvent> {
	await gate;
	if (input.cancellation?.aborted) {
		yield { kind: "failed", error: { code: "interrupted", message: "Provider call interrupted.", retryable: false } };
		return;
	}
	yield { kind: "text_delta", text };
	yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
}

describe("Conversation pause route", () => {
	it("interrupts a streaming Teammate chat reply, stays idempotent and accepts the next chat", async () => {
		const db = await openTempSessionDb("conversation-pause-teammate-chat");
		const gates = [steerGate(), steerGate()];
		const cancelled: boolean[] = [];
		const adapter = new SteerAdapter((input, ordinal) => {
			const run = async function* () {
				yield* heldReply(input, ordinal === 1 ? (gates[0] as { promise: Promise<void> }).promise : Promise.resolve(), `chat reply ${ordinal}`);
				cancelled.push(input.cancellation?.aborted === true);
			};
			return run();
		});
		const context = await steerCaptainContext(db, adapter, {
			teammateRegistry: createInMemoryTeammateRegistry([teammateDefinition("reviewer", "Reviewer")]).registry,
		});
		const owner = ensureTeammateConversation(db, { teammate_id: "reviewer" });
		const send = (clientId: string, message: string) => handleAppServerHttpMutationRequest(context, {
			method: "POST", path: `/sessions/${db.session.session_id}/conversations/${owner.conversation_id}/agent-messages`,
			body: JSON.stringify({ client_command_id: clientId, payload: { message } }),
		});
		try {
			expect((await send("chat_first", "First chat")).statusCode).toBe(200);
			await expect.poll(() => adapter.requests.length, { message: "the first chat reply starts streaming" }).toBe(1);
			const turnId = adapter.requests[0]?.provenance.turn_id as string;
			const pause = () => postConversationPauseRoute(context, { sessionId: db.session.session_id, conversationId: owner.conversation_id },
				{ client_command_id: "pause_chat", payload: { expected_turn_id: turnId, requested_by: { actor_id: "actor_captain" } } });
			expect(await pause()).toMatchObject({ http_status: 200, body: { status: "completed" } });
			gates[0]?.release();
			await context.agentRuntime?.waitForIdle();
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
			expect(cancelled).toEqual([true]);
			// Retrying the same command returns the stored outcome without settling anything again.
			expect(await pause()).toMatchObject({ http_status: 200, body: { status: "already_applied" } });
			expect((await send("chat_second", "Second chat")).statusCode).toBe(200);
			await expect.poll(() => db.sqlite.prepare("SELECT status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal DESC LIMIT 1").get(owner.conversation_id),
				{ message: "the next chat runs normally" }).toEqual({ status: "completed" });
		} finally {
			for (const gate of gates) gate.release();
			await context.agentRuntime?.stop();
		}
	});

	it("stops a running Captain Turn through the same route: its live model call is aborted, the Turn ends, the next message runs", async () => {
		const db = await openTempSessionDb("conversation-interrupt-captain");
		const abortSeenWhileHeld: boolean[] = [];
		const adapter = new SteerAdapter((input, ordinal) => (async function* () {
			if (ordinal === 1) {
				// Held until this call's own cancellation fires (the stop is what releases it); a bounded wait keeps a broken stop from hanging.
				for (let waited = 0; waited < 400 && input.cancellation?.aborted !== true; waited += 1) await new Promise<void>((resolve) => setTimeout(resolve, 5));
				abortSeenWhileHeld.push(input.cancellation?.aborted === true);
				yield { kind: "failed", error: { code: "interrupted", message: "Provider call interrupted.", retryable: false } };
				return;
			}
			yield { kind: "text_delta", text: `captain reply ${ordinal}` };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		})());
		const context = await steerCaptainContext(db, adapter);
		let sent: ReturnType<typeof steerSend> | undefined;
		try {
			sent = steerSend(context, "captain_work", "Captain work");
			await expect.poll(() => adapter.requests.length, { message: "the Captain model call starts" }).toBe(1);
			const turnId = adapter.requests[0]?.provenance.turn_id as string;
			const pause = () => postConversationPauseRoute(context, { sessionId: db.session.session_id, conversationId: "conversation_captain" },
				{ client_command_id: "interrupt_captain", payload: { expected_turn_id: turnId, requested_by: { actor_id: "actor_captain" } } });
			expect(await pause()).toMatchObject({ http_status: 200, body: { status: "completed" } });
			await expect.poll(() => abortSeenWhileHeld, { message: "the live model call was aborted by the stop, not by anything else" }).toEqual([true]);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
			// Retrying the same command returns the stored outcome.
			expect(await pause()).toMatchObject({ http_status: 200, body: { status: "already_applied" } });
			await sent;
			await context.captainInteractionService?.waitForIdle?.();
			expect(steerSend(context, "captain_next", "Next question")).toBeTruthy();
			await expect.poll(() => db.sqlite.prepare("SELECT status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal DESC LIMIT 1").get(),
				{ message: "Captain answers the next message normally" }).toEqual({ status: "completed" });
		} finally {
			await sent;
			await context.captainInteractionService?.waitForIdle?.();
		}
	});

	it("cancels the blocked foreground spawn the Captain Turn waits for, without waiting for the child to let go", async () => {
		const db = await openTempSessionDb("conversation-interrupt-captain-spawn");
		let releaseChild!: () => void;
		const childRelease = new Promise<void>((resolve) => { releaseChild = resolve; });
		let childTurnId: string | undefined;
		const adapter = new SteerAdapter((input, ordinal) => (async function* () {
			const turn = db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(input.request.provenance.turn_id) as { parent_turn_id: string | null };
			if (turn.parent_turn_id) {
				childTurnId = input.request.provenance.turn_id as string;
				await childRelease;
				yield { kind: "text_delta", text: "Late child output must stay fenced." };
				yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
				return;
			}
			if (ordinal === 1) {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "held_child_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Hold this child.", target: { kind: "new" } } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
				return;
			}
			yield { kind: "text_delta", text: `captain reply ${ordinal}` };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		})());
		const context = await steerCaptainContext(db, adapter);
		let sent: ReturnType<typeof steerSend> | undefined;
		try {
			sent = steerSend(context, "captain_spawn", "Spawn a child and wait");
			await expect.poll(() => childTurnId, { message: "the child round starts and is held" }).toBeTruthy();
			const captainTurnId = (db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(childTurnId) as { parent_turn_id: string }).parent_turn_id;
			// The waited-for child belongs to Captain's reply: its own page says Interrupt is not available and why.
			const childConversationId = (db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(childTurnId) as { conversation_id: string }).conversation_id;
			const childPage = await readConversationPage(context, childConversationId);
			if (childPage?.status !== "ok") throw new Error("expected the child's Conversation page");
			expect(childPage.turn_interrupt).toEqual({ available: false, reason: "interrupt_owner_unavailable" });
			const stopped = await postConversationPauseRoute(context, { sessionId: db.session.session_id, conversationId: "conversation_captain" },
				{ client_command_id: "interrupt_captain_spawn", payload: { expected_turn_id: captainTurnId, requested_by: { actor_id: "actor_captain" } } });
			expect(stopped).toMatchObject({ http_status: 200, body: { status: "completed" } });
			// Captain lets go of the blocked call at once: its send settles although the child is still held.
			await sent;
			await context.captainInteractionService?.waitForIdle?.();
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?,?) ORDER BY turn_id").all(captainTurnId, childTurnId as string)
				.map((row) => (row as { status: string }).status)).toEqual(["interrupted", "interrupted"]);
		} finally {
			releaseChild();
			await sent;
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("reads Captain's Interrupt availability: exact Turn while it works, and the plain reason when nothing runs", async () => {
		const db = await openTempSessionDb("conversation-interrupt-captain-read");
		const gate = steerGate();
		const adapter = new SteerAdapter((input, ordinal) => heldReply(input, ordinal === 1 ? gate.promise : Promise.resolve(), `captain reply ${ordinal}`));
		const context = await steerCaptainContext(db, adapter);
		let sent: ReturnType<typeof steerSend> | undefined;
		try {
			const idle = await readConversationPage(context, "conversation_captain");
			if (idle?.status !== "ok") throw new Error("expected Conversation page");
			expect(idle.turn_interrupt).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
			sent = steerSend(context, "captain_read", "Captain work");
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = adapter.requests[0]?.provenance.turn_id as string;
			const running = await readConversationPage(context, "conversation_captain");
			if (running?.status !== "ok") throw new Error("expected Conversation page");
			expect(running.turn_interrupt).toEqual({ available: true, expected_turn_id: turnId });
			// A Session pause keeps it available for Captain.
			submitCommand(db, { command_type: "session.pause", client_command_id: "pause_read", expected_control_sequence: 0 });
			const paused = await readConversationPage(context, "conversation_captain");
			if (paused?.status !== "ok") throw new Error("expected Conversation page");
			expect(paused.turn_interrupt).toEqual({ available: true, expected_turn_id: turnId });
			// A Teammate's page carries the same kind of answer: nothing runs in her conversation, so the plain reason.
			const owner = ensureTeammateConversation(db, { teammate_id: "reviewer" });
			const teammate = await readConversationPage(context, owner.conversation_id);
			if (teammate?.status !== "ok") throw new Error("expected the Teammate's Conversation page");
			expect(teammate.turn_interrupt).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
		} finally {
			// The paused Session would hold the Captain Turn at its next safe point: continue it before the call is released.
			submitCommand(db, { command_type: "session.continue", client_command_id: "continue_read", expected_control_sequence: 1 });
			gate.release();
			await sent;
			await context.captainInteractionService?.continueSessionExecution?.();
			await context.captainInteractionService?.waitForIdle?.();
		}
	});
});
