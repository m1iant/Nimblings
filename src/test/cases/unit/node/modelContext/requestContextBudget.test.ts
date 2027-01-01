import { describe, expect, it } from "vitest";
import { resolveModelLimits, toolOutputByteLimit } from "../../../../../core";
import { getTurnSteerSelection, setTurnSteerSelection, type ModelInputImagePart } from "../../../../../core";
import {
	fitModelRequestToBudget, estimateModelRequestInputTokens,
	markRequiredContextItem, ModelContextBudgetError, markModelRequestForRecordingNormalization, modelRequestInputBudget,
	getModelRequestRecordingNormalizationAuthority, renderToolResultFollowups,
	markToolResultBatch, contextToolResultBatch,
	type ModelInputItem, type ModelRequest,
} from "../../../../../modelContext";
import { openAiInputPayloads, anthropicInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";

const image: ModelInputImagePart = { type: "image", artifact_id: "image_actual", sha256: "a".repeat(64),
	mime: "image/png", size_bytes: 100, width: 1000, height: 1000, detail: "high", source_item_id: "source_actual", part_ordinal: 0 };
const history = (text: string, role: ModelInputItem["role_hint"] = "assistant", ref = "history"): ModelInputItem => ({
	kind: "history", role_hint: role, layer: "owning_actor_history", text, priority: 7, provenance: { component: "messages", ref },
});
const task = () => markRequiredContextItem(history("Keep exact current task.", "user", "current"));
function request(input: ModelInputItem[]): ModelRequest {
	return markModelRequestForRecordingNormalization({ model: { provider_id: "fake", model_id: "context" }, input,
		provenance: { turn_id: "actual_turn" } }, { source: "llm_context_builder" });
}
const size = estimateModelRequestInputTokens;
const budget = modelRequestInputBudget;
const text = (value: ModelRequest) => value.input.map((item) => item.text).join("\n");

const fit = fitModelRequestToBudget;
/** The reason a request does not fit, or "fits". */
const verdict = (value: ModelRequest, options?: Parameters<typeof fitModelRequestToBudget>[1]) => {
	try { fit(value, options); return "fits"; }
	catch (error) { if (error instanceof ModelContextBudgetError) return error.detail.reason; throw error; }
};

describe("Final model request context budget", () => {
	it("holds protected input to the usable share of the window, not the whole window", () => {
		const limits = resolveModelLimits({ model_id: "house" }, { house: { context_window: 100_000, max_output_tokens: 8_000, usable_percent: 50 } });
		// About 60k tokens of required input: inside the window, outside the 50 % usable budget.
		const big = markRequiredContextItem(history("x".repeat(240_000), "user", "current"));
		expect(() => fit({ ...request([big]), limits })).toThrow(ModelContextBudgetError);
		expect(() => fit({ ...request([big]), limits })).toThrow(/input budget/);
	});
	it("keeps an ordinary request and all its prompt bytes unchanged", () => {
		const original = request([history("earlier"), task()]);
		expect(fit(original)).toBe(original);
	});
	it("never drops history: an over-budget history asks for compaction and keeps task, Guides and authority intact", () => {
		const units = Array.from({ length: 30 }, (_, i) => history(`fact ${i}: ${"x".repeat(20_000)}`, "assistant", `item_${i}`));
		const guideA = markRequiredContextItem(history("Correction A stays exact.", "user", "guide_a"));
		const guideB = markRequiredContextItem(history("Correction B stays exact.", "user", "guide_b"));
		const original = request([...units, task(), guideA, guideB]);
		setTurnSteerSelection(original, { turn_id: "actual_turn", command_ids: ["command_a", "command_b"] });
		const before = JSON.stringify(original.input);
		let thrown: unknown;
		try { fit(original); } catch (error) { thrown = error; }
		expect(thrown).toBeInstanceOf(ModelContextBudgetError);
		const detail = (thrown as ModelContextBudgetError).detail;
		expect(detail.reason).toBe("history_exceeds_budget");
		expect(detail.history_tokens).toBeGreaterThan(0);
		expect((thrown as Error).message).toMatch(/history must be compacted/);
		expect(JSON.stringify(original.input)).toBe(before);
		expect(getTurnSteerSelection(original)).toEqual({ turn_id: "actual_turn", command_ids: ["command_a", "command_b"] });
		expect(getModelRequestRecordingNormalizationAuthority(original)).toEqual({ source: "llm_context_builder" });
		// The same history after a checkpoint replaced most of it fits again.
		expect(verdict(request([...units.slice(-3), task(), guideA, guideB]))).toBe("fits");
	});
	it("keeps the latest bounded file page and native pair atomic without advancing its cursor", () => {
		const source = { toolId: "tool:file.read", toolCallId: "real_call", toolInvocationId: "real_invocation", ok: true,
			modelText: "x".repeat(5_960_000), structured: { path: "/fixture/large.txt", sha256: "a".repeat(64), size_bytes: 5_960_000,
				range: { start_byte: 0, end_byte: 5_960_000 } }, toolArguments: { path: "/fixture/large.txt" },
			providerMetadata: { provider_call_id: "real_call", provider_tool_name: "file_read" } };
		// Rendered within this model's per-result cap, so the budget pass keeps the very same item.
		const projected = renderToolResultFollowups([source], toolOutputByteLimit(resolveModelLimits({ provider_id: "fake", model_id: "context" })))[0];
		if (!projected) throw new Error("Missing file result projection.");
		const result = fit(request([history("old ".repeat(1_000)), task(), projected]));
		expect(result.input).toContain(projected);
		expect(result.input.at(-1)?.tool_result).toBe(projected.tool_result);
		expect(size(result)).toBeLessThanOrEqual(budget(result));
		expect(source.modelText).toHaveLength(5_960_000);
		// Older history next to it is compacted, never trimmed away here.
		expect(verdict(request([history("old ".repeat(180_000)), task(), projected]))).toBe("history_exceeds_budget");
	});
	it("charges only the escaped label for file attachments regardless of payload size", () => {
		const cost = (filename: string, size_bytes: number) => size(request([{ ...task(), content: [{
			type: "file", artifact_id: "artifact_file", source_item_id: "item_file", part_ordinal: 0,
			filename, size_bytes, sha256: "a".repeat(64), mime: "application/octet-stream",
		}] }]));
		expect(cost("doc.pdf", 0)).toBe(cost("doc.pdf", 2 ** 32));
		expect(cost("]".repeat(100), 0)).toBeGreaterThan(cost("a".repeat(100), 0));
	});

	it("counts authoritative images and text rather than duplicated readable fallback", () => {
		const one = request([{ ...task(), text: "not sent".repeat(100_000), content: [{ type: "text", text: "sent" }, image] }]);
		const two = request([{ ...task(), text: "tiny", content: [{ type: "text", text: "sent" }, image, image] }]);
		expect(size(one)).toBeLessThan(3_000);
		expect(size(two) - size(one)).toBe(24 + Math.ceil(image.width * image.height / 512));
		expect(fit(one)).toBe(one);
	});
	it("delivers every fresh sibling as a truthful native pair when seven large pages exceed the budget", () => {
		const sources = Array.from({ length: 7 }, (_, index) => markToolResultBatch({
			toolId: "tool:file.read", toolCallId: `call_${index}`, toolInvocationId: `invocation_${index}`, ok: true,
			modelText: `PAGE_${index}\n${"あ😀\n".repeat(9000)}`,
			structured: { path: `/fixture/book_${index}.txt`, sha256: "a".repeat(64), size_bytes: 72_007,
				range: { start_byte: 0, end_byte: 72_007, start_line: 1 } },
			toolArguments: { path: `/fixture/book_${index}.txt`, max_bytes: 72_007 },
			providerMetadata: { provider_call_id: `call_${index}`, provider_item_id: `fc_${index}`, provider_tool_name: "file_read" },
		}, "actual_latest_model_call"));
		const fixed: ModelInputItem = { kind: "instruction", role_hint: "developer", layer: "actor_definition", priority: 2, text: "Required configuration. ".repeat(1500) };
		const guide = markRequiredContextItem(history("Exact Guide survives.", "user", "guide"));
		const before = JSON.stringify(sources);
		const result = fit(request([fixed, task(), guide, ...renderToolResultFollowups(sources)]));
		const delivered = result.input.filter((item) => item.kind === "tool_result");
		expect(delivered.map((item) => item.tool_result?.toolCallId)).toEqual(sources.map((source) => source.toolCallId));
		expect(result.input).toContain(guide);
		expect(size(result)).toBeLessThanOrEqual(budget(result));
		for (const [index, item] of delivered.entries()) {
			const source = sources[index];
			if (!source || !item.tool_result) throw new Error("Missing result");
			const data = item.tool_result.structured as { range: { start_byte: number; end_byte: number }; continuation: { start_byte: number; expected_sha256: string } };
			expect(contextToolResultBatch(item)).toBe("actual_latest_model_call");
			expect(item.tool_result.toolArguments).toEqual(source.toolArguments);
			expect(item.tool_result.toolInvocationId).toBe(source.toolInvocationId);
			expect(item.tool_result.ok).toBe(true);
			expect(data.range.start_byte).toBe(0);
			expect(data.range.end_byte).toBeGreaterThan(0);
			expect(data.range.end_byte).toBeLessThan(source.structured.size_bytes);
			expect(data.continuation).toEqual({ start_byte: data.range.end_byte, expected_sha256: "a".repeat(64) });
			const visible = Buffer.from(source.modelText).subarray(0, data.range.end_byte).toString("utf8");
			expect(visible).not.toContain("�");
			expect(item.tool_result.modelText?.endsWith(visible)).toBe(true);
		}
		const native = openAiInputPayloads(delivered) as Array<{ type: string; call_id: string; arguments?: string }>;
		expect(native.map((part) => [part.type, part.call_id])).toEqual(sources.flatMap((source) => [["function_call", source.toolCallId], ["function_call_output", source.toolCallId]]));
		expect(native.filter((part) => part.type === "function_call").map((part) => JSON.parse(part.arguments ?? "null"))).toEqual(sources.map((source) => source.toolArguments));
		expect(anthropicInputPayloads(delivered).messages).toHaveLength(14);
		expect(JSON.stringify(sources)).toBe(before);
		expect(JSON.stringify(result)).not.toContain("actual_latest_model_call");
		// With old history beside the pages, the history is compacted first; the pages are not narrowed instead.
		expect(verdict(request([fixed, history("old ".repeat(100_000)), task(), guide, ...renderToolResultFollowups(sources)]))).toBe("history_exceeds_budget");
	});
	it("keeps older tool batches as history and refuses a latest batch larger than the window", () => {
		const source = (call: string, batch: string, ok: boolean) => markToolResultBatch({ toolId: "tool:shell.exec", toolCallId: call, ok,
			modelText: "output ".repeat(20_000), structured: { exit_code: ok ? 0 : 2 },
			toolArguments: { command: "read-only-fixture" }, providerMetadata: { provider_call_id: call, provider_tool_name: "shell_exec" } }, batch);
		const old = renderToolResultFollowups([source("old", "prior", true)]);
		const latest = renderToolResultFollowups([source("new_a", "latest", false), source("new_b", "latest", true)]);
		const result = fit(request([task(), ...old, ...latest]));
		expect(result.input.filter((item) => item.tool_result).map((item) => [item.tool_result?.toolCallId, item.tool_result?.ok])).toEqual([["old", true], ["new_a", false], ["new_b", true]]);
		expect(text(result)).toContain('"ok":false');
		const imageResult = markToolResultBatch({ ...source("image_call", "latest", true), images: Array.from({ length: 130 }, (_, index) => ({
			type: "image" as const, artifact_id: `actual_image_${index}`, sha256: "a".repeat(64), mime: "image/png" as const,
			size_bytes: 100, width: 1, height: 1, detail: "low" as const, source_tool_invocation_id: "image_invocation", part_ordinal: index,
		})) }, "latest");
		expect(() => fit(request([task(), ...renderToolResultFollowups([imageResult])]))).toThrow(ModelContextBudgetError);
	});
	it("counts schemas and requested output reserve against the model window", () => {
		const fits: ModelRequest = { ...request([task()]), inference: { max_tokens: 60_000 },
			tools: [{ id: "tool:large", display_name: "large", description: "d".repeat(30_000), input_schema: { type: "object" }, kind: "builtin", mutating: false, source: { component: "tools", ref: "large" } }] };
		expect(fit(fits)).toBe(fits);
		// An explicit output cap counts only up to the model's own output cap, so give the model one that large.
		const original: ModelRequest = { ...request([task()]), inference: { max_tokens: 125_000 },
			limits: resolveModelLimits({ model_id: "reserve-test" }, { "reserve-test": { context_window: 128_000, max_output_tokens: 125_000 } }),
			tools: [{ id: "tool:large", display_name: "large", description: "d".repeat(30_000), input_schema: { type: "object" }, kind: "builtin", mutating: false, source: { component: "tools", ref: "large" } }] };
		expect(() => fit(original)).toThrow(/fixed request parts alone/);
	});
	it("re-projects tool results to the final model's per-result byte cap before budgeting", () => {
		const [wide] = renderToolResultFollowups([{ toolId: "tool:shell.exec", toolCallId: "call_wide", ok: true, summary: "ok", modelText: "x".repeat(20_000), toolArguments: { command: "ls" } }]);
		if (!wide) throw new Error("tool result did not render");
		expect(Buffer.byteLength(JSON.stringify(wide.tool_result), "utf8")).toBeGreaterThan(20_000);
		const small = resolveModelLimits({ model_id: "small-tools" }, { "small-tools": { context_window: 128_000, max_output_tokens: 8_000, tool_output_token_limit: 1_024 } });
		const base = request([task()]);
		const prepared = fit({ ...base, input: [...base.input, wide], limits: small });
		const projected = prepared.input.find((item) => item.kind === "tool_result");
		expect(projected).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(projected?.tool_result), "utf8")).toBeLessThanOrEqual(4_096);
		// The repeated call's arguments are the model's own input, not tool output: they stay whole and
		// outside the per-result cap, exactly as at history read time.
		const [heavyArgs] = renderToolResultFollowups([{ toolId: "tool:shell.exec", toolCallId: "call_args", ok: true, summary: "ok", modelText: "y".repeat(20_000),
			toolArguments: { command: "z".repeat(6_000) } }]);
		if (!heavyArgs) throw new Error("tool result did not render");
		const reprojected = fit({ ...base, input: [...base.input, heavyArgs], limits: small }).input.find((item) => item.kind === "tool_result");
		expect(reprojected?.tool_result?.toolArguments).toEqual({ command: "z".repeat(6_000) });
		const { toolArguments: ignoredArguments, ...output } = reprojected?.tool_result ?? {};
		expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(4_096);
		// A projection already within the cap keeps its identity.
		const roomy = resolveModelLimits({ model_id: "roomy-tools" }, { "roomy-tools": { context_window: 128_000, max_output_tokens: 8_000, tool_output_token_limit: 32_000 } });
		const untouched = fit({ ...base, input: [...base.input, wide], limits: roomy });
		expect(untouched.input.find((item) => item.kind === "tool_result")).toBe(wide);
	});

	it("applies the measured calibration factor to the estimate", () => {
		const units = Array.from({ length: 12 }, (_, i) => history(`${i}: ${"b".repeat(30_000)}`, "assistant", `item_${i}`));
		const original = request([task(), ...units]);
		expect(fit(original)).toBe(original);
		expect(verdict(original, { calibration: 1.6 })).toBe("history_exceeds_budget");
	});
});

it("charges only the label for a missing 32 megapixel attachment", () => {
	const req = request([{ ...history("", "user"), content: [{ ...image, width: 8000, height: 4000 }] }]);
	const missing = () => true;
	expect(size(req) - size(req, missing)).toBe(62500);
	expect(size(req, missing) - size(request([{ ...history("", "user"), content: [] }]))).toBe(24);
	expect(() => fit(req, { imageMissing: missing, limits: resolveModelLimits({ model_id: "context" }, { context: { context_window: 16000 } }) })).not.toThrow();
});
