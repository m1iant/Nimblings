import { describe, expect, it, vi } from "vitest";
import {
	beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup,
	readConversationRecoveryFactsSync, readConversationReopenStateSync, readCurrentRuntimeEpochSync,
	applyQueuedCommand, submitCommand, recoverSessionStartup,
	submitAgentDirectMessage, startTurn,
	startToolInvocation,
} from "../../../../../storage";
import { addTeammate, addTurn, askUser, endChild, finishTool, finishTurn, modelToolCall, spawnChild, startAsyncShell, startTool, startUnansweredModelCall, CAPTAIN_HANDLE, openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { attachInputRequestInTx } from "../../../../../storage/commands/inputRequestWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";

describe("host epoch storage authority", () => {
	// Runtime tool loops serialize questionnaires. These are legal storage-writer
	// states testing the sampler's exclusion, not claims of a reachable mixed batch.
	for (const owner of ["Captain", "Teammate", "Nimbling"] as const) for (const exit of ["close", "lost"] as const) for (const work of ["model", "model-sourced tool", "direct tool", "foreground child"] as const) {
		// Nimbling Actors cannot spawn, including in their direct chats.
		if (owner === "Nimbling" && work === "foreground child") continue;
		it(`${owner} questionnaire does not hide an unsettled ${work} in the same Turn at ${exit}`, async () => {
			const world = await openIdleWorld(), db = world.db;
			prepareSessionRuntimeStartup(db, world.tick());
			const actor = owner === "Teammate" ? addTeammate(world, "busy_question_owner") : CAPTAIN_HANDLE;
			let conversationId = actor.conversationId, turnId: string;
			if (owner === "Nimbling") {
				const parent = addTurn(world, CAPTAIN_HANDLE, "finished_delegation");
				const spawned = spawnChild(world, CAPTAIN_HANDLE, parent, "busy_question_nimbling", "foreground");
				endChild(world, spawned.childTurnId);
				finishTool(world, spawned.agentSpawnId);
				finishTurn(world, parent, "conversation_captain");
				conversationId = "conversation_nimbling_busy_question_nimbling";
				turnId = submitAgentDirectMessage({ db, conversationId, clientCommandId: "separate_question_chat", text: "Ask me", at: world.tick() }).turnId!;
				startTurn(db, turnId, world.tick());
			} else turnId = addTurn(world, actor, "question_and_work");
			// Admit the questionnaire Tool while its owner is runnable, as the Tool service
			// does before its handler attaches the InputRequest. Never bypass admission fences.
			const { tool_invocation_id: inputRequestId } = startToolInvocation(db, { tool_invocation_id: "question_with_work", tool_id: "tool:user.input_request", direct: { turn_id: turnId, input: { prompt: "Which one?" } }, created_at: world.tick() });
			db.transaction(tx => transitionOperationRunningInTx(tx, inputRequestId, world.tick()));
			if (work === "model") startUnansweredModelCall(world, turnId, "unsettled_model");
			if (work === "model-sourced tool") startTool(world, turnId, "unsettled_tool", "tool:web.fetch", { url: "https://example.invalid" });
			if (work === "direct tool") startToolInvocation(db, { tool_invocation_id: "direct_unsettled_tool", tool_id: "tool:web.fetch", direct: { turn_id: turnId, input: { url: "https://example.invalid" } }, created_at: world.tick() });
			if (work === "foreground child") spawnChild(world, actor, turnId, "unsettled_child", "foreground");
			db.transaction(tx => attachInputRequestInTx(tx, { input_request_id: inputRequestId, created_at: world.tick() }));
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "waiting_input" });
			expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputRequestId)).toEqual({ status: "pending" });
			if (exit === "close") { beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick()); }
			prepareSessionRuntimeStartup(db, world.tick());
			const epoch = db.sqlite.prepare("SELECT boundary_had_work FROM session_runtime_epochs WHERE ended_event_seq IS NOT NULL ORDER BY opened_event_seq DESC LIMIT 1").get();
			expect(epoch).toEqual({ boundary_had_work: 1 });
			const cuts = db.sqlite.prepare(`SELECT member.value AS cut FROM session_runtime_epochs epoch
				JOIN events event ON event.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq),json_each(event.payload_json,'$.turns') member
				WHERE epoch.ended_event_seq IS NOT NULL`).all() as Array<{ cut: string }>;
			expect(cuts.map(row => JSON.parse(row.cut).turn_id)).toContain(turnId);
			recoverSessionStartup({ db, now: world.tick });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
			expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputRequestId)).toEqual({ status: "cancelled" });
			expect(readConversationRecoveryFactsSync(db, conversationId).pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: true, had_work: true, exit_kind: exit === "close" ? "closed" : "lost" });
			recoverSessionStartup({ db, now: world.tick });
			expect(db.sqlite.prepare("SELECT event_type FROM events WHERE subject_id=? AND event_type IN ('input_request.cancelled','input_request.answered')").all(inputRequestId)).toEqual([{ event_type: "input_request.cancelled" }]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 0 });
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		});
	}

	for (const exit of ["close", "lost"] as const) for (const work of ["finished model", "finished tool", "background child", "background shell"] as const) {
		it(`preserves a questionnaire with ${work} at ${exit} without sampling its Turn`, async () => {
			const world = await openIdleWorld(), db = world.db;
			prepareSessionRuntimeStartup(db, world.tick());
			const turnId = addTurn(world, CAPTAIN_HANDLE, "question_with_settled_or_background_work");
			if (work === "finished model") modelToolCall(world, turnId, "finished_model", "tool:file.read", { path: "unused" });
			if (work === "finished tool") finishTool(world, startTool(world, turnId, "finished_tool", "tool:file.read", { path: "unused" }));
			if (work === "background child") spawnChild(world, CAPTAIN_HANDLE, turnId, "background_child", "background");
			if (work === "background shell") startAsyncShell(world, turnId, "background_shell");
			const inputRequestId = askUser(world, turnId, "only_foreground_question");
			if (exit === "close") { beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick()); }
			prepareSessionRuntimeStartup(db, world.tick());
			const cuts = db.sqlite.prepare(`SELECT member.value AS cut FROM session_runtime_epochs epoch
				JOIN events event ON event.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq),json_each(event.payload_json,'$.turns') member
				WHERE epoch.ended_event_seq IS NOT NULL`).all() as Array<{ cut: string }>;
			expect(cuts.map(row => JSON.parse(row.cut).turn_id)).not.toContain(turnId);
			expect(db.sqlite.prepare("SELECT boundary_had_work FROM session_runtime_epochs WHERE ended_event_seq IS NOT NULL ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ boundary_had_work: work.startsWith("background") ? 1 : 0 });
			recoverSessionStartup({ db, now: world.tick });
			expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputRequestId)).toEqual({ status: "pending" });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "waiting_input" });
			expect(readConversationRecoveryFactsSync(db, "conversation_captain").pending_resume).toBeUndefined();
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		});
	}

	for (const owner of ["Captain", "Teammate", "Nimbling"] as const) for (const exit of ["close", "lost"] as const) for (const otherWork of [false, true]) {
		it(`${owner} durable questionnaire survives ${exit}; other running work=${otherWork} alone determines host risk`, async () => {
			const world = await openIdleWorld(), db = world.db;
			prepareSessionRuntimeStartup(db, world.tick());
			let conversationId = "conversation_captain", turnId: string;
			if (owner === "Nimbling") {
				const parent = addTurn(world, CAPTAIN_HANDLE, "delegation");
				const spawned = spawnChild(world, CAPTAIN_HANDLE, parent, "question_nimbling", "foreground");
				endChild(world, spawned.childTurnId);
				finishTool(world, spawned.agentSpawnId);
				finishTurn(world, parent, "conversation_captain");
				conversationId = "conversation_nimbling_question_nimbling";
				turnId = submitAgentDirectMessage({ db, conversationId, clientCommandId: "new_nimbling_chat", text: "A separate direct chat", at: world.tick() }).turnId!;
				expect(turnId).toBeTypeOf("string");
				startTurn(db, turnId, world.tick());
			} else {
				const actor = owner === "Captain" ? CAPTAIN_HANDLE : addTeammate(world, "question_teammate");
				conversationId = actor.conversationId;
				turnId = addTurn(world, actor, "question");
			}
			const inputRequestId = askUser(world, turnId, "pending");
			const readQuestion = () => db.sqlite.prepare("SELECT request.*,tool.source_tool_call_item_id,tool.direct_turn_id,tool.result_item_id FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id WHERE request.input_request_id=?").get(inputRequestId);
			const before = readQuestion();
			let otherTurn: string | undefined;
			if (otherWork) {
				otherTurn = addTurn(world, addTeammate(world, "busy_teammate"), "busy");
				startUnansweredModelCall(world, otherTurn, "busy");
			}
			if (exit === "close") { beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick()); }
			prepareSessionRuntimeStartup(db, world.tick());
			const epoch = db.sqlite.prepare("SELECT epoch.boundary_had_work,event.payload_json FROM session_runtime_epochs epoch JOIN events event ON event.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq) WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq DESC LIMIT 1").get() as { boundary_had_work: number; payload_json: string };
			expect(epoch.boundary_had_work).toBe(Number(otherWork));
			expect(JSON.parse(epoch.payload_json).turns.map((cut: { turn_id: string }) => cut.turn_id)).toEqual(otherTurn ? [otherTurn] : []);
			const recovered = recoverSessionStartup({ db, now: world.tick });
			expect(readQuestion()).toEqual(before);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "waiting_input" });
			expect(recovered.waitingInputRequestIds).toEqual([inputRequestId]);
			expect(recovered.interruptedTurnIds).toEqual(otherTurn ? [otherTurn] : []);
			expect(readConversationRecoveryFactsSync(db, conversationId).pending_resume).toBeUndefined();
			expect(db.sqlite.prepare("SELECT event_type FROM events WHERE subject_id=? AND event_type IN ('input_request.cancelled','input_request.answered')").all(inputRequestId)).toEqual([]);
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		});
	}

	it("backfills only the just-ended cut and checks existing retry records before requalifying", async () => {
		const world = await openIdleWorld(), db = world.db;
		prepareSessionRuntimeStartup(db, world.tick());
		const turnId = addTurn(world, CAPTAIN_HANDLE, "one-cut-only");
		beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick());
		prepareSessionRuntimeStartup(db, world.tick());
		recoverSessionStartup({ db, now: world.tick });
		const retryable = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").all(turnId);
		expect(retryable).toHaveLength(1);
		const reads = vi.spyOn(db.sqlite, "prepare");
		try {
			recoverSessionStartup({ db, now: world.tick });
			expect(reads.mock.calls.filter(([sql]) => String(sql).includes("WHERE turn_row.turn_id = ? AND")), "the sampled Turn already has a retry record; do not recompute its closure").toEqual([]);
			beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick());
			prepareSessionRuntimeStartup(db, world.tick());
			reads.mockClear();
			recoverSessionStartup({ db, now: world.tick });
			expect(reads.mock.calls.filter(([sql]) => String(sql).includes("WHERE turn_row.turn_id = ? AND")), "the just-ended cut is empty; do not rescan the old interrupted Turn").toEqual([]);
			expect(db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").all(turnId)).toEqual(retryable);
			expect(readConversationRecoveryFactsSync(db, "conversation_captain").pending_resume).toMatchObject({ source_turn_id: turnId });
		} finally { reads.mockRestore(); }
	});

	it("records an immutable original boundary and permits only one current epoch", async () => {
		const world = await openIdleWorld();
		const db = world.db;
		prepareSessionRuntimeStartup(db, world.tick());
		const original = readCurrentRuntimeEpochSync(db)!;
		beginSessionRuntimeClose(db, world.tick());
		const cut = readCurrentRuntimeEpochSync(db)!;
		expect(cut.boundary_had_work).toBe(0);
		beginSessionRuntimeClose(db, world.tick());
		expect(readCurrentRuntimeEpochSync(db)).toEqual(cut);
		expect(() => db.sqlite.prepare("UPDATE session_runtime_epochs SET boundary_had_work=1 WHERE epoch_id=?").run(original.epoch_id)).toThrow("immutable");
		expect(() => db.sqlite.prepare("UPDATE session_runtime_epochs SET opened_event_seq=opened_event_seq+1 WHERE epoch_id=?").run(original.epoch_id)).toThrow("immutable");
		completeSessionRuntimeClose(db, world.tick());
		expect(readCurrentRuntimeEpochSync(db)).toBeUndefined();
		const ended = db.sqlite.prepare("SELECT * FROM session_runtime_epochs").get();
		prepareSessionRuntimeStartup(db, world.tick());
		expect(db.sqlite.prepare("SELECT * FROM session_runtime_epochs WHERE epoch_id=?").get(original.epoch_id)).toEqual(ended);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
	});

	it("derives first/new-conversation facts and opens only when a queued user command actually applies", async () => {
		const world = await openIdleWorld();
		const db = world.db;
		prepareSessionRuntimeStartup(db, world.tick());
		expect(readConversationReopenStateSync(db, "conversation_captain")).toMatchObject({ first_runtime: true, new_conversation: false, notice_opening_pending: false });
		beginSessionRuntimeClose(db, world.tick()); completeSessionRuntimeClose(db, world.tick());
		prepareSessionRuntimeStartup(db, world.tick());
		expect(readConversationRecoveryFactsSync(db, "conversation_captain")).toEqual({ pending_resume: undefined });
		expect(readConversationReopenStateSync(db, "conversation_captain")).toMatchObject({ first_runtime: false, new_conversation: false, notice_opening_pending: true, can_release: false });
		const fresh = addTeammate(world, "new-after-reopen");
		expect(readConversationReopenStateSync(db, fresh.conversationId)).toMatchObject({ first_runtime: false, new_conversation: true, notice_opening_pending: false });
		const decision = submitCommand(db, { command_type: "captain.send_message", client_command_id: "person-opens", conversation_id: "conversation_captain", input: { text: "Hello again" }, now: world.tick() });
		if (decision.kind !== "accepted") throw new Error(JSON.stringify(decision));
		expect(readConversationReopenStateSync(db, "conversation_captain")).toMatchObject({ notice_opening_pending: true, pending_ordinary_count: 1 });
		expect(applyQueuedCommand(db, decision.command.command_id, { turn_id: "actual-opening" }, world.tick()).status).toBe("applied");
		expect(readConversationReopenStateSync(db, "conversation_captain")).toMatchObject({ notice_opening_pending: false, pending_ordinary_count: 0 });
	});
});
