import { buildSourceLinearDraftGraph, graphSourceArgs } from "../../../../support/builders/graphSource";
import { describe, expect, it } from "vitest";
import type { AdapterStreamInput, ModelProviderAdapter, ModelStreamEvent } from "../../../../../model";
import { createdNodes } from "../../../../tooling/promptEvaluation/judges/testsMandated";
import type { ModelResponse } from "../../../../../model";
import { graphFromToolCall } from "../../../../tooling/promptEvaluation/judges/graphSource";
import { graphAbilities } from "../../../../tooling/promptEvaluation/judges/abilityEffective";
import { judge as judgeOptionalTests } from "../../../../tooling/promptEvaluation/judges/optionalTests";
import { judge as judgeCheckParallel } from "../../../../tooling/promptEvaluation/judges/checkParallel";
import { judge as judgeReportFiles } from "../../../../tooling/promptEvaluation/judges/reportFiles";
import { judge as judgeReportFilesKept } from "../../../../tooling/promptEvaluation/judges/reportFilesKept";
import { judge as judgeReviewBlocking } from "../../../../tooling/promptEvaluation/judges/reviewBlocking";
import { judge as judgeAbilityPlacement } from "../../../../tooling/promptEvaluation/judges/abilityPlacement";
import { judge as judgeTimings } from "../../../../tooling/promptEvaluation/judges/timings";
import { withFixedGraphRoot } from "../../../../tooling/promptEvaluation/run";

const delegate: ModelProviderAdapter = {
	id: "real",
	capabilities: () => ({}) as never,
	async *stream() { yield { kind: "text_delta", text: "from the model" }; },
};

async function events(adapter: ModelProviderAdapter, request: Partial<AdapterStreamInput["request"]>): Promise<ModelStreamEvent[]> {
	const out: ModelStreamEvent[] = [];
	for await (const event of adapter.stream({ request: { input: [], ...request } } as unknown as AdapterStreamInput)) out.push(event);
	return out;
}

describe("fixed Graph Captain script", () => {
	const captain = { provenance: { conversation_id: "conversation_captain" } };
	const fixed = { name: "Review", execution_profile: { rerun: "safe", recovery: "restart", reason: "Fixture" }, draft_graph: buildSourceLinearDraftGraph() };
	const adapter = withFixedGraphRoot(fixed, delegate);

	it("submits the fixed revision first and passes node requests to the real model", async () => {
		expect(await events(adapter, captain)).toContainEqual(expect.objectContaining({ kind: "tool_call_completed", tool_call: expect.objectContaining({ tool_id: "tool:graph.create", arguments_json: graphSourceArgs(fixed) }) }));
		expect(await events(adapter, { provenance: { conversation_id: "conversation_node", node_run_id: "node_run_1" } })).toEqual([{ kind: "text_delta", text: "from the model" }]);
	});

	it("reads current source candidates for evaluation and rejects the retired JSON protocol", () => {
		const response = (argumentsJson: unknown) => ({ status: "completed", tool_calls: [{ tool_call_id: "create", tool_id: "tool:graph.create", arguments_json: argumentsJson }] }) as ModelResponse;
		expect(createdNodes(response(graphSourceArgs(fixed)))?.map(node => node.kind)).toEqual(["StartNode", "AINode", "EndNode"]);
		expect(createdNodes(response({ revision: fixed }))).toBeUndefined();
	});

	it.each([
		["optional tests", judgeOptionalTests], ["parallel checks", judgeCheckParallel],
		["report files", judgeReportFiles], ["report files kept", judgeReportFilesKept],
		["review blocking", judgeReviewBlocking], ["ability placement", judgeAbilityPlacement], ["timings", judgeTimings],
	] as const)("%s evaluates current source without admitting old JSON", (ignoredName, judge) => {
		const response = (argumentsJson: unknown) => ({ status: "completed", tool_calls: [{ tool_call_id: "create", tool_id: "tool:graph.create", arguments_json: argumentsJson }] }) as ModelResponse;
		expect(judge(response(graphSourceArgs(fixed))).reason).not.toBe("no_graph");
		expect(judge(response({ revision: fixed }))).toMatchObject({ pass: false, reason: "no_graph" });
	});

	it("reads complete update source for ability evaluation and refuses replacements without their actual base", () => {
		const source = graphSourceArgs(fixed);
		const response = { status: "completed", tool_calls: [{ tool_call_id: "update", tool_id: "tool:graph.update", arguments_json: { base: "actual_preview", ...source } }] } as ModelResponse;
		expect(graphAbilities(response)?.blocks.map(block => block.nodeId)).toEqual(["ai_complete_1"]);
		expect(graphFromToolCall({ arguments_json: { base: "actual_preview", replacements: [{old_text: "A", new_text: "B"}] } })).toBeUndefined();
		expect(graphFromToolCall({ arguments_json: { source: "invalid: true" } })).toBeUndefined();
	});

	it("says the Graph is saved only after the fixed create succeeded, and fails the setup otherwise", async () => {
		const result = (ok: boolean) => ({ ...captain, input: [{ kind: "tool_result", text: "rejected: bad node", tool_result: { toolCallId: "fixed_graph_create", ok } }] }) as never;
		expect(await events(adapter, result(true))).toContainEqual({ kind: "text_delta", text: "The Graph is saved." });
		await expect(events(adapter, result(false))).rejects.toThrow("Setup failed: the fixed Graph was rejected: rejected: bad node");
	});
});
