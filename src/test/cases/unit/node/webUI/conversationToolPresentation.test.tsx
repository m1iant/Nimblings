import {
	Children,
	createElement,
	isValidElement,
	type ReactElement,
	type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationItemDTO } from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { ConversationPersistedToolInvocationView } from "../../../../../webUI/conversations/conversationFallbackToolRow";
import type { WebTab } from "../../../../../webUI/navigation/tab";

describe("Conversation Tool compact/Detailed accounting", () => {
	it("renders Graph Inspect as one named row without a dropdown or result payload", () => {
		const source = toolItem({ invocationId: "inspect_graph", itemKind: "tool_call", toolId: "tool:graph.inspect", value: { graph_id: "graph_one" } });
		const result = toolItem({ invocationId: "inspect_graph", itemKind: "tool_result", toolId: "tool:graph.inspect", value: { selected_preview: { name: "My Graph", graph: { nodes: ["hidden_detail"] } } }, outcome: "success" });
		const html = renderToStaticMarkup(createElement(ConversationToolInvocationRow, { sessionId: "session_tool_budget", sourceItem: source, resultItem: result }));
		expect(html).toContain("My Graph");
		expect(html).toContain("success");
		expect(html).not.toContain("<details");
		expect(html).not.toContain("hidden_detail");
		const enveloped = toolItem({ invocationId: "inspect_graph", itemKind: "tool_result", toolId: "tool:graph.inspect", value: { payload: { structured: { selected_version: { name: "Versioned Graph" } } } }, outcome: "success" });
		const envelopedHtml = renderToStaticMarkup(createElement(ConversationToolInvocationRow, { sessionId: "session_tool_budget", sourceItem: source, resultItem: enveloped }));
		expect(envelopedHtml).toContain("Versioned Graph");
		expect(envelopedHtml).not.toContain("<details");
		const behavioral = toolItem({ invocationId: "inspect_graph", itemKind: "tool_result", toolId: "tool:graph.inspect", value: { name: "Behavioral Graph", view: "structure", nodes: [{ name: "hidden_detail" }] }, outcome: "success" });
		const contentHtml = renderToStaticMarkup(createElement(ConversationToolInvocationRow, { sessionId: "session_tool_budget", sourceItem: source, resultItem: behavioral }));
		expect(contentHtml).toContain("Behavioral Graph");
		expect(contentHtml).not.toContain("hidden_detail");
		expect(contentHtml).not.toContain("<details");
		const failure = toolItem({ invocationId: "inspect_graph", itemKind: "tool_result", toolId: "tool:graph.inspect", value: { error: { message: "Graph revision is missing" } }, outcome: "failure" });
		const failedHtml = renderToStaticMarkup(createElement(ConversationToolInvocationRow, { sessionId: "session_tool_budget", sourceItem: source, resultItem: failure }));
		expect(failedHtml).toContain("Graph revision is missing");
		expect(failedHtml).not.toContain("<details");
	});
	it("mounts no persisted detail body while collapsed", () => {
 const source = toolItem({ invocationId: "collapsed", itemKind: "tool_call", value: { text: "detail body only" } });
 const html = renderToStaticMarkup(createElement(ConversationToolInvocationRow, { sessionId: "session_tool_budget", sourceItem: source }));
 expect(html).toContain("<details");
 expect(html).not.toContain("conversation-tool-detail");
 expect(html).not.toContain("detail body only");
 });

	it("uses exact 5/6 top-level records across input and result", () => {
		const exact = renderTool({
			input: { one: 1, two: 2, three: 3 },
			result: [4, 5],
		});
		expect(exact).not.toContain("conversation-tool-omission");
		expect(exact).not.toContain("Open details");

		const over = renderTool({
			input: { one: 1, two: 2, three: 3 },
			result: [4, 5, 6],
		});
		expect(over).toContain("Additional tool detail omitted (1 record)");
		expect(over).toContain("Open details");
	});

	it("uses exact 12/13-line and 2,000/2,001-character boundaries", () => {
		const twelveLines = renderTool({
			input: lines("i", 6),
			result: lines("r", 6),
		});
		expect(twelveLines).not.toContain("conversation-tool-omission");
		expect(twelveLines).not.toContain("Open details");

		const thirteenLines = renderTool({
			input: lines("i", 6),
			result: lines("r", 7),
		});
		expect(thirteenLines).toContain("conversation-tool-omission");
		expect(thirteenLines).toContain("Open details");

		const twoThousand = renderTool({
			input: "i".repeat(1_000),
			result: "r".repeat(1_000),
		});
		expect(twoThousand).not.toContain("conversation-tool-omission");
		expect(twoThousand).not.toContain("Open details");

		const twoThousandOne = renderTool({
			input: "i".repeat(1_000),
			result: "r".repeat(1_001),
		});
		expect(twoThousandOne).toContain("1 characters omitted");
		expect(twoThousandOne).toContain("Open details");
	});

	it.each([
		["success", "finished", "success"],
		["failure", "finished", "failure"],
		["partial", "running", undefined],
	] as const)(
		"offers Detailed for an eligible omitted %s invocation",
		(ignoredCaseName, operationStatus, outcome) => {
			const html = renderTool({
				input: nestedRecords(6),
				...(operationStatus === "finished" ? { result: { done: true } } : {}),
				operationStatus,
				outcome,
			});
			expect(html).toContain("conversation-tool-omission");
			expect(html).toContain("Open details");
		},
	);

	it("keeps sanitized redaction explicit without inventing budget omission", () => {
		const html = renderTool({
			input: { authorization: "[redacted]", api_key: "[redacted]" },
			result: { ok: true },
		});
		expect(html).toContain("[redacted]");
		expect(html).not.toContain("original-secret");
		expect(html).not.toContain("conversation-tool-omission");
		expect(html).not.toContain("Open details");
	});

	it("requires the exact Operation ref and opens that invocation only", () => {
		const tabs: WebTab[] = [];
		const source = toolItem({
			invocationId: "tool_invocation_exact",
			itemKind: "tool_call",
			value: nestedRecords(6),
		});
		const element = ConversationPersistedToolInvocationView({
			expanded: true,
			sessionId: "session_tool_budget",
			sourceItem: source,
			openTab: (tab) => tabs.push(tab),
		});
		const button = findButton(element);
		expect(button).toBeDefined();
		button?.props.onClick();
		expect(tabs).toEqual([
			{
				id: "operation:tool_invocation_exact",
				kind: "operation",
				title: "tool:file.read",
				operationId: "tool_invocation_exact",
			},
		]);

		const withoutRef = {
			...source,
			tool: { ...source.tool, operation_ref: undefined },
		} as unknown as ConversationItemDTO;
		const missingRefHtml = renderToStaticMarkup(
			createElement(ConversationPersistedToolInvocationView, {
			expanded: true,
				sessionId: "session_tool_budget",
				sourceItem: withoutRef,
				openTab: (tab) => tabs.push(tab),
			}),
		);
		expect(missingRefHtml).not.toContain("Open details");

		for (const operationRef of [
			{
				kind: "operation",
				session_id: "session_tool_budget",
				operation_id: "tool_invocation_other",
			},
			{
				kind: "operation",
				session_id: "session_foreign",
				operation_id: "tool_invocation_exact",
			},
			{
				kind: "conversation",
				session_id: "session_tool_budget",
				conversation_id: "conversation_tool_budget",
			},
		]) {
			const malformed = {
				...source,
				tool: { ...source.tool, operation_ref: operationRef },
			} as unknown as ConversationItemDTO;
			expect(
				renderToStaticMarkup(
					createElement(ConversationPersistedToolInvocationView, {
			expanded: true,
						sessionId: "session_tool_budget",
						sourceItem: malformed,
						openTab: (tab) => tabs.push(tab),
					}),
				),
			).not.toContain("Open details");
		}
	});

	it("keeps active ordinary tools compact only when they have no detail facts", () => {
		const meaningful = renderTool({
			input: { path: "README.md" },
			operationStatus: "running",
		});
		expect(meaningful).toContain("<details");

		const source = toolItem({
			invocationId: "tool_invocation_fact_empty",
			itemKind: "tool_call",
			value: { ignored: true },
			operationStatus: "running",
		});
		if (!source.tool) throw new Error("Expected Tool presentation fixture.");
		const factEmpty = {
			...source,
			tool: {
				...source.tool,
				detail: {
					kind: "none",
					omitted: false,
					omitted_chars: 0,
					omitted_records: 0,
				},
			},
		} satisfies ConversationItemDTO;
		const compact = renderToStaticMarkup(
			createElement(ConversationPersistedToolInvocationView, {
			expanded: true,
				sessionId: "session_tool_budget",
				sourceItem: factEmpty,
			}),
		);
		expect(compact).toContain("<article");
		expect(compact).not.toContain("<details");
	});

	it("keeps similar invocations distinct and internal/Graph/Teammate policy closed", () => {
		const first = renderTool({
			invocationId: "tool_invocation_first",
			input: nestedRecords(6),
		});
		const second = renderTool({
			invocationId: "tool_invocation_second",
			input: nestedRecords(6),
		});
		expect(first).toContain('data-tool-invocation-id="tool_invocation_first"');
		expect(first).not.toContain("tool_invocation_second");
		expect(second).toContain(
			'data-tool-invocation-id="tool_invocation_second"',
		);

		for (const toolId of [
			"tool:user.input_request",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
		]) {
			expect(renderTool({ toolId, input: nestedRecords(6) })).toBe("");
		}
		for (const [toolId, label] of [["tool:graph.update", "Graph Update"], ["tool:teammate.update", "Teammate Update"]] as const) {
			const html = renderTool({ toolId, input: nestedRecords(6) });
			expect(html).toContain(`<span class="state-chip tool-kind">${label}</span>`);
			expect(html).not.toContain("Open details");
		}
	});
});

function renderTool(input: {
	invocationId?: string;
	toolId?: string;
	input: JsonValue;
	result?: JsonValue;
	operationStatus?: NonNullable<
		ConversationItemDTO["tool"]
	>["operation_status"];
	outcome?: string;
}): string {
	const invocationId = input.invocationId ?? "tool_invocation_budget";
	return renderToStaticMarkup(
		createElement(ConversationPersistedToolInvocationView, {
			expanded: true,
			sessionId: "session_tool_budget",
			sourceItem: toolItem({
				invocationId,
				itemKind: "tool_call",
				toolId: input.toolId,
				value: input.input,
				operationStatus: input.operationStatus,
				outcome: input.outcome,
			}),
			...(input.result !== undefined
				? {
						resultItem: toolItem({
							invocationId,
							itemKind: "tool_result",
							toolId: input.toolId,
							value: input.result,
							operationStatus: input.operationStatus,
							outcome: input.outcome,
						}),
					}
				: {}),
			openTab: () => undefined,
		}),
	);
}

function toolItem(input: {
	invocationId: string;
	itemKind: "tool_call" | "tool_result";
	toolId?: string;
	value: JsonValue;
	operationStatus?: NonNullable<
		ConversationItemDTO["tool"]
	>["operation_status"];
	outcome?: string;
}): ConversationItemDTO {
	const preview = JSON.stringify(input.value);
	return {
		item_id: `${input.itemKind}_${input.invocationId}`,
		conversation_id: "conversation_tool_budget",
		item_ordinal: input.itemKind === "tool_call" ? 1 : 2,
		item_kind: input.itemKind,
		producer_turn_id: "turn_tool_budget",
		body: {
			kind: "json",
			preview,
			truncated: false,
			omitted_chars: 0,
			max_chars: preview.length,
		},
		artifact_refs: [],
		tool: {
			tool_invocation_id: input.invocationId,
			tool_id: input.toolId ?? "tool:file.read",
			operation_status: input.operationStatus ?? "finished",
			...(input.outcome ? { outcome: input.outcome } : {}),
			detail: {
				kind: "json",
				value: input.value,
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			},
			operation_ref: {
				kind: "operation",
				session_id: "session_tool_budget",
				operation_id: input.invocationId,
			},
		},
		created_at: "2026-09-02T12:00:00.000Z",
	};
}

function nestedRecords(count: number): JsonValue {
	return Object.fromEntries(
		Array.from({ length: count }, (_, index) => [
			`record_${index + 1}`,
			{ nested: [{ value: index + 1 }] },
		]),
	);
}

function lines(prefix: string, count: number): string {
	return Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(
		"\n",
	);
}

function findButton(
	node: ReactNode,
): ReactElement<{ onClick: () => void }> | undefined {
	if (!isValidElement(node)) return undefined;
	if (node.type === "button")
		return node as ReactElement<{ onClick: () => void }>;
	for (const child of Children.toArray(
		(node.props as { children?: ReactNode }).children,
	)) {
		const found = findButton(child);
		if (found) return found;
	}
	return undefined;
}
