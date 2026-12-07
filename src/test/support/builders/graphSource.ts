import { createGraphFixtureBuilder } from "./graph/builder";
import { exportGraphSource, type AuthoredGraphRevision } from "../../../graph";

/** Author the actual source-only Captain API from an explicit test revision. No ID or contract conversion. */
export function graphSourceArgs(revision: unknown): { source: string } {
	const result = exportGraphSource(revision as AuthoredGraphRevision);
	if (!result.ok) throw new Error(`Cannot write fixture Graph source: ${result.reason}`);
	return { source: result.text };
}

export function buildSourceLinearDraftGraph() {
	return createGraphFixtureBuilder().start("start_1")
		.aiNode("ai_complete_1", { initial_prompt: "Return the deterministic testing completion.", label: "Fake complete", context_mode: "fresh" })
		.end("end_1").edge("start_1-ai_complete_1", "start_1", "ai_complete_1")
		.edge("ai_complete_1-end_1", "ai_complete_1", "end_1").build();
}
