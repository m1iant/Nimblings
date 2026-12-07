import { describe, expect, it } from "vitest";

import {
	buildLinearDraftGraph,
	buildOutputDraftGraph,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type DraftGraph,
	type GraphDiagnosticCode,
	type GraphEdge,
	type GraphNodeKind,
	compileGraph,
	exportGraphSource,
	GraphNameSchema,
	parseDraftGraphStrict,
	parseGraphSource,
	validateDraftGraph,
} from "../../../../../graph/index";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

type MatrixTriple = readonly [GraphNodeKind, "execution", GraphNodeKind];

type MatrixCase = {
	name: string;
	triples: readonly MatrixTriple[];
	buildDraft: () => DraftGraph;
	expectation: "valid" | "invalid";
	expectedCodes?: readonly GraphDiagnosticCode[];
};

const matrixNodeKinds: readonly GraphNodeKind[] = [
	"StartNode",
	"EndNode",
	"InputNode",
	"OutputNode",
	"DecisionNode",
	"AINode",
	"TypeScriptNode",
	"ShellNode",
	"ToolNode",
];

const topologyMatrixCases: readonly MatrixCase[] = [
	{
		name: "valid linear control chain covers StartNode -> AINode -> EndNode",
		triples: [
			["StartNode", "execution", "AINode"],
			["AINode", "execution", "EndNode"],
		],
		buildDraft: () => buildLinearDraftGraph(),
		expectation: "valid",
	},
	{
		name: "valid InputNode sequential Control handoff into OutputNode",
		triples: [
			["StartNode", "execution", "InputNode"],
			["InputNode", "execution", "OutputNode"],
			["OutputNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.inputNode("input", {
					prompt: "Choose target.",
					answer_label: "Target",
				})
				.outputNode("output", { label: "Display input" })
				.end("end")
				.edge("e_start_input", "start", "input")
				.edge("e_input_output", "input", "output")
				.edge("e_output_end", "output", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid executable control chain covers TypeScript, Shell, and Tool successors",
		triples: [
			["StartNode", "execution", "TypeScriptNode"],
			["TypeScriptNode", "execution", "ShellNode"],
			["ShellNode", "execution", "ToolNode"],
			["ToolNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("ts", { code: "return 'prepared'" })
				.shellNode("shell", { command: "echo test" })
				.toolNode("tool", { tool_name: "fixture.echo" })
				.end("end")
				.edge("e_start_ts", "start", "ts")
				.edge("e_ts_shell", "ts", "shell")
				.edge("e_shell_tool", "shell", "tool")
				.edge("e_tool_end", "tool", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid DecisionNode control fan-out covers case and default branches",
		triples: [
			["StartNode", "execution", "DecisionNode"],
			["DecisionNode", "execution", "AINode"],
			["DecisionNode", "execution", "TypeScriptNode"],
			["AINode", "execution", "EndNode"],
			["TypeScriptNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.decisionNode("decide", { code: "return 'ship'" })
				.aiNode("ship", { context_mode: "fresh", initial_prompt: "Ship." })
				.typeScriptNode("fallback", { code: "return 'fallback'" })
				.end("end")
				.edge("e_start_decide", "start", "decide")
				.edge("e_decide_ship", "decide", "ship", { condition: {
					kind: "decision_case",
					value: "ship",
				} })
				.edge("e_decide_fallback", "decide", "fallback", { condition: { kind: "default" } })
				.edge("e_ship_end", "ship", "end")
				.edge("e_fallback_end", "fallback", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid wait-only dependencies order the steps of parallel branches",
		triples: [
			["AINode", "execution", "TypeScriptNode"],
			["AINode", "execution", "ShellNode"],
			["TypeScriptNode", "execution", "ToolNode"],
			["ShellNode", "execution", "ToolNode"],
			["ToolNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("fork", { code: "return JSON.stringify({ a: 'a', b: 'b' })" })
				.aiNode("producer_a", {
					context_mode: "fresh",
					initial_prompt: "Produce result A.",
				})
				.typeScriptNode("consume_text", { code: "return 'text consumed'" })
				.toolNode("tool_a", { tool_name: "fixture.collect" })
				.aiNode("producer_b", {
					context_mode: "fresh",
					initial_prompt: "Produce result B.",
				})
				.shellNode("wait_for_text", { command: "echo ready" })
				.toolNode("tool_b", { tool_name: "fixture.collect" })
				.typeScriptNode("join", { code: "return 'joined'" })
				.toolNode("publish", { tool_name: "fixture.publish" })
				.end("end")
				.edge("e_start_fork", "start", "fork")
				.edge("e_fork_a", "fork", "producer_a")
				.edge("d_producer_consume_text", "producer_a", "consume_text")
				.edge("d_consume_tool", "consume_text", "tool_a")
				.edge("d_tool_a_join", "tool_a", "join", { input_name: "a" })
				.edge("e_fork_b", "fork", "producer_b")
				.edge("d_producer_wait_for_text", "producer_b", "wait_for_text")
				.edge("d_wait_tool", "wait_for_text", "tool_b")
				.edge("d_tool_b_join", "tool_b", "join", { input_name: "b" })
				.edge("e_join_publish", "join", "publish")
				.edge("e_publish_end", "publish", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid data fan-in preserves named producer dependencies",
		triples: [
			["AINode", "execution", "TypeScriptNode"],
			["ShellNode", "execution", "TypeScriptNode"],
			["TypeScriptNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("fork", { code: "return JSON.stringify({ analysis: 'analyze', tests: 'run' })" })
				.aiNode("analysis", {
					context_mode: "fresh",
					initial_prompt: "Analyze.",
				})
				.shellNode("tests", { command: "echo tests" })
				.typeScriptNode("join", { code: "return 'joined'" })
				.end("end")
				.edge("e_start_fork", "start", "fork")
				.edge("e_fork_analysis", "fork", "analysis")
				.edge("e_fork_tests", "fork", "tests")
				.edge("d_analysis_join", "analysis", "join", { input_name: "analysis" })
				.edge("d_tests_join", "tests", "join", { input_name: "tests" })
				.edge("e_join_end", "join", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid wait-only dependencies gate ToolNodes in sequence",
		triples: [
			["TypeScriptNode", "execution", "ToolNode"],
			["ShellNode", "execution", "ToolNode"],
			["ToolNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("prepare", { code: "return 'prepared'" })
				.toolNode("stage", { tool_name: "fixture.stage" })
				.shellNode("check", { command: "echo checked" })
				.toolNode("publish", { tool_name: "fixture.publish" })
				.end("end")
				.edge("e_start_prepare", "start", "prepare")
				.edge("d_prepare_stage", "prepare", "stage")
				.edge("e_stage_check", "stage", "check")
				.edge("d_check_publish", "check", "publish")
				.edge("e_publish_end", "publish", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "valid producer sequential Control handoff into DecisionNode",
		triples: [
			["ShellNode", "execution", "DecisionNode"],
			["DecisionNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("measure", { command: "echo pass" })
				.decisionNode("decide", {
					code: "return ctx.handoffText === 'pass' ? 'pass' : 'fail'",
				})
				.end("end")
				.edge("e_start_measure", "start", "measure")
				.edge("e_measure_decide", "measure", "decide")
				.edge("e_decide_end", "decide", "end", { condition: { kind: "default" } })
				.build(),
		expectation: "valid",
	},
	{
		name: "valid bounded DecisionNode retry loop has a visible exit",
		triples: [
			["StartNode", "execution", "AINode"],
			["AINode", "execution", "ShellNode"],
			["ShellNode", "execution", "DecisionNode"],
			["DecisionNode", "execution", "TypeScriptNode"],
			["TypeScriptNode", "execution", "AINode"],
			["DecisionNode", "execution", "EndNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("implement", {
					context_mode: "fresh",
					initial_prompt: "Implement.",
				})
				.shellNode("test", { command: "npm test", nonzero_exit: "result" })
				.decisionNode("decide", { code: "return 'retry'" })
				.typeScriptNode("repair_message", { code: 'return "Repair these test failures: " + ctx.handoffText;' })
				.end("end")
				.edge("e_start_implement", "start", "implement")
				.edge("e_implement_test", "implement", "test")
				.edge("e_test_decide", "test", "decide")
				.edge("e_decide_retry", "decide", "repair_message", { condition: {
					kind: "decision_case",
					value: "retry",
				} })
				.edge("e_message_implement", "repair_message", "implement")
				.edge("e_decide_end", "decide", "end", { condition: { kind: "default" } })
				.build(),
		expectation: "valid",
	},
	{
		name: "invalid self-loop is rejected before adjacency can imply a successor",
		triples: [["AINode", "execution", "AINode"]],
		buildDraft: () => {
			const draft = buildLinearDraftGraph();
			const selfLoop: GraphEdge = { edge_id: "e_ai_complete_self", kind: "execution", from: { graph_node_id: "ai_complete" }, to: { graph_node_id: "ai_complete" } };
			return { ...draft, edges: [...draft.edges, selfLoop] };
		},
		expectation: "invalid",
		expectedCodes: ["GRAPH_SELF_LOOP"],
	},
	{
		name: "invalid unbounded cycle is rejected even when isolated from the terminal path",
		triples: [
			["AINode", "execution", "TypeScriptNode"],
			["TypeScriptNode", "execution", "AINode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer_a", { context_mode: "fresh", initial_prompt: "A" })
				.typeScriptNode("producer_b", { code: "return 'B'" })
				.end("end")
				.edge("e_start_end", "start", "end")
				.edge("d_a_b", "producer_a", "producer_b", { input_name: "a" })
				.edge("d_b_a", "producer_b", "producer_a", { input_name: "b" })
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_UNBOUNDED_LOOP"],
	},
	{
		name: "invalid parallel branch starting at its collector is rejected",
		triples: [
			["StartNode", "execution", "TypeScriptNode"],
			["AINode", "execution", "TypeScriptNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					initial_prompt: "Produce.",
				})
				.typeScriptNode("consume", { code: "return 'consumed'" })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_start_consume", "start", "consume")
				.edge("d_producer_consume", "producer", "consume", { input_name: "input" })
				.edge("e_consume_end", "consume", "end")
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_PARALLEL_BRANCH_START"],
	},
	{
		name: "invalid parallel branch ending the whole run is rejected",
		triples: [
			["AINode", "execution", "EndNode"],
			["AINode", "execution", "ToolNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("source", {
					context_mode: "fresh",
					initial_prompt: "Produce.",
				})
				.toolNode("consumer", { tool_name: "fixture.consume" })
				.end("end")
				.edge("e_start_source", "start", "source")
				.edge("e_source_end", "source", "end")
				.edge("d_source_consumer", "source", "consumer", { input_name: "result" })
				.edge("e_consumer_end", "consumer", "end")
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_PARALLEL_BRANCH_END"],
	},
	{
		name: "valid productive Control edge into OutputNode",
		triples: [["AINode", "execution", "OutputNode"]],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					initial_prompt: "Produce.",
				})
				.outputNode("output", { label: "Display" })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("e_producer_output", "producer", "output")
				.edge("e_output_end", "output", "end")
				.build(),
		expectation: "valid",
	},
	{
		name: "invalid OutputNode dependency source is rejected because OutputNode produces no Handoff Text",
		triples: [["OutputNode", "execution", "OutputNode"]],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					initial_prompt: "Produce.",
				})
				.outputNode("display_a", { label: "Display A" })
				.outputNode("display_b", { label: "Display B" })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("d_producer_display_a", "producer", "display_a", { input_name: "result" })
				.edge("d_display_a_display_b", "display_a", "display_b", { input_name: "display" })
				.edge("e_display_b_end", "display_b", "end")
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_INVALID_HANDOFF"],
	},
	{
		name: "invalid DecisionNode outgoing edge without a condition is rejected",
		triples: [["DecisionNode", "execution", "AINode"]],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.decisionNode("decide", { code: "return 'next'" })
				.aiNode("consumer", {
					context_mode: "fresh",
					initial_prompt: "Consume.",
				})
				.end("end")
				.edge("e_start_decide", "start", "decide")
				.edge("d_decide_consumer", "decide", "consumer", { input_name: "decision" })
				.edge("e_consumer_end", "consumer", "end")
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_INVALID_DECISION_EDGE"],
	},
	{
		name: "invalid StartNode data dependency is rejected because StartNode is not a producer",
		triples: [["StartNode", "execution", "OutputNode"]],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.outputNode("output", { label: "Display" })
				.end("end")
				.edge("d_start_output", "start", "output", { input_name: "start" })
				.edge("e_output_end", "output", "end")
				.build(),
		expectation: "invalid",
		expectedCodes: ["GRAPH_INVALID_HANDOFF"],
	},
	{
		name: "invalid EndNode predecessor and StartNode successor pairs are rejected by degree rules",
		triples: [
			["EndNode", "execution", "AINode"],
			["AINode", "execution", "StartNode"],
		],
		buildDraft: () =>
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("after_end", {
					context_mode: "fresh",
					initial_prompt: "Invalid.",
				})
				.end("end")
				.edge("e_start_end", "start", "end")
				.edge("e_end_after", "end", "after_end")
				.edge("e_after_start", "after_end", "start")
				.build(),
		expectation: "invalid",
		expectedCodes: [
			"GRAPH_START_END_DEGREE",
			"GRAPH_INVALID_HANDOFF",
			"GRAPH_UNBOUNDED_LOOP",
		],
	},
];

function adjacencyTripleKeys(draft: DraftGraph): Set<string> {
	const nodesById = new Map(
		draft.nodes.map((node) => [node.graph_node_id, node]),
	);
	return new Set(
		draft.edges.flatMap((edge) => {
			const fromNode = nodesById.get(edge.from.graph_node_id);
			const toNode = nodesById.get(edge.to.graph_node_id);
			if (!fromNode || !toNode) return [];
			return [matrixTripleKey([fromNode.kind, edge.kind, toNode.kind])];
		}),
	);
}

function matrixTripleKey(triple: MatrixTriple): string {
	return `${triple[0]}:${triple[1]}:${triple[2]}`;
}

/** A category loop inside a global check loop; callers add how a stop is resumed. */
function manualResumeLoops() {
	return createGraphFixtureBuilder().start("start")
		.typeScriptNode("initialize", { code: "return 'initialized'" })
		.typeScriptNode("prepare_class", { code: "return 'prepared'" })
		.aiNode("author_class", { context_mode: "fresh", initial_prompt: "Prepare one category." })
		.decisionNode("class_result", { code: "return 'pass'" })
		.typeScriptNode("mark_complete", { code: "return 'complete'" })
		.decisionNode("more_classes", { code: "return 'done'" })
		.aiNode("global_check", { context_mode: "fresh", initial_prompt: "Check all categories." })
		.decisionNode("global_result", { code: "return 'pass'" })
		.typeScriptNode("schedule_repair", { code: "return 'repair scheduled'" })
		.inputNode("manual_input", { prompt: "Choose how to resume." })
		.typeScriptNode("finish_text", { code: "return 'finished'" })
		.outputNode("output")
		.end("end")
		.edge("start_initialize", "start", "initialize")
		.edge("e03", "initialize", "prepare_class")
		.edge("prepare_author", "prepare_class", "author_class")
		.edge("author_result", "author_class", "class_result")
		.edge("e09", "class_result", "prepare_class", { condition: { kind: "decision_case", value: "fail" } })
		.edge("class_complete", "class_result", "mark_complete", { condition: { kind: "decision_case", value: "pass" } })
		.edge("complete_more", "mark_complete", "more_classes")
		.edge("e12", "more_classes", "prepare_class", { condition: { kind: "decision_case", value: "more" } })
		.edge("more_global", "more_classes", "global_check", { condition: { kind: "default" } })
		.edge("global_result", "global_check", "global_result")
		.edge("global_repair", "global_result", "schedule_repair", { condition: { kind: "decision_case", value: "repair" } })
		.edge("global_finish", "global_result", "finish_text", { condition: { kind: "decision_case", value: "pass" } })
		.edge("e18", "schedule_repair", "prepare_class")
		.edge("finish_output", "finish_text", "output")
		.edge("output_end", "output", "end");
}

function groupedDecisionMergeBuilder(dataFanIn = false) {
	const builder = createGraphFixtureBuilder()
		.start("start")
		.decisionNode("decide", { code: "return 'a'" })
		.typeScriptNode("left", { code: "return 'left'" })
		.typeScriptNode("right", { code: "return 'right'" })
		.typeScriptNode("merge", { code: "return 'merged'" })
		.end("end")
		.edge("start_decide", "start", "decide")
		.edge("merge_end", "merge", "end");
	for (const [route, target] of [
		["a", "left"], ["b", "left"], ["c", "right"], ["d", "right"],
	] as const) {
		builder.typeScriptNode(route, { code: `return '${route}'` })
			.edge(`decide_${route}`, "decide", route, { condition: route === "d"
				? { kind: "default" } : { kind: "decision_case", value: route } })
			.edge(`${route}_${target}`, route, target);
	}
	for (const source of ["left", "right"]) {
		if (dataFanIn) {
			builder.edge(`${source}_merge`, source, "merge", { input_name: source });
		} else builder.edge(`${source}_merge`, source, "merge");
	}
	return builder;
}

describe("graph public API", () => {
	it("rejects C0 and DEL teammates in Graph names without rejecting U+0080", () => {
		for (const name of [
			"nul\u0000inside",
			"unit\u001fseparator",
			"del\u007finside",
		]) {
			expect(GraphNameSchema.safeParse(name).success).toBe(false);
		}
		expect(GraphNameSchema.safeParse("allowed\u0080control").success).toBe(
			true,
		);
	});

	describe("topology adjacency matrix coverage", () => {
		it("declares coverage for every NodeKind and the unified execution edge", () => {
			const triples = topologyMatrixCases.flatMap(
				(matrixCase) => matrixCase.triples,
			);
			const previousKinds = new Set(triples.map((triple) => triple[0]));
			const edgeKinds = new Set(triples.map((triple) => triple[1]));
			const nextKinds = new Set(triples.map((triple) => triple[2]));

			expect(
				matrixNodeKinds.filter((kind) => !previousKinds.has(kind)),
			).toEqual([]);
			expect(matrixNodeKinds.filter((kind) => !nextKinds.has(kind))).toEqual(
				[],
			);
			expect([...edgeKinds].sort()).toEqual(["execution"]);
		});

		for (const matrixCase of topologyMatrixCases) {
			it(matrixCase.name, async () => {
				const draft = matrixCase.buildDraft();
				const actualTriples = adjacencyTripleKeys(draft);
				for (const triple of matrixCase.triples) {
					expect(actualTriples.has(matrixTripleKey(triple))).toBe(true);
				}

				if (matrixCase.expectation === "valid") {
					const result = await compileGraph({
						draft,
						actor,
						projectRoot: process.cwd(),
					});
					expect(result.ok).toBe(true);
					return;
				}

				const result = await validateDraftGraph({
					draft,
					actor,
					projectRoot: process.cwd(),
				});
				expect(result.ok).toBe(false);
				expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
					expect.arrayContaining([...(matrixCase.expectedCodes ?? [])]),
				);
			});
		}
	});

	it("accepts a single named Data input", async () => {
		const draft = createGraphFixtureBuilder()
			.start("start")
			.aiNode("producer", {
				context_mode: "fresh",
				initial_prompt: "Produce.",
			})
			.typeScriptNode("consumer", { code: "return 'consumed'" })
			.end("end")
			.edge("e_start_producer", "start", "producer")
			.edge("d_producer_consumer", "producer", "consumer", { input_name: "result" })
			.edge("e_consumer_end", "consumer", "end")
			.build();

		const result = await validateDraftGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.diagnostics).toEqual([]);
	});

	it("requires a TypeScript fork to supply parallel shares", async () => {
		const draft = createGraphFixtureBuilder()
			.start("start")
			.aiNode("producer_a", {
				context_mode: "fresh",
				initial_prompt: "Produce A.",
			})
			.shellNode("producer_b", { command: "echo B" })
			.typeScriptNode("join", { code: "return 'joined'" })
			.end("end")
			.edge("e_start_a", "start", "producer_a")
			.edge("e_start_b", "start", "producer_b")
			.edge("e_a_join", "producer_a", "join")
			.edge("e_b_join", "producer_b", "join")
			.edge("e_join_end", "join", "end")
			.build();

		const result = await validateDraftGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: "GRAPH_PARALLEL_FORK_KIND",
				ref: { graph_node_id: "start" },
			}),
		);
	});

	it("accepts mutually exclusive Control branch merge", async () => {
		const draft = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", { code: "return 'a'" })
			.aiNode("branch_a", {
				context_mode: "fresh",
				initial_prompt: "Produce A.",
			})
			.shellNode("branch_b", { command: "echo B" })
			.typeScriptNode("merge", {
				code: "return ctx.handoffText ?? ''",
			})
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_a", "decide", "branch_a", { condition: {
				kind: "decision_case",
				value: "a",
			} })
			.edge("e_decide_b", "decide", "branch_b", { condition: { kind: "default" } })
			.edge("e_a_merge", "branch_a", "merge")
			.edge("e_b_merge", "branch_b", "merge")
			.edge("e_merge_end", "merge", "end")
			.build();

		const result = await compileGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(true);
	});

	it.each([false, true])(
		"accepts retry/publish/default branches at one End without crossing Decision re-entry (direct default: %s)",
		async (directDefault) => {
			const builder = createGraphFixtureBuilder()
				.start("start")
				.decisionNode("decide", { code: "return 'publish'" })
				.typeScriptNode("retry", { code: "return 'retry'" })
				.typeScriptNode("publish", { code: "return 'published'" })
				.end("end")
				.edge("start_decide", "start", "decide")
				.edge("decide_retry", "decide", "retry", { condition: { kind: "decision_case", value: "retry" } })
				.edge("retry_decide", "retry", "decide")
				.edge("decide_publish", "decide", "publish", { condition: { kind: "decision_case", value: "publish" } })
				.edge("publish_end", "publish", "end");
			if (directDefault) builder.edge("decide_end", "decide", "end", { condition: { kind: "default" } });
			else builder.typeScriptNode("stop", { code: "return 'stopped'" })
				.edge("decide_stop", "decide", "stop", { condition: { kind: "default" } })
				.edge("stop_end", "stop", "end");
			const result = await compileGraph({ draft: builder.build(), actor, projectRoot: process.cwd() });
			expect(result.diagnostics).toEqual([]);
			expect(result.ok).toBe(true);
		},
	);

	it("rejects genuinely co-active predecessors inside the same branch beside a retry loop", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.decisionNode("decide", { code: "return 'publish'" })
			.typeScriptNode("retry", { code: "return 'retry'" })
			.typeScriptNode("fork", { code: "return 'publish'" })
			.typeScriptNode("left", { code: "return 'left'" })
			.typeScriptNode("right", { code: "return 'right'" })
			.end("end")
			.edge("start_decide", "start", "decide")
			.edge("decide_retry", "decide", "retry", { condition: { kind: "decision_case", value: "retry" } })
			.edge("retry_decide", "retry", "decide")
			.edge("decide_fork", "decide", "fork", { condition: { kind: "default" } })
			.edge("fork_left", "fork", "left")
			.edge("fork_right", "fork", "right")
			.edge("left_end", "left", "end")
			.edge("right_end", "right", "end").build();
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_PARALLEL_BRANCH_END", ref: { edge_id: "left_end" },
		}));
	});

	it("accepts mutually exclusive Data producers beside a bounded Decision retry", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.decisionNode("decide", { code: "return 'publish'" })
			.typeScriptNode("retry", { code: "return 'retry'" })
			.typeScriptNode("publish", { code: "return 'published'" })
			.typeScriptNode("stop", { code: "return 'stopped'" })
			.typeScriptNode("aggregate", { code: "return 'joined'" })
			.end("end")
			.edge("start_decide", "start", "decide")
			.edge("decide_retry", "decide", "retry", { condition: { kind: "decision_case", value: "retry" } })
			.edge("retry_decide", "retry", "decide")
			.edge("decide_publish", "decide", "publish", { condition: { kind: "decision_case", value: "publish" } })
			.edge("decide_stop", "decide", "stop", { condition: { kind: "default" } })
			.edge("publish_aggregate", "publish", "aggregate", { input_name: "published" })
			.edge("stop_aggregate", "stop", "aggregate", { input_name: "stopped" })
			.edge("aggregate_end", "aggregate", "end").build();
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(true);
		expect(result.diagnostics).toEqual([]);
	});

	it.each([false, true])("rejects a fork that publishes while its sibling re-enters the Decision (direct exit: %s)", async (directExit) => {
		const builder = createGraphFixtureBuilder().start("start")
			.decisionNode("decide", { code: "return 'retry'" })
			.typeScriptNode("fork", { code: "return 'forked'" })
			.typeScriptNode("retry", { code: "return 'retry'" })
			.typeScriptNode("publish", { code: "return 'published'" })
			.end("end")
			.edge("start_decide", "start", "decide")
			.edge("decide_fork", "decide", "fork", { condition: { kind: "decision_case", value: "retry" } })
			.edge("fork_retry", "fork", "retry")
			.edge("fork_publish", "fork", "publish")
			.edge("retry_decide", "retry", "decide")
			.edge("publish_end", "publish", "end");
		if (directExit) builder.edge("decide_end", "decide", "end", { condition: { kind: "default" } });
		else builder.typeScriptNode("stop", { code: "return 'stopped'" })
			.edge("decide_stop", "decide", "stop", { condition: { kind: "default" } })
			.edge("stop_end", "stop", "end");
		const result = await validateDraftGraph({ draft: builder.build(), actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_PARALLEL_BRANCH_END", ref: { edge_id: "publish_end" },
		}));
	});

	it("accepts mutually exclusive branches that merge back at their own Decision loop header", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.decisionNode("decide", { code: "return 'done'" })
			.typeScriptNode("left", { code: "return 'left'" })
			.typeScriptNode("right", { code: "return 'right'" })
			.end("end")
			.edge("start_decide", "start", "decide")
			.edge("decide_left", "decide", "left", { condition: { kind: "decision_case", value: "left" } })
			.edge("decide_right", "decide", "right", { condition: { kind: "decision_case", value: "right" } })
			.edge("decide_end", "decide", "end", { condition: { kind: "default" } })
			.edge("left_decide", "left", "decide")
			.edge("right_decide", "right", "decide").build();
		const result = await compileGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it("can use a nested Decision to prove that exit and re-entry within one outer branch are exclusive", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.decisionNode("outer", { code: "return 'retry'" })
			.decisionNode("inner", { code: "return 'publish'" })
			.typeScriptNode("retry", { code: "return 'retry'" })
			.typeScriptNode("publish", { code: "return 'published'" })
			.end("end")
			.edge("start_outer", "start", "outer")
			.edge("outer_inner", "outer", "inner", { condition: { kind: "decision_case", value: "retry" } })
			.edge("outer_end", "outer", "end", { condition: { kind: "default" } })
			.edge("inner_publish", "inner", "publish", { condition: { kind: "decision_case", value: "publish" } })
			.edge("inner_retry", "inner", "retry", { condition: { kind: "default" } })
			.edge("retry_outer", "retry", "outer")
			.edge("publish_end", "publish", "end").build();
		const result = await compileGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it("accepts disjoint groups of Decision routes with shared destinations", async () => {
		// The final merge has memberships {a, b} and {c, default}, not singletons.
		const result = await compileGraph({
			draft: groupedDecisionMergeBuilder().build(), actor, projectRoot: process.cwd(),
		});
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it("rejects a manual-resume path that jumps into the middle of another loop", async () => {
		// One shared InputNode resumes either the category loop or the global check: the global
		// check's loop is then entered both from more_classes and through the shared question.
		const draft = manualResumeLoops()
			.decisionNode("resume_phase", { code: "return 'category'" })
			.edge("class_manual", "class_result", "manual_input", { condition: { kind: "default" } })
			.edge("global_manual", "global_result", "manual_input", { condition: { kind: "default" } })
			.edge("manual_resume", "manual_input", "resume_phase")
			.edge("resume_global", "resume_phase", "global_check", { condition: { kind: "decision_case", value: "global" } })
			.edge("e34", "resume_phase", "prepare_class", { condition: { kind: "default" } }).build();
		const result = await compileGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		const errors = result.diagnostics.filter((item) => item.severity === "error");
		expect(errors.map((item) => item.code)).toEqual(["GRAPH_LOOP_MULTIPLE_ENTRIES"]);
		expect(errors[0]?.message).toContain("manual_input (from class_result)");
	});

	it("compiles nested local retry, next-category, global repair and per-loop manual-resume Control loops", async () => {
		// e09 belongs to class_result {fail}; e18/e34 belong to {pass, default}.
		// Each loop asks for its own resume and returns to its own first node.
		const draft = manualResumeLoops()
			.inputNode("global_manual_input", { prompt: "Choose how to resume the global check." })
			.edge("class_manual", "class_result", "manual_input", { condition: { kind: "default" } })
			.edge("e34", "manual_input", "prepare_class")
			.edge("global_manual", "global_result", "global_manual_input", { condition: { kind: "default" } })
			.edge("global_resume", "global_manual_input", "global_check").build();
		const result = await compileGraph({ draft, actor, projectRoot: process.cwd() });
		// The outer loop has more than 7 nodes and no loop_label: a hint, not an error.
		expect(result.diagnostics.map((item) => [item.severity, item.code])).toEqual([["warning", "GRAPH_LOOP_LABEL_MISSING"]]);
		expect(result.ok).toBe(true);
	});

	it("accepts grouped exclusive routes as Data producers", async () => {
		const result = await validateDraftGraph({
			draft: groupedDecisionMergeBuilder(true).build(), actor, projectRoot: process.cwd(),
		});
		expect(result.ok).toBe(true);
		expect(result.diagnostics).toEqual([]);
	});

	it("rejects grouped memberships that overlap at an actual parallel fork", async () => {
		// Selecting b activates both left and right: {a, b} intersects {b, c, default}.
		const result = await validateDraftGraph({
			draft: groupedDecisionMergeBuilder().edge("b_right", "b", "right").build(),
			actor, projectRoot: process.cwd(),
		});
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_PARALLEL_BRANCH_ENTERED", ref: { edge_id: "a_left" },
		}));
	});

	it("rejects disjoint grouped memberships when a parallel sibling re-enters their Decision", async () => {
		// a publishes left while retry may select c/default and publish right.
		const draft = groupedDecisionMergeBuilder()
			.typeScriptNode("retry", { code: "return 'retry'" })
			.edge("a_retry", "a", "retry")
			.edge("retry_decide", "retry", "decide").build();
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_PARALLEL_BRANCH_SHARED", ref: { graph_node_id: "left" },
		}));
	});

	it("compiles the linear and output fixture graphs with stable hashes", async () => {
		const linear = await compileGraph({
			draft: buildLinearDraftGraph(),
			actor,
			projectRoot: process.cwd(),
		});
		const output = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor,
			projectRoot: process.cwd(),
		});

		expect(linear.ok).toBe(true);
		expect(output.ok).toBe(true);
		if (!linear.ok || !output.ok) return;

		expect(linear.compiled.nodes.map((node) => node.graph_node_id)).toEqual([
			"start",
			"ai_complete",
			"end",
		]);
		expect(output.compiled.nodes.map((node) => node.graph_node_id)).toEqual([
			"start",
			"ai_complete",
			"output",
			"end",
		]);
		expect(linear.compiled.graph_hash).toMatch(/^[a-f0-9]{64}$/);
		expect(output.compiled.graph_hash).toMatch(/^[a-f0-9]{64}$/);
		expect(linear.compiled.graph_hash).not.toBe(output.compiled.graph_hash);
	});

	it("rejects a graph written in an unknown shape before compile", async () => {
		const result = await validateDraftGraph({
			draft: {
				schema_version: "nimblings.v0",
				nodes: [{ id: "start", kind: "start" }],
				edges: [],
			},
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(false);
		expect(result.diagnostics.length).toBeGreaterThan(0);
	});

	it("preserves reserved-looking business keys in every typed behavioral JSON owner", async () => {
		const businessSchema = {
			type: "object",
			id: "business-schema",
			model: "business-model",
			kind: "start",
			required: ["id", "status"],
			properties: {
				id: { type: "string" },
				status: { type: "string", enum: ["passed", "failed"] },
			},
			additionalProperties: false,
		};
		const draft = createGraphFixtureBuilder({
			contract: {
				variables: [
					{
						name: "state",
						type: "json",
						initial: {
							id: "business-value",
							status: "pending",
							model: "business-model",
							kind: "start",
						},
					},
				],
			},
		})
			.start("start")
			.aiNode("producer", {
				context_mode: "fresh",
				initial_prompt: "Produce verification JSON.",
				output_guard: {
					expression: {
						kind: "all",
						items: [
							{
								kind: "not",
								item: {
									kind: "not",
									item: {
										kind: "check",
										checker: {
											kind: "json_schema",
											input: { kind: "control_handoff" },
											schema: businessSchema,
										},
									},
								},
							},
						],
					},
				},
			})
			.toolNode("consumer", {
				tool_name: "fixture.consume",
				input: {
					id: "tool-input",
					status: "pending",
					model: "business-model",
					kind: "start",
				},
				incoming_contract: {
					kind: "json",
					schema: businessSchema,
				},
				input_guard: {
					expression: {
						kind: "any",
						items: [
							{
								kind: "check",
								checker: {
									kind: "json_schema",
									input: { kind: "control_handoff" },
									schema: businessSchema,
								},
							},
						],
					},
				},
			})
			.end("end")
			.edge("e_start_producer", "start", "producer")
			.edge("e_producer_consumer", "producer", "consumer")
			.edge("e_consumer_end", "consumer", "end")
			.build();
		const authored = structuredClone(draft);

		const result = await compileGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(draft).toEqual(authored);
		expect(result.compiled.contract).toEqual(authored.contract);
		expect(result.compiled.nodes).toEqual(authored.nodes);
	});

	it.each([
		[
			"Graph root",
			"$.status",
			(draft: DraftGraph) => Object.assign(draft, { status: "running" }),
		],
		[
			"contract",
			"$.contract.runtime",
			(draft: DraftGraph) =>
				Object.assign(draft.contract, { runtime: { status: "running" } }),
		],
		[
			"variable owner",
			"$.contract.variables[0].status",
			(draft: DraftGraph) => {
				draft.contract.variables.push({
					name: "state",
					type: "json",
					initial: { status: "business" },
				});
				Object.assign(draft.contract.variables[0], { status: "running" });
			},
		],
		[
			"node",
			"$.nodes[1].position",
			(draft: DraftGraph) =>
				Object.assign(draft.nodes[1], { position: { x: 0, y: 0 } }),
		],
		[
			"edge",
			"$.edges[0].status",
			(draft: DraftGraph) =>
				Object.assign(draft.edges[0], { status: "running" }),
		],
		[
			"Guard owner",
			"$.nodes[1].output_guard.runtime",
			(draft: DraftGraph) => {
				Object.assign(draft.nodes[1], {
					output_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "not_null",
								input: { kind: "control_handoff" },
							},
						},
						runtime: { status: "running" },
					},
				});
			},
		],
		[
			"Guard checker",
			"$.nodes[1].output_guard.expression.checker.model",
			(draft: DraftGraph) => {
				Object.assign(draft.nodes[1], {
					output_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "not_null",
								input: { kind: "control_handoff" },
								model: "runtime-model",
							},
						},
					},
				});
			},
		],
		[
			"node config",
			"$.nodes[1].config.messages",
			(draft: DraftGraph) =>
				Object.assign(draft.nodes[1]?.config, { messages: [] }),
		],
	] as const)(
		"keeps reserved fields at the %s structural boundary",
		async (ignoredName, path, mutate) => {
			const draft = buildLinearDraftGraph();
			mutate(draft);

			const result = await validateDraftGraph({
				draft,
				actor,
				projectRoot: process.cwd(),
			});

			expect(result.ok).toBe(false);
			expect(result.diagnostics).toContainEqual(
				expect.objectContaining({ code: "GRAPH_UNSUPPORTED_METADATA_FIELD", path }),
			);
		},
	);

	it.each([
		[
			"non-Tool config input",
			"$.nodes[1].config.input.status",
			(draft: DraftGraph) =>
				Object.assign(draft.nodes[1]?.config, {
					input: { status: "running", kind: "start" },
				}),
		],
		[
			"non-JSON incoming contract schema",
			"$.nodes[1].incoming_contract.schema.status",
			(draft: DraftGraph) =>
				Object.assign(draft.nodes[1], {
					incoming_contract: {
						kind: "plain_text",
						schema: { status: "running", kind: "start" },
					},
				}),
		],
		[
			"non-JSON-Schema checker schema",
			"$.nodes[1].output_guard.expression.checker.schema.status",
			(draft: DraftGraph) =>
				Object.assign(draft.nodes[1], {
					output_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "not_null",
								input: { kind: "control_handoff" },
								schema: { status: "running", kind: "start" },
							},
						},
					},
				}),
		],
	] as const)(
		"does not treat the %s lookalike as an opaque JSON boundary",
		async (ignoredName, path, mutate) => {
			const draft = buildLinearDraftGraph();
			mutate(draft);

			const result = await validateDraftGraph({
				draft,
				actor,
				projectRoot: process.cwd(),
			});

			expect(result.ok).toBe(false);
			expect(result.diagnostics).toContainEqual(
				expect.objectContaining({ code: "GRAPH_UNSUPPORTED_METADATA_FIELD", path }),
			);
		},
	);

	it.each([
		["undefined", (): unknown => undefined],
		["function", (): unknown => () => "not JSON"],
		["symbol", (): unknown => Symbol("not JSON")],
		["bigint", (): unknown => 1n],
		["non-finite number", (): unknown => Number.NaN],
		[
			"cycle",
			(): unknown => {
				const value: Record<string, unknown> = {};
				value.self = value;
				return value;
			},
		],
	] as const)(
		"retains JSON-safety rejection for %s inside an opaque owner",
		async (ignoredName, createValue) => {
			const draft = buildLinearDraftGraph();
			const variable = { name: "state", type: "json" as const };
			Object.assign(variable, { initial: createValue() });
			draft.contract.variables.push(variable);

			const result = await validateDraftGraph({
				draft,
				actor,
				projectRoot: process.cwd(),
			});

			expect(result.ok).toBe(false);
			expect(result.diagnostics).toContainEqual(
				expect.objectContaining({ code: "GRAPH_SCHEMA_NOT_JSON_SAFE" }),
			);
		},
	);

	it("retains strict typed-owner validation after the v0 scan exemption", async () => {
		const draft = buildLinearDraftGraph();
		Object.assign(draft.nodes[1], {
			incoming_contract: {
				kind: "json",
				schema: { properties: { status: { type: "string" } } },
				extra: true,
			},
		});

		const result = await validateDraftGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({ code: "GRAPH_SCHEMA_UNKNOWN_FIELD" }),
		);
	});

	it("accepts v1 ability_request policy ids without treating them as v0 node ids", async () => {
		const draft = buildLinearDraftGraph();
		const aiNode = draft.nodes.find(
			(node) => node.graph_node_id === "ai_complete",
		);
		if (!aiNode) throw new Error("Missing fixture AINode");
		(aiNode as typeof aiNode & { ability_request: unknown }).ability_request = {
			id: "policy_ai_custom",
			profile: "custom",
			variables: { read: { allow: ["count"] } },
		};

		const result = await validateDraftGraph({
			draft,
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(true);
	});

	it.each([
		["inherited policy", undefined, true],
		[
			"unrestricted tool IDs",
			{ id: "policy_unrestricted", profile: "custom", tools: {} },
			true,
		],
		[
			"wildcard allow",
			{
				id: "policy_wildcard_allow",
				profile: "custom",
				tools: { toolIds: { allow: "*" } },
			},
			true,
		],
		[
			"exact allow",
			{
				id: "policy_exact_allow",
				profile: "custom",
				tools: { toolIds: { allow: ["tool:ai_node.complete"] } },
			},
			true,
		],
		[
			"prefix allow",
			{
				id: "policy_prefix_allow",
				profile: "custom",
				tools: { toolIds: { allow: ["tool:ai_node.*"] } },
			},
			true,
		],
		[
			"suffix allow",
			{
				id: "policy_suffix_allow",
				profile: "custom",
				tools: { toolIds: { allow: ["*.complete"] } },
			},
			true,
		],
		[
			"file-only allow",
			{
				id: "policy_file_only",
				profile: "custom",
				tools: { toolIds: { allow: ["tool:file.*"] } },
			},
			false,
		],
		[
			"exact deny",
			{
				id: "policy_exact_deny",
				profile: "custom",
				tools: {
					toolIds: { allow: "*", deny: ["tool:ai_node.complete"] },
				},
			},
			false,
		],
		[
			"wildcard deny",
			{
				id: "policy_wildcard_deny",
				profile: "custom",
				tools: { toolIds: { allow: "*", deny: ["tool:ai_node.*"] } },
			},
			false,
		],
	] as const)(
		"enforces AINode completion capability for %s",
		async (ignoredName, policy, valid) => {
			const draft = buildLinearDraftGraph();
			const aiNode = draft.nodes.find(
				(node) => node.graph_node_id === "ai_complete",
			);
			if (!aiNode) throw new Error("Missing fixture AINode");
			if (policy) aiNode.ability_request = policy;

			const input = { draft, actor, projectRoot: process.cwd() };
			const validation = await validateDraftGraph(input);
			const compilation = await compileGraph(input);

			expect(validation.ok).toBe(valid);
			expect(compilation.ok).toBe(valid);
			if (valid) return;
			for (const result of [validation, compilation]) {
				expect(result.diagnostics).toContainEqual(
					expect.objectContaining({
						code: "GRAPH_COMPILE_INVALID",
						path: "$.nodes[1].ability_request.tools.toolIds",
						ref: { graph_node_id: "ai_complete" },
					}),
				);
			}
		},
	);

	it("requires OutputNode sequential Control handoff shape", async () => {
		const draft = buildOutputDraftGraph();
		const result = await validateDraftGraph({
			draft: {
				...draft,
				edges: draft.edges.filter((edge) => edge.to.graph_node_id !== "output"),
			},
			actor,
			projectRoot: process.cwd(),
		});

		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
			"GRAPH_INVALID_OUTPUT_NODE",
		);
	});

	it("rejects ambiguous DecisionNode outgoing conditions", async () => {
		const duplicateCase = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", { code: "return 'ship'" })
			.aiNode("ship_a", { context_mode: "fresh", initial_prompt: "A" })
			.aiNode("ship_b", { context_mode: "fresh", initial_prompt: "B" })
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_ship_a", "decide", "ship_a", { condition: {
				kind: "decision_case",
				value: "ship",
			} })
			.edge("e_decide_ship_b", "decide", "ship_b", { condition: {
				kind: "decision_case",
				value: "ship",
			} })
			.edge("e_ship_a_end", "ship_a", "end")
			.edge("e_ship_b_end", "ship_b", "end")
			.build();
		const duplicateBoolean = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", { code: "return true" })
			.aiNode("yes_a", { context_mode: "fresh", initial_prompt: "A" })
			.aiNode("yes_b", { context_mode: "fresh", initial_prompt: "B" })
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_yes_a", "decide", "yes_a", { condition: {
				kind: "boolean",
				expected: true,
			} })
			.edge("e_decide_yes_b", "decide", "yes_b", { condition: {
				kind: "boolean",
				expected: true,
			} })
			.edge("e_yes_a_end", "yes_a", "end")
			.edge("e_yes_b_end", "yes_b", "end")
			.build();

		const caseResult = await validateDraftGraph({
			draft: duplicateCase,
			actor,
			projectRoot: process.cwd(),
		});
		const booleanResult = await validateDraftGraph({
			draft: duplicateBoolean,
			actor,
			projectRoot: process.cwd(),
		});

		expect(caseResult.ok).toBe(false);
		expect(
			caseResult.diagnostics.map((diagnostic) => diagnostic.message),
		).toContain("DecisionNode decide has duplicate decision_case value ship");
		expect(booleanResult.ok).toBe(false);
		expect(
			booleanResult.diagnostics.map((diagnostic) => diagnostic.message),
		).toContain(
			"DecisionNode decide has more than one boolean true outgoing edge",
		);
	});

	it("rejects DecisionNode configs without TypeScript code", async () => {
		const validDraft = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", { code: "return true" })
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_end", "decide", "end", { condition: { kind: "default" } })
			.build();
		const invalidDrafts = [
			{
				draft: {
					...validDraft,
					nodes: validDraft.nodes.map((node) =>
						node.graph_node_id === "decide"
							? { ...node, config: {} as never }
							: node,
					),
				},
				expectedCode: "GRAPH_SCHEMA_PARSE_FAILED",
			},
			{
				draft: {
					...validDraft,
					nodes: validDraft.nodes.map((node) =>
						node.graph_node_id === "decide"
							? { ...node, config: { expression: "true" } as never }
							: node,
					),
				},
				expectedCode: "GRAPH_SCHEMA_UNKNOWN_FIELD",
			},
		] as const;

		for (const { draft, expectedCode } of invalidDrafts) {
			const result = await validateDraftGraph({
				draft,
				actor,
				projectRoot: process.cwd(),
			});

			expect(result.ok).toBe(false);
			expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
				expectedCode,
			);
		}
	});

	it("validates Graph Variable initial values and TypeScriptNode variable references", async () => {
		const badInitial = createGraphFixtureBuilder({
			contract: {
				variables: [{ name: "count", type: "number", initial: "one" }],
			},
		})
			.start("start")
			.typeScriptNode("ts", {
				code: "return 'ok'",
				writes_variables: ["count"],
			})
			.end("end")
			.edge("e_start_ts", "start", "ts")
			.edge("e_ts_end", "ts", "end")
			.build();
		const badReference = createGraphFixtureBuilder({
			contract: {
				variables: [{ name: "count", type: "number", initial: 1 }],
			},
		})
			.start("start")
			.typeScriptNode("ts", {
				code: "return 'ok'",
				writes_variables: ["missing"],
			})
			.end("end")
			.edge("e_start_ts", "start", "ts")
			.edge("e_ts_end", "ts", "end")
			.build();

		const initialResult = await validateDraftGraph({
			draft: badInitial,
			actor,
			projectRoot: process.cwd(),
		});
		const referenceResult = await validateDraftGraph({
			draft: badReference,
			actor,
			projectRoot: process.cwd(),
		});

		expect(initialResult.ok).toBe(false);
		expect(
			initialResult.diagnostics.map((diagnostic) => diagnostic.message),
		).toContain(
			"Initial value for Graph Variable count must match declared type number; received string. Use a raw JSON value of the declared type or omit initial",
		);
		// These former JSON Schema cases belong to behavioral admission, beyond the Zod revision shape.
		for (const variable of [
			{ name: "count", type: "number", initial: "0" },
			{ name: "label", type: "string", initial: 1 },
		] as const) {
			const draft = structuredClone(badInitial);
			draft.contract.variables = [variable];
			const step = draft.nodes.find((node) => node.kind === "TypeScriptNode");
			if (!step || step.kind !== "TypeScriptNode") throw new Error("Missing the variable step");
			step.config.writes_variables = [variable.name];
			const rejected = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
			expect(rejected.ok).toBe(false);
			expect(rejected.diagnostics).toContainEqual(expect.objectContaining({
				code: "GRAPH_CONTRACT_INVALID",
				message: `Initial value for Graph Variable ${variable.name} must match declared type ${variable.type}; received ${typeof variable.initial}. Use a raw JSON value of the declared type or omit initial`,
			}));
		}
		expect(referenceResult.ok).toBe(false);
		expect(
			referenceResult.diagnostics.map((diagnostic) => diagnostic.code),
		).toContain("GRAPH_VARIABLE_REFERENCE_INVALID");
	});

	it("compiles a typed counter loop without conflating variable state and handoff text", async () => {
		const valid = createGraphFixtureBuilder({
			contract: {
				variables: [{ name: "count", type: "number", initial: 0 }],
			},
		})
			.start("start")
			.typeScriptNode("increment", {
				code:
					'const current = ctx.variables.get("count") ?? 0; const next = current + 1; ctx.variables.set("count", next); return String(next);',
				reads_variables: ["count"],
				writes_variables: ["count"],
			})
			.decisionNode("continue", {
				code: 'return (ctx.variables.get("count") ?? 0) < 10;',
			})
			.end("end")
			.edge("e_start_increment", "start", "increment")
			.edge("e_increment_continue", "increment", "continue")
			.edge("e_continue_increment", "continue", "increment", { condition: {
				kind: "boolean",
				expected: true,
			} })
			.edge("e_continue_end", "continue", "end", { condition: { kind: "default" } })
			.build();

		const validResult = await compileGraph({
			draft: valid,
			actor,
			projectRoot: process.cwd(),
		});
		expect(validResult.ok).toBe(true);

		const invalid = {
			...valid,
			nodes: valid.nodes.map((node) =>
				node.graph_node_id === "increment"
					? {
							...node,
							config: {
								...node.config,
								code:
									'const next = (ctx.variables.get("count") ?? 0) + 1; ctx.variables.set("count", next); return next;',
							},
						}
					: node,
			),
		} as DraftGraph;
		const invalidResult = await compileGraph({
			draft: invalid,
			actor,
			projectRoot: process.cwd(),
		});
		expect(invalidResult.ok).toBe(false);
		expect(
			invalidResult.diagnostics.some(
				(diagnostic) =>
					diagnostic.message.includes("TypeScriptNode increment") &&
					diagnostic.message.includes("not assignable to type 'string'"),
			),
		).toBe(true);
	});

	it("requires AINode Teammate bindings to be declared and resolved in the graph contract", async () => {
		const undeclared = createGraphFixtureBuilder()
			.start("start")
			.aiNode("developer_step", {
				context_mode: "fresh",
				initial_prompt: "Implement the feature.",
				teammate_ref: { teammateId: "developer" },
			})
			.end("end")
			.edge("e_start_developer", "start", "developer_step")
			.edge("e_developer_end", "developer_step", "end")
			.build();
		const declared = createGraphFixtureBuilder({
			contract: {
				teammate_refs: [{ teammateId: "developer" }],
			},
		})
			.start("start")
			.aiNode("developer_step", {
				context_mode: "fresh",
				initial_prompt: "Implement the feature.",
				teammate_ref: { teammateId: "developer" },
			})
			.end("end")
			.edge("e_start_developer", "start", "developer_step")
			.edge("e_developer_end", "developer_step", "end")
			.build();

		const undeclaredResult = await validateDraftGraph({
			draft: undeclared,
			actor,
			projectRoot: process.cwd(),
		});
		expect(undeclaredResult.ok).toBe(false);
		expect(
			undeclaredResult.diagnostics.map((diagnostic) => diagnostic.code),
		).toContain("GRAPH_TEAMMATE_REF_UNDECLARED");

		const missingResolver = await compileGraph({
			draft: declared,
			actor,
			projectRoot: process.cwd(),
		});
		expect(missingResolver.ok).toBe(false);
		expect(
			missingResolver.diagnostics.map((diagnostic) => diagnostic.code),
		).toContain("GRAPH_TEAMMATE_RESOLVER_REQUIRED");

		const compiled = await compileGraph(
			{
				draft: declared,
				actor,
				projectRoot: process.cwd(),
			},
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return {
							ok: true,
							ref: {
								teammateId: ref.teammateId,
							},
						};
					},
				},
			},
		);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) return;
		expect(compiled.compiled.contract.teammate_refs).toEqual([
			{
				teammateId: "developer",
			},
		]);
		expect(Object.keys(compiled.compiled.contract.teammate_refs[0] ?? {})).toEqual([
			"teammateId",
		]);
	});

	it("validates normalized Guard shape, placement, regex, and selector ambiguity", async () => {
		const v0Guard = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", {
				code: "return true",
				input_guard: {
					expression: {
						kind: "and",
						items: [],
					} as never,
				},
			})
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_end", "decide", "end", { condition: { kind: "default" } })
			.build();
		const invalidPlacement = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decide", {
				code: "return true",
				output_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "enum",
							input: { kind: "control_handoff" },
							values: ["ok"],
						},
					},
				} as never,
			})
			.end("end")
			.edge("e_start_decide", "start", "decide")
			.edge("e_decide_end", "decide", "end", { condition: { kind: "default" } })
			.build();
		const ambiguousSelector = createGraphFixtureBuilder()
			.start("start")
			.aiNode("producer_a", { context_mode: "fresh", initial_prompt: "A" })
			.aiNode("producer_b", { context_mode: "fresh", initial_prompt: "B" })
			.typeScriptNode("consume", {
				code: "return 'ok'",
				input_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "json_parse",
							input: { kind: "data_input", input_name: "payload" },
						},
					},
				},
			})
			.end("end")
			.edge("e_start_a", "start", "producer_a")
			.edge("e_start_b", "start", "producer_b")
			.edge("d_a_consume", "producer_a", "consume", { input_name: "payload" })
			.edge("d_b_consume", "producer_b", "consume", { input_name: "payload" })
			.edge("e_consume_end", "consume", "end")
			.build();
		const invalidRegex = createGraphFixtureBuilder()
			.start("start")
			.aiNode("producer", { context_mode: "fresh", initial_prompt: "A" })
			.typeScriptNode("consume", {
				code: "return 'ok'",
				input_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "regex",
							input: { kind: "data_input", input_name: "payload" },
							pattern: "[",
						},
					},
				},
			})
			.end("end")
			.edge("e_start_producer", "start", "producer")
			.edge("d_producer_consume", "producer", "consume", { input_name: "payload" })
			.edge("e_consume_end", "consume", "end")
			.build();

		const v0Result = await validateDraftGraph({
			draft: v0Guard,
			actor,
			projectRoot: process.cwd(),
		});
		const placementResult = await validateDraftGraph({
			draft: invalidPlacement,
			actor,
			projectRoot: process.cwd(),
		});
		const selectorResult = await validateDraftGraph({
			draft: ambiguousSelector,
			actor,
			projectRoot: process.cwd(),
		});
		const regexResult = await validateDraftGraph({
			draft: invalidRegex,
			actor,
			projectRoot: process.cwd(),
		});

		expect(v0Result.ok).toBe(false);
		expect(v0Result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
			"GRAPH_SCHEMA_PARSE_FAILED",
		);
		expect(placementResult.ok).toBe(false);
		expect(
			placementResult.diagnostics.map((diagnostic) => diagnostic.code),
		).toContain("GRAPH_GUARD_INVALID");
		expect(selectorResult.ok).toBe(false);
		expect(
			selectorResult.diagnostics.map((diagnostic) => diagnostic.message),
		).toContain(
			"Guard selector on consume is ambiguous across 2 incoming result edges",
		);
		expect(regexResult.ok).toBe(false);
		expect(
			regexResult.diagnostics.map((diagnostic) => diagnostic.code),
		).toContain("GRAPH_GUARD_INVALID");
	});
});

describe("AINode data input and routing contracts", () => {
	it.each(["ToolNode", "ShellNode"] as const)("rejects a %s data producer entering an AINode", async (kind) => {
		const graph = createGraphFixtureBuilder().start("start");
		if (kind === "ToolNode") graph.toolNode("producer", { tool_name: "tool:test.echo" });
		else if (kind === "ShellNode") graph.shellNode("producer", { command: "echo result" });

		graph.aiNode("reader", { context_mode: "fresh", initial_prompt: "Read input" }).end("end")
			.edge("start_producer", "start", "producer")
			.edge("producer_reader", "producer", "reader", { input_name: "message" })
			.edge("reader_end", "reader", "end");
		const result = await compileGraph({ draft: graph.build(), projectRoot: process.cwd(), actor });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "GRAPH_AI_NODE_INPUT_INVALID" }));
	});

	it("requires a Decision and an exit even when the loop traverses a data edge", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("a", { code: 'return "a";' }).typeScriptNode("b", { code: 'return "b";' }).end("end")
			.edge("start_a", "start", "a").edge("a_b", "a", "b", { input_name: "a" })
			.edge("back", "b", "a").edge("b_end", "b", "end").build();
		const result = await compileGraph({ draft: graph, projectRoot: process.cwd(), actor });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "GRAPH_UNBOUNDED_LOOP", message: "A loop must include a DecisionNode and an exit edge: a -> b" }));
	});

	it("holds a TypeScriptNode's program only under config.code, and refuses config.source", async () => {
		const withSource = createGraphFixtureBuilder().start("start")
			.typeScriptNode("ts", {}).end("end")
			.edge("start_ts", "start", "ts").edge("ts_end", "ts", "end").build();
		const sourceNode = withSource.nodes.find((node) => node.graph_node_id === "ts");
		if (!sourceNode) throw new Error("fixture node missing");
		sourceNode.config = { source: "return 'x';" } as unknown as typeof sourceNode.config;
		const refused = await compileGraph({ draft: withSource, projectRoot: process.cwd(), actor });
		expect(refused.ok).toBe(false);

		const written = createGraphFixtureBuilder().start("start")
			.typeScriptNode("ts", { code: "return 'x';" }).end("end")
			.edge("start_ts", "start", "ts").edge("ts_end", "ts", "end").build();
		expect((await compileGraph({ draft: written, projectRoot: process.cwd(), actor })).ok).toBe(true);

		const broken = createGraphFixtureBuilder().start("start")
			.typeScriptNode("ts", { code: "return (" }).end("end")
			.edge("start_ts", "start", "ts").edge("ts_end", "ts", "end").build();
		const result = await compileGraph({ draft: broken, projectRoot: process.cwd(), actor });
		expect(result.ok).toBe(false);
		expect(result.diagnostics.some((item) => String(item.path).endsWith(".config.code"))).toBe(true);
	});

	it.each([
		{ kind: "tool_success", operation: { kind: "current_operation" } },
		{ kind: "shell_exit_code", operation: { kind: "current_operation" }, equals: 0 },
	])("refuses the %j Guard checker at build time: it has no way to run", async (checker) => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("work", { code: "return 'x';" }).end("end")
			.edge("start_work", "start", "work").edge("work_end", "work", "end").build();
		const node = graph.nodes.find((item) => item.graph_node_id === "work");
		if (!node) throw new Error("fixture node missing");
		node.output_guard = { expression: { kind: "check", checker } } as unknown as typeof node.output_guard;
		const refused = await compileGraph({ draft: graph, projectRoot: process.cwd(), actor });
		expect(refused.ok).toBe(false);
		const guardNode = createGraphFixtureBuilder().start("start")
			.typeScriptNode("work", { code: "return 'x';" }).end("end")
			.edge("start_work", "start", "work").edge("work_end", "work", "end").build();
		const okNode = guardNode.nodes.find((item) => item.graph_node_id === "work");
		if (!okNode) throw new Error("fixture node missing");
		okNode.output_guard = { expression: { kind: "check", checker: { kind: "regex", input: { kind: "control_handoff" }, pattern: "x" } } };
		expect((await compileGraph({ draft: guardNode, projectRoot: process.cwd(), actor })).ok).toBe(true);
	});

	it.each(["ordinary", "long", "valid"] as const)("validates %s edge labels without weakening node labels", async (mode) => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("route", { code: 'return "done";' }).end("end")
			.edge("start_route", "start", "route", { label: mode === "ordinary" ? "label" : undefined })
			.edge("route_end", "route", "end", { condition: { kind: "default" }, label: mode === "long" ? "1234567" : "123456" }).build();
		const result = await compileGraph({ draft: graph, projectRoot: process.cwd(), actor });
		expect(result.ok).toBe(mode === "valid");
		if (mode === "valid") expect(result.diagnostics).toEqual([]);
		else expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "GRAPH_EDGE_LABEL_INVALID" }));
	});

	it("keeps the InputNode question fixed when an execution predecessor has a result", async () => {
		const handed = createGraphFixtureBuilder().start("start")
			.typeScriptNode("draft", { code: 'return "A or B?";' }).inputNode("ask", { prompt: "Pick one." }).end("end")
			.edge("start_draft", "start", "draft")
			.edge("draft_question", "draft", "ask", { input_name: "question" })
			.edge("ask_end", "ask", "end").build();
        const handedResult = await compileGraph({ draft: handed, projectRoot: process.cwd(), actor });
        expect(handedResult.ok).toBe(true);
        if (handedResult.ok) expect(handedResult.compiled.nodes.find(node => node.graph_node_id === "ask")?.config).toEqual({ prompt: "Pick one." });
		const fixed = createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Pick one." }).end("end")
			.edge("start_ask", "start", "ask").edge("ask_end", "ask", "end").build();
		const compiled = await compileGraph({ draft: fixed, projectRoot: process.cwd(), actor });
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
		// Compilation preserves the fixed question without a compatibility mode.
		expect(compiled.compiled.nodes.find((node) => node.graph_node_id === "ask")?.config).toEqual({ prompt: "Pick one." });
		// A Graph read back from storage can be submitted again as it reads.
		const stored = { ...fixed, nodes: compiled.compiled.nodes };
		const revision = {
			name: "Stored question",
			execution_profile: { rerun: "safe" as const, recovery: "restart" as const, reason: "Keep the question." },
			draft_graph: stored,
		};
		const exported = exportGraphSource(revision);
		expect(exported.ok).toBe(true);
		if (!exported.ok) throw new Error(exported.reason);
		const reparsed = parseGraphSource(exported.text, {
			retainedNodeIds: new Set(stored.nodes.map((node) => node.graph_node_id)),
		});
		expect(reparsed.ok).toBe(true);
		if (!reparsed.ok) throw new Error(JSON.stringify(reparsed.diagnostics));
		// Source names edges by endpoints and generates their IDs; node IDs and all authored fields stay exact.
		expect(reparsed.revision).toEqual({
			...revision,
			draft_graph: {
				...stored,
				edges: [
					{ ...stored.edges[0]!, edge_id: "start-ask" },
					{ ...stored.edges[1]!, edge_id: "ask-end" },
				],
			},
		});
		expect(parseDraftGraphStrict(stored)).toEqual({ ok: true, value: stored, diagnostics: [] });
		const withSource = structuredClone(fixed);
		const ask = withSource.nodes.find((node) => node.graph_node_id === "ask");
		if (!ask) throw new Error("Missing the InputNode");
		ask.config = { ...ask.config, source: "incoming" } as unknown as typeof ask.config;
		expect((await compileGraph({ draft: withSource, projectRoot: process.cwd(), actor })).ok).toBe(false);
	});

	it.each([undefined, "   "])("rejects a new ShellNode whose command is %j and accepts one with a command", async (command) => {
		const graph = (shell: { command?: string }) => createGraphFixtureBuilder().start("start").shellNode("check", shell).end("end")
			.edge("start_check", "start", "check").edge("check_end", "check", "end").build();
		const rejected = await compileGraph({ draft: graph(command === undefined ? {} : { command }), projectRoot: process.cwd(), actor });
		expect(rejected.ok).toBe(false);
		expect(rejected.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_SHELL_NODE_COMMAND_MISSING", ref: { graph_node_id: "check" }, message: expect.stringContaining("tool:shell.exec"),
		}));
		expect((await compileGraph({ draft: graph({ command: "python3 -m py_compile service.py" }), projectRoot: process.cwd(), actor })).ok).toBe(true);
	});
});

describe("two edges between the same nodes", () => {
	it("tells a DecisionNode to return one case for outcomes that lead to the same step", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.typeScriptNode("work", { code: 'return "ok";' })
			.decisionNode("check", { code: 'return "pass";' })
			.end("end")
			.edge("s", "start", "work").edge("wc", "work", "check")
			.edge("pass", "check", "end", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
			.edge("spent", "check", "end", { condition: { kind: "decision_case", value: "spent" }, label: "spent" })
			.build();
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.diagnostics).toContainEqual(expect.objectContaining({
			code: "GRAPH_DUPLICATE_DIRECTED_PAIR",
			ref: { edge_id: "spent" },
			message: expect.stringContaining("Edges pass and spent both go from DecisionNode check to end"),
		}));
		expect(result.diagnostics.find((item) => item.code === "GRAPH_DUPLICATE_DIRECTED_PAIR")?.message).toContain("return one case for all of them and keep one edge");
	});
});
