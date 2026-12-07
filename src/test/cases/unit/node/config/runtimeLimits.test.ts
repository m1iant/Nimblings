import { describe, expect, it } from "vitest";
import { executionLimitsFromConfig, resolveRuntimeLimitsConfig } from "../../../../../config/runtimeLimits";
import { DEFAULT_RUNTIME_LIMITS } from "../../../../../execution/constants";

const unlimited = {
	max_model_calls_per_turn: null,
	max_tool_invocations_per_turn: null,
	max_captain_model_calls_per_turn: null,
	max_captain_tool_invocations_per_turn: null,
	max_node_runs_per_flow_run: null,
};

describe("optional cumulative runtime budgets", () => {
	it("resolves omitted and explicit null totals to serializable unlimited while retaining Guard 2", () => {
		const defaults = resolveRuntimeLimitsConfig(undefined);
		expect(defaults).toEqual({ limits: {
			maxModelCallsPerTurn: null, maxToolInvocationsPerTurn: null,
			maxCaptainModelCallsPerTurn: null, maxCaptainToolInvocationsPerTurn: null,
			maxNodeRunsPerFlowRun: null, maxRepairAttemptsPerNode: 2,
		}, diagnostics: [] });
		expect(resolveRuntimeLimitsConfig(unlimited)).toEqual(defaults);
		expect(JSON.parse(JSON.stringify(defaults.limits))).toEqual(defaults.limits);
		expect(executionLimitsFromConfig(defaults.limits)).toEqual(DEFAULT_RUNTIME_LIMITS);
	});

	it("keeps authored positive totals and rejects null Guard or invalid numeric totals", () => {
		const explicit = Object.fromEntries(Object.keys(unlimited).map(key => [key, 9]));
		expect(resolveRuntimeLimitsConfig({ ...explicit, max_repair_attempts_per_node: 0 })).toEqual({ limits: {
			maxModelCallsPerTurn: 9, maxToolInvocationsPerTurn: 9,
			maxCaptainModelCallsPerTurn: 9, maxCaptainToolInvocationsPerTurn: 9,
			maxNodeRunsPerFlowRun: 9, maxRepairAttemptsPerNode: 0,
		}, diagnostics: [] });
		for (const value of [0, -1, 1.5, Infinity, "Unlimited"]) {
			const result = resolveRuntimeLimitsConfig(Object.fromEntries(Object.keys(unlimited).map(key => [key, value])));
			expect(result.diagnostics).toHaveLength(5);
			expect(result.limits).toEqual(resolveRuntimeLimitsConfig(undefined).limits);
		}
		const invalidGuard = resolveRuntimeLimitsConfig(JSON.parse('{"max_repair_attempts_per_node":null}'));
		expect(invalidGuard.limits.maxRepairAttemptsPerNode).toBe(2);
		expect(invalidGuard.diagnostics).toMatchObject([{ code: "runtime_limits.non_negative_integer_invalid" }]);
	});
});
