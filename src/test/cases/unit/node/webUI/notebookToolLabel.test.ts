import { describe, expect, it } from "vitest";
import { formatNotebookDuration, notebookRelativeTime, notebookToolLabel } from "../../../../../webUI/operations/notebookToolLabel";
import type { OperationDTO } from "../../../../../server";
import { displayOperationTitle } from "../../../../../webUI/operations/operationLabels";

describe("Notebook tool names", () => {
	it.each([
		["tool:shell.exec", "Shell command", { family: "Shell", verb: "Run", plainTarget: true }],
		["tool:search.glob", "Search Glob", { family: "Search", verb: "Glob", plainTarget: true }],
		["tool:file.write", "Write file", { family: "File", verb: "Write", plainTarget: true }],
		["tool:web.search", "Web Search", { family: "Web", verb: "Search", plainTarget: true }],
		["tool:agent.spawn", "Agent Spawn", { family: "Agent" }],
		["tool:introspection.graph", "Introspection Graph", { family: "Graph", verb: "Inspect" }],
		["tool:introspection.flow", "Introspection Flow", { family: "Introspect", verb: "Flow" }],
		["tool:skill.resource.read", "Skill Resource Read", { family: "Skill", verb: "Read" }],
		["tool:skill.resource.future_action", "Skill Resource Future Action", { family: "Skill", verb: "Future action" }],
		["tool:skill.load", "Skill Load", { family: "Skill", verb: "Load" }],
		["tool:ai_node.fail", "AINode fail", { family: "AINode", verb: "Fail" }],
		["mcp:server.echo", "MCP · server / echo", { family: "MCP", verb: "echo", mcpServer: "server", mcpTool: "echo" }],
		[undefined, "Fallback", { family: "Fallback" }],
	] as const)("preserves separate Classic and Notebook naming for %s", (toolId, classic, notebook) => {
		const operation: OperationDTO = { view_boundary: { kind: "current_latest" }, operation_id: "op", operation_kind: "tool", operation_status: "finished", tool_id: toolId, title: "Fallback", summary: "Saved summary", target_ref: { kind: "operation", session_id: "session", operation_id: "op" }, provenance_refs: [], created_at: "2026-11-13", updated_at: "2026-11-13" };
		expect(displayOperationTitle(operation, "Fallback")).toBe(classic);
		expect(notebookToolLabel(toolId, "Fallback")).toEqual(notebook);
		if (!toolId) expect(displayOperationTitle({ ...operation, summary: "ToolInvocation tool:shell.exec succeeded" }, "Fallback")).toBe("Shell command");
	});
	it("writes only the kind in the margin and the action before the target", () => {
		expect(notebookToolLabel("tool:shell.exec", "Shell command")).toEqual({ family: "Shell", verb: "Run", plainTarget: true });
		expect(notebookToolLabel("tool:search.grep", "Search Grep")).toEqual({ family: "Search", verb: "Grep", plainTarget: true });
		expect(notebookToolLabel("tool:file.read", "Read File")).toEqual({ family: "File", verb: "Read", plainTarget: true });
		expect(notebookToolLabel("tool:file.update", "Update File")).toEqual({ family: "File", verb: "Update", plainTarget: true });
		expect(notebookToolLabel("tool:image.read", "Read image")).toEqual({ family: "Image", verb: "Read", plainTarget: true });
		expect(notebookToolLabel("tool:image.generate", "Generate image")).toEqual({ family: "Image", verb: "Generate", plainTarget: true });
		expect(notebookToolLabel("tool:web.fetch", "Web Fetch")).toEqual({ family: "Web", verb: "Fetch", plainTarget: true });
		expect(notebookToolLabel("tool:teammate.update", "Teammate Update")).toEqual({ family: "Teammate", verb: "Update" });
		expect(notebookToolLabel("tool:graph.create", "Create Graph")).toEqual({ family: "Graph", verb: "Create" });
		expect(notebookToolLabel("tool:introspection.graph", "Graph Inspect")).toEqual({ family: "Graph", verb: "Inspect" });
		expect(notebookToolLabel("tool:flow.variables.get", "Flow Variables Get")).toEqual({ family: "Variables", verb: "Get" });
		expect(notebookToolLabel("tool:skill.resource.read", "Skill Resource Read")).toEqual({ family: "Skill", verb: "Read" });
		expect(notebookToolLabel("tool:user.input_request", "Ask")).toEqual({ family: "Ask" });
		expect(notebookToolLabel("mcp:server.tool", "Server Tool")).toEqual({ family: "MCP", verb: "tool", mcpServer: "server", mcpTool: "tool" });
		expect(notebookToolLabel("mcp:sample.search_docs", "Sample Search Docs")).toEqual({ family: "MCP", verb: "search_docs", mcpServer: "sample", mcpTool: "search_docs" });
		expect(notebookToolLabel(undefined, "Node run")).toEqual({ family: "Node run" });
	});
});

describe("Notebook durations", () => {
	const at = (ms: number) => new Date(Date.parse("2026-10-30T00:00:00.000Z") + ms).toISOString();
	it("keeps short durations and writes long ones with at most two units", () => {
		const start = at(0);
		expect(formatNotebookDuration(start, at(602))).toBe("602ms");
		expect(formatNotebookDuration(start, at(3_900))).toBe("3.9s");
		expect(formatNotebookDuration(start, at(42_000))).toBe("42s");
		expect(formatNotebookDuration(start, at(185_000))).toBe("3m 5s");
		expect(formatNotebookDuration(start, at(19_433_000))).toBe("5h 23m");
		expect(formatNotebookDuration(start, at(3_600_000))).toBe("1h");
		expect(formatNotebookDuration(start, at(15_000_353_000))).toBe("173d 14h");
		expect(formatNotebookDuration(start, undefined)).toBe("");
		expect(formatNotebookDuration(at(5), start)).toBe("");
	});
});

describe("Notebook margin times", () => {
	// Local wall-clock dates, so the day boundaries match the reader's.
	const now = new Date(2026, 9, 31, 14, 30, 0).getTime();
	const local = (...parts: [number, number, number, number, number, number?]) => new Date(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5] ?? 0).toISOString();
	it("uses the short time used everywhere, with Yesterday on its own line", () => {
		expect(notebookRelativeTime(new Date(now - 12_000).toISOString(), now)).toEqual({ time: "12s ago" });
		expect(notebookRelativeTime(new Date(now - 5 * 60_000).toISOString(), now)).toEqual({ time: "5m ago" });
		expect(notebookRelativeTime(local(2026, 9, 31, 9, 5), now)).toEqual({ time: "5h 25m ago" });
		expect(notebookRelativeTime(local(2026, 9, 30, 23, 52), now)).toEqual({ day: "Yesterday", time: "23:52" });
		expect(notebookRelativeTime(local(2026, 9, 29, 8, 1), now)).toEqual({ time: "2d 6h ago" });
		expect(notebookRelativeTime(local(2025, 11, 31, 8, 1), now)).toEqual({ time: "Dec 31, 2025" });
		expect(notebookRelativeTime("not a time", now)).toBeUndefined();
	});
	it("treats just after midnight by the minutes and a slightly future time as just now", () => {
		const midnight = new Date(2026, 9, 31, 0, 0, 30).getTime();
		expect(notebookRelativeTime(local(2026, 9, 30, 23, 59, 50), midnight)).toEqual({ time: "40s ago" });
		expect(notebookRelativeTime(local(2026, 9, 30, 22, 0), midnight)).toEqual({ day: "Yesterday", time: "22:00" });
		expect(notebookRelativeTime(local(2026, 9, 31, 18, 0), now)).toEqual({ time: "0s ago" });
	});
});
