import { describe, expect, it } from "vitest";

import {
	ConversationReadInputError,
	applyQueuedCommand,
	closeConversation,
	completeModelCall,
	completeTurnWithAssistantOutput,
	createSessionDbHandle,
	createActorConversation,
	createDefaultAINodeConversation,
	ensureCaptainActorConversation,
	interruptSettledTurnForRecovery,
	listConversationTurns,
	listConversations,
	publishArtifact,
	readConversation,
	readConversationTranscriptPage,
	readConversationTranscriptPageSync,
	readConversationTurn,
	readConversationTurnTranscript,
	readConversationTurnTranscriptMetadataSync,
	startInputRequest,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	submitCommandWithAcceptedUserInputArtifacts,
	terminalizeTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeTestModelToolInvocation,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { openSqliteDatabase } from "../../../../../storage/sqlite/connection";

const at = (second: number) =>
	`2026-09-02T01:00:${String(second).padStart(2, "0")}.000Z`;

describe("Fresh Conversation transcript reader", () => {
	it("reads one Captain turn once in causal Item order and survives reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			title: "Captain transcript",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "command_first",
			itemId: "item_input_first",
			turnId: "turn_z_first",
			text: "First input",
			createdAt: at(20),
		});
		startTurn(db, turnId, at(21));
		startModelCall(db, {
			model_call_id: "model_first",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(22),
		});
		completeModelCall(db, {
			model_call_id: "model_first",
			responses: [
				{
					item_id: "item_output_first",
					item_kind: "assistant_output",
					text_body: "First response",
				},
			],
			terminal_at: at(23),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId,
			status: "completed",
			assistant: {
				conversation_id: "conversation_captain",
				text: "First response",
				model_call_id: "model_first",
			},
			terminal_at: at(24),
		});

		const before = await readConversationTranscriptPage(
			db,
			"conversation_captain",
		);
		expect(before).toMatchObject({
			conversation: {
				conversation_id: "conversation_captain",
				title: "Captain transcript",
				owner: {
					kind: "actor",
					actor_id: "actor_captain",
					actor_kind: "captain",
				},
			},
			turns: [
				{
					turn: { turn_id: turnId, status: "completed", turn_ordinal: 1 },
					retry_captain_turn_id: turnId,
					retry_ordinal: 0,
					input_item: {
						item_id: "item_input_first",
						item_kind: "user_input",
						text_body: "First input",
					},
					produced_items: [
						{
							item_id: "item_output_first",
							item_kind: "assistant_output",
							text_body: "First response",
							producer_turn_id: turnId,
						},
					],
				},
			],
			queued_inputs: [],
		});
		expect(flattenItemIds(before)).toEqual([
			"item_input_first",
			"item_output_first",
		]);

		db = await reopenTempSessionDb(db);
		expect(await readConversationTranscriptPage(db, "conversation_captain")).toEqual(
			before,
		);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("reads a large Turn in slices of its newest steps and never splits a tool call from its result", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "captain", conversation_id: "conversation", created_at: at(1) });
		const turnId = admitCaptainTurn(db, { commandId: "command_big", itemId: "input_big", turnId: "turn_big", text: "Work", createdAt: at(2), actorId: "captain", conversationId: "conversation" });
		startTurn(db, turnId, at(3));
		// Five rounds: a tool call and its result each, then a final answer: 11 produced items.
		for (let round = 0; round < 5; round += 1) {
			startModelCall(db, { model_call_id: `model_${round}`, turn_id: turnId, provider_id: "fixture", model_id: "deterministic", created_at: at(4 + round * 4) });
			completeModelCall(db, { model_call_id: `model_${round}`, responses: [{ item_id: `call_${round}`, item_kind: "tool_call", json_body: { round } }], terminal_at: at(5 + round * 4) });
			startToolInvocation(db, { tool_invocation_id: `tool_${round}`, tool_id: "tool:test", source: { model_call_id: `model_${round}`, tool_call_item_id: `call_${round}` }, created_at: at(6 + round * 4) });
			db.transaction((tx) => transitionOperationRunningInTx(tx, `tool_${round}`, at(6 + round * 4)));
			completeTestModelToolInvocation(db, { tool_invocation_id: `tool_${round}`, result_item_id: `result_${round}`, outcome: "success", terminal_at: at(7 + round * 4),
				tool_result: { ok: true, summary: "done", modelText: "done", structured: { ok: true } } });
			startTurn(db, turnId, at(7 + round * 4));
		}
		const items = (page: Awaited<ReturnType<typeof readConversationTranscriptPage>>) => page?.turns[0]?.produced_items.map((item) => item.item_id);
		// Three newest would start at result_3; its call comes along.
		const newest = await readConversationTranscriptPage(db, "conversation", { paging_mode: "actual", turn_limit: 1, item_limit: 3 });
		expect(items(newest)).toEqual(["call_3", "result_3", "call_4", "result_4"]);
		const cursor = newest?.turns[0]?.earlier_items;
		expect(cursor?.count).toBe(6);
		const earlier = await readConversationTranscriptPage(db, "conversation", { paging_mode: "actual", turn_limit: 1, item_limit: 4, before_item_ordinal: cursor?.before_item_ordinal });
		expect(items(earlier)).toEqual(["call_1", "result_1", "call_2", "result_2"]);
		expect(earlier?.turns[0]?.earlier_items?.count).toBe(2);
		// A refresh from the earliest step held returns that step and everything after it.
		const refresh = await readConversationTranscriptPage(db, "conversation", { paging_mode: "actual", turn_limit: 100, from_turn_ordinal: newest?.turns[0]?.turn.turn_ordinal, from_item_ordinal: cursor?.before_item_ordinal });
		expect(items(refresh)).toEqual(["call_3", "result_3", "call_4", "result_4"]);
		expect(refresh?.turns[0]?.earlier_items).toEqual(cursor);
		await expect(readConversationTranscriptPage(db, "conversation", { item_limit: 0 })).rejects.toBeInstanceOf(ConversationReadInputError);
		// The exact-Turn read (a delegated Agent's task opened from its spawn row) pages its steps the same way.
		const exact = readConversationTurnTranscriptMetadataSync(db, "conversation", turnId, { item_limit: 3 })?.turn;
		expect(exact?.produced_items.map((item) => item.item_id)).toEqual(["call_3", "result_3", "call_4", "result_4"]);
		expect(exact?.earlier_items).toEqual(cursor);
		const exactEarlier = readConversationTurnTranscriptMetadataSync(db, "conversation", turnId, { item_limit: 4, before_item_ordinal: cursor?.before_item_ordinal })?.turn;
		expect(exactEarlier?.produced_items.map((item) => item.item_id)).toEqual(["call_1", "result_1", "call_2", "result_2"]);
		expect(readConversationTurnTranscriptMetadataSync(db, "conversation", turnId)?.turn.produced_items).toHaveLength(10);
	});

	it("keeps Model/Tool response ranges ordered and queued input separate", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "captain",
			conversation_id: "conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "command_a",
			itemId: "input_a",
			turnId: "turn_z",
			text: "Use a tool",
			createdAt: at(2),
			actorId: "captain",
			conversationId: "conversation",
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "model_tool",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "model_tool",
			responses: [
				{
					item_id: "tool_call",
					item_kind: "tool_call",
					json_body: { path: "safe.txt" },
				},
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_operation",
			tool_id: "tool:test",
			source: {
				model_call_id: "model_tool",
				tool_call_item_id: "tool_call",
			},
			created_at: at(6),
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "tool_operation", at(6)),
		);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "tool_operation",
			result_item_id: "tool_result",
			tool_result: {
				ok: true,
				summary: "Tool completed.",
				modelText: '{"ok":true}',
				structured: { ok: true },
			},
			outcome: "success",
			terminal_at: at(7),
		});
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId),
		).toEqual({ status: "queued" });
		startTurn(db, turnId, at(8));
		startModelCall(db, {
			model_call_id: "model_final",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(8),
		});
		completeModelCall(db, {
			model_call_id: "model_final",
			responses: [
				{
					item_id: "assistant_final",
					item_kind: "assistant_output",
					text_body: "Done",
				},
			],
			terminal_at: at(9),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId,
			status: "completed",
			assistant: {
				conversation_id: "conversation",
				text: "Done",
				model_call_id: "model_final",
			},
			terminal_at: at(10),
		});

		const queued = submitCommand(db, {
			client_command_id: "client_b",
			command_type: "captain.send_message",
			conversation_id: "conversation",
			input: { text: "Queued only" },
			server_ids: { command_id: "command_b", input_item_id: "input_b" },
			now: at(11),
		});
		expect(queued).toMatchObject({
			kind: "accepted",
			command: { status: "queued" },
		});

		const page = await readConversationTranscriptPage(db, "conversation", {
			turn_limit: 1,
			queue_limit: 1,
		});
		expect(flattenItemIds(page)).toEqual([
			"input_a",
			"tool_call",
			"tool_result",
			"assistant_final",
		]);
		expect(page?.turns[0]?.produced_items).toMatchObject([
			{
				item_id: "tool_call",
				json_body: { path: "safe.txt" },
				tool: {
					tool_invocation_id: "tool_operation",
					tool_id: "tool:test",
					operation_status: "finished",
					outcome: "success",
				},
			},
			{
				item_id: "tool_result",
				json_body: {
					tool_invocation_id: "tool_operation",
					ok: true,
					payload_kind: "tool_result",
					payload: {
						summary: "Tool completed.",
						structured: { ok: true },
						model_text_source: "structured_json",
					},
					render_profile: "toolResult",
					error: null,
				},
			},
			{ item_id: "assistant_final", text_body: "Done" },
		]);
		expect(page?.queued_inputs).toMatchObject([
			{
				command_id: "command_b",
				queue_position: 1,
				item: { item_id: "input_b", text_body: "Queued only" },
			},
		]);
		expect(flattenItemIds(page)).not.toContain("input_b");
	});

	it("exposes a normalized Model response range only at whole SQLite boundaries", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "snapshot_captain",
			conversation_id: "snapshot_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "snapshot_command",
			itemId: "snapshot_input",
			turnId: "snapshot_turn",
			text: "Complete atomically",
			createdAt: at(2),
			actorId: "snapshot_captain",
			conversationId: "snapshot_conversation",
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "snapshot_model",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});

		const reader = createSessionDbHandle(
			openSqliteDatabase(db.session.db_path, { journal_mode: "unchanged" }),
			db.session,
		);
		let readerTransactionOpen = false;
		try {
			reader.sqlite.exec("BEGIN");
			readerTransactionOpen = true;
			const before = readConversationTranscriptPageSync(
				reader,
				"snapshot_conversation",
			);
			expect(flattenItemIds(before)).toEqual(["snapshot_input"]);
			expect(readModelOperationState(reader, "snapshot_model")).toEqual({
				operation_status: "starting",
				outcome: null,
			});

			completeModelCall(db, {
				model_call_id: "snapshot_model",
				responses: [
					{
						item_id: "snapshot_response_a",
						item_kind: "assistant_output",
						text_body: "First complete response item",
					},
					{
						item_id: "snapshot_response_b",
						item_kind: "assistant_output",
						text_body: "Second complete response item",
					},
				],
				terminal_at: at(5),
			});

			const sameSnapshot = readConversationTranscriptPageSync(
				reader,
				"snapshot_conversation",
			);
			expect(flattenItemIds(sameSnapshot)).toEqual(["snapshot_input"]);
			expect(readModelOperationState(reader, "snapshot_model")).toEqual({
				operation_status: "starting",
				outcome: null,
			});
			reader.sqlite.exec("COMMIT");
			readerTransactionOpen = false;
		} finally {
			if (readerTransactionOpen) reader.sqlite.exec("ROLLBACK");
			reader.close();
		}

		const after = await readConversationTranscriptPage(
			db,
			"snapshot_conversation",
		);
		expect(flattenItemIds(after)).toEqual([
			"snapshot_input",
			"snapshot_response_a",
			"snapshot_response_b",
		]);
		expect(readModelOperationState(db, "snapshot_model")).toEqual({
			operation_status: "finished",
			outcome: "success",
		});
	});

	it("represents all six legal Item kinds and an attachment-only queued input", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "all_kinds_captain",
			conversation_id: "all_kinds_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "all_kinds_command",
			itemId: "all_kinds_input",
			turnId: "all_kinds_turn",
			text: "Represent every legal kind",
			createdAt: at(2),
			actorId: "all_kinds_captain",
			conversationId: "all_kinds_conversation",
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "all_kinds_model_tool",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "all_kinds_model_tool",
			responses: [
				{
					item_id: "all_kinds_tool_call",
					item_kind: "tool_call",
					json_body: { upload: true },
				},
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "all_kinds_tool",
			tool_id: "tool:upload",
			source: {
				model_call_id: "all_kinds_model_tool",
				tool_call_item_id: "all_kinds_tool_call",
			},
			created_at: at(6),
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "all_kinds_tool", at(6)),
		);
		const artifact = publishArtifact(db, {
			artifact_id: "all_kinds_artifact",
			artifact_kind: "upload",
			mime: "application/octet-stream",
			bytes: new Uint8Array([1, 2, 3]),
			links: [
				{ operation_id: "all_kinds_tool", role: "output", ordinal: 0 },
			],
			created_at: at(7),
		});
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "all_kinds_tool",
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Uploaded Artifact.",
				modelText: `Artifact ${artifact.artifact_id}`,
				structured: { artifact_id: artifact.artifact_id },
			},
			result_item_id: "all_kinds_tool_result",
			terminal_at: at(8),
		});
		startTurn(db, turnId, at(9));
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "all_kinds_system",
				conversation_id: "all_kinds_conversation",
				item_kind: "system",
				json_body: { notice: "bounded structured body" },
				producer_turn_id: turnId,
				created_at: at(10),
			});
			appendAcceptedItemInTx(tx, {
				item_id: "all_kinds_handoff",
				conversation_id: "all_kinds_conversation",
				item_kind: "result_handoff",
				text_body: "Reserved incoming handoff representation",
				producer_turn_id: turnId,
				created_at: at(11),
			});
		});
		startModelCall(db, {
			model_call_id: "all_kinds_model_final",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(12),
		});
		completeModelCall(db, {
			model_call_id: "all_kinds_model_final",
			responses: [
				{
					item_id: "all_kinds_assistant",
					item_kind: "assistant_output",
					text_body: "All kinds represented",
				},
			],
			terminal_at: at(13),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId,
			status: "completed",
			assistant: {
				conversation_id: "all_kinds_conversation",
				model_call_id: "all_kinds_model_final",
				text: "All kinds represented",
			},
			terminal_at: at(14),
		});

		expect(
			submitCommandWithAcceptedUserInputArtifacts(
				db,
				{
					client_command_id: "all_kinds_attachment_client",
					command_type: "captain.send_message",
					conversation_id: "all_kinds_conversation",
					input: {},
					server_ids: {
						command_id: "all_kinds_attachment_command",
						input_item_id: "all_kinds_attachment_input",
					},
					now: at(15),
				},
				[
					{
						artifact_id: artifact.artifact_id,
						role: "attachment",
						ordinal: 0,
					},
				],
			),
		).toMatchObject({ kind: "accepted", command: { status: "queued" } });

		const page = await readConversationTranscriptPage(
			db,
			"all_kinds_conversation",
		);
		expect(
			[
				page?.turns[0]?.input_item?.item_kind,
				...(page?.turns[0]?.produced_items.map((item) => item.item_kind) ?? []),
			],
		).toEqual([
			"user_input",
			"tool_call",
			"tool_result",
			"system",
			"result_handoff",
			"assistant_output",
		]);
		expect(page?.turns[0]?.produced_items).toMatchObject([
			{ item_id: "all_kinds_tool_call", json_body: { upload: true } },
			{
				item_id: "all_kinds_tool_result",
				json_body: expect.objectContaining({
					tool_invocation_id: "all_kinds_tool",
					payload_kind: "tool_result",
					payload: expect.objectContaining({
						structured: { artifact_id: "all_kinds_artifact" },
					}),
				}),
			},
			{
				item_id: "all_kinds_system",
				json_body: { notice: "bounded structured body" },
			},
			{
				item_id: "all_kinds_handoff",
				text_body: "Reserved incoming handoff representation",
			},
			{ item_id: "all_kinds_assistant", text_body: "All kinds represented" },
		]);
		expect(page?.queued_inputs).toMatchObject([
			{
				command_id: "all_kinds_attachment_command",
				item: {
					item_id: "all_kinds_attachment_input",
					artifact_refs: [
						{
							artifact_id: "all_kinds_artifact",
							role: "attachment",
							ordinal: 0,
						},
					],
				},
			},
		]);
		expect(page?.queued_inputs[0]?.item).not.toHaveProperty("text_body");
		expect(page?.queued_inputs[0]?.item).not.toHaveProperty("json_body");
		expect(
			db.sqlite
				.prepare(`
					SELECT subject_id, COUNT(*) AS event_count
					FROM events
					WHERE subject_kind='conversation_item'
					  AND event_type='conversation_item.published'
					GROUP BY subject_id
					ORDER BY subject_id
				`)
				.all(),
		).toEqual([
			{ subject_id: "all_kinds_assistant", event_count: 1 },
			{ subject_id: "all_kinds_attachment_input", event_count: 1 },
			{ subject_id: "all_kinds_handoff", event_count: 1 },
			{ subject_id: "all_kinds_input", event_count: 1 },
			{ subject_id: "all_kinds_system", event_count: 1 },
			{ subject_id: "all_kinds_tool_call", event_count: 1 },
			{ subject_id: "all_kinds_tool_result", event_count: 1 },
		]);
	});

	it("renders a retry input once and derives concrete wait dependencies", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "captain",
			conversation_id: "conversation",
			created_at: at(1),
		});
		const sourceTurnId = admitCaptainTurn(db, {
			commandId: "command_source",
			itemId: "retry_input",
			turnId: "turn_source",
			text: "Retry me",
			createdAt: at(2),
			actorId: "captain",
			conversationId: "conversation",
		});
		startTurn(db, sourceTurnId, at(3));
		startModelCall(db, {
			model_call_id: "model_unknown",
			turn_id: sourceTurnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "model_unknown",
			outcome: "unknown",
			operation_status: "crashed",
			terminal_at: at(5),
		});
		interruptSettledTurnForRecovery(db, {
			turn_id: sourceTurnId,
			terminal_at: at(6),
		});
		const beforeRetry = (db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number }).seq;
		expect(
			submitCommand(db, {
				client_command_id: "client_retry",
				command_type: "turn.retry_interrupted",
				conversation_id: "conversation",
				turn_id: sourceTurnId,
				server_ids: { command_id: "command_retry", turn_id: "turn_retry" },
				now: at(7),
			}),
		).toMatchObject({
			kind: "accepted",
			command: { status: "applied", applied_turn_id: "turn_retry" },
		});
		startTurn(db, "turn_retry", at(8));
		startInputRequest(db, {
			tool_invocation_id: "input_request",
			direct: { turn_id: "turn_retry", input: { prompt: "Continue?" } },
			created_at: at(9),
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_queued_after_retry",
				command_type: "captain.send_message",
				conversation_id: "conversation",
				input: { text: "Queued after retry" },
				server_ids: {
					command_id: "command_queued_after_retry",
					input_item_id: "input_queued_after_retry",
				},
				now: at(10),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "queued" } });

		const page = await readConversationTranscriptPage(db, "conversation", {
			turn_limit: 1,
			queue_limit: 1,
		});
		expect(page?.turns).toHaveLength(2);
		expect(page?.turns.map((row) => row.turn.status)).toEqual([
			"interrupted",
			"waiting_input",
		]);
		expect(page?.turns.map((row) => row.retry_ordinal)).toEqual([0, 1]);
		expect(page?.turns[0]?.input_item?.item_id).toBe("retry_input");
		expect(page?.turns[1]?.input_item).toBeUndefined();
		const latestActualTurn = await readConversationTranscriptPage(db, "conversation", {
			paging_mode: "actual",
			turn_limit: 1,
		});
		expect(latestActualTurn?.turns.map((row) => row.turn.turn_id)).toEqual(["turn_retry"]);
		expect(latestActualTurn?.turns[0]?.retry_ordinal).toBe(1);
		expect(latestActualTurn?.turns[0]?.input_item).toBeUndefined();
		expect(latestActualTurn?.has_older_turns).toBe(true);
		expect(latestActualTurn?.queued_inputs).toEqual(page?.queued_inputs);
		const historicalActualTurn = await readConversationTranscriptPage(db, "conversation", {
			paging_mode: "actual", turn_limit: 1, through_event_seq: beforeRetry,
		});
		expect(historicalActualTurn?.turns.map((row) => [row.turn.turn_id, row.turn.status])).toEqual([["turn_source", "interrupted"]]);
		expect(historicalActualTurn?.queued_inputs).toEqual([]);
		const earlierActualTurn = await readConversationTranscriptPage(db, "conversation", {
			paging_mode: "actual",
			turn_limit: 1,
			before_turn_ordinal: latestActualTurn?.next_before_turn_ordinal,
		});
		expect(earlierActualTurn?.turns.map((row) => row.turn.turn_id)).toEqual(["turn_source"]);
		expect(earlierActualTurn?.turns[0]?.input_item?.item_id).toBe("retry_input");
		expect(earlierActualTurn?.has_older_turns).toBe(false);
		expect(page?.turns[1]?.dependencies).toEqual([
			{
				kind: "input_request",
				input_request_id: "input_request",
				tool_invocation_id: "input_request",
				status: "pending",
				prompt: "Continue?",
				created_at: at(9),
			},
		]);
		expect(flattenItemIds(page)).toEqual(["retry_input"]);
		expect(page?.queued_inputs).toMatchObject([
			{
				command_id: "command_queued_after_retry",
				item: {
					item_id: "input_queued_after_retry",
					text_body: "Queued after retry",
				},
			},
		]);
		expect(
			await readConversationTurnTranscript(
				db,
				"conversation",
				"turn_retry",
			),
		).toMatchObject({
			retry_captain_turn_id: "turn_source",
			retry_ordinal: 1,
		});
		db = await reopenTempSessionDb(db);
		expect(await readConversationTranscriptPage(db, "conversation", { paging_mode: "actual", turn_limit: 1 })).toEqual(latestActualTurn);
		expect(
			await readConversationTranscriptPage(db, "conversation", {
				turn_limit: 1,
				queue_limit: 1,
			}),
		).toEqual(page);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("keeps ownership, closure, isolation, pagination and public failures exact", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "captain",
			conversation_id: "captain_conversation",
			title: "Exact title",
			created_at: at(1),
		});
		createDefaultAINodeConversation(db, {
			conversation_id: "default_conversation",
			title: "Default AINode",
			created_at: at(2),
		});
		createActorConversation(db, {
			actor_id: "ordinary",
			actor_kind: "ordinary",
			parent_actor_id: "captain",
			conversation_id: "ordinary_conversation",
			created_at: at(2),
		});
		createActorConversation(db, {
			actor_id: "nimbling",
			actor_kind: "nimbling",
			parent_actor_id: "captain",
			conversation_id: "nimbling_conversation",
			created_at: at(2),
		});
		createActorConversation(db, {
			actor_id: "teammate",
			actor_kind: "teammate",
			parent_actor_id: "captain",
			teammate_id: "teammate:reader",
			conversation_id: "teammate_conversation",
			created_at: at(2),
		});
		expect(await readConversation(db, "default_conversation")).toMatchObject({
			owner: {
				kind: "default_ai_node",
				discriminator: "actor_default_ai_node",
			},
		});
		await expect(readConversation(db, "ordinary_conversation")).resolves.toMatchObject({
			owner: {
				kind: "actor",
				actor_id: "ordinary",
				actor_kind: "ordinary",
				parent_actor_id: "captain",
			},
		});
		await expect(readConversation(db, "nimbling_conversation")).resolves.toMatchObject({
			owner: {
				kind: "actor",
				actor_id: "nimbling",
				actor_kind: "nimbling",
				parent_actor_id: "captain",
			},
		});
		await expect(readConversation(db, "teammate_conversation")).resolves.toMatchObject({
			owner: {
				kind: "actor",
				actor_id: "teammate",
				actor_kind: "teammate",
				parent_actor_id: "captain",
				teammate_id: "teammate:reader",
			},
		});
		for (const owner of [
			{
				actorId: "ordinary",
				actorKind: "ordinary",
				conversationId: "ordinary_conversation",
				executionTeammateId: undefined,
			},
			{
				actorId: "nimbling",
				actorKind: "nimbling",
				conversationId: "nimbling_conversation",
				executionTeammateId: undefined,
			},
			{
				actorId: "teammate",
				actorKind: "teammate",
				conversationId: "teammate_conversation",
				executionTeammateId: "teammate:reader",
			},
		] as const) {
			db.transaction((tx) => {
				const input = appendAcceptedItemInTx(tx, {
					item_id: `${owner.actorId}_input`,
					conversation_id: owner.conversationId,
					item_kind: "user_input",
					text_body: `${owner.actorKind} input`,
					created_at: at(3),
				});
				createTurnInTx(tx, {
					turn_id: `${owner.actorId}_turn`,
					conversation_id: owner.conversationId,
					input_item_id: input.item_id,
					actor_id: owner.actorId,
					execution_teammate_id: owner.executionTeammateId,
					created_at: at(3),
				});
			});
			expect(await readConversationTurn(db, `${owner.actorId}_turn`)).toMatchObject({
				actor_id: owner.actorId,
				actor: {
					kind: "actor",
					actor_id: owner.actorId,
					actor_kind: owner.actorKind,
				},
			});
		}
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, {
				item_id: "default_input",
				conversation_id: "default_conversation",
				item_kind: "user_input",
				text_body: "Default AINode input",
				created_at: at(3),
			});
			createTurnInTx(tx, {
				turn_id: "default_turn",
				conversation_id: "default_conversation",
				input_item_id: input.item_id,
				actor_discriminator: "actor_default_ai_node",
				created_at: at(3),
			});
		});
		expect(await readConversationTurn(db, "default_turn")).toMatchObject({
			actor_discriminator: "actor_default_ai_node",
			actor: {
				kind: "default_ai_node",
				discriminator: "actor_default_ai_node",
			},
		});
		terminalizeTurn(db, {
			turn_id: "default_turn",
			status: "cancelled",
			terminal_at: at(3),
		});
		closeConversation(db, "default_conversation", at(3));
		expect(await readConversation(db, "default_conversation")).toMatchObject({
			closed_at: at(3),
		});
		expect(await listConversations(db, { closed: true })).toHaveLength(1);
		expect(await listConversations(db, { closed: false })).toHaveLength(4);

		for (const [index, id] of ["turn_z", "turn_a", "turn_m"].entries()) {
			const turnId = admitCaptainTurn(db, {
				commandId: `command_${id}`,
				itemId: `input_${id}`,
				turnId: id,
				text: id,
				createdAt: at(20 - index),
				actorId: "captain",
				conversationId: "captain_conversation",
			});
			startTurn(db, turnId, at(21 + index));
			terminalizeTurn(db, {
				turn_id: turnId,
				status: index === 0 ? "failed" : index === 1 ? "cancelled" : "completed",
				terminal_at: at(30 + index),
			});
		}
		const latest = await readConversationTranscriptPage(
			db,
			"captain_conversation",
			{ turn_limit: 2, queue_limit: 1 },
		);
		expect(latest?.turns.map((row) => row.turn.turn_id)).toEqual([
			"turn_a",
			"turn_m",
		]);
		expect(latest).toMatchObject({
			has_older_turns: true,
			next_before_turn_ordinal: 2,
		});
		const older = await readConversationTranscriptPage(
			db,
			"captain_conversation",
			{ turn_limit: 2, queue_limit: 1, before_turn_ordinal: 2 },
		);
		expect(older?.turns.map((row) => row.turn.turn_id)).toEqual(["turn_z"]);
		expect(await listConversationTurns(db, { actor_id: "captain" })).toHaveLength(
			3,
		);
		expect(await readConversationTurn(db, "turn_z")).toMatchObject({
			turn_ordinal: 1,
			status: "failed",
		});
		expect(
			await readConversationTurnTranscript(
				db,
				"default_conversation",
				"turn_z",
			),
		).toBeNull();
		await expect(
			readConversationTranscriptPage(db, "captain_conversation", { turn_limit: 0 }),
		).rejects.toBeInstanceOf(ConversationReadInputError);
		await expect(
			readConversationTranscriptPage(db, "captain_conversation", {
				queue_limit: 101,
			}),
		).rejects.toMatchObject({ code: "invalid_queue_limit" });
	});
});

function admitCaptainTurn(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	input: {
		commandId: string;
		itemId: string;
		turnId: string;
		text: string;
		createdAt: string;
		actorId?: string;
		conversationId?: string;
	},
): string {
	const conversationId = input.conversationId ?? "conversation_captain";
	const accepted = submitCommand(db, {
		client_command_id: `client_${input.commandId}`,
		command_type: "captain.send_message",
		conversation_id: conversationId,
		input: { text: input.text },
		server_ids: {
			command_id: input.commandId,
			input_item_id: input.itemId,
		},
		now: input.createdAt,
	});
	expect(accepted).toMatchObject({ kind: "accepted" });
	const applied = applyQueuedCommand(
		db,
		input.commandId,
		{ turn_id: input.turnId },
		input.createdAt,
	);
	expect(applied).toMatchObject({
		status: "applied",
		applied_turn_id: input.turnId,
	});
	return input.turnId;
}

function flattenItemIds(
	page: Awaited<ReturnType<typeof readConversationTranscriptPage>>,
): string[] {
	return (page?.turns ?? []).flatMap((row) => [
		...(row.input_item ? [row.input_item.item_id] : []),
		...row.produced_items.map((item) => item.item_id),
	]);
}

function readModelOperationState(
	db: Pick<Awaited<ReturnType<typeof openTempSessionDb>>, "sqlite">,
	modelCallId: string,
): { operation_status: string; outcome: string | null } | null {
	return db.sqlite
		.prepare(
			"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
		)
		.get(modelCallId) as {
		operation_status: string;
		outcome: string | null;
	} | null;
}
