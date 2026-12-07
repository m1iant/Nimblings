import type { DraftGraph } from "../../../../graph";
import type { GoldenGraphFixture } from "../../types";
import { createGraphFixtureBuilder } from "./builder";

export const LINEAR_FIXTURE_ID = "linear";
export const OUTPUT_FIXTURE_ID = "output";
export const LINEAR_FAKE_AI_COMPLETION_FIXTURE_ID =
	"linear.ai_complete.fake_completion";
export const OUTPUT_FAKE_AI_COMPLETION_FIXTURE_ID =
	"output.ai_complete.fake_completion";

export function buildLinearDraftGraph(): DraftGraph {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_complete", {
			context_mode: "fresh",
			label: "Fake complete",
			initial_prompt: "Return the deterministic testing completion.",
			completion_fixture_id: LINEAR_FAKE_AI_COMPLETION_FIXTURE_ID,
		})
		.end("end")
		.edge("e_start_ai_complete", "start", "ai_complete")
		.edge("e_ai_complete_end", "ai_complete", "end")
		.build();
}

export function buildOutputDraftGraph(): DraftGraph {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_complete", {
			context_mode: "fresh",
			label: "Fake complete",
			initial_prompt:
				"Return the deterministic testing completion for output display.",
			completion_fixture_id: OUTPUT_FAKE_AI_COMPLETION_FIXTURE_ID,
		})
		.outputNode("output", { label: "Display completion" })
		.end("end")
		.edge("e_start_ai_complete", "start", "ai_complete")
		.edge("e_ai_complete_output", "ai_complete", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildLinearGoldenGraphFixture(): GoldenGraphFixture {
	return {
		fixture_schema_version: 1,
		fixture_id: LINEAR_FIXTURE_ID,
		fixture_kind: "baseline",
		description: "StartNode -> AINode(fake complete) -> EndNode.",
		graph: buildLinearDraftGraph(),
		expected: {
			graph_node_order: ["start", "ai_complete", "end"],
			graph_edge_order: ["e_start_ai_complete", "e_ai_complete_end"],
			fake_ai_completion_fixture_id: LINEAR_FAKE_AI_COMPLETION_FIXTURE_ID,
		},
	};
}

export function buildOutputGoldenGraphFixture(): GoldenGraphFixture {
	return {
		fixture_schema_version: 1,
		fixture_id: OUTPUT_FIXTURE_ID,
		fixture_kind: "baseline",
		description:
			"StartNode -> AINode(fake complete) -> OutputNode -> EndNode with one sequential node-result handoff.",
		graph: buildOutputDraftGraph(),
		expected: {
			graph_node_order: ["start", "ai_complete", "output", "end"],
			graph_edge_order: [
				"e_start_ai_complete",
				"e_ai_complete_output",
				"e_output_end",
			],
			fake_ai_completion_fixture_id: OUTPUT_FAKE_AI_COMPLETION_FIXTURE_ID,
		},
	};
}

export function buildBaselineGoldenGraphFixtures(): GoldenGraphFixture[] {
	return [buildLinearGoldenGraphFixture(), buildOutputGoldenGraphFixture()];
}
