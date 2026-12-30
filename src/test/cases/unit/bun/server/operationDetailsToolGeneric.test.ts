import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../../../../core";
import { materializeUserVisibleToolText } from "../../../../../server/operations/toolDetailMaterialization";
import {
	InlineOperationDetails,
	OperationDetailBody,
} from "../../../../../webUI/operations/operationDetailContent";

import type { AppServerContext, OperationDTO } from "../../../../../server";
import {
	operationCompactTarget,
	operationRowToDTO,
} from "../../../../../server/readModel/detailDtos";
import { operationSupportsDetailed } from "../../../../../webUI/operations/toolDisplayPolicy";
import { shellOperationDetailDTO, toolOperationDetailDTO } from "../../../../../server/operations/toolOperationDetailDtos";
import type {
	OperationDetailSource,
	ToolInvocationDetailSource,
} from "../../../../../server/readModel/detailDtos";

const TEXT_BOUNDARY_LENGTHS = [
	2_047, 2_048, 2_049, 15_999, 16_000, 16_001,
] as const;

describe("generic tool compact targets", () => {
	const context = { sessionId: "session_app_server" } as AppServerContext;

	it.each<{ toolId: string; input: JsonValue; target: string | undefined }>([
		{ toolId: "tool:web.search", input: { query: "  planetarium\nopening hours  " }, target: "planetarium opening hours" },
		{ toolId: "tool:web.fetch", input: { url: "https://example.com/visit" }, target: "https://example.com/visit" },
		{ toolId: "tool:skill.load", input: { name: "inventory" }, target: "inventory" },
		{ toolId: "tool:skill.resource.read", input: { name: "inventory", relative_path: "references/layout.md" }, target: "inventory · references/layout.md" },
		{ toolId: "tool:flow.variables.get", input: { name: "report", query: "totals" }, target: "report" },
		{ toolId: "tool:flow.variables.list", input: {}, target: undefined },
		{ toolId: "tool:graph.template.get", input: { id: "weekly_report" }, target: "weekly_report" },
		{ toolId: "tool:graph.template.save", input: { id: "weekly_report", title: "Weekly report" }, target: "Weekly report" },
		{ toolId: "tool:web.search", input: { query: "  " }, target: undefined },
		{ toolId: "tool:web.fetch", input: { url: null }, target: undefined },
	])("uses the recorded target for $toolId", ({ toolId, input, target }) => {
		expect(operationCompactTarget(context, { tool_id: toolId, input_json: input })).toBe(target);
	});

	it("bounds a long Web query without splitting a Unicode character", () => {
		const prefix = "a".repeat(236);
		const target = operationCompactTarget(context, {
			tool_id: "tool:web.search", input_json: { query: `${prefix}🌐 extended query` },
		});
		expect(target).toBe(`${prefix}...`);
	});
});

describe("server OperationDetail generic ToolDetail renderer", () => {
	it("projects saved Skill instructions as the readable body, exactly as saved", () => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:skill.load";
		invocation.input_json = { name: "demo" };
		const modelText = "# Instructions\n\n1. Read inventory.\n2. Report changes.\nhttps://example.com/?api_key=SECRET_SKILL_BODY";
		invocation.result_json = {ok: true, summary: "Loaded skill demo.", modelText, structured: {name: "demo", content_hash: "a".repeat(64)}};
		const context = {sessionId: "session_app_server"} as AppServerContext;
		const detail = toolOperationDetailDTO(context, operationRow(), operationDTO(), invocation);
		if (detail.view.kind !== "tool") throw new Error("Expected tool view");
		expect(detail.view.ui_text).toBe(materializeUserVisibleToolText(modelText).text);
		expect(detail.view.ui_text).toContain("Report changes.");
		expect(detail.view.ui_text).toBe(modelText);
		const html = renderToStaticMarkup(createElement(OperationDetailBody, {data: detail}));
		expect(html.indexOf("Report changes.")).toBeLessThan(html.indexOf("<summary>Result metadata</summary>"));
	});

	it.each(["graph", "flow", "query", "overview"])("routes saved %s behavioral results through actual rows and saved model text", (domain) => {
		const invocation = toolInvocationRow();
		invocation.tool_id = `tool:introspection.${domain}`;
		invocation.input_json = { view: domain === "overview" ? "overview" : "nodes", ...(domain === "flow" ? { current: true } : {}) };
		const data: JsonValue = domain === "overview" ? { workspace: { name: "Saved workspace", project_root: "/work/saved" } }
			: { items: [{ name: "Saved item", node_type: "AINode", status: "succeeded" }], returned: 1, complete: true };
		const structured = { kind: "introspection.result", domain, view: domain === "overview" ? "overview" : domain === "query" ? "tools" : "nodes", snapshot_event_seq: 43, data };
		const modelText = `Saved tool text\n  ${"actual line\n".repeat(2200)}saved-tail-marker`;
		invocation.result_json = { ok: true, summary: "Summary only", structured, modelText };
		const detail = toolOperationDetailDTO({ sessionId: "session_app_server" } as AppServerContext, operationRow(), operationDTO(), invocation);
		if (detail.view.kind !== "tool" || !detail.view.introspection) throw new Error("Expected Introspection view");
		expect(detail.view.introspection.result?.data).toEqual(data);
		expect(detail.view.introspection.model_text).toBe(modelText);
		if (domain === "flow") expect(detail.view.introspection.scope).toBe("current_flow_run");
		for (const renderer of [InlineOperationDetails, OperationDetailBody]) {
			const html = renderToStaticMarkup(createElement(renderer, { data: detail }));
			expect(html).not.toContain("detailed record");
			expect(html).toContain("saved-tail-marker");
			expect(html).toContain(domain === "overview" ? "Saved workspace" : "Saved item");
		}
	});

	it.each(["uiText", "summary"] as const)(
		"keeps materialized %s JSON readable at Dropdown and Detailed levels",
		(field) => {
			const context = { sessionId: "session_app_server" } as AppServerContext;
			const encoded = JSON.stringify({
				status: "complete",
				details: "x".repeat(17_000),
			});
			const materialized = materializeUserVisibleToolText(encoded);
			expect(materialized).toEqual({
				text: encoded.slice(0, 16_000),
				omitted: true,
				omittedChars: 1_034,
			});
			const invocation = toolInvocationRow();
			invocation.result_json = { ok: true, [field]: encoded };
			const detail = toolOperationDetailDTO(
				context,
				operationRow(),
				operationDTO(),
				invocation,
			);
			if (detail.view.kind !== "tool") throw new Error("Expected tool detail");
			const key = field === "uiText" ? "ui_text" : "result_summary";
			expect(detail.view[key]).toBe(materialized.text);
			expect(detail.view[`${key}_format`]).toBe("json");
			expect(detail.view.generic?.[`${key}_format`]).toBe("json");
			for (const renderer of [
				InlineOperationDetails,
				OperationDetailBody,
			]) {
				const html = renderToStaticMarkup(
					createElement(renderer, { data: detail }),
				);
				expect(html).toContain("status: complete");
				expect(html).toContain(`details: ${"x".repeat(128)}`);
				expect(html).not.toContain("{&quot;status&quot;");
				expect(html).not.toContain("&quot;details&quot;:");
				if (renderer === OperationDetailBody) {
					expect(html).toContain("1034 characters omitted");
					expect(html).toContain(
						"Additional structured detail is outside this preview.",
					);
					expect(html).toContain("x".repeat(15_968));
				}
			}
		},
	);

	it.each([
		"[Report](https://example.com)",
		"[1] explanation",
		"{placeholder} is required",
	])("preserves ordinary tool prose %s through DTO materialization", (text) => {
		const invocation = toolInvocationRow();
		invocation.result_json = { ok: true, uiText: text, summary: text };
		const detail = toolOperationDetailDTO(
			{ sessionId: "session_app_server" } as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);
		if (detail.view.kind !== "tool") throw new Error("Expected tool detail");
		expect(detail.view.ui_text_format).toBeUndefined();
		expect(detail.view.result_summary_format).toBeUndefined();
		for (const renderer of [InlineOperationDetails, OperationDetailBody]) {
			expect(
				renderToStaticMarkup(createElement(renderer, { data: detail })),
			).toContain(text);
		}
	});

	it.each([
		{ name: "success", exitCode: 0, timedOut: false, signal: null, kind: "exit", stdout: "26 passed\n", stderr: "" },
		{ name: "nonzero", exitCode: 2, timedOut: false, signal: null, kind: "exit", stdout: "", stderr: "unknown source\n" },
		{ name: "timeout", exitCode: null, timedOut: true, signal: "SIGTERM", kind: "timeout", stdout: "started\n", stderr: "timed out\n" },
	])("projects $name foreground Shell output without inventing a ShellProcess", (sample) => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:shell.exec";
		invocation.input_json = { command: "python3 -m pytest -q", mode: "foreground" };
		invocation.result_json = { ok: sample.exitCode === 0, summary: "Shell completed", structured: {
			mode: "foreground", exit_code: sample.exitCode, timed_out: sample.timedOut,
			signal: sample.signal, duration_ms: 20, stdout_preview: sample.stdout, stderr_preview: sample.stderr,
			stdout_bytes: sample.stdout.length, stderr_bytes: sample.stderr.length,
			stdout_truncated: false, stderr_truncated: false,
		} };
		const detail = shellOperationDetailDTO(contextWithoutSavedConsole(),
			operationRow(), operationDTO(), invocation, null);
		expect(detail.view).toMatchObject({ kind: "shell", foreground_result: {
			terminal: { kind: sample.kind }, duration_ms: 20,
			stdout: { text: sample.stdout, bytes: sample.stdout.length, truncated: false },
			stderr: { text: sample.stderr, bytes: sample.stderr.length, truncated: false },
		} });
		if (detail.view.kind !== "shell") throw new Error("Expected Shell view");
		expect(detail.view.process).toBeUndefined();
		expect(detail.view.process_ref).toBeUndefined();
		if (sample.exitCode !== null) expect(detail.view.foreground_result?.terminal).toMatchObject({ exit_code: sample.exitCode });
		for (const component of [OperationDetailBody, InlineOperationDetails]) {
			const html = renderToStaticMarkup(createElement(component, { data: detail }));
			if (sample.stdout) expect(html).toContain(sample.stdout.trim());
			if (sample.stderr) expect(html).toContain(sample.stderr.trim());
			expect(html).not.toContain("process_ref");
		}
	});

	it("bounds stored foreground Shell previews without rewriting them", () => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:shell.exec";
		invocation.input_json = { command: "read output", mode: "foreground" };
		invocation.result_json = { ok: true, summary: "Completed", structured: {
			mode: "foreground", exit_code: 0, timed_out: false,
			stdout_preview: `api_key=FOREGROUND_SECRET\n${"output ".repeat(10_000)}`,
			stdout_bytes: 70_040, stdout_truncated: true,
		} };
		const detail = shellOperationDetailDTO(contextWithoutSavedConsole(),
			operationRow(), operationDTO(), invocation, null);
		expect(JSON.stringify(detail)).toContain("api_key=FOREGROUND_SECRET");
		expect(detail.view).toMatchObject({ kind: "shell", foreground_result: { stdout: { truncated: true, omitted: true } } });
		const html = renderToStaticMarkup(createElement(InlineOperationDetails, { data: detail }));
		expect(html).toContain("Dropdown preview bounded");
		expect(html).toContain("tool result truncated");
		expect(operationSupportsDetailed(detail.operation, detail.view)).toBe(true);
	});

	it("does not expose a persisted legacy operation summary", () => {
		const row = {
			...operationRow(),
			summary:
				"LEGACY_RAW_OPERATION_SUMMARY /private/workspace secret command body",
		};

		const operation = operationRowToDTO(
			{ sessionId: "session_app_server" } as AppServerContext,
			row,
		);

		expect(operation.summary).toBe("Tool invocation completed successfully.");
		expect(JSON.stringify(operation)).not.toContain(
			"LEGACY_RAW_OPERATION_SUMMARY",
		);
		expect(JSON.stringify(operation)).not.toContain("/private/workspace");
		expect(JSON.stringify(operation)).not.toContain("secret command body");
	});

	it("exposes a registry-shaped generic ToolDetail subview", () => {
		const detail = toolOperationDetailDTO(
			{ sessionId: "session_app_server" } as AppServerContext,
			operationRow(),
			operationDTO(),
			toolInvocationRow(),
		);

		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			content_refs: ["content_custom_lookup"],
			view: {
				kind: "tool",
				renderer_hint: "generic",
				tool_invocation_id: "operation_custom_lookup",
				tool_id: "tool:custom.lookup",
				generic: {
					tool_detail_kind: "generic",
					renderer_hint: "generic",
					tool_invocation_id: "operation_custom_lookup",
					tool_id: "tool:custom.lookup",
					tool_kind: "builtin",
					invocation_surface: "tool_node",
					operation_status: "finished",
					outcome: "success",
					has_input: true,
					input: {
						value_kind: "object",
						key_count: 2,
						keys: ["payload", "query"],
						has_string_values: true,
					},
					result_ok: true,
					result_summary: "Looked up alpha.",
					ui_text: "Human-readable lookup result.",
					structured_keys: ["count", "kind", "payload", "ref"],
					has_structured: true,
					structured: {
						value_kind: "object",
						key_count: 4,
						keys: ["count", "kind", "payload", "ref"],
						has_string_values: true,
						has_number_values: true,
					},
					has_detail: true,
					detail: {
						value_kind: "object",
						key_count: 2,
						keys: ["debug", "policy_evidence"],
						has_object_values: true,
					},
					content_refs: ["content_custom_lookup"],
					content_ref_count: 1,
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain("secret-shell-deny-pattern");
		// Values are shown as recorded, including fields named payload or secret.
		expect(detail.view).toMatchObject({
			input_value: { payload: "secret generic input body" },
			structured_value: { payload: "secret generic structured body" },
			detail_value: { debug: { secret: "secret generic detail body" } },
		});
		expect(JSON.stringify(detail)).not.toContain("input_json");
		expect(JSON.stringify(detail)).not.toContain("structured_json");
		expect(JSON.stringify(detail)).not.toContain("detail_json");
	});

	it("retains near-limit Generic bodies and a non-empty sanitized prefix over the limit", () => {
		const context = {
			sessionId: "session_app_server",
			projectRoot: "/Users/test-user/private/project",
		} as AppServerContext;
		const near = toolInvocationRow();
		near.result_json = {
			ok: true,
			uiText: "u".repeat(3_000),
			structured: {
				rows: Array.from({ length: 5 }, (_, index) => ({
					index,
					body: `row-${index}-${"n".repeat(500)}`,
				})),
			},
		};
		const nearDetail = toolOperationDetailDTO(
			context,
			operationRow(),
			operationDTO(),
			near,
		);
		if (nearDetail.view.kind !== "tool")
			throw new Error("Expected Generic Tool detail.");
		expect(nearDetail.view.ui_text).toHaveLength(3_000);
		expect(nearDetail.view.ui_text_omitted).toBe(false);
		expect(nearDetail.view.structured_value_omitted).toBeUndefined();
		expect(JSON.stringify(nearDetail.view.structured_value)).toContain(
			"row-4-",
		);

		const over = toolInvocationRow();
		over.result_json = {
			ok: true,
			uiText: "v".repeat(20_000),
			structured: {
				rows: Array.from({ length: 240 }, (_, index) => ({
					index,
					body: `row-${index}-${"o".repeat(600)}`,
				})),
			},
		};
		const overDetail = toolOperationDetailDTO(
			context,
			operationRow(),
			operationDTO(),
			over,
		);
		if (overDetail.view.kind !== "tool")
			throw new Error("Expected Generic Tool detail.");
		expect(overDetail.view.ui_text).toHaveLength(16_000);
		expect(overDetail.view.ui_text_omitted).toBe(true);
		expect(overDetail.view.ui_text_omitted_chars).toBe(4_000);
		expect(overDetail.view.structured_value).toMatchObject({
			rows: expect.arrayContaining([expect.objectContaining({ index: 0 })]),
		});
		expect(overDetail.view.structured_value_omitted).toBe(true);
		expect(overDetail.view.structured_value_omitted_chars).toBeGreaterThan(0);
		expect(overDetail.view.structured_value_omitted_records).toBeGreaterThan(0);
		expect(
			JSON.stringify(overDetail.view.structured_value).length,
		).toBeLessThanOrEqual(64_000);
	});

	it.each(TEXT_BOUNDARY_LENGTHS)(
		"materializes a Generic result summary at the %i-character boundary",
		(length) => {
			const invocation = toolInvocationRow();
			invocation.result_json = {
				ok: true,
				summary: "s".repeat(length),
			};

			const detail = toolOperationDetailDTO(
				{ sessionId: "session_app_server" } as AppServerContext,
				operationRow(),
				operationDTO(),
				invocation,
			);
			if (detail.view.kind !== "tool")
				throw new Error("Expected Generic Tool detail.");
			const expectedLength = Math.min(length, 16_000);
			expect(detail.view.result_summary).toHaveLength(expectedLength);
			expect(detail.view.generic?.result_summary).toHaveLength(expectedLength);
			expect(detail.view.result_summary_omitted).toBe(
				length > 16_000 ? true : undefined,
			);
			expect(detail.view.result_summary_omitted_chars).toBe(
				length > 16_000 ? length - 16_000 : undefined,
			);
			expect(detail.view.generic?.result_summary_omitted).toBe(
				length > 16_000 ? true : undefined,
			);
		},
	);

	it.each(
		["reason", "result_summary"].flatMap((field) =>
			TEXT_BOUNDARY_LENGTHS.map((length) => ({ field, length })),
		),
	)(
		"materializes Introspection $field at the $length-character boundary",
		({ field, length }) => {
			const invocation = toolInvocationRow();
			invocation.tool_id = "tool:introspection.query";
			invocation.input_json = {
				query: { kind: "operations" },
				...(field === "reason" ? { reason: "r".repeat(length) } : {}),
			};
			invocation.result_json = {
				ok: true,
				summary:
					field === "result_summary" ? "s".repeat(length) : "Loaded evidence.",
				structured: { count: 0, truncated: false },
			};
			const detail = toolOperationDetailDTO(
				{ sessionId: "session_app_server" } as AppServerContext,
				operationRow(),
				operationDTO(),
				invocation,
			);
			if (detail.view.kind !== "tool" || !detail.view.introspection)
				throw new Error("Expected Introspection detail.");
			const view = detail.view.introspection;
			const expectedLength = Math.min(length, 16_000);
			const omitted = length > 16_000 ? true : undefined;
			const omittedChars = length > 16_000 ? length - 16_000 : undefined;
			if (field === "reason") {
				expect(view.reason).toHaveLength(expectedLength);
				expect(view.reason_omitted).toBe(omitted);
				expect(view.reason_omitted_chars).toBe(omittedChars);
			} else if (field === "result_summary") {
				expect(view.result_summary).toHaveLength(expectedLength);
				expect(view.result_summary_omitted).toBe(omitted);
				expect(view.result_summary_omitted_chars).toBe(omittedChars);
			}
		},
	);

	it("shows generic Tool paths, links and credential-shaped values exactly as recorded", () => {
		const invocation = toolInvocationRow();
		invocation.input_json = {
			path: "/Users/test-user/private/project/secret.txt",
			url: "https://example.com/public?access_token=TOPSECRET&view=full",
			nested: {
				authorization: "Bearer TOPSECRET2",
				public_url: "https://example.com/docs?view=full",
				note: "Saved /Users/test-user/private/project/nested.txt with api_key=TOPSECRET8 and Bearer TOPSECRET9",
				prose_basic: "Authorization: Basic TOPSECRET_BASIC TAIL_BASIC",
				prose_cookie:
					"Cookie: session=TOPSECRET_COOKIE_A; auth=TOPSECRET_COOKIE_B TAIL_COOKIE",
				prose_private_key:
					"Private-Key: TOPSECRET_PRIVATE_KEY TAIL_PRIVATE_KEY",
				prose_quoted: 'password="TOP SECRET QUOTED TAIL_QUOTED"',
				prose_single_quoted: "api_key='TOP SECRET SINGLE TAIL_SINGLE'",
				windows:
					"Copied C:\\Users\\test-user\\private\\windows.txt and \\\\server\\share\\unc.txt",
				files: {
					"/Users/test-user/private/project/map-posix.txt": { ok: true },
					"C:\\Users\\test-user\\private\\map-windows.txt": { ok: true },
					"\\\\server\\share\\map-unc.txt": { ok: true },
					"https://user:TOPSECRET14@example.com/map?token=TOPSECRET15": {
						ok: true,
					},
					api_key: "TOPSECRET16",
				},
			},
		};
		invocation.result_json = {
			ok: true,
			summary:
				"Saved /Users/test-user/private/project/summary.txt via https://example.com/result?api_key=TOPSECRET4",
			uiText:
				"Fetched https://example.com/public?access_token=TOPSECRET5&view=full to /Users/test-user/private/project/cache.txt",
			structured: {
				path: "/Users/test-user/private/result.txt",
				url: "https://user:password@example.com/result?api_key=TOPSECRET3&format=json",
				note: "Read /Users/test-user/private/project/structured.txt from https://user:TOPSECRET10@example.com/data?token=TOPSECRET11",
				"/Users/test-user/private/project/structured-key.txt": true,
			},
		};
		invocation.detail_json = {
			note: "Detail /Users/test-user/private/project/detail.txt secret=TOPSECRET12 via https://example.com/?signature=TOPSECRET13",
			"\\\\server\\share\\detail-key.txt": true,
		};
		invocation.error_json = {
			code: "adverse_generic_error",
			message:
				"Could not read /Users/test-user/private/project/error.txt from https://example.com/error?token=TOPSECRET6",
			reason:
				"Fallback /Users/test-user/private/project/reason.txt used access_token=TOPSECRET7",
		};

		const detail = toolOperationDetailDTO(
			{
				sessionId: "session_app_server",
				projectRoot: "/Users/test-user/private/project",
			} as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);
		// Nothing is shortened or masked: the page shows the values the tool recorded.
		expect(detail.view).toMatchObject({
			kind: "tool",
			result_summary: invocation.result_json.summary,
			ui_text: invocation.result_json.uiText,
			error: invocation.error_json,
			input_value: invocation.input_json,
			structured_value: invocation.result_json.structured,
			detail_value: invocation.detail_json,
			generic: {
				input_value: invocation.input_json,
				structured_value: invocation.result_json.structured,
			},
		});
		expect(JSON.stringify(detail)).not.toContain("[redacted]");
	});

	it("keeps malformed URL-shaped free strings verbatim", () => {
		const invocation = toolInvocationRow();
		invocation.input_json = {
			note: "Malformed https://test-user:TOPSECRET_MALFORMED_1@[bad/path and //test-peer:TOPSECRET_PROTOCOL_RELATIVE@example.com/path",
			authority: "Authorization=Basic TOPSECRET_EQUALS TAIL_EQUALS",
		};
		invocation.result_json = {
			ok: true,
			summary: "Malformed https://[bad]/?access_token=TOPSECRET_MALFORMED_2",
			structured: {
				note: "Malformed https://user:TOPSECRET_MALFORMED_3@[bad]/result",
			},
		};
		invocation.detail_json = {
			note: "Malformed https://[bad]/?api_key=TOPSECRET_MALFORMED_4",
		};

		const detail = toolOperationDetailDTO(
			{
				sessionId: "session_app_server",
				projectRoot: "/Users/test-user/private/project",
			} as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);
		expect(detail.view).toMatchObject({
			input_value: invocation.input_json,
			result_summary: invocation.result_json.summary,
			structured_value: invocation.result_json.structured,
			detail_value: invocation.detail_json,
		});
		expect(JSON.stringify(detail)).not.toContain("[malformed URL omitted]");
	});

	it.each([
		{ label: "current", toolKind: "mcp" as const },
		{ label: "legacy tool-id", toolKind: "builtin" as const },
	])(
		"shows $label MCP typed metadata as recorded without changing content refs",
		({ toolKind }) => {
			const invocation = toolInvocationRow();
			invocation.tool_kind = toolKind;
			invocation.tool_id = "mcp:github.issues.search";
			invocation.result_json = {
				ok: false,
				summary:
					"MCP saved /Users/test-user/private/project/mcp-summary.txt with token=TOPSECRET_MCP_1",
				contentRefs: ["content_mcp_safe"],
				structured: {
					server_id:
						"provider /Users/test-user/private/project/mcp-server.txt api_key=TOPSECRET_MCP_2",
					tool_name:
						"https://user:TOPSECRET_MCP_3@example.com/tool?access_token=TOPSECRET_MCP_4",
					kind: "kind /Users/test-user/private/project/mcp-kind.txt secret=TOPSECRET_MCP_5",
					items_ref: "content_mcp_safe",
					"https://user:TOPSECRET_MCP_6@example.com/key?token=TOPSECRET_MCP_7": true,
				},
			};
			invocation.error_json = {
				code: "mcp_failure",
				message:
					"MCP failed at \\\\server\\share\\mcp-error.txt with Bearer TOPSECRET_MCP_8",
			};

			const detail = toolOperationDetailDTO(
				{
					sessionId: "session_app_server",
					projectRoot: "/Users/test-user/private/project",
				} as AppServerContext,
				operationRow(),
				operationDTO(),
				invocation,
			);
			expect(detail.view).toMatchObject({
				kind: "tool",
				mcp: {
					server_id: "provider /Users/test-user/private/project/mcp-server.txt api_key=TOPSECRET_MCP_2",
					tool_name:
						"https://user:TOPSECRET_MCP_3@example.com/tool?access_token=TOPSECRET_MCP_4",
					result_summary: "MCP saved /Users/test-user/private/project/mcp-summary.txt with token=TOPSECRET_MCP_1",
					structured_kind: "kind /Users/test-user/private/project/mcp-kind.txt secret=TOPSECRET_MCP_5",
					structured_keys: expect.arrayContaining(["items_ref"]),
					content_ref_fields: [
						{
							field_name: "items_ref",
							content_ref: "content_mcp_safe",
							role: "mcp.tool.result.items",
						},
					],
					content_refs: ["content_mcp_safe"],
					error_code: "mcp_failure",
					error_message: "MCP failed at \\\\server\\share\\mcp-error.txt with Bearer TOPSECRET_MCP_8",
				},
			});
		},
	);

	it("projects readable introspection intent without exposing runtime identities", () => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:introspection.query";
		invocation.input_json = {
			query: {
				kind: "tool_invocations",
				filter: {
					after_event_seq: 390,
					tool_id: "tool:file.update",
					flow_run_id: "flow_run_secret_identity",
				},
			},
			limit: 10,
			include_content: "preview",
			reason: "Audit the accessibility repair file modifications.",
		};
		invocation.result_json = {
			ok: true,
			summary: "Loaded 3 tool invocations evidence item(s).",
			structured: {
				count: 3,
				truncated: false,
				evidence_truncated: true,
				secret_evidence: "raw introspection evidence",
			},
		};

		const detail = toolOperationDetailDTO(
			{ sessionId: "session_app_server" } as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);

		if (detail.view.kind !== "tool") throw new Error("Expected tool detail");
		expect(detail.view.introspection).toEqual({
				reason: "Audit the accessibility repair file modifications.",
				query_kind: "tool_invocations",
				dataset_label: "Tool invocations",
				scope: "selected_flow_run",
				scope_label: "Selected FlowRun",
				filters: [
					{ field: "tool_id", value: "tool:file.update" },
					{ field: "after_event_seq", value: 390 },
				],
				limit: 10,
				include_content: "preview",
				result_summary: "Loaded 3 tool invocations evidence item(s).",
		});
		expect(JSON.stringify(detail)).not.toContain("flow_run_secret_identity");
	});

	it("normalizes current-FlowRun scope and invalid query diagnostics without reason-as-title", () => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:introspection.query";
		invocation.input_json = {
			query: {
				kind: "flow_variables",
				filter: { flow_run: { type: "flow_run", scope: "current" } },
			},
			reason: "Explain why the counter changed.",
		};
		invocation.result_json = {
			ok: false,
			summary: "The query filter is invalid.",
			error: {
				code: "invalid_tool_input",
				message: "$.query.filter.status is not allowed.",
				retryable: false,
			},
		};
		const compact = operationCompactTarget(
			{ sessionId: "session_app_server" } as AppServerContext,
			invocation,
		);
		expect(compact).toBe("Flow variables · current FlowRun");
		expect(compact).not.toContain("Explain why");

		const detail = toolOperationDetailDTO(
			{ sessionId: "session_app_server" } as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);
		expect(detail.view).toMatchObject({
			kind: "tool",
			introspection: {
				dataset_label: "Flow variables",
				scope: "current_flow_run",
				scope_label: "Current FlowRun",
				reason: "Explain why the counter changed.",
				validation: {
					status: "invalid",
					code: "invalid_tool_input",
					message: "$.query.filter.status is not allowed.",
					path: "$.query.filter.status",
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain("sqlite");
		expect(JSON.stringify(detail)).not.toContain("flow_variables table");
	});

	it("shows Introspection reason and filter strings as recorded", () => {
		const invocation = toolInvocationRow();
		invocation.tool_id = "tool:introspection.query";
		invocation.input_json = {
			query: {
				kind: "session_summary",
				filter: {
					relative_path:
						"/Users/test-user/private/project/a.txt?token=TOPSECRET_INTROSPECTION_4",
					tool_name:
						"Read C:\\Users\\test-user\\private\\b.txt with Bearer TOPSECRET_INTROSPECTION_5",
					skill_name: "https://example.com/?api_key=TOPSECRET_INTROSPECTION_6",
					graph_node_id: "\\\\private-server\\share\\c.txt",
				},
			},
			reason:
				"Inspect /Users/test-user/private/project/introspection.txt with token=TOPSECRET_INTROSPECTION_1",
		};
		invocation.result_json = {
			ok: true,
			summary: "Loaded session summary.",
			structured: { count: 1 },
		};
		const detail = toolOperationDetailDTO(
			{
				sessionId: "session_app_server",
				projectRoot: "/Users/test-user/private/project",
			} as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);
		expect(detail.view).toMatchObject({
			kind: "tool",
			introspection: {
				reason: invocation.input_json.reason,
			},
		});
	});
});

/** A context whose database has no saved console output, as for a record from before it existed. */
function contextWithoutSavedConsole(): AppServerContext {
	return {
		sessionId: "session_app_server",
		db: { sqlite: { prepare: () => ({ get: () => undefined }) } },
	} as unknown as AppServerContext;
}

function operationRow(): OperationDetailSource {
	return {
		operation_id: "operation_custom_lookup",
		operation_kind: "tool",
		operation_status: "finished",
		outcome: "success",
		created_at: "2026-05-20T00:59:59.000Z",
		started_at: "2026-05-20T00:59:59.000Z",
		updated_at: "2026-05-20T01:00:00.000Z",
		terminal_at: "2026-05-20T01:00:00.000Z",
	};
}

function operationDTO(): OperationDTO {
	return {
		view_boundary: { kind: "current_latest" },
		operation_id: "operation_custom_lookup",
		operation_kind: "tool",
		operation_status: "finished",
		outcome: "success",
		title: "Tool",
		summary: "Looked up alpha.",
		target_ref: {
			kind: "operation",
			session_id: "session_app_server",
			operation_id: "operation_custom_lookup",
		},
		provenance_refs: [],
		created_at: "2026-05-20T00:59:59.000Z",
		started_at: "2026-05-20T00:59:59.000Z",
		updated_at: "2026-05-20T01:00:00.000Z",
		terminal_at: "2026-05-20T01:00:00.000Z",
	};
}

function toolInvocationRow(): ToolInvocationDetailSource {
	return {
		tool_invocation_id: "operation_custom_lookup",
		operation_id: "operation_custom_lookup",
		tool_kind: "builtin",
		tool_id: "tool:custom.lookup",
		invocation_surface: "tool_node",
		operation_status: "finished",
		outcome: "success",
		input_json: {
			query: "alpha",
			payload: "secret generic input body",
		},
		result_json: {
			ok: true,
			summary: "Looked up alpha.",
			uiText: "Human-readable lookup result.",
			contentRefs: ["content_custom_lookup"],
			structured: {
				kind: "custom.lookup",
				count: 1,
				ref: "item_1",
				payload: "secret generic structured body",
			},
		},
		operation_artifact_ids: [],
		operation_artifacts_truncated: false,
		source_kind: "direct_turn",
		detail_json: {
			policy_evidence: {
				kind: "tool_argument_policy_evidence",
				read_only: true,
				parallel_safe: true,
				policy: {
					id: "policy_full_auto",
					profile: "full_auto",
				},
				argument_keys: ["query"],
			},
			debug: {
				secret: "secret generic detail body",
			},
		},
		created_at: "2026-05-20T00:59:59.000Z",
		updated_at: "2026-05-20T01:00:00.000Z",
		terminal_at: "2026-05-20T01:00:00.000Z",
	};
}
