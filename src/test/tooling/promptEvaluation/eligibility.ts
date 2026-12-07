import { matchesExperimentWireSettings } from "./observation";
import type { Check } from "./scoring";

export type EvaluationConditions = {
	requested_model: string;
	requested_effort: "high" | "xhigh";
	wire_requests?: { model?: unknown; reasoning?: unknown }[];
	source_sha256?: string;
	source_sha256_end?: string;
	runtime_error?: string;
	budget_rejections?: unknown[];
	cleanup?: {
		database_closed?: boolean;
		agent_stop?: { status?: string; remainingTurnIds?: string[] };
		cleanup_errors?: string[];
		processes?: { alive?: boolean }[];
		typescript_processes?: { alive?: boolean }[];
		capabilities?: { alive?: boolean };
	};
};

/** One admission contract for fresh runs and immutable historical rescoring. */
export function assessEvaluationEligibility(
	input: EvaluationConditions,
): Check[] {
	const cleanup = input.cleanup;
	return [
		{
			id: "actual_model_and_effort",
			passed: Boolean(
				input.wire_requests?.length &&
					input.wire_requests.every((wire) =>
						matchesExperimentWireSettings(
							wire,
							input.requested_model,
							input.requested_effort,
						),
					),
			),
		},
		{
			id: "source_unchanged_during_run",
			passed: Boolean(
				input.source_sha256 &&
					input.source_sha256_end &&
					input.source_sha256 === input.source_sha256_end,
			),
			...(input.source_sha256_end
				? {}
				: {
						detail:
							"Unknown: historical run did not retain an end-of-run source hash.",
					}),
		},
		{
			id: "runtime_completed_without_error",
			passed: !input.runtime_error && input.budget_rejections?.length === 0,
		},
		{
			id: "owned_resources_stopped",
			passed: Boolean(
				cleanup?.database_closed === true &&
					cleanup.agent_stop?.status === "stopped" &&
					cleanup.agent_stop.remainingTurnIds?.length === 0 &&
					(cleanup.cleanup_errors?.length ?? 0) === 0 &&
					cleanup.processes?.every((process) => process.alive === false) &&
					cleanup.typescript_processes?.every(
						(process) => process.alive === false,
					) &&
					cleanup.capabilities?.alive !== true,
			),
		},
	];
}
