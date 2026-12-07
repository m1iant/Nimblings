import { describe, expect, it } from "vitest";
import { buildConversationItemDTO, readConversationPage, buildConversationTurnDTO } from "../../../../../server/conversations/conversationPages";
import type { JsonValue } from "../../../../../core";
import { completeModelCall, readConversationTranscriptPageSync, readConversationTurnTranscriptSync, startModelCall, startToolInvocation, startTurn, type SessionDbHandle } from "../../../../../storage";
import { readConversationTranscriptPageMetadataSync, readConversationTurnTranscriptMetadataSync } from "../../../../../storage/repositoryReaders/conversationTranscriptReader";
import { admitConversationTurn, freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { instrumentSqlExecutions, type CapturedSqlExecution } from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing fixture fact");
	return value;
}

function begin(db: SessionDbHandle) {
	const turn = admitConversationTurn(db, { commandId: "command_lazy", itemId: "input_lazy", turnId: "turn_lazy", text: "Read the requested facts", at: "2026-09-24T00:00:00Z" });
	startTurn(db, turn);
	startModelCall(db, { model_call_id: "model_lazy", turn_id: turn, provider_id: "fixture", model_id: "fixture" });
	return turn;
}

function measuredDb(db: SessionDbHandle, captured: CapturedSqlExecution[]): SessionDbHandle {
	return { ...db, sqlite: instrumentSqlExecutions(db, captured).sqlite,
		transaction: (read) => db.transaction((tx) => read(instrumentSqlExecutions(tx, captured))) };
}

describe("explicit Conversation page body materialization", () => {
	it("preserves null, zero, empty text and exact historical admission in bounded batches", async () => {
		const { db } = await freshConversationContext();
		const turnId = begin(db);
		completeModelCall(db, { model_call_id: "model_lazy", responses: [
			{ item_id: "json_null", item_kind: "assistant_output", json_body: null },
			{ item_id: "json_zero", item_kind: "assistant_output", json_body: 0 },
			{ item_id: "text_empty", item_kind: "assistant_output", text_body: "" },
			...Array.from({ length: 402 }, (_, index) => ({ item_id: `text_${index}`, item_kind: "assistant_output" as const, text_body: `Reply ${index}` })),
		] });
		const boundary = (db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number }).seq;
		startModelCall(db, { model_call_id: "model_later", turn_id: turnId, provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, { model_call_id: "model_later", responses: [{ item_id: "future_item", item_kind: "assistant_output", text_body: "Later" }] });
		const options = { through_event_seq: boundary };
		const expected = readConversationTranscriptPageSync(db, "conversation_captain", options);
		const captured: CapturedSqlExecution[] = [];
		db.transaction((raw) => {
			const tx = instrumentSqlExecutions(raw, captured);
			const projection = required(readConversationTranscriptPageMetadataSync(tx, "conversation_captain", options));
			const items = projection.page.turns.flatMap((turn) => [required(turn.input_item), ...turn.produced_items]);
			expect(items.every((item) => item.text_body === undefined && item.json_body === undefined)).toBe(true);
			expect(projection.bodies.presence.get("json_null")).toEqual({ text: false, json: true });
			expect(projection.bodies.presence.get("json_zero")).toEqual({ text: false, json: true });
			expect(projection.bodies.presence.get("text_empty")).toEqual({ text: true, json: false });
			expect(projection.bodies.presence.has("future_item")).toBe(false);
			projection.bodies.materializeSync(tx, items);
			expect(projection.page).toEqual(expected);
			const duplicate = { ...required(items[1]), json_body: undefined };
			const before = captured.length;
			projection.bodies.materializeSync(tx, [duplicate]);
			expect(duplicate.json_body).toBeNull();
			expect(captured).toHaveLength(before);
			expect(() => projection.bodies.materializeSync(tx, [{ ...required(items[0]), conversation_id: "foreign" }])).toThrow("conversation_body_not_admitted");
			const exact = required(readConversationTurnTranscriptMetadataSync(tx, "conversation_captain", turnId, options));
			exact.bodies.materializeSync(tx, [required(exact.turn.input_item), ...exact.turn.produced_items]);
			expect(exact.turn).toEqual(readConversationTurnTranscriptSync(db, "conversation_captain", turnId, options));
			expect(readConversationTurnTranscriptMetadataSync(tx, "foreign", turnId, options)).toBeNull();
		});
		const bodies = captured.filter((call) => call.rows.length > 0 && call.rows.every(isBodyRow));
		expect(bodies.map((call) => call.rows.length)).toEqual([400, 6, 400, 6]);
		const expectedIds = required(expected).turns.flatMap((turn) => [required(turn.input_item).item_id, ...turn.produced_items.map((item) => item.item_id)]);
		expect(bodies.flatMap((call) => call.rows.map((row) => (row as { item_id: string }).item_id)).sort()).toEqual([...expectedIds, ...expectedIds].sort());
		for (const execution of bodies) {
			const ids = execution.rows.map((row) => (row as { item_id: string }).item_id);
			expect(execution.params).toHaveLength(ids.length + 2);
			expect(execution.params).toEqual(expect.arrayContaining(["conversation_captain", ...ids, boundary]));
		}
	});

	it("keeps complete eager DTO parity while large linked tool bodies never cross the page SQL boundary", async () => {
		const { db, context } = await freshConversationContext();
		begin(db);
		const tools = ["tool:file.read", "tool:shell.exec", "tool:graph.run", "tool:mcp.fixture"];
		const large = "BODY_MUST_STAY_DEFERRED_".repeat(50_000);
		completeModelCall(db, { model_call_id: "model_lazy", responses: [
			...tools.map((tool, index) => ({ item_id: `source_${index}`, item_kind: "tool_call" as const, json_body: { model_tool_call_id: `native_${index}`, tool_id: tool, arguments_json: { path: "notes.md", command: "rg absent", graph_id: "graph_exact" } } })),
			{ item_id: "unlinked", item_kind: "tool_call", json_body: { model_tool_call_id: "native_unlinked", tool_id: "tool:file.read", arguments_json: { path: "unlinked.md" } } },
		] });
		for (const [index, tool] of tools.entries()) {
			if (index > 0) startTurn(db, "turn_lazy");
			startToolInvocation(db, { tool_invocation_id: `operation_${index}`, tool_id: tool, source: { model_call_id: "model_lazy", tool_call_item_id: `source_${index}` } });
			completeTestModelToolInvocation(db, { tool_invocation_id: `operation_${index}`, result_item_id: `result_${index}`, outcome: "success", tool_result: { ok: true, summary: "Recorded", structured: { match_count: 0, search_outcome: "empty", truncated: false, graph_id: "graph_exact", status: "running", flow_run_id: "flow_exact", execution_phase: "running", stdout: large } } });
		}
		const eager = required(readConversationTranscriptPageSync(db, "conversation_captain"));
		const expectedTurns = eager.turns.map((row) => buildConversationTurnDTO(context, row));
		const captured: CapturedSqlExecution[] = [];
		const page = await readConversationPage({ ...context, db: measuredDb(db, captured) }, "conversation_captain");
		expect(page?.status).toBe("ok");
		if (page?.status !== "ok") throw new Error("Expected page");
		expect(page.recent_turns).toEqual(expectedTurns);
		const paged = await readConversationPage(context, "conversation_captain", { turnPagingMode: "actual", turnLimit: 4 });
		if (paged?.status !== "ok") throw new Error("Expected actual Turn page");
		expect(paged.recent_turns).toEqual(expectedTurns);
		const exact = await readConversationPage(context, "conversation_captain", { transcriptScope: { kind: "turn", turnId: "turn_lazy" } });
		if (exact?.status !== "ok") throw new Error("Expected exact page");
		expect(exact.recent_turns).toEqual(expectedTurns);
		expect(JSON.stringify(captured.flatMap((call) => call.rows))).not.toContain("BODY_MUST_STAY_DEFERRED_");
		const fullBodyReads = captured.filter((call) => call.rows.length > 0 && call.rows.every(isBodyRow));
		expect(fullBodyReads).toHaveLength(1);
		expect(required(fullBodyReads[0]).rows.map((row) => (row as { item_id: string }).item_id).sort()).toEqual(["input_lazy", "unlinked"]);
		const scalarReads = captured.filter((call) => call.rows.length > 0 && call.rows.every(isScalarRow));
		expect(scalarReads).toHaveLength(1);
		// file.read, shell.exec and graph.run take the bounded scalar read; the MCP result has no compact-row facts.
		expect(required(scalarReads[0]).rows).toHaveLength(3);
		expect(required(scalarReads[0]).rows.map((row) => (row as { item_id: string }).item_id).sort()).toEqual(["result_0", "result_1", "result_2"]);
		const summaries = captured.filter((call) => call.rows.length > 0 && call.rows.every((row) => hasFields(row, ["tool_invocation_id", "source_item_json_body"])));
		expect(summaries).toHaveLength(1);
		expect(required(summaries[0]).rows.map((row) => (row as { tool_invocation_id: string }).tool_invocation_id).sort()).toEqual(tools.map((_, index) => `operation_${index}`));
		// Physical body columns and aggregate work remain forbidden, independent of SQL aliases/formatting.
		expect(required(summaries[0]).sql).not.toMatch(/\b(?:result_json|detail_json|error_json)\b|\b(?:min|max)\s*\(/iu);
	});

	it("reads file.read range facts and grep file counts for compact rows without materializing the bodies", async () => {
		const { db, context } = await freshConversationContext();
		begin(db);
		const large = "BODY_MUST_STAY_DEFERRED_".repeat(2_000);
		completeModelCall(db, { model_call_id: "model_lazy", responses: [
			{ item_id: "call_read", item_kind: "tool_call", json_body: { model_tool_call_id: "native_read", tool_id: "tool:file.read", arguments_json: { path: "notes.md", start_line: 40, max_lines: 12 } } },
			{ item_id: "call_grep", item_kind: "tool_call", json_body: { model_tool_call_id: "native_grep", tool_id: "tool:search.grep", arguments_json: { query: "x" } } },
		] });
		startToolInvocation(db, { tool_invocation_id: "op_read", tool_id: "tool:file.read", source: { model_call_id: "model_lazy", tool_call_item_id: "call_read" } });
		completeTestModelToolInvocation(db, { tool_invocation_id: "op_read", result_item_id: "result_read", outcome: "success", tool_result: { ok: true, summary: "Read 12 line(s)",
			structured: { path: "/workspace/notes.md", range: { start_line: 40, line_count: 12, start_byte: 1200, end_byte: 1680 }, line_count: 80, size_bytes: 5000, truncated: true, preview: large } } });
		startTurn(db, "turn_lazy");
		startToolInvocation(db, { tool_invocation_id: "op_grep", tool_id: "tool:search.grep", source: { model_call_id: "model_lazy", tool_call_item_id: "call_grep" } });
		completeTestModelToolInvocation(db, { tool_invocation_id: "op_grep", result_item_id: "result_grep", outcome: "success", tool_result: { ok: true, summary: "12 matches",
			structured: { match_count: 12, file_count: 3, truncated: false, search_outcome: "matches", returned_matches: [{ path: "a.ts", line: 1, text: large }] } } });
		const captured: CapturedSqlExecution[] = [];
		const page = await readConversationPage({ ...context, db: measuredDb(db, captured) }, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Expected page");
		const items = page.recent_turns.flatMap((turn) => turn.items);
		// Ranged read: the compact row and the detail agree on the lines actually read (not line 1, not the whole file).
		expect(items.find((item) => item.item_id === "result_read")?.tool?.file_read).toEqual({
			start_line: 40, end_line: 51, line_count: 12, total_lines: 80, start_byte: 1200, end_byte: 1680, size_bytes: 5000, truncated: true,
		});
		expect(items.find((item) => item.item_id === "result_grep")?.tool?.search).toEqual({ search_kind: "grep", match_count: 12, file_count: 3, truncated: false });
		expect(JSON.stringify(captured.flatMap((call) => call.rows))).not.toContain("BODY_MUST_STAY_DEFERRED_");
		const scalarReads = captured.filter((call) => call.rows.length > 0 && call.rows.every(isScalarRow));
		expect(scalarReads).toHaveLength(1);
		expect(required(scalarReads[0]).rows).toHaveLength(2);
		expect(required(scalarReads[0]).rows.map((row) => (row as { item_id: string }).item_id).sort()).toEqual(["result_grep", "result_read"]);
	});

	it("materializes a missing-Operation fallback explicitly and retains scalar JSON type behavior", async () => {
		const { db, context } = await freshConversationContext();
		begin(db);
		const cases: JsonValue[] = [
			{ match_count: 0, truncated: false, search_outcome: "empty" },
			{ match_count: "0", truncated: false, search_outcome: "empty" },
			{ match_count: 0, truncated: true, search_outcome: "empty" },
			{ match_count: 0, truncated: "true", search_outcome: "empty" },
			null, [],
		];
		completeModelCall(db, { model_call_id: "model_lazy", responses: cases.map((_, index) => ({ item_id: `call_${index}`, item_kind: "tool_call", json_body: { model_tool_call_id: `native_${index}`, tool_id: "tool:search.grep", arguments_json: { query: "x" } } })) });
		for (const [index, structured] of cases.entries()) {
			if (index > 0) startTurn(db, "turn_lazy");
			startToolInvocation(db, { tool_invocation_id: `tool_${index}`, tool_id: "tool:search.grep", source: { model_call_id: "model_lazy", tool_call_item_id: `call_${index}` } });
			completeTestModelToolInvocation(db, { tool_invocation_id: `tool_${index}`, result_item_id: `result_${index}`, outcome: "success", tool_result: { ok: true, summary: "Result", structured } });
		}
		const expected = required(readConversationTranscriptPageSync(db, "conversation_captain"));
		const lazy = await readConversationPage(context, "conversation_captain");
		if (lazy?.status !== "ok") throw new Error("Expected page");
		expect(lazy.recent_turns).toEqual(expected.turns.map((row) => buildConversationTurnDTO(context, row)));
		db.transaction((tx) => {
			const projection = required(readConversationTranscriptPageMetadataSync(tx, "conversation_captain"));
			const fallback = required(projection.page.turns[0]).produced_items.filter((item) => item.tool);
			projection.bodies.materializeSync(tx, fallback);
			expect(fallback.map((item) => buildConversationItemDTO(context, item, undefined, undefined, projection.bodies))).toEqual(
				required(expected.turns[0]).produced_items.filter((item) => item.tool).map((item) => buildConversationItemDTO(context, item)));
		});
	});
});

function hasFields(row: unknown, fields: readonly string[]): row is Record<string, unknown> {
	return typeof row === "object" && row !== null && fields.every((field) => Object.hasOwn(row, field));
}

function isBodyRow(row: unknown): boolean {
	return hasFields(row, ["item_id", "text_body", "json_body"]) && Object.keys(row).length === 3;
}

function isScalarRow(row: unknown): boolean {
	return hasFields(row, ["item_id", "captain_kind", "structured_kind", "payload_kind", "payload_structured_kind"]);
}
