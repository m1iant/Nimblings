import type { DraftGraph, GraphEdge } from "../../../../../graph";
import { createGraphFixtureBuilder } from "../builder";

export const JAVA_HTTP_SERVER_SCENARIO_NODE_IDS = {
	start: "start",
	research: "research",
	implementation: "implementation",
	test: "test",
	evaluation: "evaluation",
	testMessage: "test_message",
	decision: "decision",
	end: "end",
} as const;

export type JavaHttpServerScenarioCoverage = {
	required_execution_edges: Array<{
		from: string;
		to: string;
		condition?: "pass" | "fail";
	}>;
	has_bounded_repair_loop: boolean;
	fail_branch_target: string;
};

export function buildJavaHttpServerScenarioDraftGraph(): DraftGraph {
	return buildJavaHttpServerScenarioDraftGraphWithFailTarget(
		JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.implementation,
	);
}

export function buildJavaHttpServerWrongLoopDraftGraph(): DraftGraph {
	return buildJavaHttpServerScenarioDraftGraphWithFailTarget(
		JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.research,
	);
}

export function buildJavaHttpServerScenarioCoverage(
	graph: DraftGraph,
): JavaHttpServerScenarioCoverage {
	const required = [
		edgeExpectation("start", "research"),
		edgeExpectation("research", "implementation"),
		edgeExpectation("implementation", "test"),
		edgeExpectation("test", "test_message"),
		edgeExpectation("test_message", "evaluation"),
		edgeExpectation("evaluation", "decision"),
		edgeExpectation("decision", "end", "pass"),
	];
	const failEdge = findDecisionEdge(graph, "fail");
	return {
		required_execution_edges: required,
		has_bounded_repair_loop:
			failEdge?.to.graph_node_id ===
			JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.implementation,
		fail_branch_target: failEdge?.to.graph_node_id ?? "",
	};
}

export function assertJavaHttpServerScenarioGraphCoverage(
	graph: DraftGraph,
): void {
	const coverage = buildJavaHttpServerScenarioCoverage(graph);
	const missing = coverage.required_execution_edges.filter(
		(expected) => !hasExecutionEdge(graph, expected),
	);
	if (missing.length > 0) {
		throw new Error(
			`Java HTTP server scenario graph is missing required execution edges: ${missing
				.map(
					(edge) =>
						`${edge.from}->${edge.to}${edge.condition ? `:${edge.condition}` : ""}`,
				)
				.join(", ")}`,
		);
	}
	if (!coverage.has_bounded_repair_loop) {
		throw new Error(
			`Java HTTP server scenario fail branch must return to implementation, got ${coverage.fail_branch_target || "missing"}.`,
		);
	}
}

function buildJavaHttpServerScenarioDraftGraphWithFailTarget(
	failTarget: string,
): DraftGraph {
	return createGraphFixtureBuilder()
		.start(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.start)
		.aiNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.research, {
			context_mode: "fresh",
			label: "Research",
			initial_prompt: "Research the smallest deterministic Java HTTP server approach.",
		})
		.aiNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.implementation, {
			context_mode: "fresh",
			label: "Implementation",
			initial_prompt:
				"Create or update SimpleHttpServer.java and explain code changes from test feedback.",
		})
		.shellNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.test, {
			label: "Build and probe",
			command:
				'PORT="${NIMBLINGS_JAVA_HTTP_PORT:-0}"; javac SimpleHttpServer.java && java SimpleHttpServer "$PORT"',
			timeout_ms: 5000,
		})
		.typeScriptNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.testMessage, { code: 'return ctx.handoffText ?? "";' })
		.aiNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.evaluation, {
			context_mode: "fresh",
			label: "Evaluation",
			initial_prompt:
				"Evaluate build, HTTP probe, and logs. Return pass or fail with repair guidance.",
		})
		.decisionNode(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision, {
			label: "Pass?",
			code: "return (ctx.handoffText ?? '').trim().toLowerCase().startsWith('pass') ? 'pass' : 'fail';",
			incoming_contract: { kind: "enum", values: ["pass", "fail"] },
		})
		.end(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.end)
		.edge("e_start_research", "start", "research")
		.edge("e_research_implementation", "research", "implementation")
		.edge("e_implementation_test", "implementation", "test")
		.edge("e_test_message", "test", "test_message")
		.edge("e_test_evaluation", "test_message", "evaluation")
		.edge("e_evaluation_decision", "evaluation", "decision")
		.edge("e_decision_end", "decision", "end", { condition: {
			kind: "decision_case",
			value: "pass",
		} })
		.edge("e_decision_repair", "decision", failTarget, { condition: {
			kind: "decision_case",
			value: "fail",
		} })
		.build();
}

function edgeExpectation(
	from: string,
	to: string,
	condition?: "pass" | "fail",
): { from: string; to: string; condition?: "pass" | "fail" } {
	return { from, to, condition };
}

function hasExecutionEdge(
	graph: DraftGraph,
	expected: { from: string; to: string; condition?: "pass" | "fail" },
): boolean {
	return graph.edges.some((edge) => {
		if (edge.kind !== "execution") return false;
		if (
			edge.from.graph_node_id !== expected.from ||
			edge.to.graph_node_id !== expected.to
		) {
			return false;
		}
		if (!expected.condition) return true;
		return (
			edge.condition?.kind === "decision_case" &&
			edge.condition.value === expected.condition
		);
	});
}

function findDecisionEdge(
	graph: DraftGraph,
	condition: "pass" | "fail",
): GraphEdge | undefined {
	return graph.edges.find(
		(edge): edge is GraphEdge =>
			edge.kind === "execution" &&
			edge.from.graph_node_id === JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision &&
			edge.condition?.kind === "decision_case" &&
			edge.condition.value === condition,
	);
}
