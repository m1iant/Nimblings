import { TEAMMATE_CAPTAIN_DENIAL } from "../../tools";
import { type CreateAppServerContextWithoutCaptainInput } from "../bootstrap/createAppServerContext";
import {
	type TeammateDefaultAbilityRequest,
	type TeammateMutationContext,
	type TeammateMutationOperation,
	type TeammateRegistry,
	type TeammateUpdateInput,
} from "../../config";
import { type JsonValue } from "../../core";
import {
	type TeammateToolCapabilities,
	createTeammateToolHandlers,
	type ToolExecutionContext,
	type ToolRuntimeCapabilityInput,
} from "../../tools";
import { teammateSummaryToDTO, errorCode, errorMessage } from "../settings/teammateCommandResults";
import { validateTeammateModelSelection } from "../settings/modelSelection";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readActor, type SessionDbHandle } from "../../storage";


type Authority = { allowed: true } | { allowed: false; code: string; message: string; structured?: JsonValue };

/** Who may call teammate.list / create / update / delete / refresh: the Captain actor of the Session. */
export async function assertCaptainToolActor(db: SessionDbHandle, context: ToolExecutionContext): Promise<Authority> {
	const actorId = context.provenance.actor_id;
	if (!actorId) {
		return {
			allowed: false as const,
			code: "teammate_tool_forbidden",
			message: TEAMMATE_CAPTAIN_DENIAL.message,
		};
	}
	const actor = await readActor(db, actorId);
	if (actor?.actor_kind === "captain") {
		return { allowed: true as const };
	}
	const structured: Record<string, JsonValue> = { actor_id: actorId };
	if (actor?.actor_kind) structured.actor_kind = actor.actor_kind;
	return {
		allowed: false as const,
		code: "teammate_tool_forbidden",
		message: TEAMMATE_CAPTAIN_DENIAL.message,
		structured,
	};
}



export function configuredTeammateCapability(
	input: CreateAppServerContextWithoutCaptainInput & {
		teammateRegistry: TeammateRegistry;
		modelSelections?: () => Pick<AppServerContext, "runtimeModelSelections">;
	},
): ToolRuntimeCapabilityInput {
	const notifyChanged = () => {
		// A saved definition stays successful even if a page notification fails,
		// just as at the workspace management entry point.
		try { input.onTeammatesChanged?.(); } catch { /* Reads still observe the registry. */ }
	};
	const capabilities: TeammateToolCapabilities = {
		assertCaptainActor: (context) => assertCaptainToolActor(input.db, context),
		async list(request) {
			const projectRoot = teammateToolProjectRoot(input, request.project_root);
			const teammates = await input.teammateRegistry.list(projectRoot);
			return {
				ok: true,
				summary: `Loaded ${teammates.length} Teammate definition${
					teammates.length === 1 ? "" : "s"
				}.`,
				structured: {
					kind: "teammate.list",
					project_root: projectRoot,
					teammates: teammates.map(teammateSummaryToDTO),
				},
			};
		},
		async create(request, context) {
			const projectRoot = teammateToolProjectRoot(input, request.project_root);
			const validation = validateTeammateModelSelection(
				input.modelSelections?.(),
				{
					model: request.model,
					reasoningEffort: request.reasoning_effort,
					validateExisting: true,
				},
			);
			if (!validation.ok) {
				return {
					ok: false,
					code: validation.code,
					message: validation.message,
					structured: {
						kind: "teammate.error",
						operation: "create",
						project_root: projectRoot,
						teammate_id: request.id,
						code: validation.code,
					},
				};
			}
			try {
				const teammate = await input.teammateRegistry.create(
					{
						projectRoot,
						id: request.id,
						name: request.name,
						description: request.description,
						prompt: request.prompt,
						model: request.model,
						reasoningEffort: request.reasoning_effort,
						maxTurns: request.max_turns,
						tags: request.tags,
						ui: request.ui?.color ? { color: request.ui.color } : undefined,
						iconMeaning: request.ui?.icon_meaning,
						defaultAbilityRequest:
							request.default_ability_request as TeammateDefaultAbilityRequest,
					},
					teammateToolMutationContext(input, {
						context,
						projectRoot,
					}),
				);
				notifyChanged();
				return {
					ok: true,
					summary: `Created Teammate ${teammate.id}.`,
					structured: {
						kind: "teammate.created",
						project_root: projectRoot,
						teammate: teammateSummaryToDTO(teammate),
					},
				};
			} catch (error) {
				return teammateToolError(error, {
					operation: "create",
					projectRoot,
					teammateId: request.id,
				});
			}
		},
		async update(request, context) {
			const projectRoot = teammateToolProjectRoot(input, request.project_root);
			const patch = teammatePatchFromToolRequest(request.patch);
			if (patch.model !== undefined || patch.reasoningEffort !== undefined) {
				const existing = await input.teammateRegistry.get(
					projectRoot,
					request.id,
				);
				const validation = validateTeammateModelSelection(
					input.modelSelections?.(),
					{
						model: patch.model,
						reasoningEffort: patch.reasoningEffort,
						existing,
					},
				);
				if (!validation.ok) {
					return {
						ok: false,
						code: validation.code,
						message: validation.message,
						structured: {
							kind: "teammate.error",
							operation: "update",
							project_root: projectRoot,
							teammate_id: request.id,
							code: validation.code,
						},
					};
				}
			}
			try {
				const teammate = await input.teammateRegistry.update(
					{
						projectRoot,
						id: request.id,
						patch,
					},
					teammateToolMutationContext(input, {
						context,
						projectRoot,
					}),
				);
				notifyChanged();
				return {
					ok: true,
					summary: `Updated Teammate ${teammate.id}.`,
					structured: {
						kind: "teammate.updated",
						project_root: projectRoot,
						teammate: teammateSummaryToDTO(teammate),
					},
				};
			} catch (error) {
				return teammateToolError(error, {
					operation: "update",
					projectRoot,
					teammateId: request.id,
				});
			}
		},
		async delete(request, context) {
			const projectRoot = teammateToolProjectRoot(input, request.project_root);
			try {
				await input.teammateRegistry.delete(
					{ projectRoot, id: request.id },
					teammateToolMutationContext(input, {
						context,
						projectRoot,
					}),
				);
				return {
					ok: true,
					summary: `Deleted Teammate ${request.id}.`,
					structured: {
						kind: "teammate.deleted",
						project_root: projectRoot,
						teammate_id: request.id,
					},
				};
			} catch (error) {
				return teammateToolError(error, {
					operation: "delete",
					projectRoot,
					teammateId: request.id,
				});
			}
		},
		async refresh(request, context) {
			const projectRoot = teammateToolProjectRoot(input, request.project_root);
			try {
				const snapshot = await input.teammateRegistry.refresh(
					{ projectRoot, mode: request.mode },
					teammateToolMutationContext(input, {
						context,
						projectRoot,
					}),
				);
				return {
					ok: true,
					summary: `Refreshed ${snapshot.teammates.length} Teammate definition${
						snapshot.teammates.length === 1 ? "" : "s"
					}.`,
					structured: {
						kind: "teammate.refreshed",
						project_root: projectRoot,
						mode: request.mode,
						teammate_root: snapshot.teammateRoot,
						snapshot_hash: snapshot.snapshotHash,
						loaded_at: snapshot.loadedAt,
						diagnostics: snapshot.diagnostics,
						teammates: snapshot.teammates.map(teammateSummaryToDTO),
					},
				};
			} catch (error) {
				return teammateToolError(error, {
					operation: "refresh",
					projectRoot,
					refreshMode: request.mode,
				});
			}
		},
	};
	return {
		capability_id: "runtime.teammate.configured",
		display_name: "Configured Teammate tools",
		phase: "phase2",
		handlers: createTeammateToolHandlers(capabilities),
	};
}

function teammateToolProjectRoot(
	input: CreateAppServerContextWithoutCaptainInput,
	projectRoot?: string,
): string {
	return projectRoot ?? input.projectRoot ?? input.db.session.project_root;
}

function teammateToolMutationContext(
	input: CreateAppServerContextWithoutCaptainInput,
	options: {
		context: ToolExecutionContext;
		projectRoot: string;
	},
): TeammateMutationContext {
	return {
		projectRoot: options.projectRoot,
		sessionId: input.sessionId,
		clientCommandId: options.context.tool_invocation_id,
		requestedBy: teammateToolRequestedBy(options.context),
	};
}

function teammateToolRequestedBy(context: ToolExecutionContext):
	| {
			actorId: string;
			conversationId?: string;
			turnId?: string;
	  }
	| undefined {
	const actorId = context.provenance.actor_id;
	if (!actorId) return undefined;
	return {
		actorId,
		conversationId: context.provenance.conversation_id,
		turnId: context.provenance.turn_id,
	};
}

function teammatePatchFromToolRequest(
	patch: Parameters<TeammateToolCapabilities["update"]>[0]["patch"],
): TeammateUpdateInput["patch"] {
	const next: TeammateUpdateInput["patch"] = {};
	if (patch.name !== undefined) next.name = patch.name;
	if (patch.description !== undefined) next.description = patch.description;
	if (patch.prompt !== undefined) next.prompt = patch.prompt;
	if (patch.model !== undefined) next.model = patch.model;
	if (patch.reasoning_effort !== undefined) {
		next.reasoningEffort = patch.reasoning_effort;
	}
	if (patch.max_turns !== undefined) next.maxTurns = patch.max_turns;
	if (patch.tags !== undefined) next.tags = patch.tags;
	// The tool never names an avatar: color changes alone, and a meaning lets the registry pick.
	if (patch.ui?.color !== undefined) next.uiColor = patch.ui.color;
	if (patch.ui?.icon_meaning !== undefined) next.iconMeaning = patch.ui.icon_meaning;
	if (patch.default_ability_request !== undefined) {
		next.defaultAbilityRequest =
			patch.default_ability_request as TeammateDefaultAbilityRequest | null;
	}
	return next;
}

function teammateToolError(
	error: unknown,
	input: {
		operation: TeammateMutationOperation;
		projectRoot: string;
		teammateId?: string;
		refreshMode?: "read_only_diagnostics" | "mutating";
	},
) {
	const structured: Record<string, JsonValue> = {
		kind: "teammate.tool_error",
		operation: input.operation,
		project_root: input.projectRoot,
	};
	if (input.teammateId) structured.teammate_id = input.teammateId;
	if (input.refreshMode) structured.refresh_mode = input.refreshMode;
	return {
		ok: false as const,
		code: errorCode(error),
		message: errorMessage(error),
		structured,
	};
}
