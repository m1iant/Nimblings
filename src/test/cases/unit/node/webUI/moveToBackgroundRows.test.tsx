import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ConversationItemDTO, ConversationItemToolDTO, OperationDTO } from "../../../../../server";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";

// The button sits on the tool call row itself, only where the call carries `background.can_move`.

type Background = ConversationItemToolDTO["background"];

function row(toolId: "tool:shell.exec" | "tool:graph.run" | "tool:file.read", background: Background, backgroundProcess?: {process_ref:string;operation_id:string}) {
	const operation = toolId === "tool:graph.run"
		? { operation_id: "tool", operation_kind: "tool", tool_id: toolId, operation_status: "running", title: "FlowRun", graph_run: { graph_id: "graph", flow_run_id: "flow", status: "running", execution_phase: "execution" } } as OperationDTO
		: { operation_id: "tool", operation_kind: "tool", tool_id: toolId, operation_status: "running", title: toolId === "tool:shell.exec" ? "Shell" : "Read file", compact_target: "sleep 100", summary: "Running" } as OperationDTO;
	const source = { item_id: "source", item_ordinal: 1, conversation_id: "conversation_captain", created_at: "2030-01-01T00:00:00.000Z", item_kind: "tool_call",
		body: { kind: "none" }, artifact_refs: [],
		tool: { tool_invocation_id: "tool", tool_id: toolId, operation_status: "running", ...(background ? { background } : {}),
			operation_ref: { kind: "operation", session_id: "session", operation_id: "tool" } } } as ConversationItemDTO;
	if (backgroundProcess) {
		Object.assign(source.tool!, {background_process:backgroundProcess,operation_status:"finished",outcome:"success"});
		Object.assign(operation, {operation_status:"finished",outcome:"success"});
	}
	const client = new QueryClient();
	try {
		return renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} operation={operation} openTab={() => {}} /></QueryClientProvider>);
	} finally { client.clear(); }
}

describe("Move to background on tool call rows", () => {
	it.each(["tool:shell.exec", "tool:graph.run"] as const)("%s: one button on a row that can be moved, inside the row", (toolId) => {
		const html = row(toolId, { can_move: true });
		expect(html.match(/data-testid="move-to-background"/g)).toHaveLength(1);
		expect(html).toMatch(/<article[^>]*data-tool-invocation-id="tool"[\s\S]*data-testid="move-to-background"[\s\S]*<\/article>/);
		expect(html).not.toMatch(/>Stop</);
	});

	it.each(["tool:shell.exec", "tool:graph.run"] as const)("%s: no button without background facts or when it cannot be moved", (toolId) => {
		expect(row(toolId, undefined)).not.toContain("move-to-background");
		expect(row(toolId, { can_move: false })).not.toContain("move-to-background");
	});

	it.each(["tool:shell.exec", "tool:graph.run"] as const)("%s: a moved call shows the marker, not the button", (toolId) => {
		const html = row(toolId, { can_move: false, moved_at: "2030-01-01T00:00:01.000Z" });
		expect(html).toContain('data-moved-to-background="true"');
		expect(html).not.toContain('data-testid="move-to-background"');
	});

	it("another tool's row never shows it", () => {
		expect(row("tool:file.read", { can_move: true })).not.toContain("move-to-background");
	});
});


describe("initial background Shell", () => {
 it("links background work from a successful starting call and never calls it Moved", () => {
  const html = row("tool:shell.exec",undefined,{process_ref:"process_exact",operation_id:"tool_exact"});
  expect(html).toMatch(/<button[^>]*class="text-button tool-background-process"[^>]*>Background<\/button>/);
  expect(html).toContain('title="Call succeeded; Background opens task details"');
  expect(html).not.toContain("Moved to background");
  expect(html).not.toContain("move-to-background");
 });
 it("does not label an ordinary foreground call Background", () => {
  expect(row("tool:shell.exec",undefined)).not.toContain('tool-background-process');
 });
});
