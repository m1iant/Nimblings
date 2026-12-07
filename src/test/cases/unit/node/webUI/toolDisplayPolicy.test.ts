import { describe, expect, it } from "vitest";
import type { OperationDetailView, OperationDTO } from "../../../../../server";
import {
	operationSupportsDetailed,
	operationSupportsDropdown,
	operationIsConversationVisible,
} from "../../../../../webUI/operations/toolDisplayPolicy";

describe("tool detailed display policy", () => {
	it.each([undefined, "available", "unavailable"] as const)("keeps known Overview ahead of recorded availability: %s", (availability) => {
		const overview = { ...genericToolView("tool:introspection.overview"), ui_text: "x".repeat(2001) };
		expect(operationSupportsDetailed(operation("tool:introspection.overview"), overview, availability)).toBe(false);
		const unknown = operation("tool:unknown");
		const introspectionOverview: OperationDetailView = { ...genericToolView("tool:unknown"), introspection: { dataset_label: "Overview", scope: "session", scope_label: "Session", result: { domain: "overview", view: "overview", snapshot_event_seq: 4, data: {} } } };
		expect(operationSupportsDetailed(unknown, introspectionOverview, availability)).toBe(availability === "available");
		expect(operationSupportsDetailed(operation("tool:graph.create"), introspectionOverview, availability)).toBe(true);
	});
	it.each([
		"tool:graph.update", "tool:graph.restore", "tool:teammate.list", "tool:teammate.create", "tool:teammate.update", "tool:teammate.delete", "tool:teammate.refresh", "tool:teammate.future",
		"tool:user.input_request", "tool:ai_node.complete", "tool:ai_node.fail",
	])("does not let availability bypass excluded %s", (toolId) => {
		expect(operationSupportsDetailed(operation(toolId), { ...genericToolView(toolId), ui_text: "x".repeat(2001) }, "available")).toBe(false);
	});
	it.each(["tool:web.fetch", "tool:web.search", "tool:graph.list", "tool:graph.inspect", "tool:introspection.graph", "tool:introspection.query"])("keeps dedicated Detail payload and availability gates for %s", (toolId) => {
		const view = { ...genericToolView(toolId), result_summary: undefined };
		for (const operationStatus of ["starting", "running", "finished"]) {
			const op = { ...operation(toolId), operation_status: operationStatus };
			expect(operationSupportsDetailed(op, view)).toBe(false);
			expect(operationSupportsDetailed(op, { ...view, result_summary: "Saved payload" })).toBe(true);
			expect(operationSupportsDetailed(op, view, "available")).toBe(true);
		}
	});
	it("requires actual Introspection payload for flow, instead of broadening the dedicated ID list", () => {
		const op = operation("tool:introspection.flow");
		const view = { ...genericToolView(op.tool_id!), result_summary: undefined };
		expect(operationSupportsDetailed(op, view)).toBe(false);
		expect(operationSupportsDetailed(op, { ...view, introspection: { dataset_label: "Flow", scope: "session", scope_label: "Session" } })).toBe(true);
	});
	it.each([undefined, "", "   ", "x".repeat(2000), "x".repeat(2001), Array(12).fill("x").join("\n"), Array(13).fill("x").join("\n")])("keeps real and synthesized Agent prompt policy for %j", (text) => {
		const op = operation("tool:agent.spawn");
		const promptPreview = text === undefined ? undefined : { text, truncated: false, omitted_chars: 0, max_chars: 16000 };
		const agent: Extract<OperationDetailView, { kind: "agent" }> = { kind: "agent", tool_invocation_id: "spawn", tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: text !== undefined, prompt_preview: promptPreview, spawn_state: "created" };
		const synthetic: OperationDetailView = { ...genericToolView("tool:agent.spawn"), result_summary: undefined, input_value: text === undefined ? {} : { prompt: text } };
		const exceeds = text !== undefined && (text.length > 2000 || text.split("\n").length > 12);
		for (const view of [agent, synthetic]) {
			expect(operationSupportsDropdown(op, view)).toBe(Boolean(text));
			for (const availability of [undefined, "available", "unavailable"] as const) expect(operationSupportsDetailed(op, view, availability)).toBe(exceeds);
		}
		expect(operationSupportsDropdown(op)).toBe(true);
		// A persisted truncation flag by itself does not add another Agent Detail entry.
		if (promptPreview && !exceeds) expect(operationSupportsDetailed(op, { ...agent, prompt_preview: { ...promptPreview, truncated: true, omitted_chars: 30 } })).toBe(false);
	});
	it.each([2000, 2001, 12, 13])("retains file, diff and tool volume boundaries: %s", (boundary) => {
		const text = boundary > 13 ? "x".repeat(boundary) : Array(boundary).fill("x").join("\n");
		const exceeds = boundary === 2001 || boundary === 13;
		const views: OperationDetailView[] = [
			{ kind: "file_read", tool_invocation_id: "read", tool_id: "tool:file.read", operation_status: "finished", preview: text },
			{ kind: "file_change", tool_invocation_id: "write", tool_id: "tool:file.write", operation_status: "finished", change_kind: "write", diff_preview: { text, truncated: false, omitted_chars: 0, max_chars: 16000 } },
			{ ...genericToolView("tool:unknown"), result_summary: undefined, ui_text: text },
		];
		for (const view of views) expect(operationSupportsDetailed(operation("tool:unknown"), view)).toBe(exceeds);
	});
	it.each([false, 0, null, ""])("treats explicit tool input %j as meaningful while running", (inputValue) => {
		const op = { ...operation("tool:unknown"), operation_status: "running" };
		expect(operationSupportsDropdown(op, { ...genericToolView("tool:unknown"), result_summary: undefined, input_value: inputValue })).toBe(true);
		expect(operationSupportsDropdown(op, { ...genericToolView("tool:unknown"), result_summary: undefined, ui_text: "" })).toBe(false);
	});
	it("preserves error-only, metadata-only and renderer-envelope policy", () => {
		const op = { ...operation("tool:unknown"), operation_status: "running" };
		const empty = { ...genericToolView("tool:unknown"), result_summary: undefined };
		for (const view of [{ ...empty, error: { message: "Saved error" } }, { ...empty, content_ref_count: 1 }]) {
			expect(operationSupportsDropdown(op, view)).toBe(true);
			expect(operationSupportsDetailed(op, view)).toBe(false);
		}
		const renderers: OperationDetailView[] = [
			{ ...empty, image: { image_detail_kind: "generation" } },
			{ ...empty, mcp: {} },
			{ ...empty, skill: { skill_action: "load" } },
			{ ...empty, introspection: { dataset_label: "Saved", scope: "session", scope_label: "Session" } },
		];
		for (const view of renderers) {
			expect(operationSupportsDropdown(op, view)).toBe(true);
			expect(operationSupportsDetailed(op, view)).toBe(true);
		}
		const shortAgent: OperationDetailView = { kind: "agent", tool_invocation_id: "spawn", tool_id: "tool:teammate.future", operation_status: "finished", has_prompt: true, prompt_preview: { text: "x".repeat(2001), truncated: false, omitted_chars: 0, max_chars: 16000 }, spawn_state: "created" };
		expect(operationSupportsDetailed(operation("tool:teammate.future"), shortAgent)).toBe(true);
	});
	it.each(policyViewSamples())("keeps the empty/meaningful/omission distinctions for $view.kind", ({ view, meaningful, omitted }) => {
		const op = { ...operation("tool:unknown"), operation_status: "starting" };
		expect(operationSupportsDropdown(op, view)).toBe(meaningful);
		expect(operationSupportsDetailed({ ...op, operation_status: "finished" }, view)).toBe(view.kind === "search");
		if (omitted) expect(operationSupportsDropdown(op, omitted)).toBe(true);
	});
	it("only hides the three framework tools from conversation rows and keeps settled unknown-kind fallback", () => {
		for (const toolId of ["tool:user.input_request", "tool:ai_node.complete", "tool:ai_node.fail"]) {
			expect(operationIsConversationVisible(operation(toolId))).toBe(false);
			expect(operationSupportsDropdown(operation(toolId), undefined, "available")).toBe(false);
		}
		for (const toolId of [undefined, "", "tool:unknown", "tool:graph.create", "tool:introspection.overview"]) expect(operationIsConversationVisible({ ...operation("tool:unknown"), tool_id: toolId })).toBe(true);
		for (const toolId of ["tool:shell.exec", "tool:skill.resource.read", "tool:skill.load", "mcp:server.action"]) expect(operationSupportsDropdown({ ...operation(toolId), operation_status: "running" })).toBe(true);
		for (const operationKind of ["tool", "model", "typescript", "shell", "unknown"]) {
			const op = { ...operation("tool:unknown"), operation_kind: operationKind };
			expect(operationSupportsDropdown(op)).toBe(operationKind !== "unknown");
			expect(operationSupportsDropdown({ ...op, operation_status: "running" }, undefined, "none")).toBe(operationKind === "shell");
			expect(operationSupportsDropdown({ ...op, operation_status: "running" }, undefined, "available")).toBe(true);
		}
	});
	it("keeps Graph Create visible with Detail only for small and running inputs", () => {
		for (const status of ["starting", "running", "finished"] as const) {
			const op = { ...operation("tool:graph.create"), operation_status: status };
			expect(operationSupportsDropdown(op)).toBe(false);
			expect(operationSupportsDetailed(op, genericToolView("tool:graph.create"))).toBe(true);
		}
	});
	it.each([
		"tool:graph.update",
		"tool:graph.restore",
		"tool:teammate.list",
		"tool:teammate.create",
		"tool:teammate.update",
		"tool:teammate.delete",
		"tool:teammate.refresh",
	])("does not offer Detailed for %s", (toolId) => {
		expect(
			operationSupportsDetailed(operation(toolId), genericToolView(toolId)),
		).toBe(false);
	});

	it.each([
		"tool:graph.list",
		"tool:graph.inspect",
		"tool:introspection.query",
	])("offers Detailed for readable %s results", (toolId) => {
		expect(
			operationSupportsDetailed(operation(toolId), genericToolView(toolId)),
		).toBe(true);
	});

	it("offers Detailed for renderer-specific operations", () => {
		const view: OperationDetailView = {
			kind: "search",
			tool_invocation_id: "tool_invocation_search",
			tool_id: "tool:search.grep",
			tool_kind: "search",
			invocation_surface: "captain",
			operation_status: "finished",
			search_kind: "grep",
		};
		expect(operationSupportsDetailed(operation("tool:search.grep"), view)).toBe(
			true,
		);
	});

	it("keeps a Dropdown but not Detailed for graph mutations", () => {
		const graphUpdate = operation("tool:graph.update");
		expect(operationSupportsDropdown(graphUpdate)).toBe(true);
		expect(
			operationSupportsDetailed(
				graphUpdate,
				genericToolView("tool:graph.update"),
			),
		).toBe(false);
	});

	it("keeps a Dropdown but not redundant Detailed for compact complete TypeScript", () => {
		const compact = operation("typescript:execute");
		compact.operation_kind = "typescript";
		expect(operationSupportsDropdown(compact)).toBe(true);
		expect(
			operationSupportsDetailed(compact, {
				kind: "typescript",
				typescript_execution_id: "typescript_compact",
				operation_status: "finished",
				input_value: { source: "compact" },
				has_result: true,
				has_diagnostics: false,
				flow_run_id: "flow_run_typescript_compact",
				node_run_id: "node_run_typescript_compact",
				graph_snapshot_id: "graph_snapshot_typescript_compact",
				graph_node_id: "node_typescript_compact",
				attempt: 1,
				created_at: "2026-08-27T00:00:00.000Z",
				updated_at: "2026-08-27T00:00:01.000Z",
			}),
		).toBe(false);
	});

	it("offers Detailed only when authorized content exceeds Dropdown limits", () => {
		const smallRead = operation("tool:file.read");
		const fileView: OperationDetailView = {
			kind: "file_read",
			tool_invocation_id: "tool_invocation_read",
			tool_id: "tool:file.read",
			tool_kind: "file_read",
			invocation_surface: "captain",
			operation_status: "finished",
			preview: "line one\nline two",
			truncated: false,
		};
		expect(operationSupportsDropdown(smallRead)).toBe(true);
		expect(operationSupportsDetailed(smallRead, fileView)).toBe(false);

		const largeRead = operation("tool:file.read");
		expect(operationSupportsDropdown(largeRead)).toBe(true);
		expect(
			operationSupportsDetailed(largeRead, {
				...fileView,
				truncated: true,
			}),
		).toBe(true);
	});

	it("uses normalized detail volume instead of a persisted presentation summary", () => {
		const normalized = operation("tool:file.read");
		expect(operationSupportsDropdown(normalized)).toBe(true);
		expect(
			operationSupportsDetailed(normalized, {
				kind: "file_read",
				tool_invocation_id: "tool_invocation_legacy",
				tool_id: "tool:file.read",
				tool_kind: "file_read",
				invocation_surface: "captain",
				operation_status: "finished",
				preview: "legacy",
				truncated: false,
			}),
		).toBe(false);
	});
});

function operation(toolId: string): OperationDTO {
	return {
		view_boundary: { kind: "current_latest" },
		operation_id: `operation_${toolId}`,
		operation_kind: "tool",
		tool_id: toolId,
		operation_status: "finished",
		outcome: "success",
		title: toolId,
		summary: `${toolId} completed.`,
		target_ref: {
			kind: "operation",
			session_id: "session_tool_display",
			operation_id: `operation_${toolId}`,
		},
		provenance_refs: [],
		created_at: "2026-08-22T23:59:59.000Z",
		updated_at: "2026-08-23T00:00:00.000Z",
		terminal_at: "2026-08-23T00:00:00.000Z",
	};
}

function genericToolView(toolId: string): Extract<OperationDetailView, { kind: "tool" }> {
	return {
		kind: "tool",
		tool_invocation_id: `tool_invocation_${toolId}`,
		tool_id: toolId,
		tool_kind: "tool",
		renderer_hint: "generic",
		invocation_surface: "captain",
		operation_status: "finished",
		result_summary: "Readable result.",
	};
}

function policyViewSamples(): { view: OperationDetailView; meaningful: boolean; omitted?: OperationDetailView }[] {
	const shell: OperationDetailView = { kind: "shell", tool_invocation_id: "shell", tool_id: "tool:unknown", operation_status: "running" };
	const file: OperationDetailView = { kind: "file_read", tool_invocation_id: "read", tool_id: "tool:unknown", operation_status: "running" };
	const diff: OperationDetailView = { kind: "file_change", tool_invocation_id: "write", tool_id: "tool:unknown", operation_status: "running", change_kind: "write" };
	const search: OperationDetailView = { kind: "search", tool_invocation_id: "search", tool_id: "tool:unknown", operation_status: "running", search_kind: "grep" };
	const typescript: OperationDetailView = { kind: "typescript", typescript_execution_id: "ts", operation_status: "running", input_value: null, has_result: false, has_diagnostics: false, flow_run_id: "flow", node_run_id: "visit", graph_snapshot_id: "snapshot", graph_node_id: "node", attempt: 1, created_at: "2026-11-13", updated_at: "2026-11-13" };
	const tool = { ...genericToolView("tool:unknown"), result_summary: undefined };
	return [
		{ view: shell, meaningful: false, omitted: { ...shell, command_omitted: true } },
		{ view: file, meaningful: false, omitted: { ...file, preview_omitted: true } },
		{ view: diff, meaningful: false, omitted: { ...diff, diff_preview: { text: "", truncated: true, omitted_chars: 1, max_chars: 1 } } },
		{ view: search, meaningful: true, omitted: { ...search, records_truncated: true } },
		{ view: typescript, meaningful: true, omitted: { ...typescript, source_truncated: true } },
		{ view: tool, meaningful: false, omitted: { ...tool, ui_text_omitted: true } },
		{ view: { kind: "agent", tool_invocation_id: "agent", tool_id: "tool:unknown", operation_status: "running", has_prompt: false, spawn_state: "not_created" }, meaningful: false },
		{ view: { kind: "model_debug", model_call_id: "model", provider_id: "provider", model_id: "model", operation_status: "running", call_ordinal: 1, response_item_count: 0, created_at: "2026-11-13", updated_at: "2026-11-13" }, meaningful: false },
		{ view: { kind: "input", input_request_id: "input", source_kind: "input_node", status: "pending", question: "", arguments_value: null, answer_present: false, answer_value_max_chars: 2000, created_at: "2026-11-13" }, meaningful: false },
		{ view: { kind: "generic", operation_kind: "tool", operation_status: "running" }, meaningful: false },
	];
}
