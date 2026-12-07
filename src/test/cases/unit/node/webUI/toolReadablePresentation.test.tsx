import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
	ConversationItemDTO,
	OperationDetailDTO,
	OperationDetailView,
} from "../../../../../server";
import {
	AgentPromptDetails,
	agentPromptFromInput,
	agentToolCompactPresentation,
} from "../../../../../webUI/operations/agentToolPresentation";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { ConversationItemBody } from "../../../../../webUI/conversations/conversationItemBody";
import { ConversationUnlinkedToolCall } from "../../../../../webUI/conversations/conversationToolRequest";
import { OperationDetailBody, InlineOperationDetails } from "../../../../../webUI/operations/operationDetailContent";
import { OperationPanel } from "../../../../../webUI/operations/pageOperation";
import { qk } from "../../../../../webUI/data/queryKeys";
import {
	readableInternalJsonText,
	readableToolText,
	readableToolValue,
} from "../../../../../webUI/components/readableToolValue";
import {
	operationSupportsDetailed,
	operationSupportsDropdown,
} from "../../../../../webUI/operations/toolDisplayPolicy";

const prompt = "Review the implementation and report missing cases.";

describe("Readable tool presentation", () => {
	it.each(["classic", "notebook"] as const)("keeps synthesized Agent view and real Agent prompt budget in %s", (theme) => {
		const actual = agentView();
		const synthetic: OperationDetailView = { kind: "tool", tool_id: "tool:agent.spawn", tool_invocation_id: "operation_agent", operation_status: "finished", input_value: { arguments_json: { prompt: "x".repeat(2001) } }, result_summary: "Hidden result envelope" };
		const long = { ...actual, prompt_preview: { text: "x".repeat(2001), truncated: false, omitted_chars: 0, max_chars: 16000 } };
		for (const view of [long, synthetic]) {
			const data = detail(view);
			const dropdown = renderToStaticMarkup(createElement(InlineOperationDetails, { data, theme }));
			const detailed = renderToStaticMarkup(createElement(OperationDetailBody, { data }));
			expect(operationSupportsDropdown(data.operation, view)).toBe(true);
			expect(operationSupportsDetailed(data.operation, view)).toBe(true);
			expect(dropdown).toContain("1 characters omitted");
			expect(dropdown).not.toContain("x".repeat(2001));
			expect(detailed).toContain("x".repeat(2001));
			expect(dropdown).not.toContain("Hidden result envelope");
			expect(detailed).not.toContain("Hidden result envelope");
		}
	});
	it("shows requested Update file replacements even when the old protocol preview is truncated", () => {
		const source: ConversationItemDTO = { ...agentItem(), tool: undefined,
			body: {kind: "json", preview: '{"tool_id":"tool:file.update","arguments_json":', truncated: true, omitted_chars: 40_000, max_chars: 16_384},
			tool_request: {tool_id: "tool:file.update", input: {path: "src/example.ts", replacements: [{old_text: "old value", new_text: "new value", replace_all: true}, {old_text: "remove me", new_text: ""}]}, omitted: false, omitted_chars: 0, omitted_records: 0}};
		const html = renderToStaticMarkup(createElement(ConversationUnlinkedToolCall, {item: source}));
		for (const text of ["Update file", "src/example.ts", "Requested replacement 1", "All occurrences", "old value", "new value", "remove me", "Requested replacement 2"]) expect(html).toContain(text);
		expect(html).not.toContain("Execution has not been recorded.");
		expect(html).not.toContain("Applied");
		expect(html).not.toContain("success");
		expect(html).not.toContain("Open details");
		expect(html).not.toContain("arguments_json");
		if (!source.tool_request) throw new Error("Missing request fixture");
		source.tool_request.omitted = true;
		source.tool_request.omitted_chars = 12;
		expect(renderToStaticMarkup(createElement(ConversationUnlinkedToolCall, {item: source}))).toContain("12 characters omitted");
	});
	it("renders Graph Create only as an exact operation Detail entry and its submitted JSON", () => {
		const input = {revision: {name: "Submitted revision", draft_graph: {nodes: [{kind: "AINode", config: {prompt: "Actual input"}}]}}};
		const view: OperationDetailView = {kind: "tool", tool_id: "tool:graph.create", tool_invocation_id: "operation_agent",
			operation_status: "finished", graph_create_input: input, input: {value_kind: "object", key_count: 1, keys: ["revision"], has_string_values: false, has_number_values: false, has_boolean_values: false, has_null_values: false, has_array_values: false, has_object_values: true},
			error: {message: "Exactly one EndNode is required."}};
		const data = detail(view);
		const source = agentItem();
		if (!source.tool) throw new Error("Missing test tool");
		source.tool.tool_id = "tool:graph.create";
		for (const operation of [undefined, data.operation]) {
			const html = renderToStaticMarkup(createElement(ConversationToolInvocationRow, {sessionId: "session_readable", sourceItem: source, operation, openTab: () => undefined}));
			expect(html).toContain(">Open detail</button>");
			expect(html).not.toContain("<details");
			expect(html).not.toContain("1 field");
			expect(html).not.toContain("aria-expanded");
		}
		const html = renderCached(data, createElement(OperationPanel, {sessionId: "session_readable", operationId: "operation_agent"}));
		expect(html).toContain("Graph JSON");
		// The submitted revision is a JSON tree: its root is open and nested branches mount on demand.
		expect(html).toContain('aria-label="Expand revision"');
		expect(html).toContain("Exactly one EndNode is required.");
		expect(html).not.toContain("1 field");
		expect(html).not.toContain("Technical metadata");
	});
	it("shows persisted MCP images with a collapsed tool and rejects another operation's image", () => {
		const toolId = "mcp:godot.godot_editor_read";
		const view: OperationDetailView = {kind: "tool", tool_id: toolId, tool_invocation_id: "operation_agent", operation_status: "finished",
			mcp: {server_id: "godot", tool_name: "godot_editor_read", images: [{artifact_id: "artifact_shot", content_url: "/sessions/session_readable/artifacts/artifact_shot/content", mime: "image/png", size_bytes: 120, width: 10, height: 10, content_ordinal: 0}]}};
		const data = detail(view);
		const source = agentItem();
		if (!source.tool) throw new Error("Missing test tool");
		source.tool.tool_id = toolId;
		const row = createElement(ConversationToolInvocationRow, {sessionId: "session_readable", sourceItem: source});
		const html = renderCached(data, row);
		expect(html).toContain('alt="godot_editor_read image 1"');
		expect(html).toContain('data-image-operation-id="operation_agent"');
		expect(html).not.toContain('aria-expanded="true"');
		for (const renderer of [InlineOperationDetails, OperationDetailBody]) {
			expect(renderToStaticMarkup(createElement(renderer, {data}))).toContain('alt="godot_editor_read image 1"');
		}
		expect(renderToStaticMarkup(createElement(InlineOperationDetails, {data, suppressImagePreview: true}))).not.toContain("<img");
		const wrong = {...data, operation: {...data.operation, operation_id: "another_operation"}};
		expect(renderCached(wrong, row)).not.toContain("<img");
		expect(renderCached(detail({...view, mcp: {...view.mcp, images: []}}), row)).not.toContain("<img");
	});
	it("reads the actual prompt from either supported argument envelope without exposing policy", () => {
		const input = { prompt, requested_ability_policy: { id: "hidden-policy" } };
		for (const value of [
			input,
			{ arguments_json: input },
			{ arguments_json: JSON.stringify(input) },
		]) {
			const selected = agentPromptFromInput(value);
			expect(selected?.text).toBe(prompt);
			const html = renderToStaticMarkup(
				createElement(AgentPromptDetails, { prompt: selected }),
			);
			expect(html).toContain(prompt);
			expect(html).not.toContain("hidden-policy");
		}
		expect(
			agentPromptFromInput({ arguments_json: '{"prompt":"cut off' }),
		).toBeUndefined();
		expect(
			agentPromptFromInput({
				result_summary: "This is a result, not a prompt.",
			}),
		).toBeUndefined();
	});

	it("shows the persisted Agent task, child status and known duration from the exact detail", () => {
		const data = detail(agentView());
		const html = renderCached(
			data,
			createElement(ConversationToolInvocationRow, {
				sessionId: "session_readable",
				sourceItem: agentItem(),
				openTab: () => undefined,
			}),
		);
		expect(html).toContain(prompt);
		expect(html).toContain('class="tool-kind">Agent');
		expect(html).toContain("completed");
		expect(html).toContain("3m 44s");
		expect(html).not.toContain("Tool invocation");
		expect(html).not.toContain("tool:agent.spawn");
		expect(html).not.toContain("hidden-policy");
		expect(html).not.toContain("actor-child-private");
	});

	it("keeps Captain delegation as a non-expandable status row without nested conversation controls", () => {
		const data = detail(agentView());
		const html = renderCached(data, createElement(ConversationToolInvocationRow, {
			sessionId: "session_readable", sourceItem: agentItem(), summaryOnly: true,
			openTab: () => undefined,
		}));
		expect(html).toContain("completed");
		expect(html).toContain("3m 44s");
		for (const absent of ["Expand Agent", "aria-expanded", "Open full prompt", "View delegated conversation", "Delegated conversation", "agent-task-prompt"])
			expect(html).not.toContain(absent);
	});

	it("does not borrow another invocation's detail or invent elapsed time", () => {
		const source = agentItem();
		if (!source.tool) throw new Error("Missing fixture tool");
		source.tool.operation_ref = {
			kind: "operation",
			session_id: "session_other",
			operation_id: "operation_agent",
		};
		const html = renderCached(
			detail(agentView()),
			createElement(ConversationToolInvocationRow, {
				sessionId: "session_readable",
				sourceItem: source,
			}),
		);
		expect(html).toContain("Fallback actual task");
		expect(html).not.toContain(prompt);
		expect(html).not.toContain("3m 44s");
		const summary = agentToolCompactPresentation({ status: "running" });
		expect(summary.duration).toBe("");
		expect(summary.status).toBe("running");
	});

	it("limits Agent expansion and its direct Detailed page to the task prompt", () => {
		const data = detail(agentView());
		for (const html of [
			renderToStaticMarkup(createElement(InlineOperationDetails, { data })),
			renderCached(
				data,
				createElement(OperationPanel, {
					sessionId: data.session_id,
					operationId: data.operation.operation_id,
				}),
			),
		]) {
			expect(html).toContain(prompt);
			for (const forbidden of [
				"hidden-policy",
				"actor-child-private",
				"Technical metadata",
				"Open child conversation",
				"raw-result-summary",
				"requested_ability_policy",
			])
				expect(html).not.toContain(forbidden);
		}
	});

	it("offers full Agent prompt reading only when the actual prompt exceeds the shared budget", () => {
		const short = agentView();
		expect(operationSupportsDetailed(detail(short).operation, short)).toBe(
			false,
		);
		const long = {
			...short,
			prompt_preview: {
				text: "x".repeat(2_001),
				truncated: false,
				omitted_chars: 0,
				max_chars: 16_000,
			},
		};
		expect(operationSupportsDetailed(detail(long).operation, long)).toBe(true);
		const inline = renderToStaticMarkup(
			createElement(InlineOperationDetails, { data: detail(long) }),
		);
		expect(inline).toContain("1 characters omitted");
		expect(inline).not.toContain("x".repeat(2_001));
		const detailed = renderToStaticMarkup(
			createElement(OperationDetailBody, { data: detail(long) }),
		);
		expect(detailed).toContain("x".repeat(2_001));
		const missing = { ...short, prompt_preview: undefined };
		expect(operationSupportsDropdown(detail(missing).operation, missing)).toBe(
			false,
		);
		expect(operationSupportsDetailed(detail(missing).operation, missing)).toBe(
			false,
		);
	});

	it.each(["mcp:local.inspect", "tool:graph.list", "tool:unknown"])(
		"renders %s result records and internal argument envelopes as readable fields",
		(toolId) => {
			const view: OperationDetailView = {
				kind: "tool",
				tool_id: toolId,
				tool_invocation_id: "operation_agent",
				operation_status: "finished",
				input_value: { arguments_json: '{"query":"release","limit":2}' },
				structured_value: {
					graph_summaries: [{ name: "Build", revision: 2 }],
					result: { ready: true },
				},
				detail_value: [{ diagnostic_code: "check-passed" }],
			};
			for (const renderer of [
				InlineOperationDetails,
				OperationDetailBody,
			]) {
				const html = renderToStaticMarkup(
					createElement(renderer, { data: detail(view) }),
				);
				expect(html).toContain("release");
				expect(html).not.toContain("{&quot;query&quot;");
				expect(html).not.toContain("{&quot;name&quot;");
				// graph.list keeps its readable Graph list; other tools show the structured result as a JSON tree.
				if (renderer === OperationDetailBody)
					expect(html).toContain(toolId === "tool:graph.list" ? "Build" : 'aria-label="Expand graph_summaries"');
			}
		},
	);

	it.each(["ui_text", "result_summary"] as const)(
		"offers Detailed for converted %s results omitted by the shared line budget",
		(field) => {
			const view: OperationDetailView = {
				kind: "tool",
				tool_id: "tool:unknown",
				tool_invocation_id: "operation_agent",
				operation_status: "finished",
				[field]: JSON.stringify(
					Array.from({ length: 20 }, (_, index) => index + 1),
				),
			};
			const data = detail(view);
			const inline = renderToStaticMarkup(
				createElement(InlineOperationDetails, { data }),
			);
			expect(inline).toContain("12. 12");
			expect(inline).not.toContain("13. 13");
			expect(inline).toContain("8 lines omitted");
			expect(operationSupportsDetailed(data.operation, view)).toBe(true);
			const detailed = renderToStaticMarkup(
				createElement(OperationDetailBody, { data }),
			);
			expect(detailed).toContain("20. 20");
		},
	);

	it("does not budget an unused secondary summary as though the Dropdown displayed it", () => {
		const view: OperationDetailView = {
			kind: "tool",
			tool_id: "tool:unknown",
			tool_invocation_id: "operation_agent",
			operation_status: "finished",
			ui_text: "Check complete.",
			result_summary: "x".repeat(2_001),
		};
		const data = detail(view);
		const inline = renderToStaticMarkup(
			createElement(InlineOperationDetails, { data }),
		);
		expect(inline).toContain("Check complete.");
		expect(inline).not.toContain("dropdown-omission-note");
		expect(operationSupportsDetailed(data.operation, view)).toBe(false);
	});

	it("retains known nested JSON prefixes and complete escapes without inventing a cut numeric value", () => {
		const text = readableToolText(
			'[{"label":"one"},{"detail":"line\\nreadable\\u12',
			"json",
		);
		expect(text).toContain("1. label: one");
		expect(text).toContain("2. detail: line\nreadable");
		expect(text).not.toContain("u12");
		expect(text).not.toContain('{"');
		const incompleteNumber = readableToolText(
			'{"known":true,"count":123',
			"json",
		);
		expect(incompleteNumber).toContain("known: true");
		expect(incompleteNumber).not.toContain("count:");
		expect(readableToolText('{"known":true', "json")).toContain("known: true");
	});

	it("formats nested scalar records while preserving real JSON file contents", () => {
		const file = '{"message":"User code stays intact","enabled":true}';
		expect(
			readableToolValue({ file_contents: file, checks: [{ pass: true }] }),
		).toBe(`file contents: ${file}\nchecks: 1. pass: true`);
		const view: OperationDetailView = {
			kind: "file_read",
			tool_id: "tool:file.read",
			tool_invocation_id: "operation_agent",
			operation_status: "finished",
			preview: file,
		};
		const html = renderToStaticMarkup(
			createElement(OperationDetailBody, { data: detail(view) }),
		);
		expect(html).toContain(
			"{&quot;message&quot;:&quot;User code stays intact&quot;,&quot;enabled&quot;:true}",
		);
	});

	it("formats encoded internal result text while preserving ordinary tool prose", () => {
		expect(readableToolText('{"ok":true,"count":3}')).toBe(
			"ok: true\ncount: 3",
		);
		expect(readableToolText("Completed the check.")).toBe(
			"Completed the check.",
		);
		for (const text of [
			"[Report](https://example.com)",
			"[1] explanation",
			"{placeholder} is required",
		]) {
			expect(readableToolText(text)).toBe(text);
		}
		const view: OperationDetailView = {
			kind: "tool",
			tool_id: "tool:unknown",
			tool_invocation_id: "operation_agent",
			operation_status: "finished",
			ui_text: '{"ready":true}',
		};
		for (const renderer of [InlineOperationDetails, OperationDetailBody]) {
			const html = renderToStaticMarkup(
				createElement(renderer, { data: detail(view) }),
			);
			expect(html).toContain("ready: true");
			expect(html).not.toContain("{&quot;ready&quot;");
		}
	});

	it("retains useful complete fields from truncated internal JSON without dumping the envelope", () => {
		const text = readableInternalJsonText(
			'{"name":"Build","status":"running","nodes":[',
		);
		expect(text).toContain("name: Build");
		expect(text).toContain("status: running");
		expect(text).toContain("outside this preview");
		expect(text).not.toContain('{"');
		expect(() =>
			readableInternalJsonText('{"name":"\\q","state":"running",'),
		).not.toThrow();
	});
});

function agentView(): Extract<OperationDetailView, { kind: "agent" }> {
	return {
		kind: "agent",
		tool_id: "tool:agent.spawn",
		tool_invocation_id: "operation_agent",
		operation_status: "finished",
		outcome: "success",
		has_prompt: true,
		prompt_preview: {
			text: prompt,
			truncated: false,
			omitted_chars: 0,
			max_chars: 16_000,
		},
		spawn_state: "created",
		child_actor_id: "actor-child-private",
		child_turn_status: "completed",
		child_started_at: "2026-09-12T00:00:00.000Z",
		child_terminal_at: "2026-09-12T00:03:43.685Z",
		result_summary: "raw-result-summary",
		requested_ability_policy: {
			json_kind: "object",
			key_count: 1,
			keys: ["hidden-policy"],
			has_nested_values: true,
			has_string_values: false,
			has_number_values: false,
			has_boolean_values: false,
		},
	};
}

function detail(view: OperationDetailView): OperationDetailDTO {
	return {
		status: "ok",
		session_id: "session_readable",
		view_boundary: { kind: "current_latest" },
		detail_kind: view.kind,
		view,
		title: "Agent task",
		summary: "Delegated",
		evidence_refs: [],
		content_refs: [],
		related_refs: [
			{
				kind: "actor",
				session_id: "session_readable",
				actor_id: "actor-child-private",
			},
		],
		actions: [],
		operation: {
			view_boundary: { kind: "current_latest" },
			operation_id: "operation_agent",
			operation_kind: "tool",
			tool_id: "tool_id" in view ? view.tool_id : undefined,
			operation_status: "finished",
			outcome: "success",
			title: "Agent task",
			summary: "Delegated",
			target_ref: {
				kind: "operation",
				session_id: "session_readable",
				operation_id: "operation_agent",
			},
			provenance_refs: [],
			created_at: "2026-09-12T00:00:00.000Z",
			started_at: "2026-09-12T00:00:00.000Z",
			updated_at: "2026-09-12T00:03:44.000Z",
			terminal_at: "2026-09-12T00:03:44.000Z",
		},
	};
}

function agentItem(): ConversationItemDTO {
	return {
		item_id: "item_agent",
		conversation_id: "conversation_captain",
		item_ordinal: 1,
		item_kind: "tool_call",
		body: { kind: "none" },
		artifact_refs: [],
		created_at: "2026-09-12T00:00:00.000Z",
		tool: {
			tool_invocation_id: "operation_agent",
			tool_id: "tool:agent.spawn",
			operation_status: "finished",
			outcome: "success",
			operation_ref: {
				kind: "operation",
				session_id: "session_readable",
				operation_id: "operation_agent",
			},
			detail: {
				kind: "json",
				value: {
					arguments_json: {
						prompt: "Fallback actual task",
						requested_ability_policy: { id: "hidden-policy" },
					},
				},
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			},
		},
	};
}

function renderCached(data: OperationDetailDTO, element: ReactNode): string {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(
		qk.operation(data.session_id, data.operation.operation_id),
		data,
	);
	try {
		return renderToStaticMarkup(
			createElement(QueryClientProvider, { client }, element),
		);
	} finally {
		client.clear();
	}
}


describe("system correction notice presentation", () => {
	it.each([false, true])("keeps the command and confirmation readable without internal IDs (parts=%s)", parts => {
		const text = "[Runtime notice correction, not a user message]\nCorrection to the earlier runtime notice about your background command process_tool_invocation_opaque (your tool call call_opaque).\nCommand: sh scripts/wordcount.sh\nIts end after the stop was confirmed.\nThis updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result.";
		const item: ConversationItemDTO = { ...agentItem(), item_kind: "system", tool: undefined,
			body: { kind: "text", text, ...(parts ? { parts: [{ type: "text", text }] } : {}), truncated: false, omitted_chars: 0, max_chars: 8000 } };
		const html = renderToStaticMarkup(createElement(ConversationItemBody, { item }));
		expect(html).toContain("sh scripts/wordcount.sh");
		expect(html).toContain("The command has ended.");
		expect(html).not.toContain("process_tool_invocation_opaque");
		expect(html).not.toContain("call_opaque");
		expect(html).not.toContain("wordcount.sh Its");
		// Identical authored text is not a system notice and must stay untouched.
		const authored = renderToStaticMarkup(createElement(ConversationItemBody, { item: { ...item, item_kind: "assistant_output" } }));
		expect(authored).toContain("process_tool_invocation_opaque");
	});
});
