import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationPageDTO, ElementTreeNodeDTO, FlowRunPageDTO, NodeRunSummaryDTO } from "../../../../../server";
import { ShellOutputBuffer } from "../../../../../tools/shell/outputBuffer";
import { conversationVisitFacts } from "../../../../../webUI/conversations/conversationVisitFacts";
import { shellOutputStreams, splitFlowRunOutput } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { FlowRunOutputBody, flowRunOutputBodyPlan } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { StatusMarker } from "../../../../../webUI/components/statusMarker";
import { nextTabAttention } from "../../../../../webUI/navigation/tabAttention";
import { parseJsonWithBareRedactions } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { aiNodeTabFact, tabTreeWorkKey } from "../../../../../webUI/navigation/tabRuntimeFacts";
import type { WebTab } from "../../../../../webUI/navigation/tab";

const execution = { command_display: "python queue.py", cwd: ".", duration_ms: 134, exit_code: 0,
	stdout_preview: '{"pending":0}', stderr_preview: "", stdout_truncated: false, timed_out: false };
const content = (text: string, data: unknown) => `${text}\n\n\`\`\`json\n${JSON.stringify(data)}\n\`\`\``;

describe("Output meaning", () => {
	it("keeps business JSON primary and renders execution fields once behind closed details", () => {
		const text = content(execution.stdout_preview, execution);
		expect(splitFlowRunOutput(text, "ShellNode")).toEqual({ text: execution.stdout_preview, execution });
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, { text, isJson: true, nodeKind: "ShellNode" }));
		expect(html).toContain('class="flow-execution-details"><summary>Execution details</summary>');
		expect(html).not.toContain("stdout_preview");
		expect(html).toContain("pending");
		expect(html).toContain("Working directory");
		expect(html).toContain("134 ms");
		expect(html.indexOf("pending")).toBeLessThan(html.indexOf("Execution details"));
	});
	it("retains real AINode business data even if its shape resembles execution metadata", () => {
		expect(splitFlowRunOutput(content("Explanation", execution), "AINode")).toEqual({ text: "Explanation", data: execution });
		expect(splitFlowRunOutput(content("Explanation", { answer: 42 }), "ToolNode")).toEqual({ text: "Explanation", data: { answer: 42 } });
	});
	it("extracts only the final metadata fence, including nullable cwd", () => {
		const text = 'Example\n\n```json\n{"sample":1}\n```\nMore output';
		expect(splitFlowRunOutput(content(text, { ...execution, cwd: null }), "ShellNode")).toEqual({ text, execution: { ...execution, cwd: null } });
	});
	it("retains the complete 50KiB stream when the combined model buffer omits its middle", () => {
		const stdout = JSON.stringify({ first: "x".repeat(25000), middle: "RETAINED_MIDDLE_SENTINEL", last: "y".repeat(25000) });
		const combined = new ShellOutputBuffer(40 * 1024); combined.push(stdout);
		const saved = { ...execution, stdout_preview: stdout, stdout_bytes: Buffer.byteLength(stdout) };
		expect(combined.snapshot().text).not.toContain("RETAINED_MIDDLE_SENTINEL");
		const plan = shellOutputStreams(combined.snapshot().text, saved);
		expect(plan).toEqual({ stdout, stderr: "", additional: undefined });
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, { text: content(combined.snapshot().text, saved), nodeKind: "ShellNode" }));
		expect(html).toContain("RETAINED_MIDDLE_SENTINEL");
		expect(html).not.toContain("truncated by the command capture");
	});
	it("shows stderr once and keeps unique combined text when capture limits differ", () => {
		const saved = { ...execution, stdout_preview: "out", stderr_preview: "WARNING_SENTINEL" };
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, { text: content("out\nWARNING_SENTINEL", saved), nodeKind: "ShellNode" }));
		expect(html.match(/WARNING_SENTINEL/g)).toHaveLength(1);
		expect(shellOutputStreams("out\nEXTRA_RETAINED\nWARNING_SENTINEL", { ...saved, stdout_truncated: true }).additional).toContain("EXTRA_RETAINED");
	});
	it("does not mistake repeated lines or changed stream order for complete coverage", () => {
		const full = "again\n".repeat(100);
		const capture = new ShellOutputBuffer(24); capture.push(full);
		const saved = { ...execution, stdout_preview: capture.snapshot().text, stdout_truncated: true };
		expect(shellOutputStreams(full, saved).additional).toBe(full);
		const ordered = { ...execution, stdout_preview: "out1\nout2\n", stderr_preview: "err1\nerr2\n" };
		for (const text of ["out1\nerr1\nout2\nerr2", "err1\nerr2\nout1\nout2"])
			expect(shellOutputStreams(text, ordered).additional).toBe(text);
	});
	it("preserves malformed fences and plain text, and announces command capture truncation", () => {
		expect(splitFlowRunOutput("log\n\n```json\n{bad\n```", "ShellNode")).toEqual({ text: "log\n\n```json\n{bad\n```" });
		const html = renderToStaticMarkup(createElement(FlowRunOutputBody, { text: content("preview", { ...execution, stdout_truncated: true, stderr_preview: "failure" }), nodeKind: "ShellNode" }));
		expect(html).toContain("truncated by the command capture");
		expect(html).toContain("failure");
	});
	it("formats an old bare redaction placeholder without revealing or guessing the hidden value", () => {
		const text = '{"groups":[redacted],"literal":"[redacted]","count":3}';
		expect(parseJsonWithBareRedactions(text)).toEqual({ value: { groups: "[redacted]", literal: "[redacted]", count: 3 }, normalizedRedaction: true });
		expect(flowRunOutputBodyPlan(text, true)).toMatchObject({ kind: "tree", normalizedRedaction: true });
		expect(parseJsonWithBareRedactions('{"groups":[redacted],bad}')).toBeUndefined();
		expect(parseJsonWithBareRedactions('{"literal":"escaped \\\" [redacted]"}')).toEqual({ value: { literal: 'escaped " [redacted]' } });
	});
});

describe("visit facts and attention lifetime", () => {
	it("projects exact room/Turn waits, new Turns in the same visit, and authoritative terminal facts", () => {
		const node = { node_run_id: "node1", status: "running", ai_node_runtime: { conversation_id: "conv", turn_id: "turn1" } } as NodeRunSummaryDTO;
		const flowRun = { session_id: "session", flow_run_id: "flow", flow_status: "running" } as FlowRunPageDTO;
		const conversation = { session_id: "session", conversation_id: "conv", recent_turns: [{ node_run_id: "node1", turn_id: "turn1", status: "waiting_agent", started_at: "2026-10-29T00:00:00.000Z", actor: { kind: "actor", actor_id: "actor_teammate", actor_kind: "teammate", lifecycle: "active" } }] } as ConversationPageDTO;
		// Waiting on a spawned Agent or a FlowRun reads as running.
		expect(aiNodeTabFact(flowRun, node, conversation)).toEqual({ status: "running", workKey: "node1:turn1" });
		expect(aiNodeTabFact(flowRun, node, { ...conversation, recent_turns: [{ ...conversation.recent_turns[0], status: "waiting_tool", dependencies: [{ kind: "tool_operation", tool_invocation_id: "graph-call", tool_id: "tool:graph.run", operation_status: "running" }] }] }).status).toBe("running");
		for (const state of ["waiting_reply", "questionnaire"] as const)
			expect(aiNodeTabFact(flowRun, node, { ...conversation, room: { flow_run_id: "flow", node_run_id: "node1", state } as ConversationPageDTO["room"] }).status).toBe("waiting_input");
		const next = { ...node, ai_node_runtime: { ...node.ai_node_runtime, turn_id: "turn2" } };
		expect(aiNodeTabFact(flowRun, next, conversation)).toEqual({ status: "running", workKey: "node1:turn2" });
		expect(aiNodeTabFact(flowRun, { ...node, status: "succeeded" }, { ...conversation, room: { flow_run_id: "flow", node_run_id: "node1", state: "waiting_reply" } as ConversationPageDTO["room"] }).status).toBe("succeeded");
		expect(aiNodeTabFact(flowRun, node, { ...conversation, recent_turns: [{ ...conversation.recent_turns[0], node_run_id: "newer-visit" }] }).status).toBe("running");
	});
	it("uses actor Turn identity even when it has no sidebar item, and honors a pinned historical Turn", () => {
		const tab = { kind: "agent", conversationId: "child" } as WebTab;
		const actor = (turnId: string) => [{ kind: "actor", page_ref: { target_ref: { kind: "conversation", conversation_id: "child" } }, related_refs: [{ kind: "conversation_turn", turn_id: turnId }] }] as ElementTreeNodeDTO[];
		expect(tabTreeWorkKey(tab, actor("old"))).toBe("old");
		expect(tabTreeWorkKey(tab, actor("new"))).toBe("new");
		expect(tabTreeWorkKey({ ...tab, conversationTurnId: "old" }, actor("new"))).toBe("old");
	});
	it("uses persisted attempts and Run index independently of history order", () => {
		const flowRun = { status: "ok", presentation: { run_index: 10 }, nodes: [{ node_run_id: "earlier", attempt: 91 }, { node_run_id: "later", attempt: 92 }] } as FlowRunPageDTO;
		expect([...conversationVisitFacts([flowRun])]).toEqual([["earlier", { attempt: 91, runIndex: 10 }], ["later", { attempt: 92, runIndex: 10 }]]);
	});
	it("acknowledges a state, survives reopen, and re-arms a repeated wait after work resumes", () => {
		const waiting = nextTabAttention(undefined, "turn1:waiting_input", false);
		expect(waiting.viewed).not.toBe(waiting.revision);
		const viewed = nextTabAttention(waiting, waiting.token, true);
		expect(nextTabAttention(viewed, viewed.token, false)).toEqual(viewed);
		const running = nextTabAttention(viewed, "turn1:running", false);
		const again = nextTabAttention(running, "turn1:waiting_input", false);
		expect(again.viewed).not.toBe(again.revision);
		const nextWork = nextTabAttention(viewed, "turn2:waiting_input", false);
		expect(nextWork.revision).toBe(viewed.revision + 1);
	});
	for (const status of ["idle", "ready", "open", "closed", "archived", "completed", "succeeded", undefined]) {
		it(`omits the gray marker and its layout slot for ${status}`, () => {
			expect(renderToStaticMarkup(createElement(StatusMarker, { status }))).toBe("");
		});
	}
	it("keeps unread completion green and failure/wait/stop behavioral colors after viewing", () => {
		for (const [status, tone] of [["completed", "success"], ["failed", "danger"], ["waiting_input", "warning"], ["cancelled", "purple"]])
			expect(renderToStaticMarkup(createElement(StatusMarker, { status, unread: status === "completed" }))).toContain(`tone-${tone}`);
	});
});
