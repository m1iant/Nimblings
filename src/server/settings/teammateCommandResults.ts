import type { TeammateDefinition, TeammateMutationOperation } from "../../config";
import { type CommandResultDTO, type ReadModelHint, commandResultDTOSchema } from "../../core";
import { teammateRuntimeRef } from "../runtime/actorRuntimeRefs";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { TeammateDetailDTO, TeammateSummaryDTO } from "./teammateRouteContracts";

export function teammateSummaryToDTO(
	teammate: TeammateDefinition,
): TeammateSummaryDTO {
	return {
		schema_version: teammate.schemaVersion,
		teammate_id: teammate.id,
		name: teammate.name,
		description: teammate.description,
		definition_hash: teammate.definitionHash,
		project_relative_path: teammate.projectRelativePath,
		model: teammate.model,
		reasoning_effort: teammate.reasoningEffort,
		max_turns: teammate.maxTurns,
		tags: teammate.tags,
		ui: teammate.ui,
		default_ability_request: teammate.defaultAbilityRequest,
	};
}

export function teammateDetailToDTO(
	teammate: TeammateDefinition,
	runtimeSummary?: Pick<TeammateDetailDTO, "runtime_actor" | "participation">,
): TeammateDetailDTO {
	return {
		...teammateSummaryToDTO(teammate),
		prompt: teammate.prompt,
		participation: runtimeSummary?.participation ?? {
			actor_count: 0,
			conversation_count: 0,
			open_conversation_count: 0,
			turn_count: 0,
			active_turn_count: 0,
		},
		runtime_actor: runtimeSummary?.runtime_actor,
	};
}

export function completedTeammateCommandDTO(
	context: AppServerContext,
	input: { clientCommandId: string; commandType: string; teammateId?: string },
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: input.commandType,
		...(input.teammateId
			? { result_ref: teammateRuntimeRef(context, input.teammateId) }
			: {}),
		read_model_hint: teammateReadModelHint(context, {
			teammateId: input.teammateId,
			operation: input.commandType,
		}),
	});
}

export function failedTeammateCommandDTO(
	context: AppServerContext,
	input: {
		clientCommandId: string;
		commandType: string;
		error: unknown;
		operation: TeammateMutationOperation;
		projectRoot: string;
		teammateId?: string;
		refreshMode?: "read_only_diagnostics" | "mutating";
	},
): CommandResultDTO {
	const details: Record<string, unknown> = {
		operation: input.operation,
	};
	if (input.teammateId) details.teammate_id = input.teammateId;
	if (input.refreshMode) details.refresh_mode = input.refreshMode;

	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.clientCommandId,
		command_type: input.commandType,
		error: {
			code: errorCode(input.error),
			message: errorMessage(input.error),
			details,
		},
		read_model_hint: teammateReadModelHint(context, {
			teammateId: input.teammateId,
			operation: input.operation,
		}),
	});
}

function teammateReadModelHint(
	context: AppServerContext,
	input: { teammateId?: string; operation?: string } = {},
): ReadModelHint {
	if (
		input.teammateId &&
		input.operation !== "teammate.create" &&
		input.operation !== "teammate.delete" &&
		input.operation !== "create" &&
		input.operation !== "delete" &&
		input.operation !== "refresh"
	) {
		return {
			kind: "teammate_detail",
			session_id: context.sessionId,
			teammate_id: input.teammateId,
		};
	}
	return {
		kind: "teammate_list",
		session_id: context.sessionId,
	};
}

export function errorCode(error: unknown): string {
	if (error && typeof error === "object") {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) return code;
		const name = (error as { name?: unknown }).name;
		if (typeof name === "string" && name.length > 0 && name !== "Error") {
			return name;
		}
	}
	return "teammate_registry_failed";
}

export function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message.length > 0) return error.message;
	if (typeof error === "string" && error.length > 0) return error;
	return "Teammate registry command failed";
}
