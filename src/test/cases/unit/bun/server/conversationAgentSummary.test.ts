import { describe, expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { readOperationDetail } from "../../../../../server";
import { readConversationPage, buildConversationTurnDTO } from "../../../../../server/conversations/conversationPages";
import { readConversationAgentSummaries } from "../../../../../server/conversations/conversationAgentSummary";
import { agentToolCompactPresentation } from "../../../../../webUI/operations/agentToolPresentation";
import { operationRowToDTO } from "../../../../../server/readModel/detailDtos";
import type { OperationDTO } from "../../../../../server/operations/operationRouteContracts";
import {
	completeAgentChildRound,
	completeModelCall,
	createActorConversation,
	readAgentSpawnSync,
	readConversationTranscriptPageSync,
	readOperationsByIdsSync,
	spawnAgentChild,
	startModelCall,
	startToolInvocation,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { parseCurrentModelToolCallItem, readCurrentModelToolCallItemSync } from "../../../../../storage/operations/currentToolCallParser";
import { readAgentSpawnSummariesSync } from "../../../../../storage/repositoryReaders/messagesAgents";
import { instrumentSqlExecutions, type CapturedSqlExecution } from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

function contextFor(db: SessionDbHandle): AppServerContext {
	return {
		db,
		sessionId: db.session.session_id,
		flowRunService: { async startGraphVersionRun() { throw new Error("unused"); } },
	};
}

function createDelegations(db: SessionDbHandle, suffix = "summary", parentActorId?: string, mode: "foreground" | "background" = "foreground") {
	const actorId = `actor_${suffix}`;
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	createActorConversation(db, { actor_id: actorId, actor_kind: parentActorId ? "ordinary" : "captain", parent_actor_id: parentActorId, conversation_id: conversationId });
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, { conversation_id: conversationId, item_kind: "user_input", text_body: "Delegate tasks" });
		createTurnInTx(tx, { turn_id: turnId, conversation_id: conversationId, input_item_id: item.item_id, actor_id: actorId });
	});
	startTurn(db, turnId);
	// Keep the literal marker visible even when the task's temporary root is long.
	const prompt = `Review api_key=topsecret ${db.session.project_root}/notes.md ${"Long task detail. ".repeat(200)}`;
	const prompts = [
		prompt,
		"",
		42,
		"Not admitted to this transcript read",
	];
	const operationIds = prompts.map((_, index) => `spawn_${suffix}_${index}`);
	const modelCallId = `model_${suffix}`;
	startModelCall(db, { model_call_id: modelCallId, turn_id: turnId, provider_id: "fixture", model_id: "fixture" });
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: prompts.map((prompt, index) => ({
			item_id: `call_${suffix}_${index}`,
			item_kind: "tool_call" as const,
			json_body: { model_tool_call_id: `provider_call_${suffix}_${index}`, tool_id: "tool:agent.spawn", arguments_json: { prompt } },
		})),
	});
	for (const [index, operationId] of operationIds.entries()) {
		startToolInvocation(db, { tool_invocation_id: operationId, tool_id: "tool:agent.spawn", source: { model_call_id: modelCallId, tool_call_item_id: `call_${suffix}_${index}` } });
	}
	createActorConversation(db, { actor_id: `child_${suffix}`, actor_kind: "nimbling", parent_actor_id: actorId, conversation_id: `child_conversation_${suffix}` });
	expect(spawnAgentChild(db, {
		agent_spawn_id: operationIds[0] as string,
		child_actor_id: `child_${suffix}`,
		child_turn_id: `child_turn_${suffix}_first`,
		input: { kind: "agent.spawn_input", text: "Large child input should not be loaded by the summary".repeat(100) },
		...(mode === "background" ? { mode } : {}),
	})).toEqual({ kind: "spawned", child_turn_id: `child_turn_${suffix}_first` });
	return { actorId, conversationId, turnId, operationIds, suffix, prompt };
}

function admittedRead(context: AppServerContext, owner: ReturnType<typeof createDelegations>) {
	const turn = readConversationTranscriptPageSync(context.db, owner.conversationId)?.turns[0];
	if (!turn) throw new Error("Missing transcript Turn");
	const ids = owner.operationIds.slice(0, 3);
	const operations = new Map<string, Map<string, OperationDTO>>([[owner.turnId, new Map(
		readOperationsByIdsSync(context.db, ids, { conversation_id: owner.conversationId })
			.map((row) => [row.operation_id, operationRowToDTO(context, row, { toolId: "tool:agent.spawn" })]),
	)]]);
	return { turns: [{ turnId: owner.turnId, actorId: owner.actorId, items: turn.produced_items }], operations };
}

describe("compact exact Agent summaries", () => {
	it("projects controls for the exact background spawn even after it leaves the recent history page", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db);
		const owner = createDelegations(db, "detail_old", undefined, "background");
		const id = owner.operationIds[0]!;
		const running = await readOperationDetail(context, id);
		expect(running).toMatchObject({ status: "ok", view: { kind: "agent", background: {
			agent_spawn_id: id, child_turn_id: "child_turn_detail_old_first", state: "queued", can_stop: true,
			origin: { operation_id: id, conversation_id: owner.conversationId, turn_id: owner.turnId },
		} } });
		startTurn(db, "child_turn_detail_old_first");
		completeAgentChildRound(db, { agent_spawn_id: id, child_turn_id: "child_turn_detail_old_first", result: { ok: true } });
		for (let index = 0; index < 21; index++) {
			const newer = createDelegations(db, `detail_new_${index}`, owner.actorId, "background");
			const child = `child_turn_detail_new_${index}_first`;
			startTurn(db, child);
			completeAgentChildRound(db, { agent_spawn_id: newer.operationIds[0]!, child_turn_id: child, result: { ok: true } });
		}
		const ended = await readOperationDetail(context, id);
		expect(ended).toMatchObject({ status: "ok", view: { kind: "agent", background: {
			agent_spawn_id: id, child_turn_id: "child_turn_detail_old_first", state: "completed", can_stop: false,
		} } });
	});
	it("returns compact prompts for admitted invocations including pending and invalid requests", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db);
		const owner = createDelegations(db);
		const input = admittedRead(context, owner);
		const captured: CapturedSqlExecution[] = [];
		const measured: AppServerContext = { ...context, db: {
			...db,
			transaction: (action) => db.transaction((tx) => action(instrumentSqlExecutions(tx, captured))),
		} };
		const summaries = readConversationAgentSummaries(measured, owner.conversationId, input.turns, input.operations);
		expect([...summaries.keys()]).toEqual(owner.operationIds.slice(0, 3));
		expect(summaries.get(owner.operationIds[0] as string)).toMatchObject({
			prompt_available: true, spawn_state: "created", parent_actor_id: owner.actorId,
			parent_conversation_id: owner.conversationId, parent_turn_id: owner.turnId,
			child_actor_id: "child_summary", child_conversation_id: "child_conversation_summary",
			child_turn_id: "child_turn_summary_first", child_turn_status: "queued",
		});
		const label = summaries.get(owner.operationIds[0] as string)?.task_label ?? "";
		expect(label.length).toBeLessThanOrEqual(160);
		expect(label).toContain("Review api_key=topsecret");
		expect(label).toMatch(/…$/);
		expect(owner.prompt.startsWith(label.slice(0, -1))).toBe(true);
		expect(summaries.get(owner.operationIds[1] as string)).toMatchObject({ task_label: "Delegated task", prompt_available: true, spawn_state: "not_created" });
		expect(summaries.get(owner.operationIds[2] as string)).toMatchObject({ task_label: "Delegated task", prompt_available: false, spawn_state: "not_created" });
		expect(JSON.stringify([...summaries.values()])).not.toMatch(/prompt_preview|arguments_json|child_input/);
		expect(captured).toHaveLength(1);
		expect(captured[0]?.params).toHaveLength(4);
		expect(captured[0]?.params).toEqual(expect.arrayContaining([owner.conversationId, ...owner.operationIds.slice(0, 3)]));
		expect(captured[0]?.rows).toMatchObject([{ agent_spawn_id: owner.operationIds[0], parent_conversation_id: owner.conversationId }]);
		expect(captured[0]?.rows).toHaveLength(1);
		assertNoChildBodies(captured);
		expect(readConversationAgentSummaries(context, owner.conversationId, input.turns, new Map()).size).toBe(0);
		expect(readConversationAgentSummaries(context, "foreign_conversation", input.turns, input.operations).size).toBe(0);
	});

	it("reads actual prompts in one bounded fallback batch when only the result is visible", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db);
		const owner = createDelegations(db);
		startTurn(db, "child_turn_summary_first");
		completeAgentChildRound(db, { agent_spawn_id: owner.operationIds[0] as string, child_turn_id: "child_turn_summary_first", result: { ok: true } });
		completeTestModelToolInvocation(db, { tool_invocation_id: owner.operationIds[1] as string, outcome: "invalid", tool_result: {
			ok: false, summary: "No child created", modelText: "No child created",
			error: { code: "invalid_parameters", message: "No child created", retryable: false },
		} });
		const input = admittedRead(context, owner);
		const full = readConversationAgentSummaries(context, owner.conversationId, input.turns, input.operations);
		const captured: CapturedSqlExecution[] = [];
		const measured: AppServerContext = { ...context, db: { ...db,
			transaction: (action) => db.transaction((tx) => action(instrumentSqlExecutions(tx, captured))),
		} };
		const resultOnly = readConversationAgentSummaries(measured, owner.conversationId, input.turns.map((turn) => ({ ...turn, items: turn.items.filter((item) => item.item_kind === "tool_result") })), input.operations);
		expect([...resultOnly.entries()]).toEqual([...full.entries()].filter(([id]) => id !== owner.operationIds[2]));
		expect(captured).toHaveLength(2);
		// The fallback call rows and the normalized spawn rows are disjoint shapes.
		// Both contain fixture results, so empty or missing executions fail the counts.
		const sourceReads = captured.filter((call) => call.rows.length > 0 && call.rows.every((row) =>
			typeof row === "object" && row !== null && Object.hasOwn(row, "tool_invocation_id") && Object.hasOwn(row, "item_id")));
		const spawnReads = captured.filter((call) => call.rows.length > 0 && call.rows.every((row) =>
			typeof row === "object" && row !== null && Object.hasOwn(row, "agent_spawn_id")));
		expect(sourceReads).toHaveLength(1);
		expect(spawnReads).toHaveLength(1);
		for (const execution of captured) {
			expect(execution.params).toHaveLength(3);
			expect(execution.params).toEqual(expect.arrayContaining([owner.conversationId, ...owner.operationIds.slice(0, 2)]));
		}
		expect(sourceReads[0]?.rows).toHaveLength(2);
		expect(sourceReads[0]?.rows.map((row) => (row as { tool_invocation_id: string }).tool_invocation_id).sort()).toEqual(owner.operationIds.slice(0, 2));
		expect(spawnReads[0]?.rows).toMatchObject([{ agent_spawn_id: owner.operationIds[0], parent_conversation_id: owner.conversationId }]);
		expect(spawnReads[0]?.rows).toHaveLength(1);
		assertNoChildBodies(captured);
	});

	it("keeps the original child Turn after completion and follows a later delegation to that Actor separately", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db);
		const owner = createDelegations(db);
		const startedAt = new Date().toISOString();
		startTurn(db, "child_turn_summary_first", startedAt);
		let input = admittedRead(context, owner);
		expect(readConversationAgentSummaries(context, owner.conversationId, input.turns, input.operations).get(owner.operationIds[0] as string)).toMatchObject({ child_turn_status: "running", child_started_at: startedAt });
		completeAgentChildRound(db, {
			agent_spawn_id: owner.operationIds[0] as string,
			child_turn_id: "child_turn_summary_first",
			result: { ok: true }, terminal_at: startedAt,
		});
		for (const operationId of owner.operationIds.slice(1)) {
			completeTestModelToolInvocation(db, { tool_invocation_id: operationId, outcome: "invalid", tool_result: {
				ok: false, summary: "No child created", modelText: "No child created",
				error: { code: "invalid_parameters", message: "No child created", retryable: false },
			} });
		}
		startTurn(db, owner.turnId);
		startModelCall(db, { model_call_id: "later_model", turn_id: owner.turnId, provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, { model_call_id: "later_model", responses: [{ item_id: "later_call", item_kind: "tool_call", json_body: {
			model_tool_call_id: "later_provider_call", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Later task" },
		} }] });
		startToolInvocation(db, { tool_invocation_id: "later_spawn", tool_id: "tool:agent.spawn", source: { model_call_id: "later_model", tool_call_item_id: "later_call" } });
		expect(spawnAgentChild(db, {
			agent_spawn_id: "later_spawn",
			child_actor_id: "child_summary", child_turn_id: "child_turn_summary_second",
			input: { kind: "agent.spawn_input", text: "Another task for the same Actor" },
		})).toEqual({ kind: "spawned", child_turn_id: "child_turn_summary_second" });
		startTurn(db, "child_turn_summary_second");
		input = admittedRead(context, { ...owner, operationIds: [owner.operationIds[0] as string, "later_spawn"] });
		const summaries = readConversationAgentSummaries(context, owner.conversationId, input.turns, input.operations);
		expect(summaries.get(owner.operationIds[0] as string)).toMatchObject({ child_turn_id: "child_turn_summary_first", child_turn_status: "completed", child_terminal_at: startedAt });
		expect(summaries.get("later_spawn")).toMatchObject({ child_turn_id: "child_turn_summary_second", child_turn_status: "running" });
		expect(summaries.get("later_spawn")?.child_terminal_at).toBeUndefined();
		const eager = readConversationTranscriptPageSync(db, owner.conversationId);
		const page = await readConversationPage(context, owner.conversationId);
		if (!eager || page?.status !== "ok") throw new Error("Missing Agent page");
		expect(page.recent_turns).toEqual(eager.turns.map((row) => buildConversationTurnDTO(context, row)));
	});

	it("batches selected normalized spawns with Conversation isolation and equivalent existing lineage", async () => {
		const db = await openTempSessionDb();
		const owner = createDelegations(db);
		const other = createDelegations(db, "other", owner.actorId);
		const ids = [owner.operationIds[0] as string, other.operationIds[0] as string, ...Array.from({ length: 499 }, (_, index) => `absent_${index}`)];
		const captured: CapturedSqlExecution[] = [];
		const rows = readAgentSpawnSummariesSync(instrumentSqlExecutions(db, captured), [...ids, ...ids], { parent_conversation_id: owner.conversationId });
		expect(rows).toHaveLength(1);
		const normalized = readAgentSpawnSync(db, owner.operationIds[0] as string);
		if (!normalized || !rows[0]) throw new Error("Missing normalized spawn");
		// The summary adds how the result returns (mode, background delivery); the rest is the normalized row.
		const { mode, result_delivered: resultDelivered, result_delivery_exhausted: resultDeliveryExhausted, ...lineage } = rows[0];
		expect({ mode, result_delivered: resultDelivered, result_delivery_exhausted: resultDeliveryExhausted }).toEqual({ mode: "foreground", result_delivered: false, result_delivery_exhausted: false });
		for (const [key, value] of Object.entries(lineage)) expect(value).toEqual(normalized[key as keyof typeof normalized]);
		expect(captured).toHaveLength(2);
		expect(captured[0]?.params).toHaveLength(501);
		expect(captured[1]?.params).toHaveLength(2);
		expect(readAgentSpawnSummariesSync(db, [owner.operationIds[0] as string], { parent_conversation_id: other.conversationId })).toEqual([]);
		expect(readAgentSpawnSummariesSync(db, [], { parent_conversation_id: owner.conversationId })).toEqual([]);
	});

	it("shares normalized source-call parsing with already-hydrated Items", async () => {
		const db = await openTempSessionDb();
		const owner = createDelegations(db);
		const item = readConversationTranscriptPageSync(db, owner.conversationId)?.turns[0]?.produced_items[0];
		if (!item) throw new Error("Missing source call");
		expect(parseCurrentModelToolCallItem(item)).toEqual(readCurrentModelToolCallItemSync(db, item.item_id));
		expect(parseCurrentModelToolCallItem({ ...item, item_kind: "tool_result" })).toBeNull();
		expect(parseCurrentModelToolCallItem({ ...item, json_body: { model_tool_call_id: "id", tool_id: "tool:agent.spawn", arguments_json: {}, unexpected: true } })).toBeNull();
		expect(parseCurrentModelToolCallItem({ ...item, producer_turn_id: undefined })).toBeNull();
	});

	it("a real background spawn reaches the page as mode background and Sent; a foreground one carries no mode; neither carries completion_mode", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db);
		const foreground = createDelegations(db, "fg");
		const background = createDelegations(db, "bg", foreground.actorId, "background");
		const summaryOf = (owner: ReturnType<typeof createDelegations>) => {
			const input = admittedRead(context, owner);
			const summary = readConversationAgentSummaries(context, owner.conversationId, input.turns, input.operations).get(owner.operationIds[0] as string);
			if (!summary) throw new Error("Missing Agent summary");
			return summary;
		};
		const backgroundSummary = summaryOf(background);
		const foregroundSummary = summaryOf(foreground);
		// The stored mode becomes the sparse DTO field: present only for a background spawn.
		expect(backgroundSummary).toMatchObject({ mode: "background", child_turn_status: "queued" });
		expect("mode" in foregroundSummary).toBe(false);
		for (const summary of [backgroundSummary, foregroundSummary]) {
			expect(JSON.stringify(summary)).not.toContain("completion_mode");
			expect(JSON.stringify(summary)).not.toContain("notify");
		}
		// And the page row reads that DTO: a background child still running is "Sent", a foreground one shows the child's own state.
		const row = (summary: typeof backgroundSummary) => agentToolCompactPresentation({ summary, status: "completed" });
		expect(row(backgroundSummary)).toMatchObject({ status: "sent", statusText: "Sent · result comes later" });
		expect(row(foregroundSummary)).toMatchObject({ status: "queued" });
		expect(row(foregroundSummary)).not.toHaveProperty("statusText");
	});
});

function assertNoChildBodies(captured: CapturedSqlExecution[]): void {
	for (const execution of captured) {
		// The source call JSON is needed, the child's input body is not.
		expect(JSON.stringify(execution.rows)).not.toContain("Large child input should not be loaded by the summary");
		expect(execution.sql).not.toMatch(/\bmodel_requests\b/iu);
	}
}
