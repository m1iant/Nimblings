import type { ConfigDiagnostic } from "./configDiagnostic";
import { isConfigRecord } from "./configFiles";

export type AuthoredRuntimeLimitsConfig = {
	max_model_calls_per_turn?: number | null;
	max_tool_invocations_per_turn?: number | null;
	max_captain_model_calls_per_turn?: number | null;
	max_captain_tool_invocations_per_turn?: number | null;
	max_repair_attempts_per_node?: number;
	max_node_runs_per_flow_run?: number | null;
	[key: string]: unknown;
};

export type ResolvedRuntimeLimitsConfig = {
	maxModelCallsPerTurn: number | null;
	maxToolInvocationsPerTurn: number | null;
	maxCaptainModelCallsPerTurn: number | null;
	maxCaptainToolInvocationsPerTurn: number | null;
	maxRepairAttemptsPerNode: number;
	maxNodeRunsPerFlowRun: number | null;
};

export type ResolveRuntimeLimitsConfigResult = {
	limits: ResolvedRuntimeLimitsConfig;
	diagnostics: ConfigDiagnostic[];
};

export const DEFAULT_PROJECT_RUNTIME_LIMITS: ResolvedRuntimeLimitsConfig = {
	maxModelCallsPerTurn: null,
	maxToolInvocationsPerTurn: null,
	maxCaptainModelCallsPerTurn: null,
	maxCaptainToolInvocationsPerTurn: null,
	maxRepairAttemptsPerNode: 2,
	maxNodeRunsPerFlowRun: null,
};

const RUNTIME_LIMIT_FIELDS = new Set([
	"max_model_calls_per_turn",
	"max_tool_invocations_per_turn",
	"max_captain_model_calls_per_turn",
	"max_captain_tool_invocations_per_turn",
	"max_repair_attempts_per_node",
	"max_node_runs_per_flow_run",
]);

export function resolveRuntimeLimitsConfig(
	input: AuthoredRuntimeLimitsConfig | undefined,
): ResolveRuntimeLimitsConfigResult {
	const diagnostics: ConfigDiagnostic[] = [];
	if (input !== undefined && !isConfigRecord(input)) {
		diagnostics.push({
			code: "runtime_limits.section_invalid",
			message: "Project config runtime_limits section must be an object.",
			path: "runtime_limits",
		});
		return {
			limits: { ...DEFAULT_PROJECT_RUNTIME_LIMITS },
			diagnostics,
		};
	}

	for (const key of Object.keys(input ?? {})) {
		if (!RUNTIME_LIMIT_FIELDS.has(key)) {
			diagnostics.push({
				code: "runtime_limits.unknown_field",
				message: `Unknown runtime_limits config field: ${key}`,
				path: `runtime_limits.${key}`,
			});
		}
	}

	return {
		limits: {
			maxModelCallsPerTurn: positiveIntegerOrDefault(
				input?.max_model_calls_per_turn,
				"runtime_limits.max_model_calls_per_turn",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxModelCallsPerTurn,
				diagnostics,
			),
			maxToolInvocationsPerTurn: positiveIntegerOrDefault(
				input?.max_tool_invocations_per_turn,
				"runtime_limits.max_tool_invocations_per_turn",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxToolInvocationsPerTurn,
				diagnostics,
			),
			maxCaptainModelCallsPerTurn: positiveIntegerOrDefault(
				input?.max_captain_model_calls_per_turn,
				"runtime_limits.max_captain_model_calls_per_turn",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainModelCallsPerTurn,
				diagnostics,
			),
			maxCaptainToolInvocationsPerTurn: positiveIntegerOrDefault(
				input?.max_captain_tool_invocations_per_turn,
				"runtime_limits.max_captain_tool_invocations_per_turn",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainToolInvocationsPerTurn,
				diagnostics,
			),
			maxRepairAttemptsPerNode: nonNegativeIntegerOrDefault(
				input?.max_repair_attempts_per_node,
				"runtime_limits.max_repair_attempts_per_node",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxRepairAttemptsPerNode,
				diagnostics,
			),
			maxNodeRunsPerFlowRun: positiveIntegerOrDefault(
				input?.max_node_runs_per_flow_run,
				"runtime_limits.max_node_runs_per_flow_run",
				DEFAULT_PROJECT_RUNTIME_LIMITS.maxNodeRunsPerFlowRun,
				diagnostics,
			),
		},
		diagnostics,
	};
}

export function executionLimitsFromConfig(
	limits: ResolvedRuntimeLimitsConfig,
): Pick<
	ResolvedRuntimeLimitsConfig,
	| "maxModelCallsPerTurn"
	| "maxToolInvocationsPerTurn"
	| "maxRepairAttemptsPerNode"
	| "maxNodeRunsPerFlowRun"
> {
	return {
		maxModelCallsPerTurn: limits.maxModelCallsPerTurn,
		maxToolInvocationsPerTurn: limits.maxToolInvocationsPerTurn,
		maxRepairAttemptsPerNode: limits.maxRepairAttemptsPerNode,
		maxNodeRunsPerFlowRun: limits.maxNodeRunsPerFlowRun,
	};
}

function positiveIntegerOrDefault(
	value: unknown,
	path: string,
	fallback: number | null,
	diagnostics: ConfigDiagnostic[],
): number | null {
	if (value === undefined) return fallback;
	if (value === null) return null;
	if (typeof value === "number" && Number.isInteger(value) && value > 0) {
		return value;
	}
	diagnostics.push({
		code: "runtime_limits.positive_integer_invalid",
		message: `${path} must be a positive integer or null for unlimited.`,
		path,
	});
	return fallback;
}

function nonNegativeIntegerOrDefault(
	value: unknown,
	path: string,
	fallback: number,
	diagnostics: ConfigDiagnostic[],
): number {
	if (value === undefined) return fallback;
	if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
		return value;
	}
	diagnostics.push({
		code: "runtime_limits.non_negative_integer_invalid",
		message: `${path} must be a non-negative integer.`,
		path,
	});
	return fallback;
}
