import { describe, expect, it } from "vitest";
import { prepareRefusalDryRuns, prepareRefusalPair } from "../../../../tooling/promptEvaluation/toolRefusalPrepare";

const body = (output: string) => ({ model: "gpt-6.1-sol", stream: true, tools: [], reasoning: { effort: "high" }, instructions: "Actual product prompt",
	input: [{ type: "function_call_output", call_id: "refused", output }, { type: "function_call_output", call_id: "other", output: "Untouched history" }] });

describe("refusal A/B dry-run preparation", () => {
	it("replaces the whole selected output, including its code, and keeps all other bytes", () => {
		const a = JSON.stringify(body('{"code":"agent_tool_filtered","message":"old"}'));
		const b = JSON.stringify(body('{"code":"tool_not_visible","message":"new"}'));
		expect(prepareRefusalPair(a, b)).toMatchObject({ path: "input.0.output", newBodyText: b, oldBytes: Buffer.byteLength(a), newBytes: Buffer.byteLength(b) });
	});
	it("refuses prompt or other-result differences even when the target differs", () => {
		for (const changed of [{ ...body("new"), instructions: "Hand-edited prompt" }, { ...body("new"), input: [...body("new").input, { type: "function_call_output", call_id: "extra", output: "extra" }] }])
			expect(() => prepareRefusalPair(JSON.stringify(body("old")), JSON.stringify(changed))).toThrow();
	});
	it("refuses unchanged errors and ambiguous selected call ids", () => {
		expect(() => prepareRefusalPair(JSON.stringify(body("same")), JSON.stringify(body("same")))).toThrow();
		const duplicate = { ...body("old"), input: [...body("old").input, body("old").input[0]] };
		expect(() => prepareRefusalPair(JSON.stringify(duplicate), JSON.stringify(body("new")))).toThrow();
	});
	it("cannot send live even if called directly with that flag", () => {
		expect(() => prepareRefusalDryRuns(["--live"])).toThrow("offline only");
	});
	it("rejects a fake history call whose internal id was used as the provider name", () => {
		const broken = (output: string) => ({ ...body(output), input: [{ type: "function_call", call_id: "refused", name: "tool:file.update", arguments: "{}" }, ...body(output).input] });
		expect(() => prepareRefusalPair(JSON.stringify(broken("old")), JSON.stringify(broken("new")))).toThrow("Invalid provider history function name");
	});
});
