import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FlowRunStepDetail } from "../../../../../webUI/flowRuns/flowRunStepDetail";
import type { FlowRunNodeAttemptDTO, FlowRunNodeVisitDTO, FlowRunPageDTO } from "../../../../../server";
import {
	type ChartGroupRow,
	type ChartNodeRow,
	buildFlowRunChart,
	chartDuration,
	chartRulerLabel,
	chartScale,
	CHART_MIN_INTERVAL_PX,
	currentSegments,
	defaultChartSelection,
	defaultCollapsedGroupIds,
	errorAndWaitCollapsedGroupIds,
	moveChartSelection,
	visibleChartRows,
} from "../../../../../webUI/flowRuns/flowRunChartModel";
import { inputSource, conversationInputEntries } from "../../../../../webUI/conversations/input/conversationInputsNavigator";
import { processShortName } from "../../../../../webUI/operations/processPresentation";

const T0 = Date.parse("2026-11-10T10:00:00Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function attempt(nodeId: string, no: number, from: number, to: number | undefined, extra: Partial<FlowRunNodeAttemptDTO> = {}): FlowRunNodeAttemptDTO {
	return {
		node_run_id: `${nodeId}:${no}:${from}`, graph_node_id: nodeId, attempt: no, status: to === undefined ? "running" : "succeeded",
		execution_state: to === undefined ? "not_run" : "completed", has_error: false, created_at: at(from), started_at: at(from),
		...(to === undefined ? {} : { terminal_at: at(to) }), pending_ai_node_user_message_count: 0,
		cause: "arrival", summary: "", symbol: to === undefined ? "running" : "done", detail_line: "", ...extra,
	} as FlowRunNodeAttemptDTO;
}

function visit(nodeId: string, no: number, attempts: FlowRunNodeAttemptDTO[]): FlowRunNodeVisitDTO {
	return { visit_id: `${nodeId}#${no}`, graph_node_id: nodeId, visit_no: no, label: nodeId, node_kind: "AINode", status: "succeeded",
		execution_state: "completed", started_at: attempts[0]?.started_at, attempts, summary: "" } as FlowRunNodeVisitDTO;
}

function flowRun(nodes: { id: string; kind?: string; y: number; x?: number }[], visits: FlowRunNodeVisitDTO[], extra: Partial<FlowRunPageDTO> = {}, regions: unknown[] = []): FlowRunPageDTO {
	return {
		status: "ok", kind: "flow_run", session_id: "s", flow_run_id: "f", graph_id: "g", graph_version_id: "v", flow_status: "succeeded",
		created_at: at(0), started_at: at(0), updated_at: at(999), terminal_at: at(Math.max(0, ...visits.flatMap(v => v.attempts.map(a => (Date.parse(a.terminal_at ?? at(0)) - T0) / 1000)))),
		graph: {
			nodes: nodes.map(node => ({ graph_node_id: node.id, node_kind: node.kind ?? "AINode", label: node.id, shape: "rectangle", scope_refs: [] })),
			edges: [], regions,
			layout: { nodes: nodes.map(node => ({ graph_node_id: node.id, x: node.x ?? 0, y: node.y, width: 200, height: 64 })) },
		},
		nodes: [], presentation: { visits, input_requests: [] }, ...extra,
	} as unknown as FlowRunPageDTO;
}

const nodeRow = (chart: ReturnType<typeof buildFlowRunChart>, id: string) =>
	chart.rows.find((row): row is ChartNodeRow => row.type === "node" && row.node.graph_node_id === id);

describe("FlowRun time bars", () => {
	it.each([
		["paused", "Paused"], ["waiting_input", "Waiting for you"], ["running", "Running"],
	] as const)("names another open step's actual %s state", (status, label) => {
		const selected = visit("selected", 1, [attempt("selected", 1, 0, 1)]);
		const other = visit("A", 1, [attempt("A", 1, 0, undefined, { status, symbol: status === "waiting_input" ? "waiting" : "running" })]);
		const run = flowRun([{ id: "selected", y: 0 }, { id: "A", y: 100 }], [selected, other], {
			flow_status: "running", terminal_at: undefined,
		});
		run.presentation!.outputs = [];
		const now = T0 + 10_000;
		const html = renderToStaticMarkup(createElement(FlowRunStepDetail, { flow: run, chart: buildFlowRunChart(run, now),
			selection: { visitId: selected.visit_id, nodeRunId: selected.attempts[0]!.node_run_id }, now, openTab: () => undefined, onSelect: () => undefined }));
		const also = html.match(/class="flow-step-also"[^>]*>(.*?)<\/p>/s)?.[0];
		expect(also).toContain(`A · ${label}`);
		expect(also).not.toContain("Also running:");
	});
	it("keeps a visit's attempts on one bar: rejected tries yellow, the last one its own outcome", () => {
		const rejected = { guard: { output_guard: "failed" as const, reason: "tests missing" }, symbol: "failed" as const };
		const chart = buildFlowRunChart(flowRun([{ id: "impl", y: 0 }], [visit("impl", 1, [
			attempt("impl", 1, 0, 120, rejected), attempt("impl", 2, 120, 200, rejected), attempt("impl", 3, 200, 255),
		])]), T0 + 1e6);
		const row = nodeRow(chart, "impl")!;
		expect(row.segments.map(segment => segment.kind)).toEqual(["rej", "rej", "ok"]);
		expect(row.segments[0]).toMatchObject({ attempt: 1, detail: "tests missing" });
		expect(row.visits).toBe(1);
		expect(row.totalMs).toBe(255_000);

		const exhausted = buildFlowRunChart(flowRun([{ id: "impl", y: 0 }], [visit("impl", 1, [
			attempt("impl", 1, 0, 120, rejected), attempt("impl", 2, 120, 250, rejected),
		])]), T0 + 1e6);
		expect(nodeRow(exhausted, "impl")!.segments.map(segment => segment.kind)).toEqual(["rej", "fail"]);
	});

	it("splits the time an attempt waited for the user from its work", () => {
		const lifecycle = [
			{ id: "a", kind: "status", status: "running", label: "Running", occurred_at: at(0) },
			{ id: "b", kind: "input", status: "waiting_input", label: "Waiting", occurred_at: at(20) },
			{ id: "c", kind: "input", status: "answered", label: "Answered", occurred_at: at(740) },
			{ id: "d", kind: "status", status: "succeeded", label: "Succeeded", occurred_at: at(770) },
		] as FlowRunNodeAttemptDTO["lifecycle"];
		const chart = buildFlowRunChart(flowRun([{ id: "ask", y: 0 }], [visit("ask", 1, [attempt("ask", 1, 0, 770, { lifecycle })])]), T0 + 1e6);
		const segments = nodeRow(chart, "ask")!.segments;
		expect(segments.map(segment => [segment.kind, (segment.start - T0) / 1000, (segment.end - T0) / 1000])).toEqual([
			["ok", 0, 20], ["wait", 20, 740], ["ok", 740, 770],
		]);
	});

	it("shows a running attempt up to now, and Start and End from their NodeRuns", () => {
		const now = T0 + 90_000;
		const page = flowRun([{ id: "start", kind: "StartNode", y: 0 }, { id: "work", y: 100 }, { id: "end", kind: "EndNode", y: 200 }],
			[visit("work", 1, [attempt("work", 1, 1, undefined)])],
			{ flow_status: "running", terminal_at: undefined, nodes: [{ node_run_id: "nr_start", graph_node_id: "start", attempt: 1, status: "succeeded", execution_state: "completed", has_error: false, created_at: at(0), started_at: at(0), terminal_at: at(1), pending_ai_node_user_message_count: 0 }] as FlowRunPageDTO["nodes"] });
		const chart = buildFlowRunChart(page, now);
		expect(nodeRow(chart, "start")!.segments).toHaveLength(1);
		expect(nodeRow(chart, "work")!.segments[0]).toMatchObject({ kind: "run", end: now });
		expect(nodeRow(chart, "end")!.visits).toBe(0);
		expect(chart.summary.durationMs).toBe(90_000);
	});

	it("keeps each branch together under its heading and counts loop rounds at the loop's first node", () => {
		const regions = [
			{ region_id: "loop:a", kind: "loop", title: "Each batch", first_node_id: "a", node_ids: ["a", "b1", "b1b", "b2", "c"], depth: 0 },
			{ region_id: "parallel:a", kind: "parallel", title: "Parallel · 2 branches", node_ids: ["a", "b1", "b1b", "b2", "c"], depth: 1 },
			{ region_id: "branch:x", kind: "branch", title: "x", node_ids: ["b1", "b1b"], depth: 2 },
			{ region_id: "branch:y", kind: "branch", title: "y", node_ids: ["b2"], depth: 2 },
		];
		// b1 and b2 sit side by side; b1b sits lower, below b2's row, but still belongs to branch x.
		const nodes = [{ id: "a", y: 0 }, { id: "b1", y: 100, x: 0 }, { id: "b2", y: 100, x: 300 }, { id: "b1b", y: 200, x: 0 }, { id: "c", y: 300 }];
		const visits = [
			visit("a", 1, [attempt("a", 1, 0, 1)]), visit("b1", 1, [attempt("b1", 1, 1, 10)]), visit("b2", 1, [attempt("b2", 1, 1, 5)]), visit("c", 1, [attempt("c", 1, 10, 11)]),
			visit("a", 2, [attempt("a", 1, 11, 12)]), visit("b1", 2, [attempt("b1", 1, 12, 20)]), visit("c", 2, [attempt("c", 1, 20, 21)]),
		];
		const chart = buildFlowRunChart(flowRun(nodes, visits, {}, regions), T0 + 1e6);
		expect(chart.rows.map(row => row.type === "group" ? row.label : row.node.graph_node_id)).toEqual([
			"↻ Each batch · 2 rounds", "a", "∥ x", "b1", "b1b", "∥ y", "b2", "c",
		]);
		expect(nodeRow(chart, "b1")!.segments.map(segment => segment.round)).toEqual([1, 2]);
		expect(nodeRow(chart, "c")!.depth).toBe(1);
		expect(nodeRow(chart, "b1b")!.visits).toBe(0);
	});

	it("reads an AINode's reply wait from the blocked list, leaves queued attempts out, and keeps instant steps visible", () => {
		const now = T0 + 600_000;
		const waiting = attempt("ask", 1, 0, undefined);
		const queued = { ...attempt("next", 1, 0, undefined), started_at: undefined, symbol: "queued" as const };
		const page = flowRun([{ id: "ask", y: 0 }, { id: "next", y: 100 }, { id: "tick", kind: "TypeScriptNode", y: 200 }],
			[visit("ask", 1, [waiting]), visit("next", 1, [queued]), visit("tick", 1, [attempt("tick", 1, 30, 30)])],
			{ flow_status: "running", terminal_at: undefined, presentation: { visits: [], input_requests: [],
				blocked_ai_nodes: [{ node_run_id: waiting.node_run_id, since: at(45), reason: "waiting_reply" }] } as never });
		page.presentation!.visits = [visit("ask", 1, [waiting]), visit("next", 1, [queued]), visit("tick", 1, [attempt("tick", 1, 30, 30)])];
		const chart = buildFlowRunChart(page, now);
		expect(nodeRow(chart, "ask")!.segments.map(segment => [segment.kind, (segment.start - T0) / 1000])).toEqual([["ok", 0], ["wait", 45]]);
		expect(nodeRow(chart, "next")!.segments).toHaveLength(0);
		const tick = nodeRow(chart, "tick")!.segments[0]!;
		expect(tick.ms).toBe(0);
		expect(tick.end).toBeGreaterThan(tick.start);
	});

	it("still shows a later reply wait after an answered questionnaire, and an instant last step adds no time", () => {
		const lifecycle = [
			{ id: "a", kind: "status", status: "running", label: "Running", occurred_at: at(0) },
			{ id: "b", kind: "input", status: "waiting_input", label: "Waiting", occurred_at: at(10) },
			{ id: "c", kind: "input", status: "answered", label: "Answered", occurred_at: at(20) },
		] as FlowRunNodeAttemptDTO["lifecycle"];
		const open = attempt("ask", 1, 0, undefined, { lifecycle });
		const page = flowRun([{ id: "ask", y: 0 }], [visit("ask", 1, [open])], { flow_status: "running", terminal_at: undefined });
		page.presentation = { visits: [visit("ask", 1, [open])], input_requests: [], blocked_ai_nodes: [{ node_run_id: open.node_run_id, since: at(30), reason: "waiting_reply" }] } as never;
		const segments = nodeRow(buildFlowRunChart(page, T0 + 60_000), "ask")!.segments;
		expect(segments.map(segment => [segment.kind, (segment.start - T0) / 1000])).toEqual([["ok", 0], ["wait", 10], ["ok", 20], ["wait", 30]]);

		const done = buildFlowRunChart(flowRun([{ id: "a", y: 0 }, { id: "b", y: 100 }], [visit("a", 1, [attempt("a", 1, 0, 10)]), visit("b", 1, [attempt("b", 1, 10, 10)])], { terminal_at: undefined }), T0 + 1e6);
		expect(done.summary.durationMs).toBe(10_000);
	});

	it("takes a Start or End outcome from its NodeRun, never assuming success", () => {
		const page = flowRun([{ id: "end", kind: "EndNode", y: 0 }], [], { nodes: [{ node_run_id: "nr_end", graph_node_id: "end", attempt: 1, status: "cancelled",
			execution_state: "not_run", has_error: false, created_at: at(0), started_at: at(0), terminal_at: at(1), pending_ai_node_user_message_count: 0 }] as FlowRunPageDTO["nodes"] });
		expect(nodeRow(buildFlowRunChart(page, T0 + 1e6), "end")!.segments[0]?.kind).toBe("stop");
	});

	it("gives every interval at least the minimum width and keeps multi-order durations balanced via log scaling", () => {
		const moments = [0, 1_000, 60_000, 90_000, 90_400, 3_600_000].map(value => T0 + value);
		const scale = chartScale(moments, 900);
		expect(scale.width).toBeCloseTo(900, 3);
		const widths = moments.slice(1).map((moment, index) => scale.x(moment) - scale.x(moments[index]!));
		for (const width of widths) expect(width).toBeGreaterThanOrEqual(CHART_MIN_INTERVAL_PX - 1e-6);
		// Strict ordering across all durations, including sub-second vs 1s (not both flat-clamped to 12px).
		expect(widths[4]!).toBeGreaterThan(widths[1]!);
		expect(widths[1]!).toBeGreaterThan(widths[2]!);
		expect(widths[2]!).toBeGreaterThan(widths[0]!);
		expect(widths[0]!).toBeGreaterThan(widths[3]!);
		// An hour-long wait stays wider than a minute-long step without hogging the whole chart or crushing short steps.
		expect(widths[4]!).toBeLessThan(900 * 0.55);
		expect(widths[4]! / widths[1]!).toBeLessThan(4);
		expect(widths[0]!).toBeGreaterThan(CHART_MIN_INTERVAL_PX * 2);
		// Too many equal moments for the width: content grows to hold every interval at the minimum.
		const crowded = chartScale(Array.from({ length: 200 }, (_, index) => T0 + index * 1000), 900);
		expect(crowded.width).toBeCloseTo(199 * CHART_MIN_INTERVAL_PX, 3);
		// Too many mixed-duration moments: longer steps still get visibly more room than sub-second steps.
		const mixedGaps = [50, 1_000, 60_000, 3_600_000, ...Array.from({ length: 80 }, () => 2_000)];
		const mixedMoments = [T0];
		for (const gap of mixedGaps) mixedMoments.push(mixedMoments.at(-1)! + gap);
		const crowdedMixed = chartScale(mixedMoments, 900);
		const shortWidth = crowdedMixed.x(mixedMoments[1]!) - crowdedMixed.x(mixedMoments[0]!);
		const minuteWidth = crowdedMixed.x(mixedMoments[3]!) - crowdedMixed.x(mixedMoments[2]!);
		const hourWidth = crowdedMixed.x(mixedMoments[4]!) - crowdedMixed.x(mixedMoments[3]!);
		expect(shortWidth).toBeGreaterThanOrEqual(CHART_MIN_INTERVAL_PX - 1e-6);
		expect(minuteWidth).toBeGreaterThan(shortWidth * 2);
		expect(hourWidth).toBeGreaterThan(minuteWidth);
		expect(scale.at(scale.x(T0 + 75_000))).toBeCloseTo(T0 + 75_000, 0);
	});

	it("writes durations and ruler labels in the product's short form", () => {
		expect(chartDuration(400)).toBe("400ms");
		expect(chartDuration(9_600)).toBe("9.6s");
		expect(chartDuration(92_000)).toBe("1m 32s");
		expect(chartDuration(19_433_000)).toBe("5h 23m 53s");
		expect(chartRulerLabel(300)).toBe("0s");
		expect(chartRulerLabel(163_400)).toBe("2m 43s");
	});
});

describe("Picking a step on the time bars", () => {
	const three = (status: string, extra: Partial<FlowRunPageDTO> = {}) => flowRun(
		[{ id: "plan", y: 0 }, { id: "build", y: 100 }, { id: "test", y: 100, x: 300 }, { id: "ship", y: 200 }],
		[
			visit("plan", 1, [attempt("plan", 1, 0, 10)]),
			visit("build", 1, [attempt("build", 1, 10, 60)]),
			visit("test", 1, [attempt("test", 1, 10, 40, { status: "failed", symbol: "failed" })]),
		],
		{ flow_status: status, ...extra },
	);

	it("draws an attempt held by a pause as paused, not as running work", () => {
		const page = flowRun([{ id: "work", y: 0 }], [visit("work", 1, [attempt("work", 1, 0, undefined, { status: "paused", symbol: "queued" })])], { flow_status: "paused", terminal_at: undefined });
		expect(nodeRow(buildFlowRunChart(page, T0 + 30_000), "work")!.segments.map(segment => segment.kind)).toEqual(["pause"]);
	});

	it("marks a step a continued Run kept from the earlier Run, instead of Not run", () => {
		const page = flowRun([{ id: "plan", y: 0 }, { id: "build", y: 100 }], [visit("build", 1, [attempt("build", 1, 5, 20)])], {
			continued_from: { flow_run_id: "f_old", run_index: 3, node_run_id: "nr_build_old", graph_node_id: "build", node_label: "build", attempt: 1,
				kept: [{ node_run_id: "nr_plan_old", flow_run_id: "f_old", graph_node_id: "plan", node_label: "plan", attempt: 1 }] },
		});
		const chart = buildFlowRunChart(page, T0 + 1e6);
		expect(nodeRow(chart, "plan")).toMatchObject({ visits: 0, kept: { runIndex: 3, flowRunId: "f_old", nodeRunId: "nr_plan_old" } });
		expect(nodeRow(chart, "build")!.kept).toBeUndefined();
	});

	it("shows by default the newest running step, a question first, the step that ended a failed Run, and nothing after success", () => {
		const running = flowRun([{ id: "a", y: 0 }, { id: "b", y: 100 }], [visit("a", 1, [attempt("a", 1, 0, undefined)]), visit("b", 1, [attempt("b", 1, 5, undefined)])], { flow_status: "running", terminal_at: undefined });
		const now = T0 + 60_000;
		expect(defaultChartSelection(buildFlowRunChart(running, now), "running", now)).toEqual({ visitId: "b#1", nodeRunId: "b:1:5" });
		expect(currentSegments(buildFlowRunChart(running, now), now, false).map(item => item.row.node.graph_node_id)).toEqual(["b", "a"]);
		const lifecycle = [{ id: "w", kind: "input", status: "waiting_input", label: "Waiting", occurred_at: at(2) }] as FlowRunNodeAttemptDTO["lifecycle"];
		const asking = flowRun([{ id: "a", y: 0 }, { id: "b", y: 100 }], [visit("a", 1, [attempt("a", 1, 0, undefined, { lifecycle })]), visit("b", 1, [attempt("b", 1, 5, undefined)])], { flow_status: "waiting_input", terminal_at: undefined });
		expect(defaultChartSelection(buildFlowRunChart(asking, now), "waiting_input", now)?.visitId).toBe("a#1");
		const failed = three("failed");
		expect(defaultChartSelection(buildFlowRunChart(failed, T0 + 1e6), "failed", T0 + 1e6)).toEqual({ visitId: "test#1", nodeRunId: "test:1:10" });
		expect(defaultChartSelection(buildFlowRunChart(three("succeeded"), T0 + 1e6), "succeeded", T0 + 1e6)).toBeUndefined();
	});

	it("moves the selection along a row, to the nearest step above or below, and through the Run in time order", () => {
		const page = flowRun([{ id: "plan", y: 0 }, { id: "build", y: 100 }], [
			visit("plan", 1, [attempt("plan", 1, 0, 10)]),
			visit("build", 1, [attempt("build", 1, 10, 30)]),
			visit("plan", 2, [attempt("plan", 1, 30, 35)]),
			visit("build", 2, [attempt("build", 1, 35, 60)]),
		]);
		const chart = buildFlowRunChart(page, T0 + 1e6);
		const first = { visitId: "plan#1", nodeRunId: "plan:1:0" };
		expect(moveChartSelection(chart, first, "ArrowRight")).toEqual({ visitId: "plan#2", nodeRunId: "plan:1:30" });
		expect(moveChartSelection(chart, first, "ArrowDown")).toEqual({ visitId: "build#1", nodeRunId: "build:1:10" });
		expect(moveChartSelection(chart, first, "]")).toEqual({ visitId: "build#1", nodeRunId: "build:1:10" });
		expect(moveChartSelection(chart, { visitId: "build#1", nodeRunId: "build:1:10" }, "]")).toEqual({ visitId: "plan#2", nodeRunId: "plan:1:30" });
		expect(moveChartSelection(chart, first, "End")).toEqual({ visitId: "build#2", nodeRunId: "build:1:35" });
		expect(moveChartSelection(chart, first, "ArrowLeft")).toEqual(first);
		expect(moveChartSelection(chart, undefined, "ArrowRight")).toEqual(first);
	});
});

describe("Who wrote a Turn's opening input (B1, B10)", () => {
	it("names the person only for accepted commands", () => {
		expect(inputSource({}, { accepted_command_id: "cmd" })).toEqual({ list: "You", margin: "You" });
		expect(inputSource({ delegation: { parent_label: "Captain agent" } } as never, {})).toEqual({ list: "Task from Captain agent", margin: "Task" });
		expect(inputSource({ node_ref: { node_label: "Review" } } as never, {})).toEqual({ list: "Review", margin: "Task" });
		expect(inputSource({}, { runtime_notice: { kind: "captain_runtime_notice" } } as never)).toEqual({ list: "Notice", margin: "Notice" });
	});

	it("finds words after the first 80 characters (B9)", () => {
		const text = `${"word ".repeat(30)}needle at the end`;
		const entries = conversationInputEntries([{ turn_id: "t1", turn_ordinal: 1, status: "completed",
			input_item: { item_id: "i1", item_kind: "user_input", accepted_command_id: "c", body: { kind: "text", text }, artifact_refs: [], created_at: at(0) } } as never], "conv");
		expect(entries[0]?.preview.includes("needle")).toBe(false);
		expect(entries[0]?.searchText).toContain("needle");
	});
});

describe("Process short names", () => {
	it("names the program or the script it runs, with the rest as detail", () => {
		expect(processShortName("python3 tools/serve.py --public-port 47141")).toEqual({ name: "serve.py", detail: "--public-port 47141" });
		expect(processShortName("PYTHONDONTWRITEBYTECODE=1 python3 -B tests/acceptance.py --api")).toEqual({ name: "acceptance.py", detail: "--api" });
		expect(processShortName("python3 -B - <<'PY'\nprint(1)\nPY")).toEqual({ name: "python3 (inline script)", detail: "" });
		expect(processShortName("cd web && npm run dev")).toEqual({ name: "run", detail: "dev" });
		expect(processShortName("sleep 30")).toEqual({ name: "sleep", detail: "30" });
	});
});


describe("questions for you counts current attention, not question history", () => {
 it.each(["waiting_input", "paused"] as const)("counts the open questionnaire wait while the Flow is paused and its NodeRun is %s", status => {
  const waiting = attempt("review", 1, 0, undefined, {
   status, symbol: status === "paused" ? "queued" : "waiting",
   lifecycle: [{ id: "waiting", kind: "status", status: "waiting_input", label: "Waiting input", occurred_at: at(1) }],
  });
  const pending = { ...visit("review", 1, [waiting]), status,
   ...(status === "waiting_input" ? { needs_user_input: true as const } : {}),
  };
  // Reopening changes the NodeRun to paused and removes needs_user_input. Its pending AINode
  // question is filtered out of input_requests, and paused Flows have no blocked room.
  const page = flowRun([{ id: "review", y: 0 }], [pending, pending], { flow_status: "paused", terminal_at: undefined });
  const now = T0 + 5_000;
  const chart = buildFlowRunChart(page, now);
  expect(nodeRow(chart, "review")!.segments.at(-1)?.kind).toBe("wait");
  expect(chart.summary.questions).toBe(1);

  waiting.lifecycle!.push({ id: "answered", kind: "input", status: "answered", label: "Answered", occurred_at: at(3) });
  // The reopened attempt stays paused after an answer; a continued attempt resumes its work.
  if (status === "waiting_input") {
   page.flow_status = "running"; waiting.status = "running"; waiting.symbol = "running";
  }
  delete pending.needs_user_input;
  expect(buildFlowRunChart(page, now).summary.questions).toBe(0);
 });

 it("does not count an ended attempt's wait or a terminal Flow as a current question", () => {
  const waiting = attempt("review", 1, 0, 3, {
   symbol: "stopped", status: "cancelled",
   lifecycle: [{ id: "waiting", kind: "status", status: "waiting_input", label: "Waiting input", occurred_at: at(1) }],
  });
  const page = flowRun([{ id: "review", y: 0 }], [visit("review", 1, [waiting])], { flow_status: "running", terminal_at: undefined });
  expect(buildFlowRunChart(page, T0 + 5_000).summary.questions).toBe(0);
  delete waiting.terminal_at;
  page.flow_status = "cancelled";
  expect(buildFlowRunChart(page, T0 + 5_000).summary.questions).toBe(0);
 });

 it.each(["running", "paused", "waiting_input"])("counts concurrent pending InputNodes and the same blocked AINodes while %s", flowStatus => {
  const page = flowRun([], [], { flow_status: flowStatus, terminal_at: undefined });
  page.presentation!.input_requests = [
   { input_request_id: "input-a", node_run_id: "nr-input", status: "pending", asked_by: { kind: "input_node" } },
   { input_request_id: "input-a", node_run_id: "nr-input", status: "pending", asked_by: { kind: "input_node" } },
   { input_request_id: "old", node_run_id: "nr-old", status: "answered", asked_by: { kind: "input_node" } },
   { input_request_id: "cancelled", node_run_id: "nr-cancelled", status: "cancelled", asked_by: { kind: "input_node" } },
   { input_request_id: "questionnaire", node_run_id: "nr-questionnaire", status: "pending", asked_by: { kind: "ai_node" } },
  ] as NonNullable<FlowRunPageDTO["presentation"]>["input_requests"];
  page.presentation!.blocked_ai_nodes = [
   { node_run_id: "nr-reply", reason: "waiting_reply" },
   { node_run_id: "nr-questionnaire", reason: "questionnaire" },
   { node_run_id: "nr-reply", reason: "waiting_reply" },
  ] as NonNullable<FlowRunPageDTO["presentation"]>["blocked_ai_nodes"];
  expect(buildFlowRunChart(page, T0).summary.questions).toBe(3);
  page.presentation!.input_requests = page.presentation!.input_requests.filter(item => item.status !== "pending");
  page.presentation!.blocked_ai_nodes = [];
  expect(buildFlowRunChart(page, T0).summary.questions).toBe(0);
 });

 it("builds collapsible loop/subgraph groups with per-round rollup capsules, hotspot pips, active duration, visible keyboard nav, and Errors & Waits filtering", () => {
  const page = flowRun(
   [
    { id: "round_1", y: 0 },
    { id: "fe_1__enter", kind: "TypeScriptNode", y: 100, x: 0 },
    { id: "fe_1__audit", kind: "AINode", y: 200, x: 0 },
    { id: "fe_1__exit", kind: "TypeScriptNode", y: 300, x: 0 },
    { id: "be_1__enter", kind: "TypeScriptNode", y: 100, x: 300 },
    { id: "be_1__check", kind: "TypeScriptNode", y: 200, x: 300 },
    { id: "be_1__exit", kind: "TypeScriptNode", y: 300, x: 300 },
    { id: "docs_1__enter", kind: "TypeScriptNode", y: 100, x: 600 },
    { id: "docs_1__lint", kind: "TypeScriptNode", y: 200, x: 600 },
    { id: "docs_1__exit", kind: "TypeScriptNode", y: 300, x: 600 },
   ],
   [
    visit("round_1", 1, [attempt("round_1", 1, 0, 1)]),
    visit("fe_1__enter", 1, [attempt("fe_1__enter", 1, 1, 2)]),
    visit("fe_1__audit", 1, [attempt("fe_1__audit", 1, 2, 5)]),
    visit("fe_1__exit", 1, [attempt("fe_1__exit", 1, 5, 6)]),
    visit("be_1__enter", 1, [attempt("be_1__enter", 1, 1, 2)]),
    visit("be_1__check", 1, [attempt("be_1__check", 1, 2, 4)]),
    visit("be_1__exit", 1, [attempt("be_1__exit", 1, 4, 5)]),
    visit("docs_1__enter", 1, [attempt("docs_1__enter", 1, 1, 2)]),
    visit("docs_1__lint", 1, [attempt("docs_1__lint", 1, 2, 3)]),
    visit("docs_1__exit", 1, [attempt("docs_1__exit", 1, 3, 4)]),
    // Round 2 after an idle gap (10s -> 100s): fe has guard reject, be fails, docs stays 100% healthy!
    visit("round_1", 2, [attempt("round_1", 1, 100, 101)]),
    visit("fe_1__enter", 2, [attempt("fe_1__enter", 1, 101, 102)]),
    visit("fe_1__audit", 2, [
     attempt("fe_1__audit", 1, 102, 104, { guard: { output_guard: "failed", reason: "missing ticket" }, symbol: "failed" }),
     attempt("fe_1__audit", 2, 104, 106),
    ]),
    visit("fe_1__exit", 2, [attempt("fe_1__exit", 1, 106, 107)]),
    visit("be_1__enter", 2, [attempt("be_1__enter", 1, 101, 102)]),
    visit("be_1__check", 2, [attempt("be_1__check", 1, 102, 105, { status: "failed", symbol: "failed", has_error: true, detail_line: "FATAL_CHECK_BUG" })]),
    visit("docs_1__enter", 2, [attempt("docs_1__enter", 1, 101, 102)]),
    visit("docs_1__lint", 2, [attempt("docs_1__lint", 1, 102, 103)]),
    visit("docs_1__exit", 2, [attempt("docs_1__exit", 1, 103, 104)]),
   ],
   { flow_status: "failed" },
   [
    { region_id: "loop:rounds", kind: "loop", title: "Release rounds", first_node_id: "round_1", node_ids: ["round_1", "fe_1__enter", "fe_1__audit", "fe_1__exit", "be_1__enter", "be_1__check", "be_1__exit", "docs_1__enter", "docs_1__lint", "docs_1__exit"], depth: 0 },
    { region_id: "branch:fe_1", kind: "branch", title: "fe_1", node_ids: ["fe_1__enter", "fe_1__audit", "fe_1__exit"], depth: 1 },
    { region_id: "branch:be_1", kind: "branch", title: "be_1", node_ids: ["be_1__enter", "be_1__check", "be_1__exit"], depth: 1 },
    { region_id: "branch:docs_1", kind: "branch", title: "docs_1", node_ids: ["docs_1__enter", "docs_1__lint", "docs_1__exit"], depth: 1 },
   ],
  );
  // Attach subgraph metadata matching compiled GraphCall expansion
  for (const node of page.graph!.nodes) {
   if (node.graph_node_id === "fe_1__enter") {
    node.label = "Audit Frontend (enter)";
    node.subgraph_boundary = { role: "enter", call_site_id: "fe_1", call_path: ["fe_1"], target_graph_id: "g_fe", target_graph_name: "FrontendAudit", target_preview_id: "p_fe", target_snapshot_id: "s_fe" };
   } else if (node.graph_node_id === "fe_1__exit") {
    node.subgraph_boundary = { role: "exit", call_site_id: "fe_1", call_path: ["fe_1"], target_graph_id: "g_fe", target_graph_name: "FrontendAudit", target_preview_id: "p_fe", target_snapshot_id: "s_fe" };
   } else if (node.graph_node_id === "fe_1__audit") {
    node.subgraph_origin = { call_site_id: "fe_1", call_path: ["fe_1"], source_graph_id: "g_fe", source_graph_name: "FrontendAudit", source_preview_id: "p_fe", source_snapshot_id: "s_fe", source_node_id: "audit" };
   } else if (node.graph_node_id === "be_1__enter") {
    node.label = "Audit Backend (enter)";
    node.subgraph_boundary = { role: "enter", call_site_id: "be_1", call_path: ["be_1"], target_graph_id: "g_be", target_graph_name: "BackendAudit", target_preview_id: "p_be", target_snapshot_id: "s_be" };
   } else if (node.graph_node_id === "be_1__exit") {
    node.subgraph_boundary = { role: "exit", call_site_id: "be_1", call_path: ["be_1"], target_graph_id: "g_be", target_graph_name: "BackendAudit", target_preview_id: "p_be", target_snapshot_id: "s_be" };
   } else if (node.graph_node_id === "be_1__check") {
    node.subgraph_origin = { call_site_id: "be_1", call_path: ["be_1"], source_graph_id: "g_be", source_graph_name: "BackendAudit", source_preview_id: "p_be", source_snapshot_id: "s_be", source_node_id: "check" };
   } else if (node.graph_node_id === "docs_1__enter") {
    node.label = "Check Docs (enter)";
    node.subgraph_boundary = { role: "enter", call_site_id: "docs_1", call_path: ["docs_1"], target_graph_id: "g_docs", target_graph_name: "DocsLint", target_preview_id: "p_docs", target_snapshot_id: "s_docs" };
   } else if (node.graph_node_id === "docs_1__exit") {
    node.subgraph_boundary = { role: "exit", call_site_id: "docs_1", call_path: ["docs_1"], target_graph_id: "g_docs", target_graph_name: "DocsLint", target_preview_id: "p_docs", target_snapshot_id: "s_docs" };
   } else if (node.graph_node_id === "docs_1__lint") {
    node.subgraph_origin = { call_site_id: "docs_1", call_path: ["docs_1"], source_graph_id: "g_docs", source_graph_name: "DocsLint", source_preview_id: "p_docs", source_snapshot_id: "s_docs", source_node_id: "lint" };
   }
  }

  const chart = buildFlowRunChart(page, T0 + 200_000);
  const groups = chart.rows.filter((r): r is ChartGroupRow => r.type === "group");
  // Redundant single-subgraph branches merge cleanly into subgraph group rows (no double nesting!)
  expect(groups.map((g) => [g.groupKind, g.label])).toEqual([
   ["loop", "↻ Release rounds · 2 rounds"],
   ["subgraph", "⊞ Audit Frontend (FrontendAudit) · 2 visits"],
   ["subgraph", "⊞ Audit Backend (BackendAudit) · 2 visits"],
   ["subgraph", "⊞ Check Docs (DocsLint) · 2 visits"],
  ]);

  const feGroup = groups[1]!;
  const beGroup = groups[2]!;
  const docsGroup = groups[3]!;
  // Per-round rollup capsules stay split across Round 1 and Round 2, and totalMs excludes the 94s idle gap!
  expect(feGroup.rollupSegments).toHaveLength(2);
  expect(feGroup.rollupSegments[0]).toMatchObject({ round: 1, kind: "ok" });
  expect(feGroup.rollupSegments[1]).toMatchObject({ round: 2, kind: "rej" });
  expect(feGroup.rollupSegments[1]!.hotspots).toHaveLength(1);
  expect(docsGroup.totalMs).toBe(6_000); // 3s + 3s, NOT 103s across the idle gap!
  expect(beGroup.rollupSegments).toHaveLength(2);
  expect(beGroup.rollupSegments[0]).toMatchObject({ round: 1, kind: "ok" });
  expect(beGroup.rollupSegments[1]).toMatchObject({ round: 2, kind: "fail" });

  // Collapsing feGroup hides its 3 child nodes AND keyboard navigation skips hidden rows
  const collapsedRows = visibleChartRows(chart, new Set([feGroup.groupId]));
  expect(collapsedRows.some((r) => r.type === "node" && r.node.graph_node_id === "fe_1__audit")).toBe(false);
  expect(collapsedRows.some((r) => r.type === "node" && r.node.graph_node_id === "be_1__check")).toBe(true);
  const visibleChart = { ...chart, rows: collapsedRows };
  const fromRound = { visitId: "round_1#1", nodeRunId: "round_1:1:0" };
  expect(moveChartSelection(visibleChart, fromRound, "ArrowDown")?.visitId).toBe("be_1__enter#1");

  // Small graph default collapses nothing
  expect(defaultCollapsedGroupIds(chart).size).toBe(0);
  // Errors & Waits collapses genuinely healthy docsGroup while keeping issue groups expanded!
  const ewCollapsed = errorAndWaitCollapsedGroupIds(chart);
  expect(ewCollapsed.has(docsGroup.groupId)).toBe(true);
  expect(ewCollapsed.has(beGroup.groupId)).toBe(false);
  expect(ewCollapsed.has(feGroup.groupId)).toBe(false);
 });

 it("does not mark answered historical waits in a succeeded run as active Waiting on rollup capsules", () => {
  const answered = attempt("sg__signoff", 1, 1, 8, {
   status: "succeeded",
   symbol: "done",
   lifecycle: [
    { id: "w", kind: "status", status: "waiting_input", label: "Waiting input", occurred_at: at(2) },
    { id: "a", kind: "input", status: "answered", label: "Answered", occurred_at: at(6) },
   ],
  });
  const page = flowRun(
   [
    { id: "sg__enter", kind: "TypeScriptNode", y: 0 },
    { id: "sg__signoff", kind: "InputNode", y: 100 },
    { id: "sg__exit", kind: "TypeScriptNode", y: 200 },
   ],
   [
    visit("sg__enter", 1, [attempt("sg__enter", 1, 0, 1)]),
    visit("sg__signoff", 1, [answered]),
    visit("sg__exit", 1, [attempt("sg__exit", 1, 8, 9)]),
   ],
   { flow_status: "succeeded", terminal_at: at(9) },
  );
  for (const node of page.graph!.nodes) {
   if (node.graph_node_id === "sg__enter") {
    node.subgraph_boundary = { role: "enter", call_site_id: "sg", call_path: ["sg"], target_graph_id: "g_sg", target_graph_name: "Approval", target_preview_id: "p_sg", target_snapshot_id: "s_sg" };
   } else if (node.graph_node_id === "sg__exit") {
    node.subgraph_boundary = { role: "exit", call_site_id: "sg", call_path: ["sg"], target_graph_id: "g_sg", target_graph_name: "Approval", target_preview_id: "p_sg", target_snapshot_id: "s_sg" };
   } else {
    node.subgraph_origin = { call_site_id: "sg", call_path: ["sg"], source_graph_id: "g_sg", source_graph_name: "Approval", source_preview_id: "p_sg", source_snapshot_id: "s_sg", source_node_id: "signoff" };
   }
  }
  const chart = buildFlowRunChart(page, T0 + 30_000);
  const sgGroup = chart.rows.find((r): r is ChartGroupRow => r.type === "group" && r.groupKind === "subgraph")!;
  expect(sgGroup.hasActive).toBe(false);
  expect(sgGroup.worstKind).toBe("ok");
  expect(sgGroup.rollupSegments[0]!.kind).toBe("ok");
  // Still keeps the amber hotspot pip so the user can see a human wait occurred inside the completed run!
  expect(sgGroup.rollupSegments[0]!.hotspots.some((h) => h.kind === "wait")).toBe(true);
 });

 it("assigns distinct rounds when multiple visits share the same millisecond timestamp ([0, 100, 100] -> [1, 2, 3])", () => {
  const page = flowRun(
   [{ id: "step_a", kind: "TypeScriptNode", y: 0 }],
   [
    visit("step_a", 1, [attempt("step_a", 1, 0, 0)]),
    visit("step_a", 2, [attempt("step_a", 1, 10, 10)]),
    visit("step_a", 3, [attempt("step_a", 1, 10, 10)]),
   ],
   { flow_status: "succeeded", terminal_at: at(10) },
   [{ region_id: "loop_fast", kind: "loop", title: "Fast loop", first_node_id: "step_a", node_ids: ["step_a"], depth: 0 }],
  );
  const chart = buildFlowRunChart(page, T0 + 20_000);
  const stepRow = chart.rows.find((row) => row.type === "node" && row.node.graph_node_id === "step_a");
  expect(stepRow?.type === "node" ? stepRow.segments.map((s) => s.round) : []).toEqual([1, 2, 3]);
  const loopRow = chart.rows.find((row): row is ChartGroupRow => row.type === "group" && row.groupKind === "loop");
  expect(loopRow?.rollupSegments.map((s) => s.round)).toEqual([1, 2, 3]);
 });
});
