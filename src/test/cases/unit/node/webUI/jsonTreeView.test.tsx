import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { JsonTreeView, parseJsonTreeText } from "../../../../../webUI/components/jsonTreeView";
import { SourceCodeViewer } from "../../../../../webUI/components/sourceCodeViewer";
import { VariableValueContent, VariableValueView } from "../../../../../webUI/components/variableValueView";
import { qk } from "../../../../../webUI/data/queryKeys";
import { FlowRunOutputBody } from "../../../../../webUI/flowRuns/flowRunPresentation";

describe("read-only JSON tree", () => {
	it("starts at one level and exposes branch and whole-tree controls", () => {
		const html = renderToStaticMarkup(createElement(JsonTreeView, {
			value: { progress: { round: 4, retry: 3 }, files: ["report.md"] },
		}));
		expect(html).toContain("Expand all");
		expect(html).toContain("Collapse all");
		expect(html).toContain('aria-label="Collapse root"');
		expect(html).toContain('aria-label="Expand progress"');
		expect(html).toContain("progress");
		expect(html).not.toContain('class="json-tree-key">round');
	});

	it("uses a tree only for complete valid JSON, leaving partial text intact", () => {
		const complete = renderToStaticMarkup(createElement(SourceCodeViewer, {
			code: '{"result":{"ok":true}}', language: "json",
		}));
		expect(complete).toContain('class="json-document-viewer"');
		expect(complete).toContain("View source");
		expect(complete).toContain('aria-label="Expand result"');
		const partial = renderToStaticMarkup(createElement(SourceCodeViewer, {
			code: '{"result":{"ok":true}}', language: "json", incomplete: true,
		}));
		expect(partial).not.toContain("json-tree");
		expect(parseJsonTreeText('{"missing":')).toBeUndefined();
	});

	it("escapes user values instead of interpreting them as HTML", () => {
		const html = renderToStaticMarkup(createElement(JsonTreeView, {
			value: { value: "</script><script>alert(1)</script>" },
		}));
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("<script>");
	});

	it("recognizes a JSON object stored inside a complete string value", () => {
		const text = JSON.stringify('{"stage":{"done":true}}');
		const html = renderToStaticMarkup(createElement(VariableValueContent, { text, complete: true }));
		expect(html).toContain('aria-label="Variable JSON value (string read as JSON)"');
		expect(html).toContain("string · JSON");
		expect(html).toContain('aria-label="Expand stage"');
	});

	it("shows the empty string, null and unset as distinct markers, apart from text that says the same", () => {
		const marker = (text: string) => renderToStaticMarkup(createElement(VariableValueContent, { text, complete: true }));
		expect(marker('""')).toContain('data-value-marker="empty"');
		expect(marker("null")).toContain('data-value-marker="null"');
		expect(marker('"(empty)"')).not.toContain("data-value-marker");
		expect(marker('"null"')).not.toContain("data-value-marker");
		const tree = renderToStaticMarkup(createElement(JsonTreeView, { value: { a: "", b: null, c: "text" } }));
		expect(tree).toContain('data-value-marker="empty"');
		expect(tree).toContain('data-value-marker="null"');
		expect(tree).toContain('<span class="json-tree-value string">text</span>');
	});

	it("prefers a current FlowRun preview over disabled cached full content", () => {
		const client = new QueryClient();
		client.setQueryData(qk.graphVariableContent("session", "graph", "state", "run"), '{"count":1}');
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
			createElement(VariableValueView, {
				sessionId: "session", graphId: "graph", variableName: "state", loadFull: false,
				value: { flow_run_id: "run", is_set: true, value_kind: "object",
					value_preview: { text: '{"count":2}', truncated: false },
					value_content_url: "/sessions/session/flow-runs/run/variables/state/content" },
			})));
		expect(html).toContain('class="json-tree-value number">2</span>');
		expect(html).not.toContain('class="json-tree-value number">1</span>');
	});

	it("shows FlowRun result data with the shared value markers, unwrapping a JSON string once", () => {
		const body = (data: unknown) => renderToStaticMarkup(createElement(FlowRunOutputBody, {
			text: `Done.\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``, nodeKind: "AINode",
		}));
		expect(body("")).toContain('data-value-marker="empty"');
		expect(body("")).not.toContain("&quot;&quot;");
		expect(body(null)).toContain('data-value-marker="null"');
		// The literal strings "null" and "(empty)" are ordinary text, not markers.
		expect(body("null")).not.toContain("data-value-marker");
		expect(body("(empty)")).not.toContain("data-value-marker");
		const nested = body('{"inner":"{\\"deep\\":1}"}');
		expect(nested).toContain("value-string-json");
		expect(nested).toContain('aria-label="Result data JSON (string read as JSON)"');
	});
});
