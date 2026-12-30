import { createElement, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
	FlowRunPageDTO,
	NodeRunSummaryDTO,
} from "../../../../../server";
import type { GraphVisualNodeDTO } from "../../../../../graphCanvas";
import {
	DEFAULT_READ_TIMEOUT_MS,
	OPERATION_READ_TIMEOUT_MS,
	ReadRouteNetworkError,
	readClient,
} from "../../../../../webUI/data/readClient";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import { isBareWorkspaceFileReference } from "../../../../../webUI/components/markdownWorkspaceFileReferences";
import { openTypeScriptSourceTab, openVariableTab } from "../../../../../webUI/navigation/openTab";
import { SourceCodeViewer } from "../../../../../webUI/components/sourceCodeViewer";
import { GraphVariablePanel } from "../../../../../webUI/graphs/pageGraphDetails";
import { qk } from "../../../../../webUI/data/queryKeys";
import { GraphInspector } from "../../../../../webUI/graphs/pageGraphInspector";
import { nodeDetailOperationId, nodeRunDetails } from "../../../../../webUI/graphs/graphInspectorNodeRun";

describe("Graph execution drilldown", () => {
	const first: NodeRunSummaryDTO = {
		node_run_id: "attempt_1",
		graph_node_id: "node",
		attempt: 1,
		status: "succeeded",
		execution_state: "ran",
		has_error: false,
		created_at: "2026-09-11T00:00:00.000Z",
		pending_ai_node_user_message_count: 0,
		execution_operation_ref: {
			kind: "operation",
			session_id: "session",
			operation_id: "execution_1",
		},
	};
	const second: NodeRunSummaryDTO = {
		...first,
		node_run_id: "attempt_2",
		attempt: 2,
		status: "ready",
		execution_operation_ref: undefined,
	};

	it.each(["TypeScriptNode", "ToolNode", "ShellNode"] as const)(
		"exposes the successful %s operation action without a recent-operation entry",
		(nodeKind) => {
			const node = drilldownNode("attempt_1", nodeKind);
			const page = drilldownPage([first]);
			expect(nodeDetailOperationId(node, nodeRunDetails(page, node))).toBe(
				"execution_1",
			);
			expect(renderInspector(node, page)).toContain("Open operation");
		},
	);

	it("uses the exact overlay attempt even when a higher attempt exists", () => {
		const node = drilldownNode("attempt_1");
		const page = drilldownPage([
			first,
			{
				...second,
				execution_operation_ref: {
					kind: "operation",
					session_id: "session",
					operation_id: "execution_2",
				},
			},
		]);
		expect(nodeDetailOperationId(node, nodeRunDetails(page, node))).toBe(
			"execution_1",
		);
	});

	it.each(["attempt_2", "another_flow_attempt"])(
		"does not borrow an earlier target when selected NodeRun %s has none in this FlowRun",
		(nodeRunId) => {
			const node = drilldownNode(nodeRunId);
			const page = drilldownPage([first, second]);
			expect(
				nodeDetailOperationId(node, nodeRunDetails(page, node)),
			).toBeUndefined();
			expect(renderInspector(node, page)).not.toContain("Open operation");
		},
	);

	it("uses only the latest attempt when overlay identity is absent", () => {
		const node = drilldownNode();
		const firstPage = drilldownPage([first]);
		expect(
			nodeDetailOperationId(node, nodeRunDetails(firstPage, node)),
		).toBe("execution_1");
		const nextPage = drilldownPage([first, second]);
		expect(
			nodeDetailOperationId(node, nodeRunDetails(nextPage, node)),
		).toBeUndefined();
	});

	it("keeps the AINode Conversation action", () => {
		const node = drilldownNode("attempt_1", "AINode");
		const html = renderInspector(node, drilldownPage([first]));
		expect(html).toContain("Open conversation");
		expect(html).not.toContain("Open operation");
	});
});

function drilldownNode(
	nodeRunId?: string,
	nodeKind: GraphVisualNodeDTO["node_kind"] = "TypeScriptNode",
): GraphVisualNodeDTO {
	return {
		graph_node_id: "node",
		node_kind: nodeKind,
		label: "Successful execution",
		shape: "rectangle",
		target_ref: {
			kind: "flow_run",
			session_id: "session",
			flow_run_id: "flow",
		},
		scope_refs: [],
		runtime: {
			node_run_id: nodeRunId,
			execution_state: "ran",
			status: "succeeded",
		},
	};
}

function drilldownPage(nodes: NodeRunSummaryDTO[]): FlowRunPageDTO {
	return {
		status: "ok",
		kind: "flow_run",
		session_id: "session",
		flow_run_id: "flow",
		graph_id: "graph",
		graph_version_id: "snapshot",
		flow_status: "succeeded",
		created_at: "2026-09-11T00:00:00.000Z",
		updated_at: "2026-09-11T00:00:00.000Z",
		graph: {
			view: "flow_run",
			nodes: [],
			edges: [],
			variables: [],
			layout: {
				engine: "deterministic_layered",
				direction: "right",
				graph_hash: "hash",
				cache_key: "key",
				nodes: [],
			},
		},
		nodes,
		outputs: [],
		pending_ai_node_user_messages: [],
		actions: [],
		variables: [],
		guard_checks: [],
		guard_policy_decisions: [],
		active_operations: [],
		recent_operations: [],
		active_search_exhausted: true,
		recent_search_exhausted: true,
		node_results: [],
		output_node_emissions: [],
	};
}

function renderInspectorTree(element: ReactElement) {
	const client = new QueryClient();
	try {
		return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
	} finally {
		client.clear();
	}
}

function renderInspector(
	node: GraphVisualNodeDTO,
	runtime: FlowRunPageDTO,
): string {
	return renderInspectorTree(
		createElement(GraphInspector, {
			selection: { kind: "node", id: node.graph_node_id },
			node,
			nodes: [node],
			edges: [],
			flowRun: runtime,
			onOpenNodeRun: () => {},
			onClose: () => {},
		}),
	);
}

describe("Web detail surfaces", () => {
	function attemptsPage(statuses: ("failed" | "succeeded")[], message = "Disk full on branch B") {
		const runs = statuses.map((status, index): NodeRunSummaryDTO => ({
			node_run_id: `run_${index + 1}`, graph_node_id: "node", attempt: index + 1,
			status, execution_state: "ran", has_error: status === "failed",
			created_at: "2026-11-20T00:00:00Z", pending_ai_node_user_message_count: 0,
		}));
		const page = drilldownPage(runs);
		page.flow_status = "waiting_input";
		page.presentation = {
			graph_name: "Handled branch failure", graph_revision_no: 1, run_index: 1,
			input_requests: [], outputs: [], visits: [{
				visit_id: "visit", graph_node_id: "node", visit_no: 1, label: "Branch B",
				node_kind: "TypeScriptNode", status: statuses.at(-1)!, execution_state: "ran", summary: "",
				attempts: runs.map(run => ({ ...run, cause: "arrival", summary: "", symbol: run.status === "failed" ? "failed" : "done",
					detail_line: run.status, ...(run.status === "failed" ? { error: { kind: "runtime_exception", code: "runtime_exception", message: `${message} (${run.attempt})` } } : {}),
				})),
			}],
		};
		return page;
	}

	it("shows each handled failure in Attempts even after a successful attempt", () => {
		const html = renderInspector(drilldownNode(), attemptsPage(["failed", "failed", "succeeded"]));
		const attempts = html.match(/role="tabpanel" id="[^"]+-attempts-panel"[\s\S]*$/)?.[0];
		expect(attempts).toContain("Disk full on branch B (1)");
		expect(attempts).toContain("Disk full on branch B (2)");
		expect(attempts).not.toContain("Disk full on branch B (3)");
	});

	it("shows a handled failure as a result without requiring Flow recovery", () => {
		const html = renderInspector(drilldownNode("run_1"), attemptsPage(["failed"]));
		expect(html).toContain("Disk full on branch B (1)");
		expect(html).not.toContain("No result yet.");
	});

	it("keeps another attempt's error out of a selected successful attempt", () => {
		const page = attemptsPage(["failed", "succeeded"]), node = drilldownNode("run_2");
		const html = renderInspectorTree(createElement(GraphInspector, { selection: { kind: "node", id: "node" }, node, nodes: [node], edges: [], flowRun: page, selectedNodeRunId: "run_2", onClose() {} }));
		expect(html).not.toContain("Disk full on branch B");
		expect(html).not.toContain("inspector-attempt-error");
	});

	it("keeps the full long failure available on hover", () => {
		const reason = "The branch could not read the inventory file. ".repeat(20);
		const html = renderInspector(drilldownNode("run_1"), attemptsPage(["failed"], reason));
		expect(html).toContain(`title="${reason} (1)"`);
	});

	it.each(["pending", "running"] as const)("does not reveal a later failure at a %s playback step", state => {
		const page = attemptsPage(["failed"]), node = drilldownNode("run_1");
		const html = renderInspectorTree(createElement(GraphInspector, {
			selection: { kind: "node", id: "node" }, node, nodes: [node], edges: [], flowRun: page,
			selectedNodeRunId: "run_1", playback: state === "pending" ? "pending" : { node_run_id: "run_1", state: "running", status: "running", visit_no: 1 }, onClose() {},
		}));
		expect(html).not.toContain("Disk full on branch B");
	});

	it("shows a failed node's cause once when its recovery notice is already on the Graph", () => {
		const node = drilldownNode("failed_attempt");
		const runtime = drilldownPage([{node_run_id:"failed_attempt",graph_node_id:"node",attempt:1,status:"failed",execution_state:"ran",has_error:true,created_at:"2026-09-29T00:00:00Z",pending_ai_node_user_message_count:0}]);
		runtime.latest_error = {code:"supplier_unavailable",message:"Supplier unavailable"};
		runtime.recovery = {needed:true,status:"needs_recovery",target:{kind:"ainode_failure",producer_graph_node_id:"node",producer_node_run_id:"failed_attempt",producer_label:"Review supplier",conversation_id:"conversation",failed_graph_node_id:"node",failed_label:"Review supplier"},recommended_actions:[],can_resume:false,can_restart:false,can_cancel:false};
		const render = (recoveryNoticeVisible: boolean) => renderInspectorTree(createElement(GraphInspector, {selection:{kind:"node",id:"node"},node,nodes:[node],edges:[],flowRun: runtime,recoveryNoticeVisible,onClose:()=>{}}));
		expect(render(false)).toContain("Supplier unavailable");
		expect(render(true)).not.toContain("Supplier unavailable");
		expect(render(true)).toContain("Successful execution");
		expect(render(true)).toContain("Attempt");
	});
	it("uses Graph/name and immutable revision/node identities for detail tabs", () => {
		const fromTree = openVariableTab({
			graphId: "graph_1",
			variableName: "count / total",
		});
		const fromFlowRun = openVariableTab({
			graphId: "graph_1",
			variableName: "count / total",
			flowRunId: "flow_run_9",
		});
		expect(fromTree.id).toBe(fromFlowRun.id);
		expect(fromFlowRun.selectedFlowRunId).toBe("flow_run_9");
		const fromPreview = openVariableTab({
			graphId: "graph_1", variableName: "count / total", graphPreviewId: "preview_2",
		});
		expect(fromPreview.id).toBe(fromTree.id);
		expect({ ...fromFlowRun, ...fromPreview }).toMatchObject({ graphPreviewId: "preview_2", selectedFlowRunId: undefined });
		expect({ ...fromPreview, ...fromFlowRun }).toMatchObject({ graphPreviewId: undefined, selectedFlowRunId: "flow_run_9" });
		expect(
			openVariableTab({ graphId: "graph_2", variableName: "count / total" }).id,
		).not.toBe(fromTree.id);

		const preview = openTypeScriptSourceTab({
			graphNodeId: "node_1",
			graphPreviewId: "preview_1",
			title: "Source",
		});
		const samePreview = openTypeScriptSourceTab({
			graphNodeId: "node_1",
			graphPreviewId: "preview_1",
			title: "Renamed source",
		});
		const version = openTypeScriptSourceTab({
			graphNodeId: "node_1",
			graphVersionId: "version_1",
			title: "Source",
		});
		expect(preview.id).toBe(samePreview.id);
		expect(version.id).not.toBe(preview.id);
	});

	it.each(["new_variable", "changed_type"])("reads %s from its exact Preview without borrowing confirmed values", (variableName) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
		client.setQueryData(qk.graphPreview("session", "preview_2"), {
			status: "ok", graph_id: "graph_1", name: "Revised graph", revision_ordinal: 2,
			graph: { nodes: [], edges: [], variables: [{ name: variableName, type: "boolean", has_initial: true, initial: false, description: "Revised declaration", reader_graph_node_ids: [], writer_graph_node_ids: [] }] },
		});
		client.setQueryData(qk.graphVariable("session", "graph_1", variableName), {
			status: "ok", graph_name: "Old graph", variable_name: variableName,
			declaration: { type: "string", revision_ordinal: 1, description: "Old declaration" },
			current_value: { is_set: true, value_preview: { text: "OLD RUNTIME VALUE" } },
		});
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(GraphVariablePanel, {
			sessionId: "session", graphId: "graph_1", variableName, graphPreviewId: "preview_2", openTab: () => {},
		})));
		expect(html).toContain("Preview · V2");
		expect(html).toContain("Revised graph");
		expect(html).not.toContain("Revision 2");
		expect(html).toContain("boolean");
		expect(html).toContain("false");
		expect(html).not.toContain("Old declaration");
		expect(html).not.toContain("OLD RUNTIME VALUE");
		client.clear();
	});

	it.each([
		"jokes.md",
		"docs/foo.md",
		"docs/archive.tar.gz",
		"docs/guides/jokes.md",
		"packages/web/user%20guide.mdx",
		"docs/current/industry_rework/README.md#L13",
		"docs/guides/jokes.md#L1",
		"packages/web/user%20guide.mdx#L200",
	])("classifies safe Workspace-relative file reference %s", (reference) => {
		expect(isBareWorkspaceFileReference(reference)).toBe(true);
	});

	it.each([
		"/docs/foo.md",
		"https://example.com/file.md",
		"https%3A/example.com/file.md",
		"file:///workspace/docs/foo.md",
		"//example.com/file.md",
		"%2Fdocs/foo.md",
		"../foo.md",
		"./docs/foo.md",
		"docs/../foo.md",
		"docs/%2E%2E/foo.md",
		"docs/%252E%252E/foo.md",
		"docs\\foo.md",
		"docs/%5Cfoo.md",
		"docs/foo.md?raw=1",
		"docs/foo.md#section",
		"docs/foo.md#L0",
		"docs/foo.md#L01",
		"docs/foo.md#L-1",
		"docs/foo.md#L1.5",
		"docs/foo.md#L13-L15",
		"docs/foo.md#L13#other",
		"docs/foo.md#L13?raw=1",
		"docs/foo.md?raw=1#L13",
		"docs/foo.md%23L13",
		"docs/%2E%2E/foo.md#L13",
		"docs%2Ffoo.md#L13",
		"/docs/foo.md#L13",
		"file:///workspace/docs/foo.md#L13",
		"https://example.com/file.md#L13",
		"docs/foo.md%3Fraw=1",
		"docs/foo.md%23section",
		"docs/%ZZ/foo.md",
		"docs/%E0%A4%A.md",
		"docs//foo.md",
		"docs/./foo.md",
		"docs/.env",
		"docs/foo.",
		"docs/no-extension",
	])(
		"keeps unsafe or external file-shaped reference %s hardened",
		(reference) => {
			expect(isBareWorkspaceFileReference(reference)).toBe(false);
		},
	);

	it.each([false, true])("renders local line references as clickable viewer links without blocked labels (streaming=%s)", (streaming) => {
		const html = renderToStaticMarkup(createElement(MessageContent, {
			text: "[docs/current/industry_rework/README.md#L13](docs/current/industry_rework/README.md#L13) and [Design](docs/guides/jokes.md#L1)",
			streaming,
		}));
		expect(html).toContain("docs/current/industry_rework/README.md#L13");
		expect(html).toContain("Design");
		expect(html).not.toContain("[blocked]");
		expect(html).toContain('href="/ui?file=docs%2Fcurrent%2Findustry_rework%2FREADME.md&amp;line=13"');
		expect(html).toContain('href="/ui?file=docs%2Fguides%2Fjokes.md&amp;line=1"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html.match(/data-streamdown="link"/g)).toHaveLength(2);
	});

	it("routes safe nested Workspace files via hybrid browser-native and viewer links without false blocked labels", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: "[nested label](docs/foo.md), [diagram](sample-project/assets/diagram-1.svg) and [jokes.md](jokes.md) remain readable. The job was blocked earlier. [Docs](https://example.com/docs)",
			}),
		);
		expect(html).toContain("nested label");
		expect(html).not.toContain("nested label [blocked]");
		expect(html).toContain("jokes.md");
		expect(html).not.toContain("jokes.md [blocked]");
		expect(html).toContain("The job was blocked earlier.");
		expect(html).toContain('href="/ui?file=docs%2Ffoo.md"');
		expect(html).toContain('href="/workspace/files/sample-project/assets/diagram-1.svg"');
		expect(html).toContain('href="/ui?file=jokes.md"');
		expect(html).toContain(">Docs</a>");
		expect(html).toContain('href="https://example.com/docs"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html.match(/data-streamdown="link"/g)).toHaveLength(4);
		const incompleteHtml = renderToStaticMarkup(
			createElement(MessageContent, {
				text: "[Docs](https://exam",
				streaming: true,
			}),
		);
		expect(incompleteHtml).toContain("Docs");
		expect(incompleteHtml).not.toContain("<a ");
		expect(incompleteHtml).not.toContain("streamdown:incomplete-link");
	});

	it.each([
		"/docs/foo.md",
		"https://example.com/file.md",
		"//example.com/file.md",
		"docs/../foo.md",
		"docs\\foo.md",
		"docs/foo.md?raw=1",
		"docs/foo.md#section",
		"docs/foo.md#L0",
		"docs/foo.md#L13-L15",
		"docs/%2E%2E/foo.md#L13",
		"https://example.com/file.md#L13",
		"docs/%ZZ/foo.md",
	])(
		"leaves rejected reference %s on Streamdown's hardened path",
		(reference) => {
			const html = renderToStaticMarkup(
				createElement(MessageContent, { text: `[unsafe](${reference})` }),
			);
			expect(html).not.toContain('data-streamdown="inline-code"');
			expect(
				html.includes('data-streamdown="link"') || html.includes("[blocked]"),
			).toBe(true);
		},
	);

	it("renders exact raw source with shared copy, wrap, and fullscreen controls", () => {
		const source = "const fence = `literal`;\nreturn fence;";
		const html = renderToStaticMarkup(
			createElement(SourceCodeViewer, {
				code: source,
				language: "typescript",
			}),
		);
		expect(html).toContain("const fence = `literal`;");
		expect(html).toContain('data-streamdown="code-block"');
		expect(html).toContain('aria-label="Wrap code lines"');
		expect(html).toContain('aria-label="Open code fullscreen"');
		expect(html).toContain('data-streamdown="code-block-copy-button"');
		expect(html).toContain('data-source-code-theme="light"');

		const conversationHtml = renderToStaticMarkup(
			createElement(MessageContent, {
				text: "```typescript\nconst fence = `literal`;\n```",
			}),
		);
		expect(conversationHtml).toContain('data-source-code-theme="light"');
		expect(conversationHtml).not.toContain('data-source-code-theme="dark"');
	});
});

describe("bounded Operation reads", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each(["headers", "body"])("bounds general reads stalled at %s", async (phase) => {
		vi.useFakeTimers();
		let observedSignal: AbortSignal | undefined;
		globalThis.fetch = vi.fn((ignoredInput, init) => {
			const signal = init?.signal as AbortSignal;
			observedSignal = signal;
			if (phase === "headers") {
				return new Promise<Response>((ignoredResolve, reject) => {
					signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				});
			}
			return Promise.resolve(new Response(new ReadableStream({
				start(controller) {
					signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
				},
			})));
		}) as unknown as typeof fetch;
		const request = readClient.conversation("session_1", "conversation_1").catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS + 1);
		const failure = await request;
		expect(failure).toBeInstanceOf(ReadRouteNetworkError);
		expect((failure as ReadRouteNetworkError).code).toBe("timeout");
		expect(observedSignal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([408, 429, 500, 503])("rejects transient HTTP %s during general refresh", async (status) => {
		globalThis.fetch = vi.fn(async () => new Response('{"status":"unavailable"}', { status })) as unknown as typeof fetch;
		const failure = await readClient.conversation("session_1", "conversation_1").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ReadRouteNetworkError);
		expect((failure as ReadRouteNetworkError).code).toBe("http");
	});

	it("retains expected not-found DTOs on general reads", async () => {
		globalThis.fetch = vi.fn(async () => new Response('{"status":"not_found"}', { status: 404 })) as unknown as typeof fetch;
		await expect(readClient.conversation("session_1", "conversation_1")).resolves.toEqual({ status: "not_found" });
	});

	it("aborts a never-resolving Operation response at its deadline", async () => {
		let observedSignal: AbortSignal | undefined;
		globalThis.fetch = vi.fn((ignoredInput, init) => {
			observedSignal = init?.signal as AbortSignal;
			return new Promise<Response>((ignoredResolve, reject) => {
				observedSignal?.addEventListener("abort", () => {
					reject(new DOMException("aborted", "AbortError"));
				});
			});
		}) as unknown as typeof fetch;

		const failure = await readClient
			.operation("session_1", "operation_1", { timeoutMs: 5 })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ReadRouteNetworkError);
		expect((failure as ReadRouteNetworkError).code).toBe("timeout");
		expect(observedSignal?.aborted).toBe(true);
		expect(OPERATION_READ_TIMEOUT_MS).toBeGreaterThan(5);
	});

	it("passes caller cancellation through to fetch", async () => {
		globalThis.fetch = vi.fn((ignoredInput, init) => {
			const signal = init?.signal as AbortSignal;
			return new Promise<Response>((ignoredResolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new DOMException("aborted", "AbortError"));
				});
			});
		}) as unknown as typeof fetch;
		const controller = new AbortController();
		const request = readClient.operation("session_1", "operation_1", {
			signal: controller.signal,
			timeoutMs: 100,
		});
		controller.abort();
		const failure = await request.catch((error: unknown) => error);
		expect((failure as ReadRouteNetworkError).code).toBe("aborted");
	});

	it("preserves one fixed-S coordinate in every normalized detail URL", async () => {
		const paths: string[] = [];
		globalThis.fetch = vi.fn(async (input) => {
			paths.push(String(input));
			return new Response('{"status":"not_found"}', { status: 200 });
		}) as unknown as typeof fetch;
		await Promise.all([
			readClient.operation("session/a", "operation/a", {
				snapshotEventSeq: 42,
			}),
			readClient.artifact("session/a", "artifact/a", {
				snapshotEventSeq: 42,
			}),
			readClient.message("session/a", "message/a", {
				snapshotEventSeq: 42,
			}),
			readClient.command("session/a", "command/a", {
				snapshotEventSeq: 42,
			}),
		]);
		expect(paths.sort()).toEqual(
			[
				"/sessions/session%2Fa/operations/operation%2Fa?snapshot_event_seq=42",
				"/sessions/session%2Fa/artifacts/artifact%2Fa?snapshot_event_seq=42",
				"/sessions/session%2Fa/messages/message%2Fa?snapshot_event_seq=42",
				"/sessions/session%2Fa/commands/command%2Fa?snapshot_event_seq=42",
			].sort(),
		);
	});

	it("keeps the deadline active while the Operation response body is pending", async () => {
		globalThis.fetch = vi.fn((ignoredInput, init) => {
			const signal = init?.signal as AbortSignal;
			return Promise.resolve({
				ok: true,
				status: 200,
				text: () =>
					new Promise<string>((ignoredResolve, reject) => {
						signal.addEventListener("abort", () => {
							reject(new DOMException("aborted", "AbortError"));
						});
					}),
			} as Response);
		}) as unknown as typeof fetch;
		const failure = await readClient
			.operation("session_1", "operation_1", { timeoutMs: 5 })
			.catch((error: unknown) => error);
		expect((failure as ReadRouteNetworkError).code).toBe("timeout");
	});

	it.each([
		{
			name: "non-OK JSON",
			response: new Response('{"status":"not_found"}', { status: 404 }),
			code: "http",
		},
		{
			name: "invalid JSON",
			response: new Response("{", { status: 200 }),
			code: "invalid_json",
		},
	] as const)(
		"classifies $name Operation responses",
		async ({ response, code }) => {
			globalThis.fetch = vi.fn(async () => response) as unknown as typeof fetch;
			const failure = await readClient
				.operation("session_1", "operation_1", { timeoutMs: 100 })
				.catch((error: unknown) => error);
			expect((failure as ReadRouteNetworkError).code).toBe(code);
		},
	);
});
