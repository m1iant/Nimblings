import { describe, expect, it } from "vitest";
import {
	applyQueuedCommand,
	completeModelCall,
	completeToolInvocation,
	startManagedShell,
	markManagedShellRunning,
	startInputRequest,
	createActorConversation,
	completeTurnWithAssistantOutput,
	ensureCaptainActorConversation,
	readSessionExecutionStateSync,
	recoverSessionStartup,
	runSessionExecutionStart,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { SessionExecutionPausedError } from "../../../../../storage/sessions/sessionExecutionControl";
import { runSessionGuard } from "../../../../../storage/sessions/sessionExecutionControl";
import { createTeammateTurnLane } from "../../../../../execution/agents/teammateTurnLane";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

function control(
	db: SessionDbHandle,
	action: "pause" | "continue",
	sequence: number,
	id = `${action}_${sequence}`,
) {
	return submitCommand(db, {
		client_command_id: id,
		command_type: `session.${action}`,
		expected_control_sequence: sequence,
	});
}

async function fixture() {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: "captain",
		conversation_id: "captain_conversation",
	});
	const admitted = submitCommand(db, {
		client_command_id: "first",
		command_type: "captain.send_message",
		conversation_id: "captain_conversation",
		input: { text: "First" },
	});
	if (admitted.kind !== "accepted") throw new Error("fixture admission failed");
	applyQueuedCommand(db, admitted.command.command_id, {
		turn_id: "turn_first",
	});
	return db;
}

describe("Session execution control", () => {
	it.each(["running", "tool_paused", "tool_continue"] as const)(
		"preserves same-Teammate A/B/C order across %s continuation",
		async (boundary) => {
			const db = await fixture();
			// One Teammate owns one Conversation; its three tasks queue there as Turns A/B/C.
			createActorConversation(db, {
				actor_id: "actor_reviewer",
				actor_kind: "teammate",
				parent_actor_id: "captain",
				teammate_id: "reviewer",
				conversation_id: "conversation_reviewer",
			});
			for (const id of ["A", "B", "C"]) {
				db.transaction((tx) => {
					const item = appendAcceptedItemInTx(tx, {
						conversation_id: "conversation_reviewer",
						item_kind: "user_input",
						text_body: id,
					});
					createTurnInTx(tx, {
						turn_id: id,
						actor_id: "actor_reviewer",
						conversation_id: "conversation_reviewer",
						input_item_id: item.item_id,
						execution_teammate_id: "reviewer",
					});
				});
			}
			const lane = createTeammateTurnLane({
				db,
				teammateRegistry: teammateRegistryFor(
					teammateDefinition("reviewer", "Review"),
				),
			});
			expect((await lane.acquire("A")).kind).toBe("acquired");
			const before = db.sqlite
				.prepare(
					"SELECT turn_id,ready_event_seq FROM turns WHERE execution_teammate_id='reviewer' ORDER BY ready_event_seq",
				)
				.all();
			if (boundary !== "running")
				startToolInvocation(db, {
					tool_invocation_id: "tool_A",
					tool_id: "tool:test",
					direct: { turn_id: "A", input: {} },
				});
			control(db, "pause", 0);
			if (boundary === "tool_continue") control(db, "continue", 1);
			if (boundary !== "running") {
				completeToolInvocation(db, {
					tool_invocation_id: "tool_A",
					outcome: "success",
					result: { value: "A settled" },
				});
				lane.release("A");
			}
			const waiting = Promise.all([
				boundary === "running" ? lane.recover("A") : lane.acquire("A"),
				lane.acquire("B"),
				lane.acquire("C"),
			]);
			await Promise.resolve();
			if (boundary !== "tool_continue") control(db, "continue", 1);
			expect((await waiting).map((result) => result.kind)).toEqual([
				"acquired",
				"queued",
				"queued",
			]);
			expect(
				db.sqlite
					.prepare(
						"SELECT turn_id,ready_event_seq FROM turns WHERE execution_teammate_id='reviewer' ORDER BY ready_event_seq",
					)
					.all(),
			).toEqual(before);
			expect(
				db.sqlite
					.prepare(
						"SELECT turn_id,ready_event_seq FROM turns WHERE execution_teammate_id='reviewer' ORDER BY ready_event_seq",
					)
					.all(),
			).toEqual(
				db.sqlite
					.prepare(
						"SELECT subject_id AS turn_id, MAX(event_seq) AS ready_event_seq FROM events WHERE event_type='turn.ready' AND subject_id IN ('A','B','C') GROUP BY subject_id ORDER BY ready_event_seq",
					)
					.all(),
			);
			for (const id of ["A", "B", "C"]) {
				if (id !== "A") expect((await lane.acquire(id)).kind).toBe("acquired");
				completeTurnWithAssistantOutput(db, {
					turn_id: id,
					status: "completed",
					assistant: {
						conversation_id: "conversation_reviewer",
						text: `${id} done`,
					},
				});
				lane.release(id);
			}
		},
	);

	it("a later Tool begun after Continue uses the ordinary new ready position", async () => {
		const db = await fixture();
		startTurn(db, "turn_first");
		startToolInvocation(db, {
			tool_invocation_id: "before_pause",
			tool_id: "tool:test",
			direct: { turn_id: "turn_first", input: {} },
		});
		control(db, "pause", 0);
		control(db, "continue", 1);
		completeToolInvocation(db, {
			tool_invocation_id: "before_pause",
			outcome: "success",
			result: {},
		});
		const before = db.sqlite
			.prepare("SELECT ready_event_seq FROM turns WHERE turn_id='turn_first'")
			.get() as { ready_event_seq: number };
		startTurn(db, "turn_first");
		startToolInvocation(db, {
			tool_invocation_id: "after_continue",
			tool_id: "tool:test",
			direct: { turn_id: "turn_first", input: {} },
		});
		completeToolInvocation(db, {
			tool_invocation_id: "after_continue",
			outcome: "success",
			result: {},
		});
		const after = db.sqlite
			.prepare("SELECT ready_event_seq FROM turns WHERE turn_id='turn_first'")
			.get() as { ready_event_seq: number };
		expect(after.ready_event_seq).toBeGreaterThan(before.ready_event_seq);
		expect(
			db.sqlite
				.prepare(
					"SELECT MAX(event_seq) AS ready_event_seq FROM events WHERE event_type='turn.ready' AND subject_id='turn_first'",
				)
				.get(),
		).toEqual(after);
	});

	it("counts a running Guard until settlement, releases on throw, and parks the next Guard", async () => {
		const db = await fixture();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const active = runSessionGuard(db, async () => {
			await gate;
			throw new Error("checker failed");
		});
		const observed = active.catch((error: Error) => error.message);
		await Promise.resolve();
		control(db, "pause", 0);
		expect(readSessionExecutionStateSync(db).status).toBe("pausing");
		let nextStarts = 0;
		const next = runSessionGuard(db, async () => {
			nextStarts++;
			return "checked";
		});
		release();
		expect(await observed).toBe("checker failed");
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		expect(nextStarts).toBe(0);
		control(db, "continue", 1);
		expect(await next).toBe("checked");
		expect(nextStarts).toBe(1);
	});

	it("accepts an Input answer while paused without dispatch and excludes detached Shell settlement", async () => {
		const db = await fixture();
		startTurn(db, "turn_first");
		const request = startInputRequest(db, {
			tool_invocation_id: "input_first",
			direct: { turn_id: "turn_first", input: { prompt: "Answer" } },
		});
		control(db, "pause", 0);
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		expect(
			submitCommand(db, {
				command_type: "input.answer",
				client_command_id: "answer",
				input_request_id: request.input_request_id,
				answer: "yes",
			}).kind,
		).toBe("accepted");
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		control(db, "continue", 1);
		startTurn(db, "turn_first");
		const launcher = startToolInvocation(db, {
			tool_id: "tool:shell.exec",
			direct: {
				turn_id: "turn_first",
				input: { command: "fixture-background", mode: "background" },
			},
		});
		control(db, "pause", 2);
		expect(readSessionExecutionStateSync(db).status).toBe("pausing");
		completeToolInvocation(db, {
			tool_invocation_id: launcher.tool_invocation_id,
			outcome: "success",
			result: { process_ref: "detached" },
		});
		startManagedShell(db, {
			process_ref: "detached",
			origin_tool_invocation_id: launcher.tool_invocation_id,
			command: "fixture-background",
		});
		markManagedShellRunning(db, "detached");
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		expect(
			db.sqlite
				.prepare(
					"SELECT operation_status FROM operations WHERE operation_id='detached'",
				)
				.get(),
		).toEqual({ operation_status: "running" });
	});
	it("linearizes Pause before Turn/model/tool starts and preserves FIFO/ready order", async () => {
		const db = await fixture();
		const before = db.sqlite
			.prepare("SELECT turn_id,status,ready_event_seq FROM turns")
			.all();
		expect(control(db, "pause", 0).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(db)).toMatchObject({
			status: "paused",
			control_sequence: 1,
		});
		expect(() => startTurn(db, "turn_first")).toThrow(
			SessionExecutionPausedError,
		);
		const queued = submitCommand(db, {
			client_command_id: "second",
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text: "Second" },
		});
		if (queued.kind !== "accepted") throw new Error("queue admission failed");
		expect(applyQueuedCommand(db, queued.command.command_id).status).toBe(
			"queued",
		);
		expect(
			db.sqlite
				.prepare("SELECT turn_id,status,ready_event_seq FROM turns")
				.all(),
		).toEqual(before);
		const request = {
			client_command_id: "continue_1",
			command_type: "session.continue" as const,
			expected_control_sequence: 1,
		};
		expect(submitCommand(db, request).kind).toBe("accepted");
		expect(submitCommand(db, request).kind).toBe("idempotent");
		expect(control(db, "pause", 0).kind).toBe("idempotent");
		expect(readSessionExecutionStateSync(db)).toMatchObject({
			status: "running",
			control_sequence: 2,
		});
		expect(control(db, "pause", 0, "stale_pause")).toMatchObject({
			kind: "rejected",
			code: "session_control_stale",
		});
		startTurn(db, "turn_first");
		control(db, "pause", 2);
		expect(() =>
			startModelCall(db, {
				turn_id: "turn_first",
				model_call_id: "forbidden",
				provider_id: "fake",
				model_id: "model",
			}),
		).toThrow(SessionExecutionPausedError);
		expect(() =>
			startToolInvocation(db, {
				tool_id: "tool:test",
				direct: { turn_id: "turn_first", input: {} },
			}),
		).toThrow(SessionExecutionPausedError);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM operations").get(),
		).toEqual({ count: 0 });
	});

	it("settles already-started model work while paused and permits Continue from pausing", async () => {
		const db = await fixture();
		startTurn(db, "turn_first");
		startModelCall(db, {
			model_call_id: "model_first",
			turn_id: "turn_first",
			provider_id: "fake",
			model_id: "model",
		});
		expect(control(db, "pause", 0).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(db).status).toBe("pausing");
		expect(control(db, "continue", 1).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(db).status).toBe("running");
		control(db, "pause", 2);
		completeModelCall(db, {
			model_call_id: "model_first",
			responses: [
				{ item_kind: "assistant_output", text_body: "Finished current unit" },
			],
		});
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		expect(
			db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id='turn_first'")
				.get(),
		).toEqual({ status: "running" });
	});

	it("parks an asynchronous durable start with no lost reminder and honors stale signals", async () => {
		const db = await fixture();
		control(db, "pause", 0);
		let started = 0;
		const pending = runSessionExecutionStart(db, () => {
			startTurn(db, "turn_first");
			started++;
		});
		await Promise.resolve();
		expect(started).toBe(0);
		control(db, "continue", 1);
		control(db, "pause", 0); // same-ID replay of the old Pause cannot re-close the fence.
		await pending;
		expect(started).toBe(1);
		expect(readSessionExecutionStateSync(db).status).toBe("running");
	});

	it("recovers an unknown operation on reopen without removing Session Pause", async () => {
		let db = await fixture();
		startTurn(db, "turn_first");
		startModelCall(db, {
			model_call_id: "unknown_model",
			turn_id: "turn_first",
			provider_id: "fake",
			model_id: "model",
		});
		control(db, "pause", 0);
		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db });
		expect(recovery.crashedOperationIds).toContain("unknown_model");
		expect(readSessionExecutionStateSync(db)).toMatchObject({
			status: "paused",
			control_sequence: 1,
		});
		expect(
			db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id='turn_first'")
				.get(),
		).toEqual({ status: "interrupted" });
		control(db, "continue", 1);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get(),
		).toEqual({ count: 1 });
	});
});
