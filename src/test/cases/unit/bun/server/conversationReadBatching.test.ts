import { describe, expect, it } from "vitest";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import {
	operationCompactTarget,
	operationRowToDTO,
} from "../../../../../server/readModel/detailDtos";
import {
	readCaptainCompactionFacts,
	readCaptainTurnProducedHistory,
} from "../../../../../server/captain/captainToolHistory";
import {
	completeModelCall,
	listOperationsSync,
	listToolInvocationOperationSummariesSync,
	publishContextCheckpoint,
	readOperationsByIdsSync,
	startModelCall,
	startToolInvocation,
	startTurn,
	terminalizeTurn,
	type ListOperationsInput,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	admitConversationTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";
import {
	instrumentSqlExecutions,
	type CapturedSqlExecution,
} from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { createOperationFilterFixture } from "../../../../support/fixtures/storage/operationFilterMatrixFixture.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { testTime } from "../../../../support/common/testTime";

const AT = "2026-09-24T00:00:00.000Z";

describe("Conversation page read batching", () => {
	it("keeps all 522 tools in 18 Turns while batching operation reconstruction and checkpoint scans", async () => {
		const { db, context } = await freshConversationContext();
		const toolIds: string[] = [];
		const turnIds: string[] = [];
		db.transaction(() => {
			for (let turnIndex = 0; turnIndex < 18; turnIndex++) {
				const turnId = beginTurn(db, `long_${turnIndex}`);
				turnIds.push(turnId);
				// Covers the completion-before-checkpoint crash window, including numeric retries.
				const base = `model_call_for_captain_client_command_long_${turnIndex}_context_compaction_1`;
				assistant(db, turnId, base, `internal_${turnIndex}`);
				assistant(db, turnId, `${base}.retry_2`, `internal_retry_${turnIndex}`);
				const modelId = `model_tools_${turnIndex}`;
				startModelCall(db, {
					model_call_id: modelId,
					turn_id: turnId,
					provider_id: "fixture",
					model_id: "batch",
					created_at: AT,
				});
				const calls = Array.from(
					{ length: 29 },
					(_, index) => `tool_${turnIndex}_${index}`,
				);
				completeModelCall(db, {
					model_call_id: modelId,
					responses: calls.map((id) => ({
						item_id: `call_${id}`,
						item_kind: "tool_call" as const,
						json_body: {
							model_tool_call_id: `native_${id}`,
							tool_id: "tool:file.read",
							arguments_json: { path: `${id}.txt` },
						},
					})),
					terminal_at: AT,
				});
				for (const [index, id] of calls.entries()) {
					toolIds.push(id);
					startToolInvocation(db, {
						tool_invocation_id: id,
						tool_id: "tool:file.read",
						source: { model_call_id: modelId, tool_call_item_id: `call_${id}` },
						created_at: AT,
					});
					completeTestModelToolInvocation(db, {
						tool_invocation_id: id,
						result_item_id: `result_${id}`,
						outcome: index % 2 ? "failure" : "success",
						tool_result: {
							ok: index % 2 === 0,
							summary: `result ${id}`,
							...(index % 2
								? {
										error: {
											code: "fixture_failure",
											message: "Expected tool failure",
											retryable: false,
										},
									}
								: {}),
						},
						terminal_at: AT,
					});
					startTurn(db, turnId, AT);
				}
				assistant(db, turnId, `reply_${turnIndex}`, `visible_${turnIndex}`);
				terminalizeTurn(db, {
					turn_id: turnId,
					status: "completed",
					terminal_at: AT,
				});
			}
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(db.sqlite.prepare("PRAGMA quick_check").get()).toEqual({
			quick_check: "ok",
		});
		const captured: CapturedSqlExecution[] = [];
		const page = await readConversationPage(
			{ ...context, db: measuredDb(db, captured) },
			"conversation_captain",
		);
		if (page?.status !== "ok") throw new Error("Expected Captain page");
		expect(page.recent_turns).toHaveLength(18);
		const items = page.recent_turns.flatMap((turn) => turn.items);
		expect(items).toHaveLength(18 * (29 * 2 + 1));
		for (const item of items) if (item.tool) {
			expect(item.tool.detail).toBeUndefined();
			expect(item.tool.detail_availability).toBe("available");
		}
		expect(
			items.filter((item) => item.item_kind === "tool_result"),
		).toHaveLength(522);
		expect(
			items
				.filter((item) => item.item_kind === "assistant_output")
				.map((item) => item.item_id),
		).toEqual(
			Array.from({ length: 18 }, (_, index) => `output_reply_${index}`),
		);
		// Classify every execution by its returned identity shape, not its SQL aliases.
		// These fixtures populate every measured family; a missing/empty family fails its count.
		const operationReads = captured.filter((call) => call.rows.length > 0 &&
			call.rows.every((row) => hasFields(row, ["operation_id", "operation_kind", "latest_event_seq"])));
		expect(operationReads).toHaveLength(2);
		expect(operationReads.map((call) => call.rows.length)).toEqual([500, 22]);
		expect(operationReads.flatMap((call) => call.rows.map((row) =>
			(row as { operation_id: string }).operation_id)).sort()).toEqual([...toolIds].sort());
		// Compaction calls of all 18 Turns are found by one query on their names.
		const compactionCalls = captured.filter((call) => call.rows.length > 0 &&
			call.rows.every((row) => hasExactFields(row, ["turn_id", "model_call_id"])));
		const compactionItems = captured.filter((call) => call.rows.length > 0 &&
			call.rows.every((row) => hasExactFields(row, ["turn_id", "model_call_id", "item_id"])));
		expect(compactionCalls).toHaveLength(1);
		expect(compactionItems).toHaveLength(1);
		const expectedCompactions = turnIds.flatMap((turnId) => {
			const base = `model_call_for_captain_client_command_${turnId.replace(/^turn_/u, "")}_context_compaction_1`;
			return [base, `${base}.retry_2`].map((modelCallId) => ({ turn_id: turnId, model_call_id: modelCallId }));
		});
		expect(compactionCalls[0]?.rows).toEqual(expect.arrayContaining(expectedCompactions));
		expect(compactionCalls[0]?.rows).toHaveLength(expectedCompactions.length);
		expect(compactionItems[0]?.rows).toEqual(expect.arrayContaining(
			expectedCompactions.map((row) => ({ ...row, item_id: `output_${row.model_call_id}` })),
		));
		expect(compactionItems[0]?.rows).toHaveLength(expectedCompactions.length);
		const operationIndexes = (db.sqlite.prepare("PRAGMA index_list(operations)").all() as Array<{ name: string }>).map((row) => row.name);
		for (const execution of operationReads) {
			const plan = db.sqlite
				.prepare(`EXPLAIN QUERY PLAN ${execution.sql}`)
				.all(...execution.params) as Array<{ detail: string }>;
			expect(plan.some(({ detail }) => /\bSEARCH\b.*\bUSING\b/iu.test(detail) &&
				operationIndexes.some((index) => detail.includes(index)))).toBe(true);
		}
		// Compare full public operation DTOs with the existing exact scoped reader.
		const summaries = listToolInvocationOperationSummariesSync(db, {
			conversation_id: "conversation_captain",
			operation_ids: toolIds,
		});
		const expected = new Map(
			summaries.map((summary) => {
				const operation = listOperationsSync(db, {
					operation_id: summary.operation_id,
					conversation_id: "conversation_captain",
					limit: 1,
				}).items[0];
				if (!operation) throw new Error("Missing expected Operation");
				return [
					summary.tool_invocation_id,
					operationRowToDTO(context, operation, {
						toolId: summary.tool_id,
						compactTarget: operationCompactTarget(context, summary),
					}),
				];
			}),
		);
		for (const item of items)
			if (item.tool)
				expect(item.tool.operation).toEqual(
					expected.get(item.tool.tool_invocation_id),
				);
		const scoped = await readConversationPage(context, "conversation_captain", {
			transcriptScope: { kind: "turn", turnId: turnIds[7] as string },
		});
		expect(scoped?.status === "ok" ? scoped.recent_turns : []).toEqual([
			page.recent_turns[7],
		]);
		const older = await readConversationPage(context, "conversation_captain", {
			turnLimit: 4,
			beforeTurnOrdinal: 9,
		});
		expect(older?.status === "ok" ? older.recent_turns : []).toEqual(
			page.recent_turns.slice(4, 8),
		);
	}, testTime(20_000));

	it("shows checkpoints as compacted rows, hides compaction calls and their output, including a running retry, and reloads unchanged", async () => {
		let { db, context } = await freshConversationContext();
		const prior = beginTurn(db, "prior");
		assistant(db, prior, "ordinary_prior", "Prior answer");
		terminalizeTurn(db, { turn_id: prior, status: "completed" });
		const saved = beginTurn(db, "saved");
		const savedCompaction = "model_call_for_captain_client_command_saved_context_compaction_1";
		assistant(db, saved, savedCompaction, "Internal checkpoint");
		publishContextCheckpoint(db, {
			item_id: "checkpoint_saved",
			conversation_id: "conversation_captain",
			turn_id: saved,
			model_call_id: savedCompaction,
			checkpoint_text: "Internal checkpoint",
			source_item_ids: ["input_prior", "output_ordinary_prior"],
		});
		assistant(db, saved, "ordinary_saved", "Public saved answer");
		terminalizeTurn(db, { turn_id: saved, status: "completed" });
		const active = beginTurn(db, "active");
		const base =
			"model_call_for_captain_client_command_active_context_compaction_1";
		startModelCall(db, {
			model_call_id: `${base}.retry_3`,
			turn_id: active,
			provider_id: "fixture",
			model_id: "batch",
		});
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Expected Captain page");
		// The checkpoint shows as one compacted row (sizes only); the compaction call's own reply never shows.
		expect(page.recent_turns[1]?.items.map((item) => item.item_id)).toEqual([
			"checkpoint_saved",
			"output_ordinary_saved",
		]);
		expect(page.recent_turns[1]?.items[0]).toMatchObject({
			body: { kind: "none" },
			compaction: { model_call_id: savedCompaction, checkpoint_tokens: expect.any(Number) },
		});
		expect(JSON.stringify(page)).not.toContain("Internal checkpoint");
		expect(page.recent_turns[2]).toMatchObject({
			context_compaction: { model_call_id: `${base}.retry_3` },
		});
		expect(page.recent_turns[2]?.active_model_call_id).toBeUndefined();
		const compactions = readCaptainCompactionFacts(db, [
			saved,
			active,
			saved,
			"absent",
		]);
		expect(compactions.get(saved)?.modelCallIds).toEqual(
			new Set([savedCompaction]),
		);
		expect(compactions.get(active)?.modelCallIds).toEqual(
			new Set([`${base}.retry_3`]),
		);
		expect(compactions.get("absent")).toEqual({
			modelCallIds: new Set(),
			itemIds: new Set(),
		});
		expect(readCaptainCompactionFacts(db, [])).toEqual(new Map());
		const ready = db.sqlite
			.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?")
			.get(saved) as { ready_event_seq: number };
		expect(
			readCaptainTurnProducedHistory(db, saved, ready.ready_event_seq).map(
				(item) => item.text,
			),
		).toEqual(["Public saved answer"]);
		completeModelCall(db, {
			model_call_id: `${base}.retry_3`,
			responses: [
				{
					item_id: "internal_active_response",
					item_kind: "assistant_output",
					text_body: "Private compaction answer",
				},
			],
		});
		assistant(db, active, "ordinary_active", "Public final answer");
		terminalizeTurn(db, { turn_id: active, status: "completed" });
		const beforeReload = await readConversationPage(
			context,
			"conversation_captain",
		);
		db = await reopenTempSessionDb(db);
		context = { ...context, db };
		expect(await readConversationPage(context, "conversation_captain")).toEqual(
			beforeReload,
		);
		expect(JSON.stringify(beforeReload)).not.toContain(
			"Private compaction answer",
		);
	});

	it("retains exact lineage, scope, filters and historical event boundaries for batched operation IDs", async () => {
		const db = await openTempSessionDb();
		const first = createOperationFilterFixture(db, "matrix_a", 0, true);
		const second = createOperationFilterFixture(db, "matrix_b", 30, false);
		const ids = (
			db.sqlite.prepare("SELECT operation_id FROM operations").all() as Array<{
				operation_id: string;
			}>
		).map((row) => row.operation_id);
		const events = db.sqlite
			.prepare(
				"SELECT event_seq FROM events WHERE event_type IN ('operation.starting','operation.running','operation.terminal')",
			)
			.all() as Array<{ event_seq: number }>;
		const filters: ListOperationsInput[] = [
			{},
			{ conversation_id: first.conversationId },
			{ conversation_id: second.conversationId },
			{ conversation_id: first.conversationId, turn_id: second.turnId },
			{ turn_id: first.turnId },
			{ actor_id: second.actorId },
			{ flow_run_id: first.flowRunId },
			{ node_run_id: first.aiNodeRunId },
			{ graph_snapshot_id: first.graphSnapshotId },
			{ operation_kind: "tool" },
			{ outcome: "denied" },
			{ operation_statuses: [] },
			{ operation_status: "crashed" },
			{ source_model_call_id: first.modelCallId },
			{ tool_id: first.toolId },
			{ source_kind: "direct_node" },
			{ invocation_surface: "ai_node_tool_call" },
			...events.map((event) => ({ through_event_seq: event.event_seq })),
		];
		for (const filter of filters) {
			const expected = ids
				.flatMap(
					(operationId) =>
						listOperationsSync(db, { ...filter, operation_id: operationId, limit: 1 }).items,
				)
				.sort((a, b) => b.latest_event_seq - a.latest_event_seq);
			expect(
				readOperationsByIdsSync(
					db,
					[...ids, ids[0] as string, "absent' OR 1=1 --"],
					filter,
				),
			).toEqual(expected);
		}
		const captured: CapturedSqlExecution[] = [];
		expect(
			readOperationsByIdsSync(instrumentSqlExecutions(db, captured), [], {}),
		).toEqual([]);
		expect(captured).toHaveLength(0);
	});
});

function beginTurn(db: SessionDbHandle, suffix: string): string {
	const turnId = admitConversationTurn(db, {
		commandId: `command_${suffix}`,
		itemId: `input_${suffix}`,
		turnId: `turn_${suffix}`,
		text: `Request ${suffix}`,
		at: AT,
	});
	startTurn(db, turnId, AT);
	return turnId;
}

function assistant(
	db: SessionDbHandle,
	turnId: string,
	modelId: string,
	text: string,
): void {
	startModelCall(db, {
		model_call_id: modelId,
		turn_id: turnId,
		provider_id: "fixture",
		model_id: "batch",
		created_at: AT,
	});
	completeModelCall(db, {
		model_call_id: modelId,
		responses: [
			{
				item_id: `output_${modelId}`,
				item_kind: "assistant_output",
				text_body: text,
			},
		],
		terminal_at: AT,
	});
}

function measuredDb(
	db: SessionDbHandle,
	captured: CapturedSqlExecution[],
): SessionDbHandle {
	return {
		...db,
		sqlite: instrumentSqlExecutions(db, captured).sqlite,
		transaction: (read) =>
			db.transaction((tx) => read(instrumentSqlExecutions(tx, captured))),
	};
}

function hasFields(row: unknown, fields: readonly string[]): row is Record<string, unknown> {
	return typeof row === "object" && row !== null && fields.every((field) => Object.hasOwn(row, field));
}

function hasExactFields(row: unknown, fields: readonly string[]): boolean {
	return hasFields(row, fields) && Object.keys(row).length === fields.length;
}
