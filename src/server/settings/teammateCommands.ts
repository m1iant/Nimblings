import type { TeammateMutationContext, TeammateRegistry } from "../../config";
import { type CommandResultDTO } from "../../core";
import {
	teammateModelSelection,
	currentModelSelection,
	validateTeammateModelSelection,
} from "./modelSelection";
import {
	parseTeammateCreateRouteBody,
	parseTeammateDeleteRouteBody,
	parseTeammateRefreshRouteBody,
	parseTeammateUpdateRouteBody,
} from "./teammateRouteBodyParsers";
import { readTeammateSessionSummary } from "./teammateSessionSummary";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	TeammateCreateRouteParams,
	TeammateDeleteRouteParams,
	TeammateDetailRouteParams,
	TeammateDetailRouteResponse,
	TeammateListDTO,
	TeammateListInput,
	TeammateListRouteParams,
	TeammateListRouteResponse,
	TeammateMutationRouteResponse,
	TeammateReadDTO,
	TeammateReadInput,
	TeammateRefreshRouteParams,
	TeammateUpdateRouteParams,
	CreateTeammateCommandInput,
	DeleteTeammateCommandInput,
	RefreshTeammatesCommandInput,
	UpdateTeammateCommandInput,
} from "./teammateRouteContracts";
import {
	teammateDetailToDTO,
	teammateSummaryToDTO,
	completedTeammateCommandDTO,
	failedTeammateCommandDTO,
} from "./teammateCommandResults";
import { teammateMutationRouteNotFound } from "../http/routeInvalidResponses";

export async function listTeammates(
	context: AppServerContext,
	input: TeammateListInput = {},
): Promise<TeammateListDTO> {
	const registry = requireTeammateRegistry(context);
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	const teammates = await registry.list(projectRoot);
	return {
		status: "ok",
		session_id: context.sessionId,
		default_model_selection: currentModelSelection(context, "agent"),
		teammates: teammates.map((teammate) => ({
			...teammateSummaryToDTO(teammate),
			model_selection: teammateModelSelection(context, teammate),
		})),
	};
}

export async function readTeammate(
	context: AppServerContext,
	input: TeammateReadInput,
): Promise<TeammateReadDTO> {
	const registry = requireTeammateRegistry(context);
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	const teammate = await registry.get(projectRoot, input.teammateId);
	if (!teammate) {
		return {
			status: "not_found",
			session_id: context.sessionId,
			teammate_id: input.teammateId,
		};
	}
	const runtimeSummary = await readTeammateSessionSummary(
		context.db,
		input.teammateId,
	);
	return {
		status: "ok",
		session_id: context.sessionId,
		teammate: {
			...teammateDetailToDTO(teammate, runtimeSummary),
			model_selection: teammateModelSelection(context, teammate),
		},
	};
}

export async function getTeammateListRoute(
	context: AppServerContext,
	params: TeammateListRouteParams,
): Promise<TeammateListRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	return {
		http_status: 200,
		body: await listTeammates(context),
	};
}

export async function getTeammateDetailRoute(
	context: AppServerContext,
	params: TeammateDetailRouteParams,
): Promise<TeammateDetailRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				teammate_id: params.teammateId,
			},
		};
	}

	const body = await readTeammate(context, {
		teammateId: params.teammateId,
	});
	return {
		http_status: body.status === "ok" ? 200 : 404,
		body,
	};
}

export async function postTeammateCreateRoute(
	context: AppServerContext,
	params: TeammateCreateRouteParams,
	body: unknown,
): Promise<TeammateMutationRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return teammateMutationRouteNotFound(params);
	}

	const parsed = parseTeammateCreateRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await createTeammateCommand(context, {
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
			id: parsed.payload.id,
			name: parsed.payload.name,
			description: parsed.payload.description,
			prompt: parsed.payload.prompt,
			model: parsed.payload.model,
			reasoningEffort: parsed.payload.reasoningEffort,
			maxTurns: parsed.payload.maxTurns,
			tags: parsed.payload.tags,
			ui: parsed.payload.ui,
			defaultAbilityRequest: parsed.payload.defaultAbilityRequest ?? undefined,
		}),
	};
}

export async function patchTeammateUpdateRoute(
	context: AppServerContext,
	params: TeammateUpdateRouteParams,
	body: unknown,
): Promise<TeammateMutationRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return teammateMutationRouteNotFound(params);
	}

	const parsed = parseTeammateUpdateRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await updateTeammateCommand(context, {
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
			teammateId: params.teammateId,
			patch: parsed.patch,
		}),
	};
}

export async function deleteTeammateRoute(
	context: AppServerContext,
	params: TeammateDeleteRouteParams,
	body: unknown,
): Promise<TeammateMutationRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return teammateMutationRouteNotFound(params);
	}

	const parsed = parseTeammateDeleteRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await deleteTeammateCommand(context, {
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
			teammateId: params.teammateId,
		}),
	};
}

export async function postTeammatesRefreshRoute(
	context: AppServerContext,
	params: TeammateRefreshRouteParams,
	body: unknown,
): Promise<TeammateMutationRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return teammateMutationRouteNotFound(params);
	}

	const parsed = parseTeammateRefreshRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await refreshTeammatesCommand(context, {
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
			mode: parsed.mode,
		}),
	};
}

export async function createTeammateCommand(
	context: AppServerContext,
	input: CreateTeammateCommandInput,
): Promise<CommandResultDTO> {
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	try {
		const registry = requireTeammateRegistry(context);
		const validation = validateTeammateModelSelection(context, {
			model: input.model,
			reasoningEffort: input.reasoningEffort,
			validateExisting: true,
		});
		if (!validation.ok) {
			const error = Object.assign(new Error(validation.message), {
				code: validation.code,
			});
			throw error;
		}
		const teammate = await registry.create(
			{
				projectRoot,
				id: input.id,
				name: input.name,
				description: input.description,
				prompt: input.prompt,
				model: input.model,
				reasoningEffort: input.reasoningEffort,
				maxTurns: input.maxTurns,
				tags: input.tags,
				ui: input.ui,
				defaultAbilityRequest: input.defaultAbilityRequest,
			},
			teammateMutationContext(context, {
				projectRoot,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			}),
		);
		return completedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.create",
			teammateId: teammate.id,
		});
	} catch (error) {
		return failedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.create",
			error,
			operation: "create",
			teammateId: input.id,
			projectRoot,
		});
	}
}

export async function updateTeammateCommand(
	context: AppServerContext,
	input: UpdateTeammateCommandInput,
): Promise<CommandResultDTO> {
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	try {
		const registry = requireTeammateRegistry(context);
		if (
			input.patch.model !== undefined ||
			input.patch.reasoningEffort !== undefined
		) {
			const existing = await registry.get(projectRoot, input.teammateId);
			const validation = validateTeammateModelSelection(context, {
				model: input.patch.model,
				reasoningEffort: input.patch.reasoningEffort,
				existing,
			});
			if (!validation.ok) {
				const error = Object.assign(new Error(validation.message), {
					code: validation.code,
				});
				throw error;
			}
		}
		await registry.update(
			{
				projectRoot,
				id: input.teammateId,
				patch: input.patch,
			},
			teammateMutationContext(context, {
				projectRoot,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			}),
		);
		return completedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.update",
			teammateId: input.teammateId,
		});
	} catch (error) {
		return failedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.update",
			error,
			operation: "update",
			teammateId: input.teammateId,
			projectRoot,
		});
	}
}

export async function deleteTeammateCommand(
	context: AppServerContext,
	input: DeleteTeammateCommandInput,
): Promise<CommandResultDTO> {
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	try {
		const registry = requireTeammateRegistry(context);
		await registry.delete(
			{
				projectRoot,
				id: input.teammateId,
			},
			teammateMutationContext(context, {
				projectRoot,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			}),
		);
		return completedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.delete",
			teammateId: input.teammateId,
		});
	} catch (error) {
		return failedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.delete",
			error,
			operation: "delete",
			teammateId: input.teammateId,
			projectRoot,
		});
	}
}

export async function refreshTeammatesCommand(
	context: AppServerContext,
	input: RefreshTeammatesCommandInput,
): Promise<CommandResultDTO> {
	const projectRoot = resolveTeammateProjectRoot(context, input.projectRoot);
	try {
		const registry = requireTeammateRegistry(context);
		await registry.refresh(
			{
				projectRoot,
				mode: input.mode,
			},
			teammateMutationContext(context, {
				projectRoot,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			}),
		);
		return completedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.refresh",
		});
	} catch (error) {
		return failedTeammateCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "teammate.refresh",
			error,
			operation: "refresh",
			refreshMode: input.mode,
			projectRoot,
		});
	}
}

function requireTeammateRegistry(
	context: AppServerContext,
): TeammateRegistry {
	if (!context.teammateRegistry) {
		throw new Error("Teammate registry is not configured");
	}
	return context.teammateRegistry;
}

function resolveTeammateProjectRoot(
	context: AppServerContext,
	projectRoot?: string,
): string {
	const resolved =
		projectRoot ?? context.projectRoot ?? context.db.session.project_root;
	if (!resolved) throw new Error("Teammate project root is not configured");
	return resolved;
}

function teammateMutationContext(
	context: AppServerContext,
	input: {
		projectRoot: string;
		clientCommandId: string;
		requestedBy?: CreateTeammateCommandInput["requestedBy"];
	},
): TeammateMutationContext {
	return {
		projectRoot: input.projectRoot,
		sessionId: context.sessionId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	};
}
