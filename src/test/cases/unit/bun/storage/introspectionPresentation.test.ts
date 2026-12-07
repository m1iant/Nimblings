import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createActorConversation,
	startToolInvocation,
	completeToolInvocation,
	writeFlowRunVariable,
	publishNodeResult,
	startTurn,
	failNode,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import type { JsonValue } from "../../../../../core";
import type { StorageTransaction } from "../../../../../storage";
import { readIntrospection } from "../../../../../storage/repositoryReaders/introspectionRead";
import { normalizeToolResult } from "../../../../../storage/operations/toolResultCodec";
import {
	normalizeIntrospectionRequest,
	type IntrospectionDomain,
} from "../../../../../introspection/contract";
import { asObject } from "../../../../../introspection/contentRead";
import { createOperationFilterFixture } from "../../../../support/fixtures/storage/operationFilterMatrixFixture.support";
import { readIntrospectionQuery } from "../../../../../storage/repositoryReaders/introspectionQuery";
import { listMatchingOperationsSync } from "../../../../../storage/repositoryReaders/operations";
const at = "2026-09-28T01:00:00.000Z";
function read(
	db: StorageTransaction,
	domain: Exclude<IntrospectionDomain, "graph">,
	args: JsonValue,
	current = "overview-self",
) {
	return readIntrospection(
		db,
		domain,
		normalizeIntrospectionRequest(domain, args),
		{
			tool_invocation_id: current,
			operation_id: current,
			surface: "captain_agent_tool_call",
			provenance: {},
		},
	);
}
function data(
	db: StorageTransaction,
	domain: Exclude<IntrospectionDomain, "graph">,
	args: JsonValue,
) {
	return asObject(asObject(read(db, domain, args).structured).data);
}
async function fixture() {
	const db = await openTempSessionDb("behavioral-presentation");
	const draft = createGraphFixtureBuilder()
		.start("s")
		.typeScriptNode("worker", {
			label: "Calculate total",
			code: 'return "0";',
		})
		.end("e")
		.edge("a", "s", "worker")
		.edge("b", "worker", "e")
		.build();
	draft.contract.variables = [
		{ name: "nullable", type: "json", initial: null },
		{ name: "unset", type: "json" },
	];
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "version",
		flowRunId: "flow",
		nodeRunId: "node",
		graphNodeId: "worker",
		draft,
		createdAt: at,
	});
	return db;
}
function actor(db: StorageTransaction) {
	createActorConversation(db as Parameters<typeof createActorConversation>[0], {
		actor_id: "actor",
		actor_kind: "teammate",
		teammate_id: "teammate",
		conversation_id: "conversation",
		title: "Saved task",
		created_at: at,
	});
}
function messages(
	db: StorageTransaction,
	count: number,
	body: (index: number) => JsonValue,
) {
	for (let i = 0; i < count; i++)
		appendAcceptedItemInTx(db, {
			item_id: `message-${i}`,
			conversation_id: "conversation",
			item_kind: "user_input",
			json_body: body(i),
			created_at: at,
		});
}

function runningTurn(db: Awaited<ReturnType<typeof fixture>>) {
	actor(db);
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "input",
			conversation_id: "conversation",
			item_kind: "user_input",
			text_body: "Inspect the saved run",
			created_at: at,
		});
		createTurnInTx(tx, {
			turn_id: "turn",
			actor_id: "actor",
			conversation_id: "conversation",
			input_item_id: input.item_id,
			execution_teammate_id: "teammate",
			created_at: at,
		});
	});
	startTurn(db, "turn", at);
}

describe("behavioral presentation storage facts", () => {
	it("applies Flow, tool and invocation-surface selectors before the recent-operation cap", async () => {
		const db = await openTempSessionDb("operation-selection");
		createOperationFilterFixture(db, "matrix_a", 0, true);
		const owner = createOperationFilterFixture(db, "older", 40, false);
		const original = listMatchingOperationsSync(db, { operation_id: owner.directToolId }).items[0]!;
		runningTurn(db);
		for (let i = 0; i < 65; i++) {
			if (i) startTurn(db, "turn", at);
			startToolInvocation(db, {
				tool_invocation_id: `noise-${i}`, tool_id: "tool:file.read",
				direct: { turn_id: "turn", input: { path: `src/${i}.ts` } }, created_at: at,
			});
			completeToolInvocation(db, { tool_invocation_id: `noise-${i}`, outcome: "success", result: "ok", terminal_at: at });
		}
		const request = { view: "tools", filter: { flow_run_id: owner.flowRunId, tool_id: owner.toolId, invocation_surface: "tool_node" } };
		expect(data(db, "query", request)).toMatchObject({
			complete: true, scan_complete: true, returned: 1,
			items: [{ tool_invocation_id: owner.directToolId, outcome: "failure", flow_run_id: owner.flowRunId }],
		});
		expect(readIntrospectionQuery(db, original.starting_event_seq, normalizeIntrospectionRequest("query", request))).toMatchObject({
			complete: true, returned: 1,
			items: [{ tool_invocation_id: owner.directToolId, operation_status: "starting" }],
		});
		expect(data(db, "query", { ...request, filter: { ...request.filter, invocation_surface: "shell_node" } })).toMatchObject({ complete: true, returned: 0 });
	});
	it("distinguishes a missing exact Agent and keeps failed-node evidence in terminal Flow summaries", async () => {
		const db = await fixture();
		expect(() => data(db, "query", { view: "agents", actor_id: "missing" })).toThrow("Agent with the requested filters");
		failNode(db, { node_run_id: "node", error: { code: "invoice_invalid", message: "Invoice total is missing" }, terminal_at: at });
		terminalizeFlowRun(db, { flow_run_id: "flow", status: "failed", terminal_at: at });
		expect(data(db, "flow", { view: "summary", flow_run_id: "flow" })).toMatchObject({ status: "failed", failed_nodes: { items: [{ node_run_id: "node", name: "Calculate total", attempt: 1, error: { value: { code: "invoice_invalid", message: "Invoice total is missing" } } }] } });
	});
	it("reads normalized JSON parts with original line coordinates and finds a late list match", async () => {
		const db = await openTempSessionDb("parts");
		actor(db);
		db.transaction((tx) =>
			messages(tx, 65, (i) => ({
				parts: [
					{ type: "text", text: `Message ${i}: ${"prefix ".repeat(30)}` },
					{
						type: "text",
						text: i === 64 ? "Needle after preview" : "ordinary ending",
					},
				],
			})),
		);
		expect(
			data(db, "query", {
				view: "messages",
				message_id: "message-64",
				field: "text",
				read: { start_line: 2, max_lines: 1 },
			}),
		).toMatchObject({
			content: { lines: [{ line: 2, text: "Needle after preview" }] },
		});
		const found = data(db, "query", {
			view: "messages",
			conversation_id: "conversation",
			grep: { query: "Needle" },
		});
		expect(found).toMatchObject({
			scan_complete: true,
			returned: 1,
			matches: [
				{
					object_id: "message-64",
					lines: [{ line: 2, text: "Needle after preview", matched: true }],
				},
			],
		});
		expect(
			data(db, "query", {
				view: "messages",
				message_id: "message-64",
				field: "text",
				read: { start_line: 1, max_lines: 1 },
				grep: { query: "Needle" },
			}),
		).toMatchObject({ returned: 0, scan_complete: true });
		expect(
			data(db, "query", {
				view: "messages",
				message_id: "message-64",
				field: "json",
				read: { json_pointer: "/parts/1/text" },
			}),
		).toMatchObject({ content: { value: "Needle after preview" } });
	});
	it("searches beyond the former raw candidate limit", async () => {
		const db = await openTempSessionDb("bounded-scan");
		actor(db);
		db.transaction((tx) =>
			messages(tx, 501, (i) => ({
				parts: [
					{
						type: "text",
						text: i === 500 ? "only beyond internal scan" : "ordinary",
					},
				],
			})),
		);
		expect(
			data(db, "query", {
				view: "messages",
				conversation_id: "conversation",
				grep: { query: "only beyond internal scan" },
			}),
		).toMatchObject({
			returned: 1,
			scan_complete: true,
			selection_complete: true,
		});
	});
	it("preserves full task text for summaries, actual work state and conversation titles", async () => {
		const db = await openTempSessionDb("task-summaries");
		actor(db);
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, {
				item_id: "task",
				conversation_id: "conversation",
				item_kind: "user_input",
				json_body: {
					parts: [{ type: "text", text: "Calculate the invoice total" }],
				},
				created_at: at,
			});
			createTurnInTx(tx, {
				turn_id: "turn",
				actor_id: "actor",
				conversation_id: "conversation",
				input_item_id: input.item_id,
				execution_teammate_id: "teammate",
				created_at: at,
			});
		});
		expect(data(db, "query", { view: "turns", turn_id: "turn" })).toMatchObject(
			{
				task: "Calculate the invoice total",
				status: "queued",
				executor: { actor_kind: "teammate" },
			},
		);
		expect(
			data(db, "query", { view: "agents", actor_id: "actor" }),
		).toMatchObject({
			items: [
				{
					actor_kind: "teammate",
					teammate_id: "teammate",
					lifecycle: "active",
					work_status: "queued",
					task: "Calculate the invoice total",
				},
			],
		});
		expect(
			data(db, "query", {
				view: "conversations",
				conversation_id: "conversation",
			}),
		).toMatchObject({
			title: "Saved task",
			lifecycle: "open",
			latest_message: { preview: "Calculate the invoice total" },
		});
	});
	it("keeps tools useful without recursively exposing result bodies, and distinguishes field availability", async () => {
		const db = await fixture();
		startToolInvocation(db, {
			tool_invocation_id: "read-file",
			tool_id: "tool:file.read",
			direct: { node_run_id: "node", input: { path: "src/invoice.ts" } },
			created_at: at,
		});
		expect(
			data(db, "query", {
				view: "tools",
				invocation_id: "read-file",
				field: "result",
			}),
		).toMatchObject({ content: { availability: "pending" } });
		expect(
			data(db, "query", {
				view: "tools",
				invocation_id: "read-file",
				field: "stdout",
			}),
		).toMatchObject({
			content: {
				availability: "not_applicable",
				supported_fields: ["input", "result", "error", "artifact", "content"],
			},
		});
		completeToolInvocation(db, {
			tool_invocation_id: "read-file",
			outcome: "success",
			result: { content: "", truncated: false },
			terminal_at: at,
		});
		expect(data(db, "query", { view: "tools" })).toMatchObject({
			items: [
				{
					target: "src/invoice.ts",
					name: "file.read",
					outcome: "success",
					duration_ms: 0,
				},
			],
		});
		expect(
			data(db, "query", {
				view: "tools",
				invocation_id: "read-file",
				field: "content",
			}),
		).toMatchObject({ content: { available: true, value: "" } });
		expect(
			data(db, "query", {
				view: "tools",
				invocation_id: "read-file",
				field: "error",
			}),
		).toMatchObject({
			content: { available: true, value: null, availability: "no_error" },
		});
		expect(
			data(db, "query", { view: "operations", operation_id: "read-file" }),
		).toMatchObject({
			operation: {
				target: "src/invoice.ts",
				operation_id: "read-file",
				operation_kind: "tool",
			},
		});
	});
	it("finds tool targets beyond the old list limit", async () => {
		const db = await fixture();
		runningTurn(db);
		for (let i = 0; i < 65; i++) {
			if (i > 0) startTurn(db, "turn", at);
			startToolInvocation(db, {
				tool_invocation_id: `read-${i}`,
				tool_id: "tool:file.read",
				direct: {
					turn_id: "turn",
					input: { path: i === 0 ? "src/needle.ts" : `src/${i}.ts` },
				},
				created_at: at,
			});
			completeToolInvocation(db, {
				tool_invocation_id: `read-${i}`,
				outcome: "success",
				result: { content: "private content", truncated: false },
				terminal_at: at,
			});
		}
		const found = data(db, "query", {
			view: "tools",
			grep: { query: "src/needle.ts" },
		});
		expect(found).toMatchObject({
			scan_complete: true,
			returned: 1,
			matches: [{ object_id: "read-0" }],
		});
		expect(JSON.stringify(data(db, "query", { view: "tools" }))).not.toContain(
			"private content",
		);
	});
	it("keeps saved Introspection text after reopen and excludes only the current Overview invocation", async () => {
		let db = await fixture();
		runningTurn(db);
		const original = read(db, "flow", { view: "summary", flow_run_id: "flow" });
		startToolInvocation(db, {
			tool_invocation_id: "past-query",
			tool_id: "tool:introspection.flow",
			direct: {
				turn_id: "turn",
				input: { view: "summary", flow_run_id: "flow" },
			},
			created_at: at,
		});
		completeToolInvocation(db, {
			tool_invocation_id: "past-query",
			outcome: "success",
			result: normalizeToolResult(
				db,
				"past-query",
				original,
			) as unknown as JsonValue,
			terminal_at: at,
		});
		db = await reopenTempSessionDb(db);
		expect(
			data(db, "query", {
				view: "tools",
				invocation_id: "past-query",
				field: "result",
			}),
		).toMatchObject({ content: { value: original.modelText } });
		startTurn(db, "turn", at);
		startToolInvocation(db, {
			tool_invocation_id: "overview-self",
			tool_id: "tool:introspection.overview",
			direct: { turn_id: "turn", input: {} },
			created_at: at,
		});
		const overview = data(db, "overview", {});
		expect(JSON.stringify(overview)).not.toContain("overview-self");
		expect(overview).toMatchObject({
			workspace: { project_root: db.session.project_root },
			activity: {
				operations: {
					complete: true,
					items: [{ operation_id: "past-query" }],
				},
			},
		});
		expect(JSON.stringify(overview)).not.toContain("result_available");
		expect(data(db, "query", { view: "tools" })).toMatchObject({
			items: [
				{ tool_invocation_id: "overview-self" },
				{ tool_invocation_id: "past-query" },
			],
		});
	});
	it("preserves node labels, attempts, small typed values and unset state", async () => {
		const db = await fixture();
		writeFlowRunVariable(db, {
			flow_run_id: "flow",
			node_run_id: "node",
			variable_name: "nullable",
			is_set: true,
			value: null,
		});
		writeFlowRunVariable(db, {
			flow_run_id: "flow",
			node_run_id: "node",
			variable_name: "unset",
			is_set: false,
		});
		expect(
			data(db, "flow", { view: "variables", flow_run_id: "flow" }),
		).toMatchObject({
			items: [
				{
					variable_name: "nullable",
					is_set: true,
					type: "json",
					value: { available: true, value: null },
				},
				{
					variable_name: "unset",
					is_set: false,
					value: { availability: "unset" },
				},
			],
		});
		expect(
			data(db, "flow", { view: "nodes", flow_run_id: "flow" }),
		).toMatchObject({
			revision: 1,
			run_number: 1,
			items: [
				{ name: "Calculate total", node_type: "TypeScriptNode", attempt: 1 },
			],
		});
		publishNodeResult(db, {
			node_result_id: "result",
			node_run_id: "node",
			value: {
				kind: "json",
				value: { nested: { count: 0, enabled: false, text: "" } },
			},
			created_at: at,
		});
		expect(
			data(db, "flow", { view: "results", flow_run_id: "flow" }),
		).toMatchObject({
			items: [
				{
					node_result_id: "result",
					name: "Calculate total",
					attempt: 1,
					value: { value: { nested: { count: 0, enabled: false, text: "" } } },
				},
			],
		});
	});
});
