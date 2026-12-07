import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { OperationDetailDTO, OperationDetailView } from "../../../../../server";
import { OperationDetailBody } from "../../../../../webUI/operations/operationDetailContent";
import { OperationPanel } from "../../../../../webUI/operations/pageOperation";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("Tool detail content layout", () => {
	it("keeps command, an older record's separate streams and their omission notices, without ids", () => {
		const view: OperationDetailView = {
			...shellView(),
			command: "printf 'exact command\\n'",
			command_omitted: true,
			command_omitted_chars: 41,
			shell: "/bin/zsh",
			shell_omitted: true,
			shell_omitted_chars: 13,
			error: { message: "A required file was missing.", message_omitted: true, message_omitted_chars: 17 },
			foreground_result: {
				terminal: { kind: "exit", exit_code: 2, timed_out: false },
				stdout: { text: "  first\n  exact stdout tail", truncated: true, omitted: true, omitted_chars: 23 },
				stderr: { text: "exact stderr tail", truncated: true, omitted: true, omitted_chars: 29 },
			},
		};
		const html = renderPanel(view);
		expect(html).toContain('role="alert"');
		expect(html).not.toContain(">Diagnostics</h3>");
		expect(html.match(/A required file was missing\./g)).toHaveLength(1);
		expect(html).toContain("exact command");
		expect(html).toContain('<span class="shell-stream-label stderr">Error output</span><pre class="console-output"');
		expect(html).toContain('<span class="shell-stream-label stdout">Output</span><pre class="console-output"');
		expect(html).toContain("<span>exact stderr tail</span>");
		expect(html).toContain("<span>  first\n  exact stdout tail</span>");
		for (const warning of ["Command bounded", "Shell bounded", "Failure text bounded", "stderr preview truncated by output policy", "stdout preview truncated by output policy", "23 characters omitted", "29 characters omitted", "41 characters omitted", "13 characters omitted", "17 characters omitted"]) {
			expect(html).toContain(warning);
		}
		expect(html).toContain("Exit code 2");
		expectNoInternalIds(html);
	});

	it("retains warning-only streams, false readiness and Empty outcomes", () => {
		const html = renderPanel({
			...shellView(),
			empty_result: true,
			process: {
				process_ref: "process_layout",
				origin_tool_invocation_id: "operation_layout",
				operation_status: "finished",
				outcome: "success",
				stdout: { tail: "", bytes: 37, max_tail_bytes: 4096, truncated: true, tail_omitted: true, tail_omitted_chars: 37 },
				readiness_value: false,
				readiness_value_omitted: true,
				readiness_value_omitted_chars: 43,
				readiness_value_omitted_records: 2,
				created_at: timestamp,
				updated_at: timestamp,
			},
		});
		for (const text of ["Empty · No matches.", "stdout preview truncated by output policy", "37 characters omitted", "Readiness", ">false</pre>", "43 characters omitted", "2 records omitted"]) expect(html).toContain(text);
		expectNoInternalIds(html);
	});

	it.each(["write", "update"] as const)("keeps %s diff lines, filenames, errors and all truncation evidence visible", (changeKind) => {
		const view: OperationDetailView = {
			kind: "file_change",
			tool_invocation_id: "operation_layout",
			tool_id: `tool:file.${changeKind}`,
			operation_status: "finished",
			change_kind: changeKind,
			target_path: path("src/first.ts"),
			bytes_written: 1024,
			replacements: 1,
			before_hash: "before-file-hash",
			after_hash: "after-file-hash",
			error: { message: "The file could not be changed.", message_omitted: true, message_omitted_chars: 11 },
			diff_preview: { text: "@@ -1 +1 @@\n-before value\n+after value", truncated: true, omitted_chars: 47, max_chars: 256 },
		};
		const html = renderPanel(view);
		for (const text of ["src/first.ts", "before value", "after value", "47 characters omitted", "11 characters omitted", "Bytes written", "Replacements"]) expect(html).toContain(text);
		expect(html.match(/The file could not be changed\./g)).toHaveLength(1);
		expect(html.indexOf("The file could not be changed.")).toBeLessThan(html.indexOf('data-testid="file-diff-preview"'));
		expect(html).toContain('aria-label="Shown: 1 additions, 1 deletions"');
		// The diff names the file and the action; hashes are internal identities.
		for (const text of ["before-file-hash", "after-file-hash", "<span>Target</span>", "<span>Action</span>"]) expect(html).not.toContain(text);
		expectNoInternalIds(html);
	});

	it("shows the full Skill body and code controls, then its input, without hashes or refs", () => {
		const body = `# Inventory review\n\n${"Read the exact source. ".repeat(250)}VISIBLE_SKILL_TAIL\n\n\`\`\`python\nprint('Keep complete code')\n\`\`\``;
		const html = renderPanel({
			kind: "tool",
			tool_id: "tool:skill.load",
			tool_invocation_id: "operation_layout",
			operation_status: "finished",
			ui_text: body,
			ui_text_omitted: true,
			ui_text_omitted_chars: 59,
			input_value: { skill: "inventory-review" },
			input_value_omitted: true,
			input_value_omitted_chars: 61,
			skill: { skill_action: "load", skill_name: "inventory-review", mime: "text/markdown", content_hash: "recorded-skill-hash" },
		});
		const visible = beforeMetadata(html);
		for (const text of ["Inventory review", "VISIBLE_SKILL_TAIL", "Keep complete code", "59 characters omitted", 'aria-label="Wrap code lines"', 'aria-label="Open code fullscreen"', 'aria-label="Copy Code"', ">Input</h3>", "inventory-review", "61 characters omitted"]) expect(visible).toContain(text);
		expect(visible.indexOf("VISIBLE_SKILL_TAIL")).toBeLessThan(visible.indexOf(">Input</h3>"));
		expect(html).toContain("<summary>Result metadata</summary>");
		expect(html).toContain("text/markdown");
		expect(html).not.toContain("recorded-skill-hash");
		expect(html).not.toContain("<h4");
		expectNoInternalIds(html);
	});

	it("preserves Skill failure and recorded excerpt notices outside metadata", () => {
		const html = renderPanel({
			kind: "tool",
			tool_id: "tool:skill.resource.read",
			tool_invocation_id: "operation_layout",
			operation_status: "finished",
			ui_text: "Retained resource prefix",
			structured_value: { kind: "skill.resource_read", truncated: true, preview: "Retained resource prefix" },
			error: { message: "Resource read incomplete.", message_omitted: true, message_omitted_chars: 67 },
			skill: { skill_action: "resource_read", skill_name: "review" },
		});
		const visible = beforeMetadata(html);
		expect(visible).toContain('role="alert"');
		expect(visible.match(/Resource read incomplete\./g)).toHaveLength(1);
		expect(visible).toContain("Retained resource prefix");
		expect(visible).toContain("67 characters omitted");
		expect(visible).toContain("skill resource was truncated");
		expectNoInternalIds(html);
	});

	it("preserves no-diff and no-result states in standalone details", () => {
		const file = renderToStaticMarkup(createElement(OperationDetailBody, { data: detail({ kind: "file_change", change_kind: "write", tool_id: "tool:file.write", tool_invocation_id: "operation_layout", operation_status: "finished" }) }));
		expect(file).toContain("No readable diff was recorded.");
		const skill = renderToStaticMarkup(createElement(OperationDetailBody, { data: detail({ kind: "tool", tool_id: "tool:skill.load", tool_invocation_id: "operation_layout", operation_status: "finished", skill: { skill_action: "load" } }) }));
		expect(skill).toContain("No readable result.");
	});
});

const timestamp = "2026-09-29T00:00:00.000Z";

function shellView(): Extract<OperationDetailView, { kind: "shell" }> {
	return { kind: "shell", tool_id: "tool:shell.exec", tool_invocation_id: "operation_layout", operation_status: "finished", command: "printf ready", mode: "sync" };
}

function path(relativePath: string) {
	return { value_kind: "relative" as const, is_absolute: false, inside_project: true, relative_path: relativePath };
}

function detail(view: OperationDetailView): OperationDetailDTO {
	return {
		status: "ok", session_id: "session_layout", view_boundary: { kind: "current_latest" }, detail_kind: view.kind, view, title: "Tool details", summary: "Tool result", evidence_refs: [], actions: [],
		content_refs: ["content-layout"],
		related_refs: [{ kind: "actor", session_id: "session_layout", actor_id: "actor-layout" }],
		operation: {
			view_boundary: { kind: "current_latest" }, operation_id: "operation_layout", operation_kind: "tool", operation_status: "finished", outcome: "success", title: "Tool details", summary: "Tool result",
			target_ref: { kind: "operation", session_id: "session_layout", operation_id: "operation_layout" }, provenance_refs: [], created_at: timestamp, started_at: timestamp, updated_at: timestamp, terminal_at: timestamp,
		},
	};
}

function renderPanel(view: OperationDetailView): string {
	const data = detail(view);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(qk.operation(data.session_id, data.operation.operation_id), data);
	try {
		return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(OperationPanel, { sessionId: data.session_id, operationId: data.operation.operation_id })));
	} finally {
		client.clear();
	}
}

function beforeMetadata(html: string): string {
	const boundary = html.indexOf("<details");
	return boundary < 0 ? html : html.slice(0, boundary);
}

/** The page shows facts a person reads, never storage identities or reference lists. */
function expectNoInternalIds(html: string): void {
	for (const text of ["operation_layout", "actor-layout", "content-layout", "Technical metadata", "Provenance refs", "Content refs", "Operation ID", "Updated"]) {
		expect(html).not.toContain(text);
	}
}
