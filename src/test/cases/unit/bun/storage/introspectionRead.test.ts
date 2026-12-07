import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createActorConversation,
	startTurn,
	startModelCall,
	completeModelCall,
	createNodeRun,
	startNodeRun,
	startInputRequest,
	publishOutputNode,
} from "../../../../../storage";
import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	startTypeScriptExecution,
	completeTypeScriptExecution,
	publishNodeResult,
	recordGuardFacts,
	startToolInvocation,
	completeToolInvocation,
	writeFlowRunVariable,
	publishArtifact,
} from "../../../../../storage";
import { readIntrospection } from "../../../../../storage/repositoryReaders/introspectionRead";
import {
	materializeToolResult,
	normalizeToolResult,
} from "../../../../../storage/operations/toolResultCodec";
import {
	normalizeIntrospectionRequest,
	introspectionModelInputSchema,
	type IntrospectionDomain,
} from "../../../../../introspection/contract";
import { validateJsonSchemaLite } from "../../../../../core";
import { asObject } from "../../../../../introspection/contentRead";
import type { JsonValue } from "../../../../../core";
import type { StorageTransaction } from "../../../../../storage";
import type { ToolExecutionContext } from "../../../../../tools";
const at = "2026-09-27T01:00:00.000Z";
const context: ToolExecutionContext = {
	tool_invocation_id: "inspect",
	operation_id: "inspect",
	surface: "captain_agent_tool_call",
	provenance: {},
};
function read(
	db: StorageTransaction,
	domain: Exclude<IntrospectionDomain, "graph">,
	args: JsonValue,
) {
	return readIntrospection(
		db,
		domain,
		normalizeIntrospectionRequest(domain, args),
		context,
	);
}
async function fixture() {
	const db = await openTempSessionDb("behavioral");
	const draft = createGraphFixtureBuilder()
		.start("s")
		.typeScriptNode("worker", {
			code: 'return "ORIGINAL"',
			output_guard: {
				expression: {
					kind: "check",
					checker: { kind: "not_null", input: { kind: "control_handoff" } },
				},
			},
		})
		.end("e")
		.edge("a", "s", "worker")
		.edge("b", "worker", "e")
		.build();
	draft.contract.variables = [
		{ name: "data", type: "json", initial: { nested: "initial" } },
	];
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "version",
		flowRunId: "flow",
		nodeRunId: "node",
		graphNodeId: "worker",
		draft,
		createdAt: at,
	});
	writeFlowRunVariable(db, {
		flow_run_id: "flow",
		variable_name: "data",
		is_set: true,
		node_run_id: "node",
		value: { nested: "initial" },
	});
	return db;
}
describe("behavioral storage introspection", () => {
	it("reads TS exact execution, Flow ownership, variable paths, Guards and untruncated node results", async () => {
		const db = await fixture();
		startTypeScriptExecution(db, {
			typescript_execution_id: "ts",
			node_run_id: "node",
			input: { incoming_result_ids: [] },
			created_at: at,
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "ts",
			outcome: "success",
			result: { data: "x".repeat(30000), final: 42 },
			terminal_at: at,
		});
		expect(
			read(db, "flow", {
				view: "typescript",
				flow_run_id: "flow",
				execution_id: "ts",
				field: "code",
			}).structured,
		).toMatchObject({ data: { content: { value: 'return "ORIGINAL"' } } });
		expect(
			read(db, "flow", {
				view: "typescript",
				flow_run_id: "flow",
				execution_id: "ts",
				field: "result",
				read: { json_pointer: "/final" },
			}).structured,
		).toMatchObject({ data: { content: { value: 42 } } });
		expect(() =>
			read(db, "flow", {
				view: "typescript",
				flow_run_id: "foreign",
				execution_id: "ts",
				field: "result",
			}),
		).toThrow("FlowRun");
		writeFlowRunVariable(db, {
			flow_run_id: "flow",
			variable_name: "data",
			is_set: true,
			node_run_id: "node",
			value: { nested: "CURRENT" },
		});
		expect(
			read(db, "flow", {
				view: "variables",
				flow_run_id: "flow",
				names: ["data"],
				field: "value",
				read: { json_pointer: "/nested" },
			}).structured,
		).toMatchObject({ data: { items: [{ value: { value: "CURRENT" } }] } });
		recordGuardFacts(db, {
			node_run_id: "node",
			guard_check_id: "check",
			guard_id: "output_guard",
			outcome: "passed",
			result: { ok: true },
			created_at: at,
		});
		expect(
			read(db, "flow", {
				view: "guards",
				flow_run_id: "flow",
				phase: "output",
				check_id: "check",
				field: "result",
			}).structured,
		).toMatchObject({
			data: { items: [{ content: { value: { ok: true } } }] },
		});
		const content = Array.from(
			{ length: 500 },
			(_, i) => `${i + 1}: ${"text".repeat(20)}`,
		).join("\n");
		publishNodeResult(db, {
			node_result_id: "result",
			node_run_id: "node",
			value: { kind: "text", text: content },
			created_at: at,
		});
		expect(
			read(db, "flow", {
				view: "results",
				flow_run_id: "flow",
				result_id: "result",
				field: "value",
				read: { start_line: 500, max_lines: 1 },
			}).structured,
		).toMatchObject({
			data: {
				items: [
					{ value: { lines: [{ line: 500, text: content.split("\n")[499] }] } },
				],
			},
		});
		expect(
			read(db, "flow", {
				view: "events",
				flow_run_id: "flow",
				filter: { node_run_id: "node", kind: "node_result.published" },
			}).structured,
		).toBeDefined();
	});
	it("retains bounded evidence across later changes and database reopen without recursively reading it", async () => {
		let db = await fixture();
		const captured = read(db, "flow", {
			view: "variables",
			flow_run_id: "flow",
			names: ["data"],
			field: "value",
		});
		startToolInvocation(db, {
			tool_invocation_id: "inspect",
			tool_id: "tool:introspection.flow",
			direct: {
				node_run_id: "node",
				input: { view: "variables", flow_run_id: "flow" },
			},
			created_at: at,
		});
		const normalized = normalizeToolResult(db, "inspect", captured);
		writeFlowRunVariable(db, {
			flow_run_id: "flow",
			variable_name: "data",
			is_set: true,
			node_run_id: "node",
			value: { nested: "new" },
		});
		completeToolInvocation(db, {
			tool_invocation_id: "inspect",
			outcome: "success",
			result: normalized as unknown as JsonValue,
			terminal_at: at,
		});
		db = await reopenTempSessionDb(db);
		expect(materializeToolResult(db, normalized)).toMatchObject({
			structured: captured.structured,
			modelText: captured.modelText,
		});
		const result = read(db, "query", { view: "tools" });
		expect(JSON.stringify(result)).not.toContain("nested");
		expect(read(db, "overview", {}).structured).toMatchObject({
			data: {
				workspace: { project_root: db.session.project_root },
				activity: { flow_runs: { items: [{ flow_run_id: "flow" }] } },
			},
		});
	});
});

describe("behavioral object scopes and late matches", () => {
	it("finds late Conversation/Actor matches before limiting and rejects conflicting exact owners", async () => {
		const db = await openTempSessionDb("behavioral-late-history");
		for (let index = 0; index < 65; index++)
			createActorConversation(db, {
				actor_id: `actor_${index}`,
				actor_kind: "teammate",
				teammate_id: `teammate_${index}`,
				conversation_id: `conversation_${index}`,
				created_at: at,
			});
		expect(
			read(db, "query", {
				view: "conversations",
				filter: { owner_actor_id: "actor_64" },
			}).structured,
		).toMatchObject({
			data: { items: [{ conversation_id: "conversation_64" }], complete: true },
		});
		expect(
			read(db, "query", { view: "agents", actor_id: "actor_64" }).structured,
		).toMatchObject({ data: { items: [{ actor_id: "actor_64" }] } });
		expect(() =>
			read(db, "query", {
				view: "conversations",
				conversation_id: "conversation_64",
				filter: { owner_actor_id: "actor_0" },
			}),
		).toThrow("requested filters");
		const body = Array.from(
			{ length: 400 },
			(_, i) => `line ${i + 1} ` + "🌱".repeat(20),
		).join("\n");
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "long_message",
				conversation_id: "conversation_64",
				item_kind: "user_input",
				text_body: body,
				created_at: at,
			});
			createTurnInTx(tx, {
				turn_id: "turn_late",
				actor_id: "actor_64",
				conversation_id: "conversation_64",
				input_item_id: item.item_id,
				execution_teammate_id: "teammate_64",
				created_at: at,
			});
		});
		expect(
			read(db, "query", {
				view: "messages",
				message_id: "long_message",
				field: "text",
				read: { start_line: 400, max_lines: 1 },
			}).structured,
		).toMatchObject({
			data: {
				content: { lines: [{ line: 400, text: body.split("\n")[399] }] },
			},
		});
		expect(() =>
			read(db, "query", {
				view: "messages",
				message_id: "long_message",
				conversation_id: "conversation_0",
				field: "text",
			}),
		).toThrow("Message");
		expect(() =>
			read(db, "query", {
				view: "turns",
				turn_id: "turn_late",
				filter: { actor_id: "actor_0" },
			}),
		).toThrow("requested filters");
	});
	it("includes actual AINode model, model-issued tool and message events in Flow scope", async () => {
		const db = await openTempSessionDb("behavioral-flow-model");
		const draft = createGraphFixtureBuilder()
			.start("s")
			.aiNode("ai", { initial_prompt: "Do one task.", context_mode: "fresh" })
			.end("e")
			.edge("a", "s", "ai")
			.edge("b", "ai", "e")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "version",
			flowRunId: "flow",
			nodeRunId: "node",
			graphNodeId: "ai",
			draft,
			createdAt: at,
		});
		createActorConversation(db, {
			actor_id: "actor",
			actor_kind: "teammate",
			teammate_id: "teammate",
			conversation_id: "conversation",
			created_at: at,
		});
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "input",
				conversation_id: "conversation",
				item_kind: "user_input",
				text_body: "task",
				created_at: at,
			});
			createTurnInTx(tx, {
				turn_id: "turn",
				actor_id: "actor",
				conversation_id: "conversation",
				input_item_id: item.item_id,
				node_run_id: "node",
				execution_teammate_id: "teammate",
				created_at: at,
			});
		});
		startTurn(db, "turn", at);
		startModelCall(db, {
			model_call_id: "model",
			turn_id: "turn",
			provider_id: "fake",
			model_id: "fake",
			created_at: at,
		});
		completeModelCall(db, {
			model_call_id: "model",
			responses: [
				{
					item_id: "call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "model-tool",
						tool_id: "tool:shell.exec",
						arguments_json: { command: "echo hello" },
					},
				},
			],
			terminal_at: at,
		});
		startToolInvocation(db, {
			tool_invocation_id: "shell",
			tool_id: "tool:shell.exec",
			source: { model_call_id: "model", tool_call_item_id: "call" },
			created_at: at,
		});
		const data = asObject(
			asObject(
				read(db, "flow", { view: "events", flow_run_id: "flow" }).structured,
			).data,
		);
		expect(
			(data.items as JsonValue[]).some(
				(item) => asObject(item).operation_id === "model",
			),
		).toBe(true);
		expect(
			(data.items as JsonValue[]).some(
				(item) => asObject(item).operation_id === "shell",
			),
		).toBe(true);
		expect(
			(data.items as JsonValue[]).some(
				(item) => asObject(item).item_id === "call",
			),
		).toBe(true);
		expect(
			read(db, "query", {
				view: "tools",
				invocation_id: "shell",
				field: "command",
			}).structured,
		).toMatchObject({ data: { content: { value: "echo hello" } } });
		expect(() =>
			read(db, "query", {
				view: "tools",
				invocation_id: "shell",
				filter: { conversation_id: "foreign" },
				field: "input",
			}),
		).toThrow("requested filters");
		expect(() =>
			read(db, "query", {
				view: "operations",
				operation_id: "model",
				filter: { conversation_id: "foreign" },
			}),
		).toThrow("requested filters");
	});
	it("reads actual published JSON null and Input question under exact Flow ownership", async () => {
		const db = await openTempSessionDb("behavioral-input-output");
		const draft = createGraphFixtureBuilder()
			.start("s")
			.typeScriptNode("worker", { code: 'return "done"' })
			.outputNode("out")
			.inputNode("ask", { prompt: "Which value?" })
			.end("e")
			.edge("a", "s", "worker")
			.edge("b", "worker", "out")
			.edge("c", "out", "ask")
			.edge("d", "ask", "e")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "version",
			flowRunId: "flow",
			nodeRunId: "node",
			graphNodeId: "worker",
			draft,
			createdAt: at,
		});
		publishNodeResult(db, {
			node_result_id: "result-null",
			node_run_id: "node",
			value: { kind: "json", value: null },
			created_at: at,
		});
		for (const id of ["out", "ask"]) {
			createNodeRun(db, {
				node_run_id: id,
				flow_run_id: "flow",
				graph_node_id: id,
				status: "ready",
				created_at: at,
			});
			startNodeRun(db, id, at);
		}
		publishOutputNode(db, {
			output_node_run_id: "out",
			producer_node_run_id: "node",
			source_node_result_id: "result-null",
			created_at: at,
		});
		startInputRequest(db, {
			tool_invocation_id: "input-question",
			direct: { node_run_id: "ask", input: { prompt: "Which value?" } },
			created_at: at,
		});
		expect(
			read(db, "flow", {
				view: "outputs",
				flow_run_id: "flow",
				output_id: "out",
				field: "value",
			}).structured,
		).toMatchObject({ data: { items: [{ value: { value: null } }] } });
		expect(
			read(db, "flow", {
				view: "results",
				flow_run_id: "flow",
				result_id: "result-null",
				field: "value",
			}).structured,
		).toMatchObject({ data: { items: [{ value: { value: null } }] } });
		expect(
			read(db, "flow", {
				view: "inputs",
				flow_run_id: "flow",
				request_id: "input-question",
				field: "question",
			}).structured,
		).toMatchObject({
			data: { items: [{ content: { value: "Which value?" } }] },
		});
	});
});

describe("model-visible query schema", () => {
	it("keeps a filter open when one view fixes its choices and another accepts any string", () => {
		const schema = introspectionModelInputSchema("query", false);
		// conversations fixes lifecycle to open/closed; agents accepts any lifecycle string.
		expect(validateJsonSchemaLite({ view: "agents", filter: { lifecycle: "active" } }, schema)).toBeNull();
		expect(validateJsonSchemaLite({ view: "conversations", filter: { lifecycle: "open" } }, schema)).toBeNull();
		expect(() => normalizeIntrospectionRequest("query", { view: "conversations", filter: { lifecycle: "active" } })).toThrow(/lifecycle/);
	});
});

describe("direct tool evidence", () => {
	it("reads only an owned saved Artifact and preserves its JSON pointer values", async () => {
		const db = await fixture();
		startToolInvocation(db, {
			tool_invocation_id: "artifact-owner",
			tool_id: "tool:test.output",
			direct: { node_run_id: "node", input: {} },
			created_at: at,
		});
		publishArtifact(db, {
			artifact_id: "artifact_content_body",
			artifact_kind: "tool.output",
			mime: "application/json",
			bytes: new TextEncoder().encode(
				JSON.stringify({ large: "x".repeat(20000), final: false }),
			),
			created_at: at,
			links: [{ operation_id: "artifact-owner", role: "output", ordinal: 0 }],
		});
		completeToolInvocation(db, {
			tool_invocation_id: "artifact-owner",
			outcome: "success",
			result: {},
			terminal_at: at,
		});
		expect(
			read(db, "query", { view: "tools", invocation_id: "artifact-owner" })
				.structured,
		).toMatchObject({ data: { artifacts: ["artifact_content_body"] } });
		expect(
			read(db, "query", {
				view: "tools",
				invocation_id: "artifact-owner",
				field: "artifact",
				artifact_id: "artifact_content_body",
				read: { json_pointer: "/final" },
			}).structured,
		).toMatchObject({ data: { content: { value: false } } });
		expect(() =>
			read(db, "query", {
				view: "tools",
				invocation_id: "artifact-owner",
				field: "artifact",
				artifact_id: "artifact_foreign",
			}),
		).toThrow("owned");
	});
	it.each([
		{
			tool: "tool:file.read",
			field: "content",
			result: { preview: "complete saved file", truncated: false },
			value: "complete saved file",
		},
		{
			tool: "tool:search.glob",
			field: "matches",
			result: { returned_paths: ["src/a.ts"], truncated: false },
			value: ["src/a.ts"],
		},
		{
			tool: "tool:shell.exec",
			field: "stdout",
			result: { stdout_preview: "hello", stdout_truncated: false },
			value: "hello",
		},
		{ tool: "tool:shell.exec", field: "result", result: null, value: null },
	])(
		"reads $tool $field from its recorded direct result",
		async ({ tool, field, result, value }) => {
			const db = await fixture();
			startToolInvocation(db, {
				tool_invocation_id: "direct",
				tool_id: tool,
				direct: { node_run_id: "node", input: { command: "echo hello" } },
				created_at: at,
			});
			completeToolInvocation(db, {
				tool_invocation_id: "direct",
				outcome: "success",
				result: result as JsonValue,
				terminal_at: at,
			});
			expect(
				read(db, "query", { view: "tools", invocation_id: "direct", field })
					.structured,
			).toMatchObject({ data: { content: { available: true, value } } });
			expect(
				JSON.stringify(
					read(db, "query", { view: "tools", invocation_id: "direct" })
						.structured,
				),
			).not.toContain("complete saved file");
			expect(
				read(db, "query", { view: "operations", operation_id: "direct" })
					.structured,
			).toMatchObject({ data: { operation: { operation_id: "direct" } } });
		},
	);
});
