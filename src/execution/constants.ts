import type { ExecutionLimits, ExecutionServicesDeps } from "./types";

export const DEFAULT_RUNTIME_LIMITS: ExecutionLimits = {
	maxModelCallsPerTurn: null,
	maxToolInvocationsPerTurn: null,
	maxRepairAttemptsPerNode: 2,
	maxNodeRunsPerFlowRun: null,
};

export function nodeRunLimit(deps: ExecutionServicesDeps): number | null {
	const configured = deps.runtimeLimits?.maxNodeRunsPerFlowRun;
	return typeof configured === "number" &&
		Number.isInteger(configured) &&
		configured > 0
		? configured
		: DEFAULT_RUNTIME_LIMITS.maxNodeRunsPerFlowRun;
}
