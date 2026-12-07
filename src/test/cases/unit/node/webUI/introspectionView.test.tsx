import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { IntrospectionToolDetailView } from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import {
	IntrospectionResultView,
	introspectionRowTab,
} from "../../../../../webUI/operations/introspectionView";

type Behavioral = NonNullable<IntrospectionToolDetailView["result"]>;
function behavioral(
	domain: Behavioral["domain"],
	view: string,
	data: JsonValue,
): Behavioral {
	return { domain, view, data, snapshot_event_seq: 71 };
}
function render(value: Behavioral, modelText?: string) {
	return renderToStaticMarkup(
		createElement(IntrospectionResultView, {
			view: {
				result: value,
				model_text: modelText,
				dataset_label: value.view,
				scope: "session",
				scope_label: "Session",
			},
		}),
	);
}
const list = (...items: JsonValue[]) => ({
	items,
	returned: items.length,
	complete: true,
});

describe("Behavioral Introspection presentation", () => {
	it.each([
		[-1, "-1ms"], [0, "0ms"], [999, "999ms"], [1000, "1.0s"],
		[9999, "10.0s"], [10000, "10s"], [Number.NaN, "NaNs"],
		[Number.POSITIVE_INFINITY, "Infinitys"], ["1000", "1000"],
	] as const)("preserves Duration formatting for %s", (durationMs, expected) => {
		const html = render(behavioral("query", "tools", list({ duration_ms: durationMs })));
		expect(html).toContain('<th scope="col">Duration</th>');
		expect(html).toContain(`>${expected}</span>`);
	});
	it.each([
		["query", "operations", "occurred_at"], ["query", "operations", "created_at"],
		["query", "operations", "started_at"], ["query", "conversations", "latest_activity_at"],
		["query", "conversations", "updated_at"], ["flow", "outputs", "published_at"],
		["flow", "outputs", "created_at"],
	] as const)("formats every candidate time key in %s/%s: %s", (domain, view, key) => {
		const value = "2026-11-13T01:02:03.000Z";
		const html = render(behavioral(domain, view, list({ [key]: value })));
		expect(html).toContain(`<time dateTime="${value}" title="${value}">`);
		const numeric = render(behavioral(domain, view, list({ [key]: 123 })));
		expect(numeric).not.toContain("<time");
		expect(numeric).toContain('class="introspection-cell-value">123</span>');
	});
	it("limits status formatting to Status, Captain and Working state columns", () => {
		const tools = render(behavioral("query", "tools", list({ status: "custom_state" })));
		expect(tools).toContain("<td><span>custom state</span></td>");
		const agents = render(behavioral("query", "agents", list({ work_status: "custom_state", lifecycle: "custom_state" })));
		expect(agents).toContain("<td><span>custom state</span></td>");
		expect(agents).toContain('class="introspection-cell-value">custom_state</span>');
		const conversations = render(behavioral("query", "conversations", list({ owner_kind: "custom_state", lifecycle: "custom_state" })));
		expect(conversations.match(/class="introspection-cell-value">custom_state<\/span>/g)).toHaveLength(2);
		const overview = render(behavioral("overview", "overview", { session: { captain_status: "custom_state", root: { work_status: "other_state" } } }));
		expect(overview).toContain("<dd><span>custom state</span></dd>");
		expect(overview).toContain("<dd><span>other state</span></dd>");
	});
	it.each([
		[{ value: "first\n  choice", summary: "ignored" }, "first choice"],
		[{ summary: "second\n  choice", preview: "ignored" }, "second choice"],
		[{ preview: "third\n  choice", reason: "ignored" }, "third choice"],
		[{ reason: "last\n  choice" }, "last choice"],
		[{ value: false, summary: "ignored" }, "false"],
		[{ value: 0, summary: "ignored" }, "0"],
		[{ value: null, summary: "ignored" }, "null"],
		[{ value: "", summary: "ignored" }, "&quot;&quot;"],
	] as const)("keeps compact Summary/Result precedence for %j", (value, expected) => {
		for (const [domain, view, key] of [["query", "conversations", "summary"], ["query", "tools", "result"]] as const) {
			const html = render(behavioral(domain, view, list({ [key]: value })));
			expect(html).toContain(`>${expected}</span>`);
			expect(html).not.toContain("ignored");
			expect(html).not.toContain("<time");
		}
	});
	it("only overrides finished Status with a string outcome and retains Result error fallbacks", () => {
		const html = render(behavioral("query", "tools", list(
			{ operation_status: "finished", outcome: "custom_outcome" },
			{ operation_status: "running", outcome: "ignored_outcome" },
			{ operation_status: "finished", outcome: 0 },
		)));
		expect(html).toContain(">custom outcome</span>");
		expect(html).toContain(">running</span>");
		expect(html).toContain(">finished</span>");
		expect(html).not.toContain("ignored outcome");
		const errors: JsonValue[] = ["saved reason", { message: "saved reason", reason: "ignored" }, { reason: "saved reason", code: "ignored" }, { code: "saved reason" }, { available: true, value: { message: "saved reason" } }];
		for (const error of errors) {
			const result = render(behavioral("query", "tools", list({ error })));
			expect(result).toContain('<th scope="col">Result</th>');
			expect(result).toContain("saved reason");
			expect(result).not.toContain("ignored");
		}
		const explicit = render(behavioral("query", "tools", list({ result: false, error: "hidden reason" })));
		expect(explicit).toContain(">false</span>");
		expect(explicit).not.toContain("hidden reason");
		expect(render(behavioral("query", "tools", list({ error: { available: false, value: "hidden reason" } })))).not.toContain('<th scope="col">Result</th>');
	});
	it("keeps Value content full width, Output disclosure, and non-summary whitespace", () => {
		const html = render(behavioral("flow", "outputs", list({ name: "Saved output", value: { available: true, value: "first line\n  second line" } })));
		expect(html).toContain("Content below");
		expect(html).toContain('colSpan="3"');
		expect(html).toContain("first line\n  second line");
		expect(html).not.toContain("<summary>Output content</summary>");
		const compact = render(behavioral("flow", "outputs", list({ value: false })));
		expect(compact).toContain('<details class="introspection-output-content" open=""><summary>Output content</summary>');
		expect(compact).toContain(">false</span>");
		const ordinary = render(behavioral("query", "tools", list({ result: "first line\n  second line" })));
		expect(ordinary).toContain("first line\n  second line");
		expect(ordinary).not.toContain("<time");
	});
	it("preserves shared navigation priorities before domain-specific coordinates", () => {
		const coordinates = { name: "Exact row", operation_id: "saved-operation", conversation_id: "conversation", graph_id: "row-graph", graph_version_id: "row-version", graph_preview_id: "row-preview", flow_run_id: "row-flow", graph_node_id: "node", node_run_id: "visit" };
		expect(introspectionRowTab({ ...coordinates, artifact: { artifact_id: "image", name: "Saved image" } }, behavioral("query", "tools", {}))).toMatchObject({ kind: "artifact", artifactId: "image", title: "Saved image", snapshotEventSeq: 71 });
		for (const [domain, view] of [["flow", "nodes"], ["graph", "nodes"], ["overview", "overview"]] as const) {
			expect(introspectionRowTab(coordinates, behavioral(domain, view, coordinates))).toMatchObject({ kind: "operation", operationId: "saved-operation", title: "Exact row", snapshotEventSeq: 71 });
		}
		const { operation_id: ignoredOperation, ...withoutOperation } = coordinates;
		expect(introspectionRowTab(withoutOperation, behavioral("graph", "summary", {}))).toMatchObject({ kind: "flowrun", flowRunId: "row-flow" });
		expect(introspectionRowTab(withoutOperation, behavioral("overview", "overview", {}))).toMatchObject({ kind: "flowrun", flowRunId: "row-flow" });
		expect(introspectionRowTab(withoutOperation, behavioral("graph", "nodes", { graph_id: "base-graph", graph_version_id: "base-version" }))).toMatchObject({ kind: "graph", graphId: "row-graph", graphVersionId: "row-version", graphFocus: { kind: "node", id: "node" } });
	});
	it("preserves nullish child selection, including empty strings and missing child fields", () => {
		const value = behavioral("query", "spawns", {});
		const parent = { operation_id: "ignored-operation", conversation_id: "parent", primary_conversation_id: "primary", turn_id: "parent-turn" };
		expect(introspectionRowTab({ ...parent, child_conversation_id: "", child_turn_id: "child-turn" }, value)).toBeUndefined();
		expect(introspectionRowTab({ ...parent, child_conversation_id: "child", child_turn_id: "" }, value)).toMatchObject({ conversationId: "child", conversationTurnId: "" });
		expect(introspectionRowTab({ ...parent, child_conversation_id: "child" }, value)).toMatchObject({ conversationId: "child", conversationTurnId: "parent-turn" });
		expect(introspectionRowTab(parent, value)).toMatchObject({ conversationId: "parent", conversationTurnId: "parent-turn" });
		expect(introspectionRowTab({ primary_conversation_id: "primary" }, value)).toMatchObject({ conversationId: "primary" });
	});
	it("does not reserve a navigation column when every row lacks a supported target", () => {
		const html = renderToStaticMarkup(createElement(IntrospectionResultView, {
			view: { result: behavioral("query", "events", list({ name: "Saved event", event_seq: 70, graph_id: "unsupported" })), dataset_label: "Events", scope: "session", scope_label: "Session" },
			openTab: () => undefined,
		}));
		expect(html).toContain("Saved event");
		expect(html).not.toContain('class="visually-hidden">Open');
		expect(html).not.toContain('class="introspection-open"');
		expect(html.match(/<th scope="col">/g)).toHaveLength(2);
	});
	it("labels a cropped grep line with its original character coordinates", () => {
		const html=render(behavioral("query","messages",{matches:[{object_id:"late",field:"text",lines:[{line:1,text:"needle=value",matched:true,start_char:270000,end_char:270012,partial:true}],selection_complete:false}],matched_lines:1,returned:1,scan_complete:true,selection_complete:false}));
		expect(html).toContain("Teammates 270000–270012 · Lines 1–1");
		expect(html).toContain("needle=value");
		expect(html).toContain("Part of the requested selection was returned");
	});
	it.each([
		["query", "tools"],
		["query", "models"],
		["query", "operations"],
		["flow", "nodes"],
	] as const)("keeps the Result column for a singleton error-only %s/%s selection", (domain, view) => {
		const html = render(behavioral(domain, view, list({
			name: "Only failed item",
			status: "failed",
			error: { available: true, value: { code: "missing_value", message: "Required value is missing.", retryable: false } },
		})));
		expect(html).toContain('<th scope="col">Result</th>');
		expect(html.match(/Required value is missing\./g)).toHaveLength(1);
		expect(html).not.toContain("source-code-viewer");
		expect(html.match(/data-testid="introspection-item"/g)).toHaveLength(1);
	});
	it.each(["tools", "operations", "models"])("keeps %s directory failure reasons compact and the exact saved error readable", (view) => {
		const error = { available: true, format: "json", value: { code: "shell_exit_nonzero", message: "Shell command exited with code 2.", retryable: false, diagnostic: { selected: [0, false, null] } } };
		const html = render(behavioral("query", view, list(
			{ name: "Failed Shell", outcome: "failure", result_summary: "Shell command exited with code 2.", error },
			{ name: "Failed without summary", outcome: "failure", error: { ...error, value: { ...error.value, message: "The selected command failed." } } },
		)));
		expect(html.match(/Shell command exited with code 2\./g)).toHaveLength(1);
		expect(html).toContain("The selected command failed.");
		expect(html).not.toContain("source-code-viewer");
		expect(html).not.toContain("retryable");
		const selected = render(behavioral("query", view, { object_id: "failed-shell", field: "error", content: error }));
		expect(selected).toContain("json-tree");
		expect(selected).toContain("shell_exit_nonzero");
		expect(selected).toContain("retryable");
		expect(selected).toContain("diagnostic");
		expect(selected).toContain("false");
		expect(selected).toContain('aria-label="Expand diagnostic"');
	});
	it("keeps explicit error fields inside a selected collection fully typed", () => {
		const html = render(behavioral("query", "tools", list({ operation_id: "selected", fields: { error: { available: true, value: { code: "saved", retryable: false } } } })));
		expect(html).toContain("json-tree");
		expect(html).toContain("retryable");
		expect(html).toContain("false");
	});
	it("shows terminal operation outcomes instead of hiding a failure behind finished", () => {
		const html = render(behavioral("query","tools",list({name:"Failed read",operation_status:"finished",outcome:"failure"},{name:"Active read",operation_status:"running"})));
		expect(html).toContain("failure"); expect(html).toContain("running"); expect(html).not.toContain(">finished<");
	});
	it("keeps node result summaries compact without hiding false, zero, null or empty text", () => {
		const html = render(behavioral("flow","nodes",list(...[false,0,null,""].map((value,index)=>({name:`Node ${index}`,result:{available:true,value}})))));
		for (const value of ["false","0","null","&quot;&quot;"]) expect(html).toContain(value);
		expect(html).not.toContain("source-code-viewer");
	});
	it("shows revision endpoint labels and node ids, without pin coordinates (pins were removed)", () => {
		const html = render(
			behavioral("graph", "structure", {
				nodes: list({ id: "visible", name: "Selected node" }),
				edges: list(
					{
						from_label: "Filtered upstream node",
						from: { graph_node_id: "hidden", pin_id: "result" },
						to_label: "Selected node",
						to: { graph_node_id: "visible", pin_id: "request" },
					},
					{
						from: { node: "legacy", pin: "out" },
						to: { graph_node_id: "visible", pin_id: "in" },
					},
				),
			}),
		);
		expect(html).toContain("Filtered upstream node");
		expect(html).toContain("Selected node");
		expect(html).toContain("legacy");
		expect(html).toContain("visible");
		expect(html).not.toContain(" · result");
		expect(html).not.toContain(" · out");
	});

	it("renders storage's failed_nodes summary with cause and its exact failed visit", () => {
		const failed = {
			node_run_id: "failed-visit-2",
			graph_node_id: "worker",
			conversation_id: "failed-conversation",
			attempt: 2,
			name: "Validate inventory",
			node_type: "AINode",
			status: "failed",
			error: {
				available: true,
				type: "object",
				value: {
					code: "invalid_inventory",
					message: "Required stock count is missing.",
				},
			},
		};
		const value = behavioral("flow", "summary", {
			graph_id: "inventory",
			graph_version_id: "version-3",
			flow_run_id: "run-2",
			name: "Inventory",
			status: "needs_recovery",
			failed_nodes: { ...list(failed), scan_complete: true, scanned: 1 },
			current_nodes: list(),
			outputs: list(),
		});
		const html = renderToStaticMarkup(
			createElement(IntrospectionResultView, {
				view: {
					result: value,
					dataset_label: "Flow summary",
					scope: "selected_flow_run",
					scope_label: "Selected FlowRun",
				},
				openTab: () => undefined,
			}),
		);
		expect(html).toContain("Failed nodes");
		expect(html).toContain("Cause");
		expect(html).toContain("Validate inventory");
		expect(html).toContain("Required stock count is missing.");
		expect(html.match(/data-testid="introspection-item"/g)).toHaveLength(1);
		expect(html).toContain('aria-label="Open Inventory"');
		expect(introspectionRowTab(failed, value)).toMatchObject({
			kind: "ai-node",
			graphId: "inventory",
			graphVersionId: "version-3",
				graphNodeId: "worker",
				flowRunId: "run-2",
				nodeRunId: "failed-visit-2",
		});
	});

	it("uses the actual event name/change and model actor fields emitted by storage", () => {
		for (const domain of ["query", "flow"] as const) {
			const html = render(
				behavioral(
					domain,
					"events",
					list({
						event_seq: 65,
						name: "Validate inventory",
						change: "node run: succeeded",
						event_type: "node_run.succeeded",
						subject_kind: "node_run",
					}),
				),
			);
			expect(html).toContain("Validate inventory");
			expect(html).toContain("node run: succeeded");
			expect(html).not.toContain("node_run.succeeded");
		}
		const model = render(
			behavioral(
				"query",
				"models",
				list({
					model_call_id: "model-call-3",
					model_id: "provider-model",
					actor_id: "actor-requester",
					call_ordinal: 3,
					operation_status: "finished",
					answer: "Recorded answer",
				}),
			),
		);
		expect(model).toContain("actor-requester");
		expect(model).toContain("Recorded answer");
	});

	it("lets the user collapse published output while preserving its selected body", () => {
		const html = render(
			behavioral(
				"flow",
				"outputs",
				list({
					name: "Report",
					value: { available: true, value: "The published report" },
				}),
			),
		);
		expect(html).toContain('<details class="introspection-output-content" open="">');
		expect(html).toContain("<summary>Output content</summary>");
		expect(html).toContain("The published report");
	});

	it("preserves the exact Graph visit or delegated turn in navigation and opens owned binary artifacts", () => {
		const flowRun = behavioral("flow", "nodes", {
			graph_id: "g1",
			graph_version_id: "v1",
			flow_run_id: "run-1",
			name: "Graph",
		});
		expect(
			introspectionRowTab(
				{
					graph_node_id: "worker",
					node_run_id: "visit-2",
					conversation_id: "conversation-2",
				},
				flowRun,
			),
		).toMatchObject({
			kind: "ai-node",
			graphVersionId: "v1",
				graphNodeId: "worker",
				flowRunId: "run-1",
				nodeRunId: "visit-2",
		});
		expect(
			introspectionRowTab(
				{
					child_conversation_id: "delegated-conversation",
					child_turn_id: "original-delegated-turn",
				},
				behavioral("query", "spawns", {}),
			),
		).toMatchObject({
			conversationId: "delegated-conversation",
			conversationTurnId: "original-delegated-turn",
		});
		expect(
			introspectionRowTab(
				{
					tool_invocation_id: "owning-operation",
					artifact: { artifact_id: "owned-image", mime: "image/png" },
				},
				behavioral("query", "tools", {}),
			),
		).toMatchObject({
			kind: "artifact",
			artifactId: "owned-image",
			snapshotEventSeq: 71,
		});
	});

	const samples: Array<[Behavioral["domain"], string, JsonValue, string]> = [
		[
			"graph",
			"list",
			list({ name: "Sales graph", revision: 3, node_count: 4, edge_count: 3 }),
			"Sales graph",
		],
		[
			"graph",
			"summary",
			{
				name: "Sales summary",
				entry_nodes: [{ name: "Begin" }],
				output_nodes: [{ name: "Publish" }],
			},
			"Publish",
		],
		[
			"graph",
			"structure",
			{
				nodes: list({ name: "Structure node", type: "AINode" }),
				edges: list(),
			},
			"Structure node",
		],
		[
			"graph",
			"nodes",
			{
				nodes: [
					{
						name: "Selected node",
						fields: { prompt: { available: true, value: "Selected prompt" } },
					},
				],
			},
			"Selected prompt",
		],
		[
			"graph",
			"variables",
			list({
				name: "region",
				type: "string",
				initial_value: { available: true, value: "Europe" },
			}),
			"Europe",
		],
		[
			"graph",
			"program",
			{ program: { available: true, value: { name: "Chosen definition" } } },
			"Chosen definition",
		],
		[
			"flow",
			"summary",
			{
				name: "Flow summary",
				status: "needs_recovery",
				failed_nodes: list({
					name: "Repair node",
					error: { available: true, value: "Invalid entry" },
				}),
			},
			"Invalid entry",
		],
		[
			"flow",
			"nodes",
			list({ name: "Node visit", attempt: 2, status: "failed" }),
			"Node visit",
		],
		[
			"flow",
			"results",
			list({
				name: "Node result",
				attempt: 2,
				value: { available: true, value: "Computed result" },
			}),
			"Computed result",
		],
		[
			"flow",
			"guards",
			list({
				name: "Guard node",
				phase: "input",
				purpose: "Check required data",
				outcome: "failed",
			}),
			"Check required data",
		],
		[
			"flow",
			"policies",
			list({
				name: "Policy node",
				action: "network access",
				outcome: "denied",
				reason: "Network disabled",
			}),
			"Network disabled",
		],
		[
			"flow",
			"typescript",
			list({
				name: "Compute total",
				operation_status: "finished",
				result: { available: true, value: 23 },
			}),
			"Compute total",
		],
		[
			"flow",
			"variables",
			list({ variable_name: "balance", value: { available: true, value: 23 } }),
			"balance",
		],
		[
			"flow",
			"inputs",
			list({
				name: "Approval",
				question: { available: true, value: "Proceed with launch?" },
				status: "pending",
			}),
			"Proceed with launch?",
		],
		[
			"flow",
			"outputs",
			list({
				name: "Published report",
				value: { available: true, value: "Output body" },
			}),
			"Output body",
		],
		[
			"flow",
			"events",
			list({
				node_name: "Flow event node",
				event_type: "node_run.succeeded",
				event_seq: 40,
			}),
			"Flow event node",
		],
		[
			"query",
			"conversations",
			list({ title: "Review conversation", lifecycle: "open" }),
			"Review conversation",
		],
		[
			"query",
			"turns",
			list({ task: "Repair the schema", status: "waiting_input" }),
			"Repair the schema",
		],
		[
			"query",
			"messages",
			list({ role: "user", preview: "The actual user question" }),
			"The actual user question",
		],
		[
			"query",
			"tools",
			list({
				name: "file.read",
				target: "src/report.ts",
				operation_status: "finished",
			}),
			"src/report.ts",
		],
		[
			"query",
			"models",
			list({
				model_id: "Chosen model",
				call_ordinal: 3,
				answer: "Chosen answer",
			}),
			"Chosen answer",
		],
		[
			"query",
			"context",
			{
				model_call: { model_id: "Historical model" },
				configuration: {
					historical_configuration_available: false,
					note: "Prompt not saved",
				},
			},
			"Prompt not saved",
		],
		[
			"query",
			"agents",
			list({
				role: "Nimbling",
				lifecycle: "active",
				work_status: "idle",
				task: "Review references",
			}),
			"Review references",
		],
		[
			"query",
			"spawns",
			list({
				parent_actor_id: "actor-captain",
				child_actor_kind: "Nimbling",
				task: "Verify all equations",
				child_turn_status: "succeeded",
			}),
			"Verify all equations",
		],
		[
			"query",
			"operations",
			list({
				name: "search.grep",
				target: "needle",
				operation_status: "finished",
			}),
			"needle",
		],
		[
			"query",
			"events",
			list({
				name: "Captain task",
				event_type: "turn.succeeded",
				event_seq: 70,
			}),
			"Captain task",
		],
	];
	it.each(samples)(
		"renders the business content for %s/%s",
		(domain, view, data, expected) => {
			const html = render(behavioral(domain, view, data));
			expect(html).toContain(expected);
			expect(html).not.toContain("detailed record");
			expect(html).not.toContain("introspection.result");
		},
	);

	it("shows all four Overview sections and eight real operations without counting the envelope", () => {
		const html = render(
			behavioral("overview", "overview", {
				workspace: {
					name: "Workshop",
					project_root: "/work/project",
					default_cwd: "/work/project",
				},
				session: {
					title: "Ship report",
					graph_count: 2,
					root: { work_status: "waiting_input", task: "Choose a report" },
					active_flows: [],
				},
				self: {
					role: "Nimbling",
					teammate_id: "teammate_writer",
					task: "Check the sources",
				},
				activity: {
					flow_runs: list(),
					operations: list(
						...Array.from({ length: 8 }, (_, i) => ({
							operation_id: `op-${i}`,
							name: `Read file ${i}`,
							target: `report-${i}.md`,
							operation_status: "finished",
							duration_ms: 145,
							result: {available:true,value:{internal_body:"belongs in operation details"}},
						})),
					),
				},
			}),
			"Actual saved overview\n  source: 71",
		);
		for (const value of [
			"Workspace",
			"Workshop",
			"/work/project",
			"Ship report",
			"Current role",
			"Nimbling",
			"Check the sources",
			"Choose a report",
			"Recent operations",
			"Read file 7",
			"report-7.md",
		])
			expect(html).toContain(value);
		expect(html.match(/data-testid="introspection-item"/g)).toHaveLength(8);
		expect(html).not.toContain("detailed record");
		expect(html).toContain("145ms");
		expect(html).not.toContain("belongs in operation details");
		expect(html).not.toContain("Working directory");
		expect(html).toContain("Actual saved overview\n  source: 71");
		expect(html).toContain("<summary>Tool return text</summary>");
		expect(html).not.toContain("<details open");
	});

	it("renders all four nodes and their edges with actual rows", () => {
		const html = render(
			behavioral("graph", "structure", {
				name: "Inventory",
				nodes: list(
					...Array.from({ length: 4 }, (_, i) => ({
						id: `n${i}`,
						name: `Node ${i}`,
						type: "AINode",
						description: `Purpose ${i}`,
						content: { prompt: { chars: 104 } },
					})),
				),
				edges: list({
					from: { node: "n0", pin: "out" },
					to: { node: "n1", pin: "in" },
					kind: "data",
				}),
			}),
		);
		expect(html.match(/data-testid="introspection-item"/g)).toHaveLength(5);
		for (const content of [
			"Node 3",
			"Purpose 3",
			"Prompt: 104 characters",
			"n0",
			"n1",
		])
			expect(html).toContain(content);
		expect(html).not.toContain("&quot;prompt&quot;");
	});

	it("keeps selected long code, descriptions, and deeply nested small JSON intact", () => {
		const code = `const first = 1;\n${"// body\n".repeat(2800)}const tailMarker = 2;`;
		let nested: JsonValue = { answer: null, flag: false, count: 0, text: "" };
		for (let i = 0; i < 12; i++) nested = { nested };
		const html = render(
			behavioral("graph", "nodes", {
				nodes: [
					{
						id: "compute",
						type: "TypeScriptNode",
						name: "Compute",
						description: "Summary",
						fields: {
							code: { available: true, value: code },
							description: {
								available: true,
								value: "Full selected description",
							},
							config: { available: true, value: nested },
							guards: { available: true, value: { input: null, output: null } },
						},
					},
				],
			}),
		);
		expect(html).toContain("const tailMarker = 2;");
		expect(html).toContain('data-language="typescript"');
		expect(html).toContain("Full selected description");
		for (const value of [
			'aria-label="Expand nested"',
			"Expand all",
			"In Guard",
			"Out Guard",
			"Not configured",
		])
			expect(html).toContain(value);
		expect(html).not.toContain("nested value omitted");
	});

	it("preserves valid empty values and distinguishes missing saved content", () => {
		const html = render(
			behavioral(
				"flow",
				"variables",
				list(
					{
						variable_name: "nil",
						is_set: true,
						value: { available: true, value: null },
					},
					{
						variable_name: "empty",
						is_set: true,
						value: { available: true, value: "" },
					},
					{
						variable_name: "false",
						is_set: true,
						value: { available: true, value: false },
					},
					{
						variable_name: "zero",
						is_set: true,
						value: { available: true, value: 0 },
					},
					{
						variable_name: "unset",
						is_set: false,
						value: {
							available: false,
							reason: "This variable has not been set.",
						},
					},
				),
			),
		);
		for (const value of [
			">null</pre>",
			">&quot;&quot;</pre>",
			">false</pre>",
			">0</pre>",
			"This variable has not been set.",
		])
			expect(html).toContain(value);
		expect(html).not.toContain("not persisted");
	});

	it("shows successful requested ranges separately from whole-object coverage", () => {
		const html = render(
			behavioral("query", "tools", {
				name: "shell.exec",
				field: "stdout",
				content: {
					available: true,
					lines: [
						{
							line: 20,
							text: "actual saved output",
							start_char: 400,
							end_char: 419,
						},
					],
					total_lines: 100,
					complete: false,
					selection_complete: true,
				},
			}),
		);
		expect(html).toContain("Lines 20–20 of 100");
		expect(html).toContain("Requested selection complete");
		expect(html).not.toContain("Part of the requested selection");
		expect(html).toContain("actual saved output");
	});

	it("keeps grep source coordinates, context, and incomplete scan distinct from no matches", () => {
		const html = render(
			behavioral("query", "messages", {
				matches: [
					{
						object_id: "message-3",
						field: "text",
						lines: [
							{ line: 40, text: "context", matched: false },
							{ line: 41, text: "Found needle", matched: true },
							{ line: 42, text: "Another needle", matched: true },
						],
					},
				],
				matched_lines: 20,
				scan_complete: false,
				selection_complete: true,
			}),
		);
		expect(html).toContain("message-3");
		expect(html).toContain("Found needle");
		expect(html).toContain('Matching lines <span class="muted">2</span>');
		expect(html).toContain('class="introspection-match"');
		expect(html).toContain(">41</span>");
		expect(html).toContain("only partially scanned");
		const empty = render(
			behavioral("query", "messages", {
				matches: [],
				scan_complete: false,
				selection_complete: true,
			}),
		);
		expect(empty).toContain("No matches in the scanned portion.");
		expect(empty).not.toContain("No matches in the selected content.");
	});

	it.each([true, false])("distinguishes omitted hits from absence when scan_complete is %s", (scanComplete) => {
		const html = render(behavioral("graph", "list", {
			matches: [], matched_lines: 1, returned: 0,
			scan_complete: scanComplete, selection_complete: false,
		}));
		expect(html).toContain("Matching content was found but omitted from this return.");
		expect(html).not.toContain("No matches");
		expect(html).toContain("Some matching content was omitted");
	});

	it("does not repeat a directly displayed saved text return or reinterpret JSON strings", () => {
		const html = render(
			behavioral("query", "tools", {
				field: "content",
				content: { available: true, value: '{"actually":"a string"}' },
			}),
			'{"actually":"a string"}',
		);
		expect(html).not.toContain("Tool return text");
		expect(html).not.toContain('data-language="json"');
	});

	it("shows historical context availability and actual tool targets without recursive old results", () => {
		const context = render(
			behavioral("query", "context", {
				model_call: { model_id: "model-real", call_ordinal: 2 },
				request_boundary: { kind: "event_snapshot", event_seq: 62 },
				configuration: {
					historical_configuration_available: false,
					note: "The prompt was not retained.",
				},
			}),
		);
		expect(context).toContain("model-real");
		expect(context).toContain("The prompt was not retained.");
		const html = render(
			behavioral(
				"query",
				"tools",
				list({
					name: "introspection.query",
					tool_invocation_id: "saved-query",
					target: { view: "tools", field: "result" },
					summary: "Historical tool query",
					result_available: true,
				}),
			),
		);
		expect(html).toContain("tools · result");
		expect(html).not.toContain("&quot;view&quot;");
	});

	it("navigation uses normalized coordinates and preserves the selected Graph version", () => {
		const graph = behavioral("graph", "nodes", {
			graph_id: "g1",
			graph_version_id: "v1",
		});
		expect(
			introspectionRowTab({ id: "worker", name: "Worker" }, graph),
		).toMatchObject({
			kind: "graph",
			graphId: "g1",
			graphVersionId: "v1",
			graphMode: "version",
			graphFocus: { kind: "node", id: "worker" },
		});
		expect(
			introspectionRowTab(
				{ tool_invocation_id: "operation-actual" },
				behavioral("query", "tools", {}),
			),
		).toMatchObject({
			kind: "operation",
			operationId: "operation-actual",
			snapshotEventSeq: 71,
		});
		expect(
			introspectionRowTab(
				{ id: "arbitrary", value: { operation_id: "business-data" } },
				behavioral("query", "tools", {}),
			),
		).toBeUndefined();
	});
});
