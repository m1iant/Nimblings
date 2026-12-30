import type { JsonValue } from "../../../../../core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
	OperationDetailDTO,
	OperationDetailView,
	OperationDTO,
} from "../../../../../server";
import { OperationDetailBody, InlineOperationDetails, inlineOperationSummary } from "../../../../../webUI/operations/operationDetailContent";
import { operationSupportsDetailed } from "../../../../../webUI/operations/toolDisplayPolicy";

describe("InlineOperationDetails shared Dropdown contract", () => {
	it("shows only a brief result for a Teammate avatar catalog lookup", () => {
		const view: OperationDetailView = {
			...toolView("tool:teammate.list"),
			input_value: { view: "icons" },
			result_summary: "Read the built-in avatar meanings and which Teammates show each avatar.",
			structured_value: { kind: "teammate.icons", instructions: "Choose the meaning whose description fits the role.", meanings: [{ id: "test", icons: [{ id: "cockroach" }] }] },
		};
		for (const html of [renderDetailed(view), renderInline(view, "classic"), renderInline(view, "notebook")]) {
			expect(html).toContain("Avatar catalog loaded");
			expect(html).not.toMatch(/Choose the meaning|built-in avatar meanings|cockroach|Input preview/);
		}
	});

	it.each(["starting", "running"] as const)("shows an unasked question at the %s boundary without inventing an InputRequest", status => {
		const view: OperationDetailView = { kind: "input", request_state: "not_created", status };
		for (const html of [renderDetailed(view), renderInline(view, "classic"), renderInline(view, "notebook")]) {
			expect(html).toContain("The question has not been asked yet.");
			expect(html).toContain(status);
			expect(html).not.toContain("<h3>Question</h3>");
			expect(html).not.toContain("<h3>Answer</h3>");
			expect(html).not.toContain("Waiting for an answer.");
			expect(html).not.toContain("The answer is outside this Event boundary.");
			expect(html).not.toContain("Input cancelled");
		}
		expect(inlineOperationSummary(detailDTO(view).operation, view)).toBe("The question has not been asked yet.");
	});
	it.each(["tool:graph.create", "tool:agent.spawn"])("preserves different Detail/Dropdown/Summary priorities for %s plus image", (toolId) => {
		const view: OperationDetailView = { ...toolView(toolId), input_value: { prompt: "Exact task prompt" }, graph_create_input: { name: "Submitted graph" }, result_summary: "Saved tool summary", image: { image_detail_kind: "generation", artifact_id: "saved-image", content_url: "/saved-image.png", prompt_preview: { text: "An image", truncated: false, omitted_chars: 0, max_chars: 100 } } };
		const detailed = renderDetailed(view);
		expect(detailed).toContain(toolId === "tool:graph.create" ? "Graph JSON" : "Exact task prompt");
		expect(detailed).not.toContain('src="/saved-image.png"');
		for (const theme of ["classic", "notebook"] as const) {
			const dropdown = renderInline(view, theme);
			expect(dropdown).toContain('src="/saved-image.png"');
			expect(dropdown).not.toContain("Graph JSON");
			expect(dropdown).not.toContain("Exact task prompt");
		}
		expect(inlineOperationSummary(detailDTO(view).operation, view)).toBe("Saved tool summary");
	});
	it("keeps Introspection ahead of Skill/MCP on every surface, while Dropdown image remains first", () => {
		const view: Extract<OperationDetailView, { kind: "tool" }> = { ...toolView("tool:skill.resource.read"), result_summary: "Outer summary", introspection: { dataset_label: "Saved introspection", scope: "session", scope_label: "Session", result_count: 2, result: { domain: "query", view: "events", snapshot_event_seq: 7, data: { items: [{ name: "Saved behavioral event", event_seq: 6 }] } } }, skill: { skill_action: "resource_read", skill_name: "Hidden Skill" }, mcp: { tool_name: "Hidden MCP" } };
		for (const html of [renderDetailed(view), renderInline(view, "classic"), renderInline(view, "notebook")]) {
			expect(html).toContain("Saved behavioral event");
			expect(html).not.toContain("Hidden Skill");
			expect(html).not.toContain("Hidden MCP");
		}
		expect(inlineOperationSummary(detailDTO(view).operation, view)).toBe("2 results");
		const image = { ...view, image: { image_detail_kind: "generation" as const, artifact_id: "saved-image", content_url: "/saved-image.png" } };
		expect(renderDetailed(image)).toContain("Saved behavioral event");
		expect(renderDetailed(image)).not.toContain('src="/saved-image.png"');
		expect(renderInline(image)).toContain('src="/saved-image.png"');
		expect(renderInline(image)).not.toContain("Saved behavioral event");
	});
	it.each(["model_debug", "generic"] as const)("keeps all three %s fallback surfaces instead of rendering new view content", (kind) => {
		const view: OperationDetailView = kind === "generic"
			? { kind, operation_kind: "tool", operation_status: "finished", message: "Hidden view message" }
			: { kind, model_call_id: "model", model_id: "model", provider_id: "provider", operation_status: "finished", call_ordinal: 1, response_item_count: 0, stop_reason: "Hidden model reason", created_at: "2026-11-13", updated_at: "2026-11-13" };
		const detailed = renderDetailed(view);
		expect(detailed).toContain("Result");
		expect(detailed).toContain("Operation completed.");
		for (const html of [detailed, renderInline(view, "classic"), renderInline(view, "notebook")]) {
			expect(html).toContain("Operation completed.");
			expect(html).not.toContain("Hidden view message");
			expect(html).not.toContain("Hidden model reason");
		}
		const operation = detailDTO(view).operation;
		expect(inlineOperationSummary(operation, view)).toBe(inlineOperationSummary(operation));
	});
	it.each([5, 6])("keeps Search record budget at %s despite oversized scope facts", (count) => {
		const view: OperationDetailView = { kind: "search", tool_invocation_id: "search", tool_id: "tool:search.grep", operation_status: "finished", search_kind: "grep", query: "scope".repeat(500), records: Array.from({ length: count }, (_, ordinal) => ({ ordinal, path: `hit-${ordinal}.ts`, line: ordinal + 1, text: `match-${ordinal}` })) };
		for (const theme of ["classic", "notebook"] as const) {
			const html = renderInline(view, theme);
			expect(html).toContain("match-4");
			expect(html).not.toContain("scope".repeat(500));
			expect(html).not.toContain("match-5");
			expect(html.includes('data-testid="dropdown-omission-note"')).toBe(count === 6);
		}
		expect(renderDetailed(view)).toContain("scope".repeat(500));
		expect(operationSupportsDetailed(detailDTO(view).operation, view)).toBe(true);
	});
	it("keeps saved-console policy separate from the live console supplied to Dropdown", () => {
		const view = { ...managedShellView(), command: undefined, process: undefined, console_output: { text: "s".repeat(2001), bytes: 2001, truncated: false } };
		const data = detailDTO(view);
		expect(operationSupportsDetailed(data.operation, view)).toBe(true);
		const html = renderToStaticMarkup(createElement(InlineOperationDetails, { data, shellConsole: { text: "Live console", truncated: false } }));
		expect(html).toContain("Live console");
		expect(html).not.toContain("s".repeat(100));
		expect(html).not.toContain('data-testid="dropdown-omission-note"');
	});
	it("renders generated image Artifacts in both Dropdown and Detailed views", () => {
		const view: OperationDetailView = {
			kind: "tool",
			tool_invocation_id: "tool_image",
			tool_id: "tool:image.generate",
			tool_kind: "image",
			invocation_surface: "captain_agent_tool_call",
			operation_status: "finished",
			image: {
				image_detail_kind: "generation",
				mode: "edit",
				prompt_preview: {
					text: "A blue robot",
					truncated: false,
					omitted_chars: 0,
					max_chars: 400,
				},
				model: "gpt-image-2",
				artifact_id: "artifact_image_1",
				content_url: "/sessions/session_1/artifacts/artifact_image_1/content",
				mime: "image/png",
				size_bytes: 8,
				reference_count: 1,
			},
		};

		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain(
				'src="/sessions/session_1/artifacts/artifact_image_1/content"',
			);
			expect(html).toContain('alt="Generated image: A blue robot"');
			expect(html).toContain("gpt-image-2");
			expect(html).not.toContain(".nimblings/artifacts");
			expect(html).not.toContain(".nimblings/workspaces/");
		}
		expect(operationSupportsDetailed(detailDTO(view).operation, view)).toBe(
			true,
		);
	});

	it("keeps image-generation diagnostics visible when no Artifact was produced", () => {
		const view: OperationDetailView = {
			kind: "tool",
			tool_invocation_id: "tool_image_failed",
			tool_id: "tool:image.generate",
			tool_kind: "image",
			invocation_surface: "captain_agent_tool_call",
			operation_status: "failed",
			error: { message: "Image generation timed out." },
			image: {
				image_detail_kind: "generation",
				prompt_preview: {
					text: "A blue robot",
					truncated: false,
					omitted_chars: 0,
					max_chars: 400,
				},
			},
		};

		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain("Image generation timed out.");
			expect(html).toContain("Generated image content is unavailable.");
		}
	});

	it("shares one budget across Shell command, streams, facts, and errors in stable order", () => {
		const html = renderInline({
			kind: "shell",
			tool_invocation_id: "tool_shell",
			tool_id: "tool:shell.exec",
			tool_kind: "shell",
			invocation_surface: "captain",
			operation_status: "finished",
			command: "run command",
			process_ref: "process_shell",
			process: {
				process_ref: "process_shell",
				origin_tool_invocation_id: "tool_shell",
				operation_status: "finished",
				outcome: "failure",
				stdout: {
					bytes: 1_985,
					truncated: false,
					tail: "s".repeat(1_985),
					max_tail_bytes: 65_536,
				},
				stderr: {
					bytes: 11,
					truncated: false,
					tail: "stderr tail",
					max_tail_bytes: 65_536,
				},
				terminal: { kind: "exit", exit_code: 1, timed_out: false },
				created_at: "2026-09-05T00:00:00.000Z",
				updated_at: "2026-09-05T00:00:01.000Z",
				terminal_at: "2026-09-05T00:00:01.000Z",
			},
			cwd_summary: relativePath("workspace"),
			error: { message: "shell failure" },
		});

		expect(html.indexOf("run command")).toBeLessThan(html.indexOf("ssss"));
		expect(html).toContain("shell failure");
		expect(html).toContain("stderr tail");
		expect(html.indexOf("shell failure")).toBeLessThan(html.indexOf("ssss"));
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
		expect(html).toContain("record");
		expect(html).toContain("omitted");
	});

	it.each(["classic", "notebook"] as const)("keeps short managed Shell readiness and result facts once in the %s Dropdown", (theme) => {
		const view = managedShellView();
		view.cwd_summary = relativePath("workspace");
		view.process.stdout = {
			bytes: 5,
			truncated: false,
			tail: "READY",
			max_tail_bytes: 65_536,
		};
		view.process.readiness_value = { port: 8080 };
		const data = detailDTO(view);
		data.operation.compact_target = view.command;
		const inline = renderToStaticMarkup(
			createElement(InlineOperationDetails, { data, theme }),
		);
		const detailed = renderDetailed(view);

		expect(inline).toContain("READY");
		expect(inline).toContain("8080");
		const inlineText = inline.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
		expect(inlineText.match(/\b(?:Exit(?: code)?|Exited) 0\b/g)).toHaveLength(1);
		expect(inline).not.toContain("Process outcome");
		expect(detailed).not.toContain("Process outcome");
		// OperationPanel owns the managed process's terminal facts; its body must not repeat them.
		expect(detailed).not.toContain("Exit code 0");
		expect(detailed).toContain("READY");
		expect(detailed).not.toContain("Dropdown preview bounded");
		expect(operationSupportsDetailed(data.operation, view)).toBe(false);
	});

	it.each([
		{ terminal: { kind: "exit", exit_code: 7, timed_out: false }, facts: ["Exit 7"] },
		{ terminal: { kind: "signal", signal: "SIGTERM", timed_out: false }, facts: ["Signal SIGTERM"] },
		{ terminal: { kind: "timeout", exit_code: 124, signal: "SIGKILL", timed_out: true }, facts: ["Exit 124", "Signal SIGKILL", "Timed out yes"] },
	] as const)("retains each actual $terminal.kind result fact once in both Shell Dropdown themes", ({ terminal, facts }) => {
		const view = managedShellView();
		view.process.terminal = terminal;
		view.process.outcome = "failure";
		for (const theme of ["classic", "notebook"] as const) {
			const html = renderInline(view, theme);
			const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
			for (const fact of facts) expect(text.split(fact)).toHaveLength(2);
			expect(html).not.toContain("Process outcome");
		}
	});

	it.each([true, false])(
		"keeps short Shell output compact without redundant negative facts (command repeated: %s)",
		(commandIsCompactTarget) => {
			const view = managedShellView();
			const data = detailDTO(view);
			if (commandIsCompactTarget) data.operation.compact_target = view.command;
			const html = renderToStaticMarkup(
				createElement(InlineOperationDetails, { data }),
			);

			expect(html.includes('data-shell-command="true"')).toBe(!commandIsCompactTarget);
			expect(html).not.toContain("Dropdown preview bounded");
			expect(html).not.toContain("<span>Timed out</span><strong>no</strong>");
			expect(operationSupportsDetailed(data.operation, view)).toBe(false);
		},
	);

	it("shares File Read body and typed facts, while Detailed keeps content beyond 2K", () => {
		const preview = `${"r".repeat(3_000)}VISIBLE_TAIL`;
		const view: OperationDetailView = {
			kind: "file_read",
			tool_invocation_id: "tool_read",
			tool_id: "tool:file.read",
			tool_kind: "file_read",
			invocation_surface: "captain",
			operation_status: "finished",
			target_path: relativePath("src/read.ts"),
			preview,
			encoding: "utf8",
			range: { start_line: 1, line_count: 2 },
		};
		const dropdown = renderInline(view);
		const detailed = renderDetailed(view);

		expect(dropdown).not.toContain("VISIBLE_TAIL");
		expect(
			dropdown.match(/data-testid="dropdown-omission-note"/g),
		).toHaveLength(1);
		expect(detailed).toContain("VISIBLE_TAIL");
		expect(detailed).not.toContain("Dropdown preview bounded");
	});

	it("does not treat a valid JSON prefix as a complete file read", () => {
		const view: OperationDetailView = {
			kind: "file_read", tool_invocation_id: "tool_json_read", tool_id: "tool:file.read",
			tool_kind: "file_read", invocation_surface: "captain", operation_status: "finished",
			target_path: relativePath("data/report.json"),
			preview: '{"section":{"complete":true}}', truncated: true,
		};
		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain("source-code-viewer");
			expect(html).not.toContain("json-tree");
		}
		view.truncated = false;
		expect(renderDetailed(view)).toContain("json-tree");
	});

	it("keeps changed lines visible when a diff starts with long context", () => {
		const context = Array.from({ length: 18 }, (_, index) => ` context ${index + 1}`);
		const view: OperationDetailView = {
			kind: "file_change",
			tool_invocation_id: "tool_long_change",
			tool_id: "tool:file.update",
			operation_status: "finished",
			change_kind: "update",
			replacements: 1,
			target_path: relativePath("src/price.js"),
			diff_preview: {
				text: [`@@ -1,20 +1,20 @@`, ...context, "-const price = cost * margin;", "+const price = cost / (1 - margin);", " final line"].join("\n"),
				truncated: false,
				omitted_chars: 0,
				max_chars: 12_000,
			},
		};
		const inline = renderInline(view);
		const detailed = renderDetailed(view);
		expect(inline).toContain("const price = cost * margin;");
		expect(inline).toContain("const price = cost / (1 - margin);");
		expect(inline).toContain("@@ -17,4 +17,4 @@");
		expect(inline).toContain('aria-label="Shown: 1 additions, 1 deletions"');
		expect(inline).not.toContain("+0</span>");
		expect(inline).toContain("lines omitted");
		expect(detailed).toContain("context 1");
		expect(detailed).toContain("const price = cost / (1 - margin);");
	});

	it("does not describe a truncated context-only diff as zero changes", () => {
		const html = renderInline({
			kind: "file_change",
			tool_invocation_id: "tool_context_only",
			tool_id: "tool:file.update",
			operation_status: "finished",
			change_kind: "update",
			replacements: 1,
			target_path: relativePath("src/price.js"),
			diff_preview: {
				text: "@@ -1,20 +1,20 @@\n unchanged context",
				truncated: true,
				omitted_chars: 500,
				max_chars: 32,
			},
		});
		expect(html).toContain("Change outside preview");
		expect(html).not.toContain('class="diff-stat-additions">+0');
		expect(html).toContain("500 characters omitted");
		expect(html).toContain("tool result truncated");
	});

	it("skips oversized context so the changed lines still fit the inline budget", () => {
		const html = renderInline({
			kind: "file_change",
			tool_invocation_id: "tool_large_context",
			tool_id: "tool:file.update",
			operation_status: "finished",
			change_kind: "update",
			target_path: relativePath("src/price.js"),
			diff_preview: {
				text: [
					"--- a/src/price.js", "+++ b/src/price.js", "@@ -1,5 +1,5 @@",
					" a", " b", " c", ` const data = "${"x".repeat(2_200)}";`,
					"-old price", "+new price",
				].join("\n"),
				truncated: false,
				omitted_chars: 0,
				max_chars: 12_000,
			},
		});
		expect(html).toContain("old price");
		expect(html).toContain("new price");
		expect(html).toContain('aria-label="Shown: 1 additions, 1 deletions"');
		expect(html).not.toContain("xxxxxxxxxxxxxxxxxxxx");
	});

	it("prioritizes five Search result rows and counts the remaining location and text", () => {
		const records = Array.from({ length: 6 }, (_, ordinal) => ({
			ordinal,
			path: `src/${ordinal}.ts`,
			line: ordinal + 1,
			column: 1,
			text: "z".repeat(100),
		}));
		const view: OperationDetailView = {
			kind: "search",
			tool_invocation_id: "tool_search",
			tool_id: "tool:search.grep",
			tool_kind: "search",
			invocation_surface: "captain",
			operation_status: "finished",
			search_kind: "grep",
			records,
		};
		const html = renderInline(view);
		const omittedRows = records.slice(5);
		const omittedCharacters = omittedRows.reduce(
			(total, record) =>
				total +
				`${record.path}:${record.line}:${record.column}`.length +
				(record.text?.length ?? 0),
			0,
		);

		expect(html).toContain("src/4.ts:5:1");
		expect(html).not.toContain("src/5.ts:6:1");
		expect(html).toContain("1 record omitted");
		expect(html).toContain(`${omittedCharacters} characters omitted`);
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
	});

	it("offers Detailed whenever a zero-match Search Dropdown omits a typed fact", () => {
		const view: OperationDetailView = {
			kind: "search",
			tool_invocation_id: "tool_search_scope",
			tool_id: "tool:search.grep",
			tool_kind: "search",
			invocation_surface: "captain",
			operation_status: "finished",
			search_kind: "grep",
			regex: false,
			case_sensitive: false,
			cwd_summary: relativePath("src"),
			include_patterns: ["**/*.ts"],
			exclude_patterns: ["**/*.generated.ts"],
			ignore_mode: "codex",
			records: [],
		};
		const operation = operationWithPresentation(view, {
			record_count: 1,
			line_count: 1,
			char_count: 200,
		});

		const html = renderInline(view);
		expect(html).not.toContain("Ignore mode");
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
		expect(operationSupportsDetailed(operation, view)).toBe(true);
	});

	it("renders Generic input/detail with one normalized error", () => {
		const html = renderInline({
			...toolView("tool:custom.run"),
			input_value: { request: "hello" },
			structured_value: { message: "fatal boom", answer: 42 },
			detail_value: { trace: "bounded trace" },
			error: { message: "fatal boom" },
		});

		expect(html).toContain("Input preview");
		expect(html).toContain("Additional result preview");
		expect(html.match(/fatal boom/g)).toHaveLength(1);
		expect(
			html.match(/data-testid="dropdown-omission-note"/g) ?? [],
		).toHaveLength(0);
	});

	it("renders persisted public failure-text omission in Dropdown and Detailed views", () => {
		const view: OperationDetailView = {
			...toolView("tool:custom.bounded-failure"),
			error: {
				code: "tool_cancelled",
				message: "VISIBLE FAILURE PREFIX",
				message_omitted: true,
				message_omitted_chars: 321,
				retryable: false,
			},
		};

		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain("VISIBLE FAILURE PREFIX");
			expect(html).toContain("321 characters omitted");
			expect(html).toContain('role="status"');
		}
	});

	it("renders only the actual Agent prompt in Dropdown and Detailed", () => {
		const view: OperationDetailView = {
			kind: "agent",
			tool_invocation_id: "tool_agent",
			tool_id: "tool:agent.spawn",
			tool_kind: "agent",
			invocation_surface: "captain",
			operation_status: "finished",
			spawn_state: "created",
			has_prompt: true,
			child_actor_id: "actor-child",
			result_summary: "repair task",
			prompt_preview: { text: "Review the implementation for missing cases.", truncated: false, omitted_chars: 0, max_chars: 400 },
			requested_ability_policy: { json_kind: "object", key_count: 1, keys: ["tools"], has_nested_values: true, has_string_values: false, has_number_values: false, has_boolean_values: false },
		};
		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain("Review the implementation for missing cases.");
			expect(html).not.toContain("actor-child");
			expect(html).not.toContain("repair task");
			expect(html).not.toContain("Status");
			expect(html).not.toContain("tools");
		}
	});

	it("shares TypeScript source, facts, result, diagnostics, and logs", () => {
		const html = renderInline({
			kind: "typescript",
			typescript_execution_id: "ts_1",
			operation_status: "finished",
			input_value: { source: "inline" },
			has_result: true,
			result_value: { value: "result body" },
			has_diagnostics: true,
			diagnostics: {
				count: 1,
				codes: ["TS1000"],
				codes_truncated: false,
				code_limit: 10,
				severity_counts: { error: 1, warning: 0, info: 0, unknown: 0 },
				has_messages: true,
				has_paths: false,
				has_structured: true,
			},
			diagnostics_value: { message: "diagnostic body" },
			source_preview: `const value = "${"s".repeat(1_980)}";`,
			entrypoint: "main",
			flow_run_id: "flow_run_ts_1",
			node_run_id: "node_run_ts_1",
			graph_snapshot_id: "graph_snapshot_ts_1",
			graph_node_id: "node_ts_1",
			attempt: 1,
			created_at: "2026-08-27T00:00:00.000Z",
			updated_at: "2026-08-27T00:00:01.000Z",
		});

		expect(html).toContain("const");
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
		expect(html).not.toContain("log body");
	});

	it("renders bounded TypeScript input in Detailed and Dropdown with one accessible shared-budget omission", () => {
		const view: OperationDetailView = {
			kind: "typescript",
			typescript_execution_id: "ts_input_visibility",
			operation_status: "finished",
			input_value: {
				marker: "VISIBLE_TYPESCRIPT_INPUT",
				body: `${"i".repeat(2_500)}RETAINED_INPUT_TAIL`,
			},
			input_value_omitted: true,
			input_value_omitted_chars: 17,
			input_value_omitted_records: 3,
			has_result: true,
			result_value: { marker: "RESULT_OUTSIDE_SHARED_DROPDOWN_BUDGET" },
			has_diagnostics: false,
			flow_run_id: "flow_run_ts_input_visibility",
			node_run_id: "node_run_ts_input_visibility",
			graph_snapshot_id: "graph_snapshot_ts_input_visibility",
			graph_node_id: "node_ts_input_visibility",
			attempt: 1,
			created_at: "2026-08-27T00:00:00.000Z",
			updated_at: "2026-08-27T00:00:01.000Z",
		};
		const dropdown = renderInline(view);
		const detailed = renderDetailed(view);

		expect(dropdown).toContain("Execution input");
		expect(dropdown).toContain("VISIBLE_TYPESCRIPT_INPUT");
		expect(dropdown).not.toContain("RETAINED_INPUT_TAIL");
		expect(dropdown).toContain("RESULT_OUTSIDE_SHARED_DROPDOWN_BUDGET");
		expect(
			dropdown.match(/data-testid="dropdown-omission-note"/g),
		).toHaveLength(1);
		expect(dropdown).toContain('role="status"');
		expect(dropdown).toContain("records omitted");
		expect(dropdown).toContain("characters omitted");

		expect(detailed).toContain("Execution input");
		expect(detailed).toContain("VISIBLE_TYPESCRIPT_INPUT");
		expect(detailed).toContain("RETAINED_INPUT_TAIL");
		expect(detailed).toContain("RESULT_OUTSIDE_SHARED_DROPDOWN_BUDGET");
		expect(detailed).toContain("Execution input bounded");
		expect(detailed).toContain("3 records omitted");
		expect(detailed).toContain("17 characters omitted");
		expect(detailed).toContain('role="status"');
		expect(operationSupportsDetailed(detailDTO(view).operation, view)).toBe(
			true,
		);
	});

	it("offers Detailed whenever TypeScript typed facts exceed the shared Dropdown budget", () => {
		const view: OperationDetailView = {
			kind: "typescript",
			typescript_execution_id: "ts_policy",
			operation_status: "finished",
			input_value: { source: "policy" },
			has_result: true,
			result: {
				value_kind: "object",
				has_string_values: false,
				has_number_values: true,
				has_boolean_values: false,
				has_null_values: false,
				has_array_values: true,
				has_object_values: true,
				write_count: 2,
			},
			has_diagnostics: true,
			diagnostics: {
				count: 1,
				codes: ["TS1000"],
				codes_truncated: false,
				code_limit: 8,
				severity_counts: { error: 1, warning: 0, info: 0, unknown: 0 },
				has_messages: true,
				has_paths: false,
				has_structured: true,
			},
			entrypoint: "main",
			reads_variables: ["source"],
			writes_variables: ["target"],
			flow_run_id: "flow_run_ts_policy",
			node_run_id: "node_run_ts_policy",
			graph_snapshot_id: "graph_snapshot_ts_policy",
			graph_node_id: "node_ts_policy",
			attempt: 1,
			created_at: "2026-08-27T00:00:00.000Z",
			updated_at: "2026-08-27T00:00:01.000Z",
		};
		const operation = operationWithPresentation(view, {
			record_count: 2,
			line_count: 2,
			char_count: 80,
		});

		const html = renderInline(view);
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
		expect(operationSupportsDetailed(operation, view)).toBe(true);
	});

	it("shares Introspection query facts and record previews", () => {
		const html = renderInline({
			...toolView("tool:introspection.query"),
			result_summary: "6 results",
			introspection: {
				dataset_label: "Operations",
				scope: "session",
				scope_label: "Session",
				result_count: 6,
				limit: 10,
				include_content: "summary",
				filters: [{ field: "operation_kind", value: "tool" }],
				reason: "inspect work",
				records: Array.from({ length: 6 }, (_, ordinal) => ({
					ordinal,
					value: { operation_id: `operation_${ordinal}` },
				})),
			},
		});

		expect(html).toContain("Operations");
		expect(html).toContain("6 results");
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
	});

	it.each<{tool: string; value: JsonValue; needle: string}>([
		{tool: "tool:web.fetch", value: {kind: "web.fetch", content_sha256: "INTERNAL_HASH", text: "Page line one\nPage line two", text_truncated: true}, needle: "Page line two"},
		{tool: "tool:web.search", value: {kind: "web.search", backend: "INTERNAL_BACKEND", results: [{title: "Readable source", url: "https://example.com", snippet: "Matching passage"}]}, needle: "Matching passage"},
		{tool: "mcp:demo.lookup", value: {kind: "mcp.tool_result", server_id: "INTERNAL_SERVER", body_kind: "structured", structured: {kind: "business", content_hash: "BUSINESS_HASH", answer: false}}, needle: "BUSINESS_HASH"},
	])("unwraps only the owned $tool envelope and retains its metadata in detail", ({tool, value, needle}) => {
		const view: OperationDetailView = {...toolView(tool), structured_value: value};
		const inline = renderInline(view), detailed = renderDetailed(view);
		expect(inline).toContain(needle);
		expect(inline).not.toContain("INTERNAL_");
		expect(detailed).toContain(needle);
		expect(detailed).toContain("<summary>Result metadata</summary>");
		expect(detailed).toContain("INTERNAL_");
		if (tool === "tool:web.fetch") { expect(inline).toContain("recorded excerpt"); expect(detailed).toContain("recorded excerpt"); }
	});

	const fetchedPage: OperationDetailView = {
		...toolView("tool:web.fetch"),
		ui_text: "Patagonia guide — https://example.com/patagonia",
		structured_value: {kind: "web.fetch", title: "Patagonia guide", requested_url: "https://example.com/p", final_url: "https://example.com/patagonia", text: "Torres del Paine opens in March.", text_truncated: false},
	};

	it("keeps the Classic fetch Dropdown as the UI text followed by the excerpt", () => {
		const html = renderInline(fetchedPage);
		expect(html).toBe(
			'<div class="inline-operation-body"><p class="structured-scalar">Patagonia guide — https://example.com/patagonia</p><div class="inline-structured-preview"><pre class="output-preview">Torres del Paine opens in March.</pre></div></div>',
		);
	});

	it("lays out a fetched page as title, source link and excerpt in Notebook", () => {
		const html = renderInline(fetchedPage, "notebook");
		expect(html).toBe(
			'<div class="inline-operation-body"><div class="web-fetch-page" data-testid="web-fetch-page"><p class="web-fetch-title">Patagonia guide</p><a class="web-fetch-source" href="https://example.com/patagonia" rel="noreferrer noopener" target="_blank">https://example.com/patagonia</a></div><div class="inline-structured-preview"><pre class="output-preview web-fetch-excerpt">Torres del Paine opens in March.</pre></div></div>',
		);
	});

	it.each<{name: string; value: JsonValue; uiText?: string; present: string[]; absent: string[]}>([
		{name: "no title", value: {kind: "web.fetch", title: null, final_url: "https://example.com/a", text: "Body"}, uiText: "https://example.com/a", present: ['href="https://example.com/a"', "web-fetch-excerpt"], absent: ["web-fetch-title", "structured-scalar"]},
		{name: "a non-http source", value: {kind: "web.fetch", title: "Local", final_url: "file:///etc/hosts", text: "Body"}, uiText: "Local — file:///etc/hosts", present: ['<code class="web-fetch-source">file:///etc/hosts</code>', "web-fetch-title"], absent: ["<a "]},
		{name: "a summary that is not the page UI text", value: {kind: "web.fetch", title: "T", final_url: "https://example.com", text: "Body"}, present: ["<pre class=\"output-preview\">Body</pre>"], absent: ["web-fetch-page", "web-fetch-excerpt"]},
		{name: "neither title nor source", value: {kind: "web.fetch", text: "Body only"}, uiText: "Fetched text", present: ["Fetched text", "Body only"], absent: ["web-fetch-page", "web-fetch-excerpt"]},
		{name: "an unrecognized envelope", value: {kind: "other", title: "Ignored", final_url: "https://example.com"}, uiText: "Ignored — https://example.com", present: ["Ignored — https://example.com"], absent: ["web-fetch-page"]},
	])("falls back to the Classic text in Notebook for a fetch result with $name", ({value, uiText, present, absent}) => {
		const html = renderInline({...toolView("tool:web.fetch"), ui_text: uiText, structured_value: value}, "notebook");
		for (const needle of present) expect(html).toContain(needle);
		for (const needle of absent) expect(html).not.toContain(needle);
	});

	it("keeps a saved Skill resource truncation warning beside the body", () => {
		const view: OperationDetailView = {...toolView("tool:skill.resource.read"), ui_text: "Retained prefix", structured_value: {kind: "skill.resource_read", truncated: true, preview: "Retained prefix"}, skill: {skill_action: "resource_read", skill_name: "demo"}};
		for (const html of [renderInline(view), renderDetailed(view)]) {
			expect(html).toContain("skill resource was truncated");
			expect(html.indexOf("recorded excerpt")).toBeLessThan(html.indexOf("<summary>Result metadata</summary>") === -1 ? html.length : html.indexOf("<summary>Result metadata</summary>"));
		}
	});

	it("prioritizes a generic result over large input and integrity metadata", () => {
		const view: OperationDetailView = {
			...toolView("tool:skill.resource.read"),
			input_value: { body: "i".repeat(5000) },
			ui_text: "Read inventory\nCompare quantities\nVerified: false",
			structured_value: { revision: "saved metadata" },
			skill: {skill_action: "resource_read", skill_name: "review", content_hash: "HASH_SHOULD_BE_FOLDED", mime: "text/plain"},
		};
		const inline = renderInline(view), detailed = renderDetailed(view);
		expect(inline).toContain("Compare quantities");
		expect(inline).toContain("false");
		expect(inline).not.toContain("HASH_SHOULD_BE_FOLDED");
		// A content hash is an internal identity; the detail page does not show it.
		expect(detailed).not.toContain("HASH_SHOULD_BE_FOLDED");
		expect(detailed.indexOf("Compare quantities")).toBeLessThan(detailed.indexOf(">Input</h3>"));
		expect(operationSupportsDetailed(detailDTO(view).operation, view)).toBe(true);
	});

	it.each([
		{
			name: "Skill",
			view: {
				...toolView("tool:skill.resource.read"),
				ui_text: "First instruction\nSecond instruction",
				skill: {
					skill_action: "resource_read" as const,
					skill_name: "frontend-review",
					content_hash:
						"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					mime: "text/markdown",
				},
			},
			needle: "First instruction\nSecond instruction",
		},
		{
			name: "MCP",
			view: {
				...toolView("mcp:demo.lookup"),
				content_ref_count: 2,
				mcp: {
					server_id: "demo-server",
					tool_name: "lookup",
					result_summary: "MCP completed",
				},
			},
			needle: "demo-server",
		},
	])("renders $name through the real Generic branch", ({ view, needle }) => {
		expect(renderInline(view)).toContain(needle);
	});
});

describe("DetailedOperationDetails boundaries", () => {
	it("renders Graph List as a flat record list without nested object markup", () => {
		const html = renderDetailed({
			...toolView("tool:graph.list"),
			structured_value: {
				graph_summaries: [
					{ graph_id: "graph_1", name: "One", status: "ready" },
					{ graph_id: "graph_2", name: "Two", status: "ready" },
				],
				total_count: 2,
			},
		});

		expect(html.match(/data-testid="graph-list-record"/g)).toHaveLength(2);
		expect(html).not.toContain('class="structured-record"');
	});

	it("renders Skill resource content only through the safe generic structured projection", () => {
		const html = renderDetailed({
			...toolView("tool:skill.resource.read"),
				ui_text: "First instruction\nSecond instruction",
			structured_value: { preview: "unique skill body" },
			skill: {
				skill_action: "resource_read",
			},
		});

		expect(html.match(/unique skill body/g)).toHaveLength(1);
	});

	it("keeps retained Generic materialization and precise omission evidence", () => {
		const html = renderDetailed({
			...toolView("tool:custom.large"),
			structured_value: { rows: [{ id: 1 }, { id: 2 }] },
			structured_value_omitted: true,
			structured_value_omitted_chars: 9_000,
			structured_value_omitted_records: 12,
		});

		expect(html).toContain("9000 characters omitted");
		expect(html).toContain("12 records omitted");
		expect(html).toContain("<dt>id</dt>");
		expect(html).not.toContain("json-tree");
	});

	it("renders Generic UI/result text omission evidence", () => {
		const uiText = renderDetailed({
			...toolView("tool:custom.ui-text"),
			ui_text: "PREFIX",
			ui_text_omitted: true,
			ui_text_omitted_chars: 4_000,
		});
		const resultSummary = renderDetailed({
			...toolView("tool:custom.summary"),
			result_summary: "SUMMARY PREFIX",
			result_summary_omitted: true,
			result_summary_omitted_chars: 17,
		});

		expect(uiText).toContain("PREFIX");
		expect(uiText).toContain("4000 characters omitted");
		expect(resultSummary).toContain("SUMMARY PREFIX");
		expect(resultSummary).toContain("17 characters omitted");
	});

	it("renders a distinct omitted Generic summary alongside UI text exactly once", () => {
		const html = renderDetailed({
			...toolView("tool:custom.simultaneous-text"),
			ui_text: "PRIMARY",
			result_summary: "SUMMARY PREFIX",
			result_summary_omitted: true,
			result_summary_omitted_chars: 17,
		});

		expect(html.match(/PRIMARY/g)).toHaveLength(1);
		expect(html.match(/SUMMARY PREFIX/g)).toHaveLength(1);
		expect(html).toContain("<strong>Summary: </strong>SUMMARY PREFIX");
		expect(html.match(/17 characters omitted/g)).toHaveLength(1);
	});

	it("deduplicates trim-equivalent Generic bodies while retaining summary omission evidence", () => {
		const html = renderDetailed({
			...toolView("tool:custom.identical-text"),
			ui_text: "SAME PREFIX",
			result_summary: " SAME PREFIX ",
			result_summary_omitted: true,
			result_summary_omitted_chars: 9,
		});

		expect(html.match(/SAME PREFIX/g)).toHaveLength(1);
		expect(html.match(/Result summary bounded/g)).toHaveLength(1);
		expect(html.match(/9 characters omitted/g)).toHaveLength(1);
	});

	it("deduplicates exact-identical Generic bodies while retaining both omission authorities", () => {
		const html = renderDetailed({
			...toolView("tool:custom.double-omitted-text"),
			ui_text: "SAME PREFIX",
			ui_text_omitted: true,
			ui_text_omitted_chars: 4,
			result_summary: "SAME PREFIX",
			result_summary_omitted: true,
			result_summary_omitted_chars: 9,
		});

		expect(html.match(/SAME PREFIX/g)).toHaveLength(1);
		expect(html.match(/UI text bounded/g)).toHaveLength(1);
		expect(html.match(/4 characters omitted/g)).toHaveLength(1);
		expect(html.match(/Result summary bounded/g)).toHaveLength(1);
		expect(html.match(/9 characters omitted/g)).toHaveLength(1);
	});

	it("puts Introspection payloads before collapsed coordinates and query details without losing values", () => {
		const html = renderDetailed({
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Tool invocations", scope: "current_flow_run", scope_label: "Current FlowRun",
				limit: 7, include_content: "preview", reason: "Audit exact reads",
				records: [{ ordinal: 0, value: {
					view_boundary: { kind: "event_snapshot", event_seq: 912 },
					tool_invocation_id: "invocation_exact", operation_id: "operation_exact",
					tool_id: "tool:file.read", outcome: "succeeded",
					input: { present: true, value_kind: "object", value: { path: "README.md" } },
					result: { present: true, value_kind: "object", value: { content: "ACTUAL FILE BODY", source: "authored source", operation_id: "payload field", empty: null, count: 0, ok: false } },
					future_field: "KEEP UNKNOWN",
				} }],
			},
		});
		expect(html.indexOf("README.md")).toBeLessThan(html.indexOf("invocation_exact"));
		expect(html.indexOf("ACTUAL FILE BODY")).toBeLessThan(html.indexOf("event_snapshot"));
		expect(html.indexOf("ACTUAL FILE BODY")).toBeLessThan(html.indexOf("Query details"));
		expect(html).toContain('<details class="operation-input-disclosure introspection-source"><summary>Record source and metadata</summary>');
		expect(html).toContain('<details class="operation-input-disclosure"><summary>Query details</summary>');
		for (const fact of ["912", "operation_exact", "value kind: object", "authored source", "payload field", "empty: null", "count: 0", "ok: false", "KEEP UNKNOWN", "Audit exact reads"]) expect(html).toContain(fact);
	});

	it("promotes the exact File Read path and preview while retaining ranges, options and unknown result fields", () => {
		const html = renderDetailed({
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Tool invocations", scope: "session", scope_label: "Session",
				records: [{ ordinal: 0, value: {
					tool_id: "tool:file.read", outcome: "success",
					input: { value_kind: "object", present: true, value: { max_bytes: 4096, path: "docs/exact.md", start_line: 4 } },
					result: { value_kind: "object", present: true, value: { summary: "READ SUMMARY", future_field: false, structured: { encoding: "utf8", path: "exact.md", preview: "UNMODIFIED FILE PREVIEW", truncated: true, range: { start_line: 4, end_byte: 512 }, sha256: "EXACT HASH", continuation: { start_byte: 512 } } } },
				} }],
			},
		});
		expect(html.indexOf("docs/exact.md")).toBeLessThan(html.indexOf("tool:file.read"));
		expect(html.indexOf("UNMODIFIED FILE PREVIEW")).toBeLessThan(html.indexOf("Record source and metadata"));
		expect(html).toContain("Content preview · Truncated");
		expect(html.match(/UNMODIFIED FILE PREVIEW/g)).toHaveLength(1);
		for (const fact of ["max bytes: 4096", "start line: 4", "end byte: 512", "EXACT HASH", "start byte: 512", "future field: false", "READ SUMMARY"]) expect(html).toContain(fact);
	});

	it("keeps Introspection validation visible and preserves scalar and unfamiliar records", () => {
		const html = renderDetailed({
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Operations", scope: "session", scope_label: "Session",
				validation: { status: "invalid", message: "BAD QUERY", path: "query.filter", message_omitted: true, message_omitted_chars: 2 },
				records: [{ ordinal: 0, value: [false, 0, null] }, { ordinal: 1, value: { future: { path: "unknown.txt", value: "KEEP VALUE" } } }],
			},
		});
		expect(html).toContain('role="alert">BAD QUERY (query.filter)');
		expect(html.indexOf("BAD QUERY")).toBeLessThan(html.indexOf("Query details"));
		for (const fact of ["1. false", "2. 0", "3. null", "unknown.txt", "KEEP VALUE", "2 characters omitted"]) expect(html).toContain(fact);
	});

	it("renders an omitted Introspection summary alongside records exactly once", () => {
		const html = renderDetailed({
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Operations",
				scope: "session",
				scope_label: "Session",
				records: [{ ordinal: 0, value: { operation_id: "operation_1" } }],
				result_summary: "RESULT PREFIX",
				result_summary_omitted: true,
				result_summary_omitted_chars: 5,
			},
		});

		expect(html).toContain("operation_1");
		expect(html.match(/RESULT PREFIX/g)).toHaveLength(1);
		expect(html).toContain("<strong>Summary:</strong> RESULT PREFIX");
		expect(html.match(/5 characters omitted/g)).toHaveLength(1);
	});

	it("labels an empty Introspection page with a usable continuation", () => {
		const view = {
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Model calls",
				scope: "session" as const,
				scope_label: "Session",
				result_count: 0,
				result_truncated: true,
				continuation_available: true,
				result_summary:
					"Loaded 0 model calls evidence item(s) (continuation available).",
				records: [],
			},
		};
		const detailed = renderDetailed(view);
		const inline = renderInline(view);
		expect(detailed).toContain(
			"More candidates remain; continue the query with its continuation cursor.",
		);
		expect(inline).toContain("0 results (continuation available)");
		expect(`${detailed}${inline}`).not.toContain("0 results (truncated)");
	});

	it("renders retained Introspection text omissions and one normalized materialization error", () => {
		const html = renderDetailed({
			...toolView("tool:introspection.query"),
			introspection: {
				dataset_label: "Operations",
				scope: "session",
				scope_label: "Session",
				reason: "REASON PREFIX",
				reason_omitted: true,
				reason_omitted_chars: 3,
				result_summary: "RESULT PREFIX",
				result_summary_omitted: true,
				result_summary_omitted_chars: 5,
				materialization_error: "EVIDENCE LOAD FAILED",
				materialization_error_omitted: true,
				materialization_error_omitted_chars: 7,
			},
		});

		expect(html).toContain("REASON PREFIX");
		expect(html).toContain("3 characters omitted");
		expect(html).toContain("RESULT PREFIX");
		expect(html).toContain("5 characters omitted");
		expect(html.match(/EVIDENCE LOAD FAILED/g)).toHaveLength(1);
		expect(html).toContain("7 characters omitted");
	});
});

function renderInline(view: OperationDetailView, theme?: "classic" | "notebook"): string {
	return renderToStaticMarkup(
		createElement(InlineOperationDetails, { data: detailDTO(view), theme }),
	);
}

function renderDetailed(view: OperationDetailView): string {
	return renderToStaticMarkup(
		createElement(OperationDetailBody, { data: detailDTO(view) }),
	);
}

function managedShellView(): Extract<OperationDetailView, { kind: "shell" }> & {
	process: NonNullable<Extract<OperationDetailView, { kind: "shell" }>["process"]>;
} {
	return {
		kind: "shell",
		tool_invocation_id: "tool_shell",
		tool_id: "tool:shell.exec",
		tool_kind: "shell",
		invocation_surface: "captain",
		operation_status: "finished",
		command: "python server.py",
		mode: "background",
		process_ref: "process_shell",
		process: {
			process_ref: "process_shell",
			origin_tool_invocation_id: "tool_shell",
			operation_status: "finished",
			outcome: "success",
			terminal: { kind: "exit", exit_code: 0, timed_out: false },
			created_at: "2026-09-11T00:00:00.000Z",
			updated_at: "2026-09-11T00:00:01.000Z",
			terminal_at: "2026-09-11T00:00:01.000Z",
		},
	};
}

function detailDTO(view: OperationDetailView): OperationDetailDTO {
	const operation = {
		view_boundary: { kind: "current_latest" },
		operation_id: `operation_${view.kind}`,
		operation_kind: normalizedOperationKind(view),
		tool_id: "tool_id" in view ? view.tool_id : undefined,
		operation_status: "finished",
		outcome: "success",
		title: "Operation",
		summary: "Operation completed.",
		target_ref: {
			kind: "operation",
			session_id: "session_1",
			operation_id: `operation_${view.kind}`,
		},
		provenance_refs: [],
		created_at: "2026-08-27T00:00:00.000Z",
		updated_at: "2026-08-27T00:00:01.000Z",
		terminal_at: "2026-08-27T00:00:01.000Z",
	} satisfies OperationDTO;
	return {
		status: "ok",
		session_id: "session_1",
		view_boundary: { kind: "current_latest" },
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: view.kind,
		view,
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		actions: [],
	};
}

function normalizedOperationKind(view: OperationDetailView): string {
	if (view.kind === "model_debug") return "model";
	if (view.kind === "typescript") return "typescript";
	if (view.kind === "shell") return "shell";
	if (view.kind === "generic") return view.operation_kind;
	return "tool";
}

function operationWithPresentation(
	view: OperationDetailView,
	ignoredPresentation: {
		record_count: number;
		line_count: number;
		char_count: number;
	},
): OperationDTO {
	return detailDTO(view).operation;
}

function toolView(
	toolId: string,
): Extract<OperationDetailView, { kind: "tool" }> {
	return {
		kind: "tool",
		tool_invocation_id: `invocation_${toolId}`,
		tool_id: toolId,
		tool_kind: "generic",
		invocation_surface: "captain",
		operation_status: "finished",
	};
}

function relativePath(relativePath: string) {
	return {
		value_kind: "relative" as const,
		is_absolute: false,
		inside_project: true,
		relative_path: relativePath,
	};
}
