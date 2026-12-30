import { useFlowRunToolPresentation } from "../../../../../webUI/graphs/flowRunToolPresentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
	ConversationItemDTO,
	ConversationTurnSummaryDTO,
	FlowRunPageDTO,
	FlowRunSummaryDTO,
	GraphPreviewDTO,
	GraphVersionPageDTO,
} from "../../../../../server";
import { idSchema, parseInputRequestAnswerDraft, type JsonValue } from "../../../../../core";
import type {
	FlowRunInputPresentationDTO,
	FlowRunNodeAttemptDTO,
	FlowRunNodeVisitDTO,
} from "../../../../../server/flowRuns/flowRunPresentationContracts";
import type { GraphVisualNodeDTO } from "../../../../../graphCanvas";
import { AttemptStrip, attemptDurationText } from "../../../../../webUI/flowRuns/flowRunLifecycle";
import { AttemptFailure, flowRunAttemptTab, flowRunHasLiveAttempt, FlowRunQuestions, FlowRunOutputs, FlowRunVariables } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { flowRunInputAsAnswerRequest } from "../../../../../webUI/flowRuns/flowRunInput";
import {
	FlowRunPanel,
	flowRunActivePollInterval,
} from "../../../../../webUI/flowRuns/pageFlowRun";
import { graphOverlayFlowRunId } from "../../../../../webUI/graphs/pageGraph";
import { FlowRunOutputPanel } from "../../../../../webUI/flowRuns/pageFlowOutput";
import { openFlowRunOutputTab } from "../../../../../webUI/navigation/openTab";
import { compactExecutionDuration } from "../../../../../webUI/flowRuns/flowRunLifecycle";
import { GraphInspector } from "../../../../../webUI/graphs/pageGraphInspector";
import { aiNodeDefinitionPrompt } from "../../../../../webUI/graphs/graphInspectorAINodeTask";
import { nodeRunDetails } from "../../../../../webUI/graphs/graphInspectorNodeRun";
import { qk } from "../../../../../webUI/data/queryKeys";
import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";
import { buildFlowRunChart } from "../../../../../webUI/flowRuns/flowRunChartModel";
import { FlowRunChart } from "../../../../../webUI/flowRuns/flowRunChart";
import { FlowRunStepDetail } from "../../../../../webUI/flowRuns/flowRunStepDetail";
import { prepareInputRequestAnswer, submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";

import { currentFlowVisits, latestAINodeResult } from "../../../../support/builders/flowRunSummary";

const now = "2026-09-14T00:00:00.000Z";
const noop = () => undefined;

describe("concise timeline and Inspector", () => {
	it("keeps a quiet No failures and omits an empty questions tile", () => {
		const flowRun = fixture();
		const chart = buildFlowRunChart(flowRun, Date.parse(now));
		chart.summary.failed = 0;
		chart.summary.questions = 0;
		const html = render(<FlowRunChart flow={flowRun} chart={chart} now={Date.parse(now)} follow={false} onFollowChange={noop} onSelect={noop} />);
		expect(html).toContain('<dd class="flow-chart-no-failures">No failures</dd>');
		expect(html).not.toContain('<dt>questions for you</dt>');
	});

	it("highlights real failures and keeps a nonzero waiting count and full slowest name", () => {
		const flowRun = fixture();
		const chart = buildFlowRunChart(flowRun, Date.parse(now));
		chart.summary.failed = 2;
		chart.summary.questions = 3;
		chart.summary.slowest = { label: "A very long slowest step name", ms: 1200 };
		const html = render(<FlowRunChart flow={flowRun} chart={chart} now={Date.parse(now)} follow={false} onFollowChange={noop} onSelect={noop} />);
		expect(html).toContain('<dd class="flow-chart-failures">2</dd>');
		expect(html).toContain('<dt>waiting for you</dt><dd>3</dd>');
		expect(html).toContain('title="A very long slowest step name"');
	});

	it("puts gestures in focusable Timeline help and keeps only one selection instruction", () => {
		const flowRun = fixture(), chart = buildFlowRunChart(flowRun, Date.parse(now));
		const html = render(<><FlowRunChart flow={flowRun} chart={chart} now={Date.parse(now)} follow={false} onFollowChange={noop} onSelect={noop} /><FlowRunStepDetail flow={flowRun} chart={chart} now={Date.parse(now)} onSelect={noop} openTab={noop} /></>);
		expect(html).toContain('aria-label="Timeline help"');
		expect(html).toContain('role="tooltip"');
		expect(html).toContain("Arrow keys move between steps · [ ] step in time order · Ctrl/⌘ + wheel zooms · Shift + wheel or drag pans");
		expect(html.match(/Select a step to see its details\./g)).toHaveLength(1);
		expect(html).not.toContain("Click a bar");
	});

	it("hides Result for an empty Start, falls back to Attempts, and keeps real state and Unknown", () => {
		const start = { ...node(), node_kind: "StartNode", runtime: undefined } as GraphVisualNodeDTO;
		const inspect = (selected: GraphVisualNodeDTO) => render(<GraphInspector selection={{ kind: "node", id: selected.graph_node_id }} nodes={[selected]} node={selected} edges={[]} onClose={noop} />);
		const startHtml = inspect(start);
		expect(startHtml).not.toMatch(/role="tab"[^>]*>Result<\/button>/);
		expect(startHtml).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>Attempts<\/button>/);
		expect(startHtml).not.toContain("No result yet.");
		expect(inspect({ ...start, runtime: node().runtime })).not.toMatch(/role="tab"[^>]*>Result<\/button>/);
		const replay = render(<GraphInspector selection={{kind:"node",id:start.graph_node_id}} nodes={[start]} node={start} edges={[]} playback="pending" onClose={noop} />);
		expect(replay).toContain("No result at this step.");
		const empty = { ...node(), runtime: undefined };
		expect(inspect(empty)).not.toMatch(/role="tab"[^>]*>Result<\/button>/);
		for (const status of ["unknown", "running", "failed", "waiting_input"]) {
			const html = inspect({ ...node(), runtime: { ...node().runtime!, status } });
			expect(html).toMatch(/role="tab"[^>]*>Result<\/button>/);
			if (status === "unknown") expect(html).toContain(">unknown</span>");
		}
		expect(inspect(node())).toContain("No result yet.");
	});
});
/** What the Progress table showed per visit is now the step details under the timeline: one per visit, last attempt. */
const renderSteps = (flowRun: FlowRunPageDTO) => {
	const at = Date.parse(now);
	const chart = buildFlowRunChart(flowRun, at);
	return (flowRun.presentation?.visits ?? []).map(visit => render(<FlowRunStepDetail flow={flowRun} chart={chart} selection={{ visitId: visit.visit_id, nodeRunId: visit.attempts.at(-1)?.node_run_id ?? "" }} now={at} openTab={noop} onSelect={noop} />)).join("\n");
};

describe("Runtime protocol display boundaries", () => {
	it("shows an unlinked ToolCall as a named request without provider protocol fields", () => {
		const html = renderConversationItem(
			protocolItem(
				"tool_call",
				JSON.stringify({
					tool_id: "tool:graph.inspect",
					arguments_json: JSON.stringify({
						graph_id: "graph_internal_sentinel",
					}),
					model_tool_call_id: "call_internal_sentinel",
					provider_metadata: {
						provider_item_id: "provider_internal_sentinel",
						provider_tool_name: "m_tool_graph_inspect",
					},
				}),
				{ tool_id: "tool:graph.inspect", input: { graph_id: "graph_internal_sentinel" } },
			),
		);
		expect(html).toContain("Graph Inspect");
		expect(html).toContain("Tool request");
		expect(html).not.toContain("Execution has not been recorded.");
		for (const forbidden of [
			"arguments json",
			"provider metadata",
			"provider item",
			"model tool",
			"internal_sentinel",
			"m_tool_graph_inspect",
			"TOOL CALL",
		])
			expect(html).not.toContain(forbidden);
	});

	it("keeps only a readable prompt for an unlinked image request and shows a plain request line when the server gave no structured request", () => {
		const html = renderConversationItem(
			protocolItem(
				"tool_call",
				JSON.stringify({
					tool_id: "tool:image.generate",
					arguments_json: JSON.stringify({
						prompt: "A blue robot",
						provider_seed: "hidden_protocol",
					}),
					provider_metadata: "hidden_protocol",
				}),
				{ tool_id: "tool:image.generate", input: { prompt: "A blue robot", provider_seed: "hidden_protocol" } },
			),
		);
		expect(html).toContain("A blue robot");
		expect(html).not.toContain("hidden_protocol");
		const truncated = renderConversationItem(
			protocolItem(
				"tool_call",
				'{"tool_id":"tool:graph.inspect","arguments_json":',
			),
		);
		expect(truncated).toContain("Tool request");
		expect(truncated).not.toContain("arguments_json");
	});

	it("shows a Flow end notice (the end of any Flow, as Captain read it) as a runtime notice, not as a user message", () => {
		for (const [kind, status] of [["user_input", "succeeded"], ["system", "interrupted"]] as const) {
			const item = protocolItem(kind, "{}");
			item.runtime_notice = { kind: "flow_terminal", flow_run_id: "flow_ended", graph_id: "graph_x", status };
			item.body = { kind: "text", text: `[Runtime notice, not a user message] FlowRun flow_ended has ended: ${status}.`, truncated: false, omitted_chars: 0, max_chars: 200 };
			const html = renderConversationItem(item);
			expect(html).toContain('data-runtime-notice="flow_terminal"');
			expect(html).toContain('data-flow-run-id="flow_ended"');
			expect(html).toContain(`FlowRun ${status}`);
			expect(html).toContain(`has ended: ${status}`);
			expect(html).not.toContain("conversation-turn user");
		}
	});

	it.each(["user_input", "assistant_output"] as const)(
		"preserves genuine %s JSON and feedback-like text without classifying by content",
		(kind) => {
			const json = JSON.stringify({
				tool_id: "tool:graph.inspect",
				provider_metadata: { user_property: true },
			});
			const html = renderConversationItem(protocolItem(kind, json));
			expect(html).toContain("provider_metadata");
			expect(html).toContain("tool:graph.inspect");
			expect(html).not.toContain("Tool request");
			const text = protocolItem(kind, "{}");
			text.body = {
				kind: "text",
				text: 'Runtime notice: Failed node definition: {"config":{"source":"return 1;"}}',
				truncated: false,
				omitted_chars: 0,
				max_chars: 100,
			};
			const textHtml = renderConversationItem(text);
			expect(textHtml).toContain("Failed node definition:");
			expect(textHtml).toContain("return 1;");
			expect(textHtml).not.toContain("data-runtime-notice");
		},
	);
});

/** `toolRequest` is the structured request the server reads from the stored envelope (the Conversation page always sends it for an unlinked call). */
function protocolItem(
	kind: ConversationItemDTO["item_kind"],
	text: string,
	toolRequest?: { tool_id: string; input?: JsonValue },
): ConversationItemDTO {
	return {
		item_id: "protocol_item",
		conversation_id: "conversation_test",
		item_ordinal: 1,
		item_kind: kind,
		producer_turn_id: "turn_protocol",
		body: {
			kind: "json",
			preview: text,
			truncated: false,
			omitted_chars: 0,
			max_chars: text.length,
		},
		artifact_refs: [],
		...(toolRequest ? { tool_request: { ...toolRequest, omitted: false, omitted_chars: 0, omitted_records: 0 } } : {}),
		created_at: now,
	};
}

function renderConversationItem(item: ConversationItemDTO): string {
	const turn: ConversationTurnSummaryDTO = {
		turn_id: "turn_protocol",
		conversation_id: item.conversation_id,
		turn_ordinal: 1,
		status: "failed",
		actor: {
			kind: "actor",
			actor_id: "actor_captain",
			actor_kind: "captain",
			lifecycle: "active",
		},
		input_item_id: "input",
		retry_captain_turn_id: "turn_protocol",
		retry_ordinal: 0,
		ready_event_seq: 1,
		items: [item],
		dependencies: [],
		target_ref: {
			kind: "conversation_turn",
			session_id: "session_test",
			conversation_id: item.conversation_id,
			turn_id: "turn_protocol",
		},
		created_at: now,
	};
	return render(<ConversationItemRow item={item} turn={turn} />);
}

describe("FlowRun presentation uses server visit and Snapshot authority", () => {
	it("shows the final failed attempt's recorded reason and exact Conversation in its step details", () => {
		const flowRun = fixture();
		const visit = flowRun.presentation!.visits[0]!;
		const failed = visit.attempts.at(-1)!;
			failed.status = "failed";
			failed.symbol = "failed";
			failed.error = { kind: "script_error", code: "tool_input_invalid", message: "Tool input validation failed." };
			failed.ai_node_runtime = { conversation_id: "conversation_exact" };
			visit.status = "failed";
			flowRun.flow_status = "cancelled";
		const html = renderSteps(flowRun);
		expect(html).toContain("flow-attempt-failure");
		expect(html).toContain("tool_input_invalid");
		expect(html).toContain("Tool input validation failed.");
		expect(html).toContain("Open this attempt&#x27;s conversation");
	});
	it("reads the full authored task only from its exact Snapshot or preview", () => {
		const prompt = `${"Original task. ".repeat(400)}HISTORICAL_TASK_END`;
		const nodes = [
			{
				graph_node_id: "producer",
				kind: "AINode",
				config: { initial_prompt: prompt },
			},
		];
		const snapshot = {
			status: "ok",
			session_id: "session_test",
			graph_id: "graph_test",
			graph_version_id: "snapshot_run",
			graph_payload: { nodes },
		} as GraphVersionPageDTO;
		const coordinate = {
			sessionId: "session_test",
			graphId: "graph_test",
			graphVersionId: "snapshot_run",
		};
		expect(aiNodeDefinitionPrompt(coordinate, "producer", snapshot)).toBe(
			prompt,
		);
		for (const replacement of [
			{ session_id: "other_session" },
			{ graph_id: "other_graph" },
			{ graph_version_id: "latest_snapshot" },
		]) {
			expect(
				aiNodeDefinitionPrompt(coordinate, "producer", {
					...snapshot,
					...replacement,
				}),
			).toBeUndefined();
		}
		expect(
			aiNodeDefinitionPrompt(coordinate, "other_node", snapshot),
		).toBeUndefined();
		const preview = {
			status: "ok",
			session_id: "session_test",
			graph_id: "graph_test",
			graph_preview_id: "preview_old",
			draft_graph: { nodes },
		} as GraphPreviewDTO;
		expect(
			aiNodeDefinitionPrompt(
				{
					sessionId: "session_test",
					graphId: "graph_test",
					graphPreviewId: "preview_old",
				},
				"producer",
				preview,
			),
		).toBe(prompt);
		expect(
			aiNodeDefinitionPrompt(
				{ ...coordinate, graphPreviewId: "preview_old" },
				"producer",
				preview,
			),
		).toBeUndefined();
		const taskNode = {
			...node(),
			config_preview: {
				label: "Initial task",
				language: "text" as const,
				text: prompt.slice(0, 4000),
				truncated: true,
			},
		};
		const html = render(
			<GraphInspector
				selection={{ kind: "node", id: "producer" }}
				node={taskNode}
				nodes={[taskNode]}
				edges={[]}
				definitionCoordinate={coordinate}
				onClose={noop}
			/>,
		);
		expect(html).toContain("Initial task");
		expect(html).toContain("Loading Initial task");
		expect(html).not.toContain("HISTORICAL_TASK_END");
	});
	it("offers manual prompt editing only with the exact authored task and an editable base", () => {
		const client = queryClient();
		client.setQueryData(qk.graphVersion("session_test", "snapshot_current"), {
			status: "ok",
			session_id: "session_test",
			graph_id: "graph_test",
			graph_version_id: "snapshot_current",
			graph_payload: {
				nodes: [{ graph_node_id: "producer", kind: "AINode", config: { initial_prompt: "Full current task" } }],
			},
		});
		const taskNode = { ...node(), config_preview: { label: "Initial task", language: "text" as const, text: "Full current task", truncated: false } };
		const inspector = (baseSnapshotId?: string) => (
			<GraphInspector
				selection={{ kind: "node", id: "producer" }}
				node={taskNode}
				nodes={[taskNode]}
				edges={[]}
				definitionCoordinate={{ sessionId: "session_test", graphId: "graph_test", graphVersionId: "snapshot_current" }}
				editableBaseSnapshotId={baseSnapshotId}
				onClose={noop}
			/>
		);
		expect(render(inspector("snapshot_current"), client)).toContain(">Edit task<");
		expect(render(inspector())).not.toContain(">Edit task<");
	});
	it("defaults unrun nodes to their flat Definition/Task tab inside the scrollable Inspector body and hides Locate when expanded", () => {
		const tsNode: GraphVisualNodeDTO = {
			...node(),
			graph_node_id: "step_ts",
			label: "Transform",
			node_kind: "TypeScriptNode",
			runtime: { status: "ready", execution_state: "not_run" },
			config_preview: { label: "TypeScript", language: "typescript", text: "return ctx.input;", truncated: false },
		};
		const splitHtml = render(
			<GraphInspector
				selection={{ kind: "node", id: "step_ts" }}
				node={tsNode}
				nodes={[tsNode]}
				edges={[]}
				onLocateNode={noop}
				onClose={noop}
			/>,
		);
		expect(splitHtml).toContain('class="graph-inspector-fixed"');
		expect(splitHtml).toContain('data-inspector-scroll="true"');
		expect(splitHtml).toContain('aria-selected="true" tabindex="0" class="active">TypeScript<');
		expect(splitHtml).toContain("return ctx.input;");
		expect(splitHtml).not.toContain("<details");
		expect(splitHtml).toContain('aria-label="Locate node"');

		const expandedHtml = render(
			<GraphInspector
				selection={{ kind: "node", id: "step_ts" }}
				node={tsNode}
				nodes={[tsNode]}
				edges={[]}
				inspectorExpanded
				onLocateNode={noop}
				onClose={noop}
			/>,
		);
		expect(expandedHtml).not.toContain('aria-label="Locate node"');
	});
	it("keeps clicked input and output Guard histories separate", () => {
		const flowRun = fixture();
		flowRun.guard_checks = [
			"incoming_contract",
			"input_guard",
			"output_guard",
		].map((guardId, index) => ({
			...flowRun.guard_checks[0]!,
			guard_check_id: `guard_${index}`,
			guard_id: guardId,
			outcome: index === 2 ? ("failed" as const) : ("passed" as const),
			result_ok: index !== 2,
			created_at: `2026-09-14T00:00:0${index}.000Z`,
		}));
		const inspector = (port: "in" | "out") =>
			render(
				<GraphInspector
					selection={{
						kind: "guard",
						id: `producer:${port}`,
						nodeId: "producer",
						port,
					}}
					nodes={[node()]}
					edges={[]}
					flowRun={flowRun}
					onClose={noop}
				/>,
			);
		const input = inspector("in");
		expect(input).toContain("Input guard");
		expect(input).toContain("<dt>Checks · run</dt><dd>2</dd>");
		expect(input.match(/>passed</g)).toHaveLength(1);
		expect(input).not.toContain(">failed<");
		const output = inspector("out");
		expect(output).toContain("Output guard");
		expect(output).toContain("<dt>Checks · run</dt><dd>1</dd>");
		expect(output.match(/>failed</g)).toHaveLength(1);
		expect(output).toContain("Failure reason is not provided");
		flowRun.guard_checks = flowRun.guard_checks.map((check) => ({
			...check,
			graph_node_id: "another_node",
		}));
		expect(inspector("in")).toContain("No guard check has run for this selection.");
	});

	it("scopes Guard checks and missing results to the selected attempt", () => {
		const flowRun = fixture();
		flowRun.guard_checks = [
			{ ...flowRun.guard_checks[0]!, node_run_id: "producer_first", guard_id: "output_guard", outcome: "passed", result_ok: true },
			{ ...flowRun.guard_checks[0]!, node_run_id: "producer_second", guard_id: "output_guard", outcome: "failed", result_ok: false, created_at: "2026-09-14T02:00:00Z" },
		];
		const html = render(<GraphInspector selection={{ kind: "guard", id: "producer:out", nodeId: "producer", port: "out" }} nodes={[node()]} edges={[]} flowRun={flowRun} selectedNodeRunId="producer_first" onClose={noop} />);
		expect(html.match(/>passed</g)).toHaveLength(1);
		expect(html).not.toContain(">failed<");
		expect(html).toContain("<dt>Checks · attempt</dt><dd>1</dd>");
		flowRun.node_results = flowRun.node_results.filter(result => result.node_run_id === "producer_first");
		flowRun.nodes = flowRun.nodes.map(run => run.node_run_id === "producer_second" ? { ...run, result_node_result_id: undefined } : run);
		expect(nodeRunDetails(flowRun, node()).latestNodeResult).toBeUndefined();
		expect(nodeRunDetails(flowRun, node(), "producer_first").latestNodeResult?.result_preview.text).toBe("FIRST_RESULT");
	});

	it("retains distinct Guard payload facts without repeating matching outcomes", () => {
		const flowRun = fixture();
		const baseCheck = flowRun.guard_checks[0];
		if (!baseCheck) throw new Error("Fixture requires a Guard check");
		const check = { ...baseCheck, guard_id: "input_guard", outcome: "passed" as const, has_result: true, result_ok: true as boolean | undefined };
		flowRun.guard_checks = [check];
		const inspect = () => render(<GraphInspector selection={{ kind: "guard", id: "producer:in", nodeId: "producer", port: "in" }} nodes={[node()]} edges={[]} flowRun={flowRun} onClose={noop} />);
		expect(inspect()).not.toContain("Result payload");
		check.result_ok = false;
		expect(inspect()).toContain("Reports failure");
		check.result_ok = undefined;
		expect(inspect()).toContain("Recorded without a pass/fail value");
		check.has_result = false;
		expect(inspect()).toContain("No result payload");
	});

	it("does not borrow the latest waiting state when inspecting a previous attempt", () => {
		const flowRun = fixture();
		const latest = {
			...node(),
			runtime: {
				...node().runtime!,
				status: "waiting_input",
				waiting_kind: "input" as const,
				current: true,
			},
		};
		flowRun.graph.nodes = [latest];
		const visit = flowRun.presentation!.visits[0]!;
		visit.attempts[1]!.status = "waiting_input";
		visit.attempts[1]!.symbol = "waiting";
		const old = renderSelectedStep(flowRun, visit.visit_id, "producer_first");
		expect(nodeRunDetails(flowRun, latest, "producer_first").latestNodeResult?.result_preview.text).toBe("FIRST_RESULT");
		expect(old).toContain("Attempt 1 of 2");
		expect(old).toContain('class="flow-step-state k-fail">Failed');
		expect(old).not.toContain("Waiting for you");
		const waiting = renderSelectedStep(flowRun, visit.visit_id, "producer_second");
		expect(waiting).toContain("Attempt 2 of 2");
		expect(waiting).toContain('class="flow-step-state k-wait">Waiting for you');
	});
	it("locates upstream Guard repair without rebuilding its visit or losing earlier attempts", () => {
		const flowRun = fixture();
		delete flowRun.terminal_at;
		const producer = flowRun.presentation!.visits[0]!;
		const repair: FlowRunNodeAttemptDTO = {
			...attempt("producer_repair", 3, "ready", "guard_repair"),
			execution_state: "not_run",
			symbol: "queued",
			label: "repair for Check report",
			detail_line: "repair requested by Check report",
		};
		producer.status = repair.status;
		producer.execution_state = repair.execution_state;
		producer.summary = repair.summary;
		producer.attempts.push(repair);
		flowRun.nodes.push(repair);
		flowRun.presentation!.visits[1]!.status = "failed";
		const before = renderSteps(flowRun);
		expect(before).toContain('data-visit-id="arrival_producer"');
		expect(before).toContain('class="flow-attempt-dot queued" data-node-run-id="producer_repair"');
		repair.status = "running";
		repair.execution_state = "ran";
		repair.symbol = "running";
		repair.started_at = now;
		producer.status = repair.status;
		producer.execution_state = repair.execution_state;
		const after = renderSteps(flowRun);
		expect(after.match(/data-visit-id=/g)).toHaveLength(2);
		expect(after).toContain('data-visit-id="arrival_producer"');
		expect(after).not.toContain('data-visit-id="producer_repair"');
		expect(after.match(/class="flow-attempt-dot /g)).toHaveLength(3);
		expect(after).toContain(
			'class="flow-attempt-dot running" data-node-run-id="producer_repair"',
		);
		expect(after).toContain('data-node-run-id="producer_first"');
		expect(after).toContain('data-node-run-id="producer_second"');
		expect(after).not.toContain("3 attempts");
		expect(flowRun.presentation!.visits[0]!.attempts[0]!.status).toBe("failed");
	});

	it.each([
		[0, "0s"], [59_999, "59s"], [60_000, "1m"], [3_599_999, "59m"],
		[3_600_000, "1.0h"], [5_400_000, "1.5h"], [86_399_999, "23.9h"],
		[86_400_000, "1d 0h"], [183_600_000, "2d 3h"], [-1, ""], [Number.NaN, ""],
	])("formats Progress elapsed %s as %s", (ms, text) => {
		expect(compactExecutionDuration(ms)).toBe(text);
	});

	it("times each Running phase, folds tools, excludes input waits and freezes ended phases", () => {
		const run = attempt("timed", 1, "running", "arrival");
		run.started_at = now;
		delete run.duration_ms;
		delete run.terminal_at;
		const milestones = [
			["ready", 0], ["running", 0], ["waiting_tool", 10], ["ready", 11], ["running", 12],
			["waiting_input", 65], ["ready", 3600], ["running", 3600],
		] as const;
		run.lifecycle = milestones.map(([status, seconds], index) => ({
			id: String(index), kind: "status", status, label: status,
			occurred_at: new Date(Date.parse(now) + seconds * 1000).toISOString(),
		}));
		const durations = (at: number) => [...render(<AttemptStrip attempts={[run]} now={Date.parse(now) + at * 1000} />)
			.matchAll(/data-lifecycle-status="running".*?class="flow-attempt-duration">([^<]*)</gs)].map(match => match[1]);
		expect(durations(3642)).toEqual(["1m", "42s"]);
		expect(durations(3643)).toEqual(["1m", "43s"]);
		run.status = "failed"; run.symbol = "failed";
		run.terminal_at = new Date(Date.parse(now) + 3690 * 1000).toISOString();
		run.lifecycle.push({id: "end", kind: "status", status: "failed", label: "Failed", occurred_at: run.terminal_at});
		expect(durations(9000)).toEqual(["1m", "1m"]);
		expect(durations(19000)).toEqual(["1m", "1m"]);
		run.lifecycle[1]!.occurred_at = "bad-date";
		expect(durations(19000)).toEqual(["", "1m"]);
	});

	it("shows a step's exact persisted lifecycle states and output in its details", () => {
		const flowRun = fixture();
		const visit = flowRun.presentation!.visits[0]!;
		visit.visit_no = 2;
		visit.started_at = "2026-09-14T06:02:11.000Z";
		visit.attempts[0]!.lifecycle = [
			{ id: "ready", kind: "status", status: "ready", label: "Ready" },
			{ id: "running", kind: "status", status: "running", label: "Running" },
			{
				id: "guard",
				kind: "guard",
				status: "failed",
				label: "Output guard failed",
			},
			{ id: "failed", kind: "status", status: "failed", label: "Failed" },
		];
		visit.attempts[1]!.lifecycle = [
			{ id: "ready2", kind: "status", status: "ready", label: "Ready" },
			{ id: "running2", kind: "status", status: "running", label: "Running" },
			{
				id: "guard2",
				kind: "guard",
				status: "passed",
				label: "Output guard passed",
			},
			{
				id: "success",
				kind: "status",
				status: "succeeded",
				label: "Succeeded",
			},
		];
		visit.attempts[1]!.paused_after = true;
		visit.attempts[1]!.output = {
			node_result_id: "safe-second",
			value_kind: "text",
			text: "Report prepared",
			truncated: false,
			omitted_chars: 0,
		};
		const html = renderSteps(flowRun);
		expect(html).toContain('aria-label="Step details: Write report"');
		expect(html).toContain('role="img" aria-label="AINode"');
		expect(html).toContain("Visit 2");
		expect(html).toContain('dateTime="2026-09-14T06:02:11.000Z"');
		expect(html).toContain('aria-label="Open Write report output, attempt 2"');
		expect(html).toContain("The FlowRun was paused after this step.");
		expect(
			[...html.matchAll(/data-lifecycle-status="([^"]+)"/g)].map(
				(match) => match[1],
			),
		).toEqual([
			"ready",
			"running",
			"failed",
			"failed",
			"ready",
			"running",
			"passed",
			"succeeded",
		]);
		expect(html).toContain('data-lifecycle-kind="guard"');
		expect(html).toContain("Output guard failed");
		expect(html).toContain("Repair · attempt 2");
		expect(html).not.toContain("flow-node-current-state");
	});

	it("preserves Interrupted and Cancelled instead of collapsing them to Stopped, without inventing history", () => {
		const interrupted = {
			...attempt("interrupted", 1, "failed", "arrival"),
			status: "interrupted",
			symbol: "stopped" as const,
		};
		const cancelled = {
			...interrupted,
			node_run_id: "cancelled",
			attempt: 2,
			status: "cancelled",
		};
		const html = render(
			<AttemptStrip
				attempts={[interrupted, cancelled]}
				now={0}
			/>,
		);
		expect(html).toContain('data-lifecycle-status="interrupted"');
		expect(html).toContain('data-lifecycle-status="cancelled"');
		expect(html).toContain(">Interrupted</span>");
		expect(html).toContain(">Cancelled</span>");
		expect(html).not.toContain(">Ready</span>");
		expect(html).not.toContain(">Running</span>");
	});

	it.each(["waiting_tool", "waiting_agent"])("keeps %s cycles inside one execution without changing persisted history", (waiting) => {
		const run = attempt("tools", 1, "succeeded", "arrival");
		run.lifecycle = [
			"ready", "running", waiting, "ready", "running",
			waiting, "ready", "running", "succeeded",
		].map((status, index) => ({ id: `event:${index}`, kind: "status", status, label: status }));
		const before = structuredClone(run);
		const html = render(<AttemptStrip attempts={[run]} now={0} />);
		expect([...html.matchAll(/data-lifecycle-status="([^"]+)"/g)].map((match) => match[1]))
			.toEqual(["ready", "running", "succeeded"]);
		expect(run).toEqual(before);
		// The current state remains accurate while an internal tool is still running.
		run.status = waiting;
		run.symbol = "waiting";
		delete run.duration_ms;
		run.lifecycle.splice(6);
		const flowRun = fixture();
		flowRun.presentation!.visits[0]!.attempts = [run];
		flowRun.presentation!.visits[0]!.status = waiting;
		const live = renderSteps(flowRun);
		// A tool call or a spawned Agent is the node's own work and shows as running.
		expect(live).not.toContain("Waiting tool");
		expect(live).not.toContain("Waiting agent");
		expect(live).not.toContain(`data-lifecycle-status="${waiting}"`);
	});

	it("keeps input, guard and failure boundaries between executions", () => {
		const run = attempt("input-tools", 1, "failed", "arrival");
		run.lifecycle = [
			["status", "ready"], ["status", "running"], ["status", "waiting_tool"],
			["input", "pending"], ["status", "waiting_input"], ["input", "answered"],
			["status", "ready"], ["status", "running"], ["status", "waiting_tool"],
			["status", "ready"], ["status", "running"], ["guard", "failed"],
			["status", "failed"],
		].map(([kind, status], index) => ({
			id: `event:${index}`, kind: kind as "status" | "input" | "guard", status: status!, label: status!,
		}));
		const html = render(<AttemptStrip attempts={[run]} now={0} />);
		expect([...html.matchAll(/data-lifecycle-status="([^"]+)"/g)].map((match) => match[1]))
			.toEqual(["ready", "running", "pending", "waiting_input", "answered", "ready", "running", "failed", "failed"]);
	});

	it("retains known waits when execution history is absent or a guard starts a new phase", () => {
		const run = { ...attempt("legacy-wait", 1, "running", "arrival"), status: "waiting_tool" };
		const legacy = render(<AttemptStrip attempts={[run]} now={0} />);
		expect(legacy).toContain('data-lifecycle-status="waiting_tool"');
		expect(legacy).not.toContain('data-lifecycle-status="running"');
		run.lifecycle = [
			{ id: "run", kind: "status", status: "running", label: "Running" },
			{ id: "guard", kind: "guard", status: "passed", label: "Input guard passed" },
			{ id: "wait", kind: "status", status: "waiting_tool", label: "Waiting tool" },
		];
		const boundary = render(<AttemptStrip attempts={[run]} now={0} />);
		expect(boundary).toContain('data-lifecycle-kind="guard"');
		expect(boundary).toContain('data-lifecycle-status="waiting_tool"');
	});

	it("keeps an older OutputNode emission available when the short page summary omits it", () => {
		const flowRun = fixture();
		const visit = flowRun.presentation!.visits[0]!;
		visit.node_kind = "OutputNode";
		const selected = visit.attempts.at(-1)!;
		flowRun.outputs = [];
		flowRun.node_results = [];
		flowRun.presentation!.outputs = [
			{
				output_emission_id: "old-emission",
				node_run_id: selected.node_run_id,
				source_node_result_id: "old-result",
				graph_node_id: visit.graph_node_id,
				label: "Older output",
				text: "Earlier output",
				truncated: false,
				artifacts: [],
			},
		];
		const html = renderSteps(flowRun);
		expect(html).toContain('aria-label="Open Write report output, attempt 2"');
		flowRun.presentation!.outputs[0]!.node_run_id = "another-attempt";
		expect(renderSteps(flowRun)).not.toContain(
			'aria-label="Open Write report output, attempt 2"',
		);
	});

	it("adds rows only for actual arrivals and keeps unvisited branches out of completed runs", () => {
		const flowRun = fixture();
		const presentation = flowRun.presentation;
		if (!presentation) throw new Error("Expected FlowRun presentation");
		const arrivals = [...presentation.visits];
		flowRun.graph.nodes.push(
			{
				...node(),
				graph_node_id: "start",
				node_kind: "StartNode",
				label: "Start",
			},
			{
				...node(),
				graph_node_id: "check",
				node_kind: "ShellNode",
				label: "Check",
			},
			{
				...node(),
				graph_node_id: "report",
				node_kind: "OutputNode",
				label: "Report",
			},
			{ ...node(), graph_node_id: "end", node_kind: "EndNode", label: "End" },
		);
		presentation.visits = [];
		const at = Date.parse(now);
		const rowsOf = () => buildFlowRunChart(flowRun, at).rows.flatMap(row => row.type === "node" ? [row] : []);
		expect(renderSteps(flowRun)).toBe("");
		expect(rowsOf().every(row => row.visits === 0 && row.segments.length === 0)).toBe(true);
		for (const arrival of arrivals) {
			presentation.visits.push(arrival);
			// Only nodes that were actually reached get visits on the timeline; the others stay unvisited.
			const visited = rowsOf().filter(row => row.visits > 0).map(row => row.node.graph_node_id);
			expect(visited).toEqual([...new Set(presentation.visits.map(visit => visit.graph_node_id))].filter(id => flowRun.graph.nodes.some(graphNode => graphNode.graph_node_id === id)));
			expect([...renderSteps(flowRun).matchAll(/data-visit-id="([^"]+)"/g)].map((match) => match[1])).toEqual(presentation.visits.map((visit) => visit.visit_id));
		}
		flowRun.flow_status = "succeeded";
		expect(rowsOf().filter(row => row.visits === 0).map(row => row.node.graph_node_id)).toEqual(expect.arrayContaining(["check", "report", "end"]));
		const first = arrivals[0];
		if (!first) throw new Error("Expected a first arrival");
		presentation.visits.push({ ...first, visit_id: "arrival_producer_again", visit_no: 2 });
		expect(rowsOf().find(row => row.node.graph_node_id === first.graph_node_id)?.visits).toBe(2);
		const loop = renderSteps(flowRun);
		expect(loop).toContain('data-visit-id="arrival_producer_again"');
		expect(loop).toContain("Visit 2 of 2");
	});

	it("ticks running durations from the shared clock and stops once the Flow ended", () => {
		const running = attempt("live", 3, "running", "guard_repair");
		running.started_at = "2026-09-14T00:00:00.000Z";
		delete running.duration_ms;
		const now = Date.parse("2026-09-14T00:00:41.000Z");
		expect(attemptDurationText(running, now)).toBe("41s");
		expect(attemptDurationText({ ...running, duration_ms: 192_000 }, now)).toBe(
			"3:12",
		);
		expect(
			attemptDurationText(
				{ ...running, symbol: "queued", duration_ms: undefined },
				now,
			),
		).toBe("");
		const flowRun = fixture();
		expect(flowRunHasLiveAttempt(flowRun)).toBe(false);
		flowRun.presentation!.visits[0]!.attempts.push(running);
		expect(flowRunHasLiveAttempt(flowRun)).toBe(true);
		flowRun.flow_status = "succeeded";
		expect(flowRunHasLiveAttempt(flowRun)).toBe(false);
		const html = render(
			<AttemptStrip
				attempts={[running]}
				now={now}
			/>,
		);
		expect(html).toContain('<span class="flow-attempt-duration">41s</span>');
		expect(html).not.toContain('aria-pressed="true"');
	});

	it("folds long attempt history on the strip and reads only the selected attempt's facts", () => {
		const flowRun = fixture();
		const visit = flowRun.presentation!.visits[0]!;
		for (let n = 3; n <= 30; n++)
			visit.attempts.push(attempt(`repair_${n}`, n, "failed", "guard_repair"));
		const strip = renderSteps(flowRun);
		expect(strip.match(/class="flow-attempt-dot /g)).toHaveLength(11);
		expect(strip).toContain('data-node-run-id="producer_first"');
		expect(strip).not.toContain('data-node-run-id="producer_second"');
		expect(strip).toContain('data-node-run-id="repair_21"');
		expect(strip).toContain("… +19");
		expect(strip).toContain('data-node-run-id="repair_30"');
		expect(strip).not.toContain("<select");
		const twelve = fixture();
		for (let n = 3; n <= 12; n++)
			twelve.presentation!.visits[0]!.attempts.push(
				attempt(`repair_${n}`, n, "failed", "guard_repair"),
			);
		const unfolded = renderSteps(twelve);
		expect(unfolded.match(/class="flow-attempt-dot /g)).toHaveLength(12);
		expect(unfolded).not.toContain("… +");
		const last = renderSelectedStep(flowRun, visit.visit_id, "repair_30");
		expect(last).toContain('data-node-run-id="repair_30"');
		expect(last).toContain("Attempt 30 of 30");
		const first = renderSelectedStep(flowRun, visit.visit_id, "producer_first");
		expect(first).toContain('data-node-run-id="producer_first"');
		expect(first).toContain("Attempt 1 of 30");
		expect(first).not.toContain("Attempt 30 of 30");
		const selected = nodeRunDetails(flowRun, node(), "producer_first");
		expect(selected.nodeRuns.map((run) => run.node_run_id)).toEqual([
			"producer_first",
		]);
		expect(selected.latestNodeResult?.result_preview.text).toBe("FIRST_RESULT");
		expect(selected.outputs).toHaveLength(0);
		expect(selected.guardChecks.map((check) => check.node_run_id)).toEqual([
			"producer_first",
		]);
		const client = queryClient();
		const saved = { status: "ok", session_id: flowRun.session_id, graph_id: flowRun.graph_id,
			graph_version_id: flowRun.graph_version_id,
			graph_payload: { nodes: [{ graph_node_id: "producer", kind: "AINode", config: { initial_prompt: "HISTORICAL_TASK" } }] },
		};
		client.setQueryData(qk.graphVersion(flowRun.session_id, flowRun.graph_version_id), saved);
		client.setQueryData(qk.graphVersion(flowRun.session_id, "snapshot_latest"), { ...saved,
			graph_version_id: "snapshot_latest", graph_payload: { nodes: [{ graph_node_id: "producer", kind: "AINode", config: { initial_prompt: "LATEST_TASK_WRONG" } }] },
		});
		const firstHtml = render(<GraphInspector
			selection={{ kind: "node", id: "producer" }} node={node()} nodes={flowRun.graph.nodes} edges={flowRun.graph.edges}
			flowRun={flowRun} selectedNodeRunId="producer_first" hideClose onClose={noop}
			definitionCoordinate={{ sessionId: flowRun.session_id, graphId: flowRun.graph_id, graphVersionId: flowRun.graph_version_id }}
		/>, client);
		expect(firstHtml).toContain("HISTORICAL_TASK");
		expect(firstHtml).not.toContain("LATEST_TASK_WRONG");
		expect(firstHtml).toContain("FIRST_RESULT");
		expect(firstHtml).not.toContain("SECOND_RESULT");
		expect(firstHtml).not.toContain("Close inspector");
	});

	it("shows the recorded failure with label, code, expected/actual and extra diagnostics", () => {
		const flowRun = fixture();
		const visit = flowRun.presentation!.visits[0]!;
		const failed = visit.attempts[0]!;
		failed.label = "output guard · no repairs left";
		failed.error = {
			kind: "output_guard",
			code: "guard_rejected",
			message: "RESULT_MUST_NAME_TEST_COMMAND",
			guard_id: "output_guard",
			expected: '{"pattern":"^pytest"}',
			actual: '"ran nothing"',
			diagnostics: [
				{ code: "guard_rejected", message: "RESULT_MUST_NAME_TEST_COMMAND" },
				{ code: "SECOND_CODE", message: "SECOND_DIAGNOSTIC" },
			],
		};
		const html = render(<AttemptFailure error={failed.error!} label={failed.label} />);
		const step = renderSelectedStep(flowRun, visit.visit_id, "producer_first");
		expect(step).toContain("guard_rejected");
		expect(step.match(/RESULT_MUST_NAME_TEST_COMMAND/g)).toHaveLength(1);
		expect(html).toContain(
			'<strong>output guard · no repairs left<span class="flow-failure-code"> · guard_rejected</span></strong>',
		);
		expect(html).toContain("<p>RESULT_MUST_NAME_TEST_COMMAND</p>");
		expect(html).toContain(
			"<code>{&quot;pattern&quot;:&quot;^pytest&quot;}</code>",
		);
		expect(html).toContain("<code>&quot;ran nothing&quot;</code>");
		expect(html).toContain("SECOND_CODE");
		expect(html).toContain("SECOND_DIAGNOSTIC");
		expect(html.match(/RESULT_MUST_NAME_TEST_COMMAND/g)!.length).toBe(1);
		const succeeded = renderSelectedStep(flowRun, visit.visit_id, "producer_second");
		expect(succeeded).not.toContain("flow-attempt-failure");
	});

	it("opens the selected attempt and its immutable FlowRun instead of the latest run", () => {
		const flowRun = fixture();
		const first = flowRun.presentation!.visits[0]!.attempts[0]!;
		expect(flowRunAttemptTab(flowRun, node(), first)).toMatchObject({
			kind: "ai-node",
			graphId: "graph_test",
			flowRunId: "flow_test",
			nodeRunId: "producer_first",
		});
		const codeNode = { ...node(), node_kind: "TypeScriptNode" as const };
		expect(flowRunAttemptTab(flowRun, codeNode, first)).toMatchObject({
			kind: "operation",
			operationId: "operation_producer_first",
		});
	});

	it("uses a completed latest run only for a matching displayed Snapshot", () => {
		const latest = {
			graph_id: "graph_test",
			graph_version_id: "snapshot_run",
			flow_run_id: "flow_test",
		};
		expect(
			graphOverlayFlowRunId({
				graphId: "graph_test",
				graphVersionId: "snapshot_run",
				latest,
			}),
		).toBe("flow_test");
		expect(
			graphOverlayFlowRunId({
				graphId: "graph_test",
				graphVersionId: "new_snapshot",
				latest,
			}),
		).toBeUndefined();
		expect(
			graphOverlayFlowRunId({
				graphId: "other_graph",
				graphVersionId: "snapshot_run",
				latest,
			}),
		).toBeUndefined();
		expect(
			graphOverlayFlowRunId({ graphId: "graph_test", latest }),
		).toBeUndefined();
		expect(
			graphOverlayFlowRunId({
				graphId: "graph_test",
				graphVersionId: "snapshot_run",
				latest,
				explicitFlowRunId: "historical_flow",
			}),
		).toBe("historical_flow");
	});

	it("starts with current state and a collapsed event log", () => {
		const flowRun = fixture();
		flowRun.flow_status = "succeeded";
		const client = queryClient();
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const html = render(
			<FlowRunPanel
				sessionId={flowRun.session_id}
				flowRunId={flowRun.flow_run_id}
				openTab={noop}
			/>,
			client,
		);
		expect(html).toContain("Example · FlowRun 2");
		expect(html).toContain("Execution completed");
		expect(html).not.toContain("flow-run-facts");
		expect(html).not.toContain(" UTC");
		expect(html).not.toContain(".000Z</strong>");
		expect(html).not.toContain("Execution event log");
		expect(html).not.toContain("Locate current work");
	});
});

describe("A step's complete output in its own tab", () => {
	it("opens one tab per NodeResult and renders its whole Markdown text and data", () => {
		const flowRun = fixture();
		flowRun.presentation!.visits[0]!.attempts[1]!.output = {
			node_result_id: "safe-second", value_kind: "json", text: "## Verdict", truncated: true, omitted_chars: 900,
		};
		const tab = openFlowRunOutputTab({ flowRunId: flowRun.flow_run_id, nodeResultId: "safe-second", title: "Write report · Output" });
		expect(tab).toEqual({
			id: `output:${encodeURIComponent(flowRun.flow_run_id)}:result%3Asafe-second`, kind: "output",
			title: "Write report · Output", flowRunId: flowRun.flow_run_id, nodeResultId: "safe-second",
		});
		const html = renderSteps(flowRun);
		expect(html).toContain('aria-label="Open Write report output, attempt 2"');
		expect(html).not.toContain("aria-expanded");
		const client = queryClient();
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const contentUrl = `/sessions/${flowRun.session_id}/flow-runs/${flowRun.flow_run_id}/node-results/safe-second/content`;
		client.setQueryData(["read", flowRun.session_id, "flow-output-content", contentUrl],
			'## Verdict\n\nREVISE — **two** points remain.\n\n```json\n{\n  "verdict": "REVISE",\n  "tail": "COMPLETE_TAIL_POINT"\n}\n```');
		const page = render(<FlowRunOutputPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} nodeResultId="safe-second" title={tab.title} openTab={noop} />, client);
		expect(page).toContain("<h2>Write report</h2>");
		expect(page).toContain(`FlowRun ${flowRun.presentation!.run_index} · Attempt 2`);
		expect(page).toMatch(/<h2[^>]*>Verdict<\/h2>/);
		expect(page).toContain('data-streamdown="strong">two</span>');
		expect(page).toContain('class="json-document-viewer"');
		expect(page).toContain("COMPLETE_TAIL_POINT");
		expect(page).not.toContain("Loading complete output");
	});
});

describe("A published output in its own tab", () => {
	it("names the OutputNode attempt each emission came from and keeps its own content and files", () => {
		const flowRun = fixture();
		const [first, second] = flowRun.presentation!.visits[0]!.attempts;
		first!.terminal_at = "2026-09-14T06:02:14.000Z";
		second!.terminal_at = "2026-09-14T06:03:40.000Z";
		const run = `/sessions/${flowRun.session_id}/flow-runs/${flowRun.flow_run_id}`;
		flowRun.presentation!.outputs = [first!, second!].map((item, index) => ({
			output_emission_id: `emission_${index + 1}`, node_run_id: item.node_run_id, graph_node_id: "producer",
			label: "Published report", text: `report ${index + 1}`, truncated: false,
			content_url: `${run}/outputs/emission_${index + 1}/content`,
			artifacts: index === 0 ? [{ artifact_id: "artifact_first", kind: "file" as const, mime: "text/plain", content_url: `${run}/artifacts/first`, label: "first-report.txt" }] : [],
		}));
		const pages = [1, 2].map((index) => {
			const client = queryClient();
			client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
			client.setQueryData(["read", flowRun.session_id, "flow-output-content", `${run}/outputs/emission_${index}/content`], `EMISSION_BODY_${index}`);
			return render(<FlowRunOutputPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} outputEmissionId={`emission_${index}`} title="Published report · Output" openTab={noop} />, client);
		});
		expect(pages[0]).toContain("<h2>Published report</h2>");
		expect(pages[0]).toContain("Attempt 1");
		expect(pages[0]).toContain('dateTime="2026-09-14T06:02:14.000Z"');
		expect(pages[0]).toContain("EMISSION_BODY_1");
		expect(pages[0]).toContain("first-report.txt");
		expect(pages[1]).toContain("Attempt 2");
		expect(pages[1]).toContain('dateTime="2026-09-14T06:03:40.000Z"');
		expect(pages[1]).toContain("EMISSION_BODY_2");
		expect(pages[1]).not.toContain("first-report.txt");
		expect(pages[1]).not.toContain("EMISSION_BODY_1");
	});
});

describe("FlowRun questions, results and current values", () => {
	it("distinguishes repeated Output labels and keeps exact Run value navigation", () => {
		const flowRun = cardFixture();
		const laterAttempt: FlowRunNodeAttemptDTO = {
			...attempt("producer_later", 3, "succeeded", "arrival"),
			created_at: "2026-09-14T00:01:00.000Z",
			started_at: "2026-09-14T00:01:00.000Z",
			terminal_at: "2026-09-14T00:01:12.000Z",
		};
		flowRun.nodes.push(laterAttempt);
		flowRun.presentation!.visits.push({
			...flowRun.presentation!.visits[0]!,
			visit_id: "arrival_producer_later",
			visit_no: 2,
			attempts: [laterAttempt],
			started_at: laterAttempt.started_at,
			summary: "Later report prepared",
		});
		const steps = renderSteps(flowRun);
		expect(steps).toContain('data-node-run-id="producer_first"');
		expect(steps).toContain('data-node-run-id="producer_second"');
		flowRun.presentation!.outputs = Array.from({ length: 8 }, (_, index) => ({
			output_emission_id: `chapter_${index + 1}`, graph_node_id: "output",
			label: "Output the full first chapter for each book", text: `# Chapter one\nBook ${index + 1}: ${"Distinct body text".repeat(3)}`,
			truncated: index === 7, content_url: index === 7 ? "/outputs/chapter_8" : undefined, artifacts: [],
		}));
		const outputs = render(<FlowRunOutputs flow={flowRun} />);
		expect(outputs.match(/Output the full first chapter for each book/g)).toHaveLength(1);
		expect(outputs).toContain("1. Book 1");
		expect(outputs).toContain("8. Book 8");
		expect(outputs).toContain("Read full output");
		flowRun.variables = [{ flow_run_id: flowRun.flow_run_id, graph_version_id: flowRun.graph_version_id,
			variable_name: "J", variable_type: "json", has_initial: false, is_set: true, has_value: true,
			value_kind: "array", value_preview: preview('["F01","F14"]') }];
		const values = render(<FlowRunVariables flow={flowRun} openTab={noop} />);
		expect(values).toContain("F01");
		expect(values).toContain("Open this run’s value");
		flowRun.variables[0]!.value_preview = { text: '{"book_id":"BOOK_1","nested":{"chapter_no":2}}', truncated: true, omitted_chars: 100, max_chars: 12_000 };
		flowRun.variables[0]!.value_content_url = "/sessions/session_1/flow-runs/flow_1/variables/J/content";
		const truncated = render(<FlowRunVariables flow={flowRun} openTab={noop} />);
		expect(truncated).toContain('&quot;book_id&quot;');
		expect(truncated).toContain('&quot;chapter_no&quot;');
		expect(truncated).toContain("Load complete value");
		expect(truncated).toContain("Preview only");
	});
	it("keeps the label for a single output and uses key clues for several same-label JSON outputs", () => {
		const flowRun = cardFixture();
		const json = (id: string, total: number) => ({
			output_emission_id: id, graph_node_id: "output", label: "Output summary JSON", value_kind: "json" as const,
			text: JSON.stringify({ items: [{ name: "apples", quantity: 12 }], total }, null, 2), truncated: false, artifacts: [],
		});
		flowRun.presentation!.outputs = [json("single", 63)];
		const single = render(<FlowRunOutputs flow={flowRun} />);
		expect(single).toContain(">Output summary JSON<");
		expect(single).not.toContain("1. Output summary JSON");
		expect(single).not.toContain("1. {</span>");
		expect(single).not.toContain("1. {&quot;");
		flowRun.presentation!.outputs = [json("first", 63), json("second", 64)];
		const several = render(<FlowRunOutputs flow={flowRun} />);
		expect(several.match(/Output summary JSON/g)).toHaveLength(1);
		expect(several).toContain("1. { items: [1 items], total: 63 }");
		expect(several).toContain("2. { items: [1 items], total: 64 }");
		expect(several).not.toContain("1. {</span>");
		flowRun.presentation!.outputs = [
			{ ...json("text_a", 1), value_kind: "text" as const, text: "{\n}\nFirst body" },
			{ ...json("text_b", 2), value_kind: "text" as const, text: "{\n}\nSecond body" },
		];
		const texts = render(<FlowRunOutputs flow={flowRun} />);
		expect(texts).toContain("1. First body");
		expect(texts).toContain("2. Second body");
	});
	it("shows the FlowRun page time and current visit without a Captain summary card", () => {
		const flowRun = fixture();
		flowRun.started_at = "2026-09-14T06:02:11.000Z";
		delete flowRun.terminal_at;
		flowRun.presentation!.visits[1]!.attempts.push(
			{ ...attempt("consumer_running", 1, "running", "arrival"), started_at: "2026-09-14T06:03:00.000Z" },
		);
		flowRun.graph.nodes.push({ ...node(), graph_node_id: flowRun.presentation!.visits[1]!.graph_node_id, label: "Check report" });
		const client = queryClient();
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const html = render(<FlowRunPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} openTab={noop} />, client);
		expect(html).toContain('<time dateTime="2026-09-14T06:02:11.000Z">');
		expect(html).toContain("Started ");
		expect(html).toContain("Check report");
		expect(html).not.toContain('class="captain-flow-card"');
		flowRun.flow_status = "cancelled";
		flowRun.terminal_at = "2026-09-14T06:04:02.000Z";
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const stopped = render(<FlowRunPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} openTab={noop} />, client);
		expect(stopped).toContain(" → <time dateTime=\"2026-09-14T06:04:02.000Z\">");
		expect(stopped).not.toContain("Ended ");
	});

	it("folds answered questions into a collapsed history below the timeline and keeps pending on top", () => {
		const flowRun = fixture();
		flowRun.presentation!.input_requests = [
			{
				...question("answered"),
				input_request_id: "request_old",
				question: "OLD_QUESTION",
			},
			{
				...question("cancelled"),
				input_request_id: "request_cancelled",
				question: "CANCELLED_QUESTION",
			},
			question("answered"),
			{ ...question("pending"), input_request_id: "request_pending" },
		];
		const pending = render(
			<FlowRunQuestions flow={flowRun} openTab={noop} mode="pending" />,
		);
		expect(pending.match(/<textarea/g)).toHaveLength(1);
		expect(pending).not.toContain("SHIP_ANSWER");
		expect(pending).not.toContain("OLD_QUESTION");
		const history = render(
			<FlowRunQuestions flow={flowRun} openTab={noop} mode="history" />,
		);
		expect(history).toContain('<details class="flow-answered-history"');
		expect(history).not.toContain(
			'<details class="flow-answered-history" open',
		);
		expect(history).toContain("<summary>Answered questions (3)</summary>");
		expect(history).toContain("OLD_QUESTION");
		expect(history).toContain("CANCELLED_QUESTION");
		expect(history).toContain("SHIP_ANSWER");
		expect(history).not.toContain("<textarea");
		const latest = render(
			<FlowRunQuestions flow={flowRun} openTab={noop} mode="latest" />,
		);
		expect(latest).toContain("SHIP_ANSWER");
		expect(latest).not.toContain("OLD_QUESTION");
		expect(latest).not.toContain("CANCELLED_QUESTION");
		expect(latest).not.toContain("<details");
		const client = queryClient();
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const panel = render(
			<FlowRunPanel
				sessionId={flowRun.session_id}
				flowRunId={flowRun.flow_run_id}
				openTab={noop}
			/>,
			client,
		);
		expect(panel.indexOf("<textarea")).toBeLessThan(panel.indexOf('aria-label="FlowRun timeline"'));
		expect(panel.indexOf('aria-label="FlowRun timeline"')).toBeLessThan(
			panel.indexOf("Answered questions (3)"),
		);
	});
	it("shows one pending question on the FlowRun page without a JSON mode", () => {
		const flowRun = fixture();
		flowRun.presentation!.input_requests = [question("pending")];
		const html = render(<FlowRunQuestions flow={flowRun} openTab={noop} />);
		expect(html.match(/DEPLOY_QUESTION/g)).toHaveLength(1);
		expect(html.match(/<textarea/g)).toHaveLength(1);
		expect(html).not.toContain("Answer format");
		expect(html).not.toContain("JSON value");
		expect(html).not.toContain("Queued");
		expect(flowRunInputAsAnswerRequest(question("pending"))).toMatchObject({
			input_request_id: "request_exact",
			has_answer: false,
			status: "pending",
		});
	});

	it("lists questions asked at the same time by parallel nodes, each with its asker", () => {
		const flowRun = fixture();
		const asked = (node: string, label: string, text: string): FlowRunInputPresentationDTO => ({
			...question("pending"), input_request_id: `request_${node}`, node_run_id: `run_${node}`, graph_node_id: node, question: text,
			asked_by: { kind: "ai_node", graph_node_id: node, node_label: label, node_run_id: `run_${node}`, flow_run_id: "flow",
				graph_id: "graph", graph_version_id: "graph_version", conversation_id: `conversation_${node}` },
		});
		flowRun.presentation!.input_requests = [asked("left", "Left reviewer", "LEFT_QUESTION"), asked("right", "Right reviewer", "RIGHT_QUESTION"), question("pending")];
		const html = render(<FlowRunQuestions flow={flowRun} openTab={noop} />);
		expect(html.match(/<textarea/g)).toHaveLength(3);
		for (const text of ["Left reviewer asks", "Right reviewer asks", "Input needed · Question", "LEFT_QUESTION", "RIGHT_QUESTION", "DEPLOY_QUESTION"])
			expect(html).toContain(text);
		// Only an AINode has a Conversation where the person can ask back before answering.
		expect(html.match(/Open conversation/g)).toHaveLength(2);
		expect(html).toContain('data-graph-node-id="left" data-asked-by="ai_node"');
	});

	it.each(["answered", "cancelled"] as const)(
		"renders durable %s question history after reload without a form",
		(status) => {
			const flowRun = fixture();
			flowRun.presentation!.input_requests = [question(status)];
			const first = render(<FlowRunQuestions flow={flowRun} openTab={noop} mode="history" />);
			const reload = render(
				<FlowRunQuestions
					flow={JSON.parse(JSON.stringify(flowRun))}
					openTab={noop}
					mode="history"
				/>,
			);
			expect(first).toBe(reload);
			expect(reload).toContain("DEPLOY_QUESTION");
			expect(reload).not.toContain("<textarea");
			if (status === "answered") expect(reload).toContain("SHIP_ANSWER");
			expect(() => flowRunInputAsAnswerRequest(question(status))).toThrow(
				"Only pending",
			);
		},
	);

	it("marks a shortened answer and keeps its exact InputRequest detail accessible", () => {
		const flowRun = fixture();
		flowRun.presentation!.input_requests = [
			{
				...question("answered"),
				answer_preview: { text: "BOUNDED_ANSWER", truncated: true },
			},
		];
		expect(render(<FlowRunQuestions flow={flowRun} openTab={noop} />)).toBe("");
		const html = render(
			<FlowRunQuestions flow={flowRun} openTab={noop} mode="history" />,
		);
		expect(html).toContain("BOUNDED_ANSWER");
		expect(html).toContain(
			"Additional answer content is outside this preview.",
		);
		expect(html).toContain("Open answer details");
		expect(html).not.toContain("<textarea");
	});

	it("submits text through the exact existing input answer authority", async () => {
		const receipt = {
			status: "already_applied" as const,
			current_ref: {
				kind: "flow_run" as const,
				session_id: idSchema.parse("session_test"),
				flow_run_id: idSchema.parse("flow_test"),
			},
		};
		const input = flowRunInputAsAnswerRequest(question("pending"));
		const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(receipt)));
		try {
			const admission = parseInputRequestAnswerDraft("text", "SHIP_ANSWER");
			expect(admission.ok).toBe(true);
			if (!admission.ok) throw new Error(admission.message);
			const command = prepareInputRequestAnswer({
				sessionId: "session_test", clientCommandId: "client_flow_answer",
				requestedBy: { actor_id: "actor_captain" },
			}, { inputRequestId: input.input_request_id, answer: admission.answer });
			expect(await submitPreparedConversationCommand(command)).toEqual(receipt);
			expect(fetcher).toHaveBeenCalledExactlyOnceWith(
				"/sessions/session_test/input-requests/request_exact/answer",
				expect.objectContaining({ method: "POST", body: JSON.stringify({
					client_command_id: "client_flow_answer",
					payload: { answer: "SHIP_ANSWER", requested_by: { actor_id: "actor_captain" } },
				}) }),
			);
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each(["queued", "running", "waiting_input", "waiting_interaction", "waiting_tool", "waiting_agent", "pausing", "paused", "failed", "interrupted", "cancelled", "succeeded"] as const)("orders current visits and outputs for %s", (status) => {
		const flowRun = fixture(); flowRun.flow_status = status;
		flowRun.presentation!.outputs = [{ output_emission_id: "order-output", graph_node_id: "publish", label: "Published result", text: "ORDERED_OUTPUT_SENTINEL", truncated: false, artifacts: [] }];
		const client = queryClient(); client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const html = render(<FlowRunPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} openTab={noop} />, client);
		const beforeVisits = html.indexOf("ORDERED_OUTPUT_SENTINEL") < html.indexOf('aria-label="FlowRun timeline"');
		expect(beforeVisits).toBe(status === "succeeded" || status === "cancelled");
	});

	it("distinguishes missing output information from a real empty result", () => {
		const flowRun = fixture();
		flowRun.flow_status = "succeeded";
		flowRun.presentation = undefined;
		const missing = render(<FlowRunOutputs flow={flowRun} showEmpty />);
		expect(missing).toContain("Output information is unavailable");
		expect(missing).not.toContain("No output was published");
		flowRun.presentation = { ...fixture().presentation!, outputs: [] };
		expect(render(<FlowRunOutputs flow={flowRun} showEmpty />)).toContain("No output was published in this FlowRun.");
		flowRun.flow_status = "running";
		expect(render(<FlowRunOutputs flow={flowRun} showEmpty />)).toContain("No published output yet.");
	});

	it("keeps the FlowRun status next to navigation and renders typed output artifacts", () => {
		const flowRun = fixture();
		flowRun.flow_status = "succeeded";
		flowRun.presentation!.outputs = [
			{
				output_emission_id: "output",
				graph_node_id: "publish",
				label: "Report",
				text: "Business validation failed.",
				truncated: true,
				artifacts: [
					{
						artifact_id: "image",
						kind: "image",
						mime: "image/png",
						content_url: "/sessions/session_test/artifacts/image/content",
						label: "Report image",
					},
					{
						artifact_id: "file",
						kind: "file",
						mime: "text/plain",
						content_url: "/sessions/session_test/artifacts/file/content",
						label: "report.txt",
					},
				],
			},
		];
		const client = queryClient();
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), flowRun);
		const html = render(<FlowRunPanel sessionId={flowRun.session_id} flowRunId={flowRun.flow_run_id} openTab={noop} />, client);
		expect(html).toContain("Execution completed");
		expect(html).toContain("Business validation failed.");
		expect(html).toContain("Additional output is outside this preview.");
		expect(html).toContain(
			'src="/sessions/session_test/artifacts/image/content"',
		);
		expect(html).toContain(
			'href="/sessions/session_test/artifacts/file/content"',
		);
		expect(html.indexOf("Open in Graph")).toBeLessThan(
			html.indexOf("Business validation"),
		);
	});

	it("shows current false/zero and unset values without inventing variable history", () => {
		const flowRun = fixture();
		flowRun.variables = [
			{
				flow_run_id: flowRun.flow_run_id,
				graph_version_id: flowRun.graph_version_id,
				variable_name: "counter",
				variable_type: "number",
				has_initial: true,
				is_set: true,
				has_value: true,
				value_kind: "number",
				value_preview: preview("0"),
			},
			{
				flow_run_id: flowRun.flow_run_id,
				graph_version_id: flowRun.graph_version_id,
				variable_name: "ready",
				variable_type: "boolean",
				has_initial: false,
				is_set: true,
				has_value: true,
				value_kind: "boolean",
				value_preview: preview("false"),
			},
			{
				flow_run_id: flowRun.flow_run_id,
				graph_version_id: flowRun.graph_version_id,
				variable_name: "missing",
				variable_type: "string",
				has_initial: false,
				is_set: false,
				has_value: false,
			},
		];
		const html = render(<FlowRunVariables flow={flowRun} />);
		expect(html).toContain('class="code-preview variable-value-preview">0</pre>');
		expect(html).toContain('class="code-preview variable-value-preview">false</pre>');
		expect(html).toContain("Not set");
		expect(html).not.toContain("history");
		expect(html).not.toContain("writer");
	});
});

describe("Inline FlowRun tool status", () => {
	it("uses the same exact compact status for historical FlowRun admissions and keeps terminal tool results immutable", () => {
		const flowRun = cardFixture();
		const client = queryClient();
		client.setQueryData(qk.flowRunSummary(flowRun.session_id, flowRun.flow_run_id), { ...cardSummary(flowRun), flow_status: "cancelled" });
		client.setQueryData(qk.flowRun(flowRun.session_id, flowRun.flow_run_id), { ...flowRun, flow_status: "succeeded" });
		function Tool({ terminal = false }: { terminal?: boolean }) {
			const presentation = useFlowRunToolPresentation(flowRun.session_id, { graph_id: flowRun.graph_id, flow_run_id: flowRun.flow_run_id,
				status: terminal ? "succeeded" : "accepted", ...(terminal ? { execution_phase: "terminal" } : {}) });
			return <span>{presentation?.summary}</span>;
		}
		try {
			expect(render(<Tool />, client)).toContain("Current flow: cancelled.");
			expect(render(<Tool terminal />, client)).toContain("FlowRun succeeded.");
			const summary = cardSummary(flowRun);
			expect(flowRunActivePollInterval({ ...summary, flow_status: "succeeded" })).toBe(false);
			expect(flowRunActivePollInterval({ ...summary, flow_status: "cancelled" })).toBe(false);
			expect(flowRunActivePollInterval({ ...summary, flow_status: "waiting_input" })).toBeGreaterThan(0);
		} finally { client.clear(); }
	});
});

function cardFixture(): FlowRunPageDTO {
	const flowRun = fixture();
	delete flowRun.terminal_at;
	for (const visit of flowRun.presentation!.visits) {
		if (!visit.attempts.length) visit.attempts.push({ ...attempt("current_work", 1, "running", "arrival"), graph_node_id: visit.graph_node_id });
	}
	flowRun.presentation!.outputs = [{ output_emission_id: "output_card", node_run_id: "output_node", source_node_result_id: "source_result", graph_node_id: "output",
		label: "Result file", text: "Visible result", truncated: true, content_url: "/outputs/exact/content", artifacts: [] }];
	return flowRun;
}

function cardSummary(flowRun: FlowRunPageDTO): FlowRunSummaryDTO {
	const latest = latestAINodeResult(flowRun);
	const presentation = flowRun.presentation!;
	return {
		status: "ok", kind: "flow_run_summary", session_id: flowRun.session_id, flow_run_id: flowRun.flow_run_id,
		graph_id: flowRun.graph_id, graph_version_id: flowRun.graph_version_id, flow_status: flowRun.flow_status,
		control_state: flowRun.control_state, created_at: flowRun.created_at, updated_at: flowRun.updated_at,
		started_at: flowRun.started_at, terminal_at: flowRun.terminal_at, actions: flowRun.actions, recovery: flowRun.recovery,
		latest_error: flowRun.latest_error, work_protection: flowRun.work_protection,
		presentation: { graph_name: presentation.graph_name, graph_revision_no: presentation.graph_revision_no,
			run_index: presentation.run_index, input_requests: presentation.input_requests, outputs: presentation.outputs },
		current_work: currentFlowVisits(flowRun).map((visit) => ({ visit_id: visit.visit_id, label: visit.label,
			summary: visit.summary, symbol: visit.attempts.at(-1)!.symbol })),
		latest_ai_node_result: latest ? { label: latest.label, summary: latest.summary } : undefined,
	};
}

function renderSelectedStep(flowRun: FlowRunPageDTO, visitId: string, nodeRunId: string): string {
	const at = Date.parse(now);
	return render(<FlowRunStepDetail flow={flowRun} chart={buildFlowRunChart(flowRun, at)}
		selection={{ visitId, nodeRunId }} now={at} openTab={noop} onSelect={noop} />);
}

function queryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
		},
	});
}
function render(element: ReactNode, client = queryClient()) {
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		);
	} finally {
		client.clear();
	}
}
function preview(text: string) {
	return { text, truncated: false, omitted_chars: 0, max_chars: text.length };
}
function question(
	status: FlowRunInputPresentationDTO["status"],
): FlowRunInputPresentationDTO {
	return {
		input_request_id: "request_exact",
		node_run_id: "question_node",
		graph_node_id: "question",
		asked_by: { kind: "input_node", graph_node_id: "question", node_label: "Question", node_run_id: "question_node", flow_run_id: "flow", graph_id: "graph", graph_version_id: "graph_version" },
		status,
		question: "DEPLOY_QUESTION",
		answer_label: "Decision",
		...(status === "answered"
			? {
					answer_preview: { text: "SHIP_ANSWER", truncated: false },
					answered_at: now,
				}
			: {}),
		created_at: now,
	};
}
function node(): GraphVisualNodeDTO {
	return {
		graph_node_id: "producer",
		node_kind: "AINode",
		label: "Write report",
		shape: "rectangle",
		target_ref: {
			kind: "graph_node",
			session_id: "session_test",
			graph_version_id: "snapshot_run",
			graph_node_id: "producer",
		},
		scope_refs: [],
		runtime: {
			node_run_id: "producer_second",
			status: "succeeded",
			execution_state: "completed",
		},
	};
}
function attempt(
	id: string,
	n: number,
	status: string,
	cause: FlowRunNodeAttemptDTO["cause"],
): FlowRunNodeAttemptDTO {
	return {
		node_run_id: id,
		graph_node_id: "producer",
		attempt: n,
		status,
		execution_state: status === "failed" ? "failed" : "completed",
		has_error: status === "failed",
		created_at: now,
		pending_ai_node_user_message_count: 0,
		cause,
		summary: `Attempt ${n} result`,
		symbol:
			status === "failed"
				? "failed"
				: status === "running"
					? "running"
					: status === "waiting_input"
						? "waiting"
						: "done",
		detail_line: `Attempt ${n} detail`,
		...(status === "failed" || status === "succeeded"
			? { duration_ms: status === "failed" ? 3_000 : 12_000 }
			: {}),
		ai_node_runtime: { conversation_id: "conversation_producer" },
		execution_operation_ref: {
			kind: "operation",
			session_id: "session_test",
			operation_id: `operation_${id}`,
		},
	};
}
function fixture(): FlowRunPageDTO {
	const first = attempt("producer_first", 1, "failed", "arrival");
	const second = attempt("producer_second", 2, "succeeded", "guard_repair");
	const visits: FlowRunNodeVisitDTO[] = [
		{
			visit_id: "arrival_producer",
			graph_node_id: "producer",
			visit_no: 1,
			label: "Write report",
			node_kind: "AINode",
			status: "succeeded",
			execution_state: "completed",
			attempts: [first, second],
			summary: "Report prepared",
		},
		{
			visit_id: "arrival_consumer",
			graph_node_id: "consumer",
			visit_no: 1,
			label: "Check report",
			node_kind: "TypeScriptNode",
			status: "running",
			execution_state: "not_run",
			attempts: [],
			summary: "Checking report",
		},
	];
	return {
		status: "ok",
		kind: "flow_run",
		session_id: "session_test",
		flow_run_id: "flow_test",
		graph_id: "graph_test",
		graph_version_id: "snapshot_run",
		flow_status: "running",
		created_at: now,
		started_at: now,
		updated_at: now,
		terminal_at: "2026-09-14T00:06:11.000Z",
		graph: {
			view: "flow_run",
			graph_version_id: "snapshot_run",
			flow_run_id: "flow_test",
			nodes: [node()],
			edges: [],
			variables: [],
			layout: {} as FlowRunPageDTO["graph"]["layout"],
		},
		nodes: [first, second],
		outputs: [],
		pending_ai_node_user_messages: [],
		actions: [],
		variables: [],
		guard_checks: [first, second].map((run) => ({
			guard_check_id: `guard_${run.node_run_id}`,
			guard_id: "guard",
			outcome: "passed",
			flow_run_id: "flow_test",
			node_run_id: run.node_run_id,
			graph_version_id: "snapshot_run",
			graph_node_id: "producer",
			attempt: run.attempt,
			has_result: true,
			created_at: now,
		})),
		guard_policy_decisions: [],
		active_operations: [],
		recent_operations: [],
		active_search_exhausted: true,
		recent_search_exhausted: true,
		node_results: [first, second].map((run, index) => ({
			node_result_id: `result_${run.node_run_id}`,
			node_run_id: run.node_run_id,
			graph_node_id: "producer",
			attempt: run.attempt,
			value_kind: "text",
			result_preview: preview(index ? "SECOND_RESULT" : "FIRST_RESULT"),
			created_at: now,
		})),
		output_node_emissions: [],
		presentation: {
			graph_name: "Example",
			graph_revision_no: 3,
			run_index: 2,
			visits,
			input_requests: [],
			outputs: [],
		},
	};
}


describe("paused questionnaire attention", () => {
 it("shows one question alongside the selected reopened attempt's Waiting for you state", () => {
  const flowRun = fixture();
  flowRun.flow_status = "paused"; delete flowRun.terminal_at;
  const visit = flowRun.presentation!.visits[0]!;
  const run = attempt("producer_waiting", 1, "paused", "arrival");
  run.started_at = now; run.symbol = "queued";
  run.lifecycle = [{ id: "waiting", kind: "status", status: "waiting_input", label: "Waiting input", occurred_at: now }];
  visit.status = "paused"; visit.attempts = [run];
  flowRun.presentation!.visits = [visit]; flowRun.nodes = [run];
  const at = Date.parse(now) + 1700;
  const chart = buildFlowRunChart(flowRun, at);
  const step = render(<FlowRunStepDetail flow={flowRun} chart={chart} selection={{ visitId: visit.visit_id, nodeRunId: run.node_run_id }} now={at} openTab={noop} onSelect={noop} />);
  expect(step).toContain("Waiting for you · 1.7s+");
  const summary = render(<FlowRunChart flow={flowRun} chart={chart} now={at} follow={false} onFollowChange={noop} onSelect={noop} />);
  expect(summary).toContain("<dt>waiting for you</dt><dd>1</dd>");
 });
});

describe("unfinished duration format", () => {
 it("marks live summary, row and step duration with +, and removes it once ended", () => {
  const flowRun = fixture(); delete flowRun.terminal_at;
  const visit = flowRun.presentation!.visits[0]!;
  const run = attempt("producer_live", 1, "running", "arrival");
  run.started_at = now; delete run.duration_ms;
  visit.started_at = now; visit.status = "running"; visit.attempts = [run];
  flowRun.presentation!.visits = [visit]; flowRun.nodes = [run];
  const at = Date.parse(now) + 1700;
  const chart = buildFlowRunChart(flowRun, at);
  const html = render(<FlowRunChart flow={flowRun} chart={chart} now={at} follow={false} onFollowChange={noop} onSelect={noop} />);
  expect(html).toContain("<dd>1.7s+</dd>");
  expect(html).toMatch(/class="flow-chart-num">1.7s\+<\/div>/);
  const step = render(<FlowRunStepDetail flow={flowRun} chart={chart} selection={{visitId:visit.visit_id,nodeRunId:run.node_run_id}} now={at} openTab={noop} onSelect={noop} />);
  expect(step).toContain("Running · 1.7s+");
  flowRun.terminal_at = new Date(at).toISOString(); flowRun.flow_status = "succeeded";
  const ended = render(<FlowRunChart flow={flowRun} chart={buildFlowRunChart(flowRun,at)} now={at} follow={false} onFollowChange={noop} onSelect={noop} />);
  expect(ended).toContain("<dd>1.7s</dd>");
  expect(ended).not.toContain("1.7s+");
 });
});
