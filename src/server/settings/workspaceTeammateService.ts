import { resolve } from "node:path";
import { z } from "zod";
import {
	parseTeammateDefaultAbilityRequest,
	validateTeammateDefaultAbilityRequestForWrite,
} from "../../config";
import { parseTeammateUi } from "../../teammateIcons";
import type {
	TeammateDefaultAbilityRequest,
	TeammateMutationContext,
	TeammateRegistry,
} from "../../config";
import { MODEL_REASONING_EFFORTS, sortedJson } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	teammateModelSelection,
	currentModelSelection,
	validateTeammateModelSelection,
} from "./modelSelection";
import { teammateSummaryToDTO } from "./teammateCommandResults";
import type {
	WorkspaceTeammateListDTO,
	WorkspaceTeammateMutationDTO,
	WorkspaceTeammateReadDTO,
} from "../bootstrap/workspaceContracts";

export class WorkspaceTeammateServiceError extends Error {
	constructor(
		readonly statusCode: 400 | 404 | 409 | 500,
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "WorkspaceTeammateServiceError";
	}
}

export type WorkspaceTeammateMutationInput = {
	operation: "create" | "update" | "delete" | "refresh";
	teammateId?: string;
	body: unknown;
};

export type WorkspaceTeammateService = {
	list(): Promise<WorkspaceTeammateListDTO>;
	read(teammateId: string): Promise<WorkspaceTeammateReadDTO>;
	mutate(
		input: WorkspaceTeammateMutationInput,
	): Promise<WorkspaceTeammateMutationDTO>;
};

const nonEmptyText = z.string().refine((value) => value.trim().length > 0);
const teammate = z
	.object({
		name: nonEmptyText,
		description: nonEmptyText,
		prompt: nonEmptyText,
		model: z.string().optional(),
		reasoningEffort: z.enum(["inherit", ...MODEL_REASONING_EFFORTS]).optional(),
		maxTurns: z.number().int().positive().optional(),
		tags: z.array(nonEmptyText).optional(),
		ui: z
			.object({ color: z.string().optional(), icon: z.string().optional() })
			.strict()
			.optional(),
		// Shape-checked by the shared parser (parseTeammateDefaultAbilityRequest) so every
		// entry point reports the same path and example; zod only carries the value.
		defaultAbilityRequest: z.unknown().optional(),
	})
	.strict();
const envelope = z
	.object({
		client_command_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/),
	})
	.strict();
const createBody = envelope.extend({ teammate });
const teammatePatch = teammate.partial().extend({
	maxTurns: z.number().int().positive().nullable().optional(),
	defaultAbilityRequest: z.unknown().nullable().optional(),
});
const updateBody = envelope.extend({ teammate: teammatePatch });
const teammateIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);

type ParsedCreateTeammate = Omit<z.infer<typeof teammate>, "defaultAbilityRequest"> & { defaultAbilityRequest?: TeammateDefaultAbilityRequest };
type ParsedPatchTeammate = Omit<z.infer<typeof teammatePatch>, "defaultAbilityRequest"> & { defaultAbilityRequest?: TeammateDefaultAbilityRequest | null };
type ParsedMutation =
	| {
			operation: "create";
			clientCommandId: string;
			teammate: ParsedCreateTeammate;
	  }
	| {
			operation: "update";
			clientCommandId: string;
			teammateId: string;
			teammate: ParsedPatchTeammate;
	  }
	| { operation: "delete"; clientCommandId: string; teammateId: string }
	| { operation: "refresh"; clientCommandId: string };

/** Configuration-only service: it never resolves or invents a Session context. */
export function createWorkspaceTeammateService(input: {
	projectRoot: string;
	registry: TeammateRegistry;
	modelSelections: () => Pick<AppServerContext, "runtimeModelSelections">;
	onChanged?: () => void;
}): WorkspaceTeammateService {
	const projectRoot = resolve(input.projectRoot);
	const receipts = new Map<
		string,
		{
			fingerprint: string;
			result: Promise<WorkspaceTeammateMutationDTO>;
		}
	>();
	async function perform(
		mutation: ParsedMutation,
	): Promise<WorkspaceTeammateMutationDTO> {
		const context: TeammateMutationContext = {
			projectRoot,
			clientCommandId: mutation.clientCommandId,
		};
		let teammateId: string | undefined;
		switch (mutation.operation) {
			case "create": {
				const validation = validateTeammateModelSelection(
					input.modelSelections(),
					{
						model: mutation.teammate.model,
						reasoningEffort: mutation.teammate.reasoningEffort,
						validateExisting: true,
					},
				);
				if (!validation.ok) {
					throw new WorkspaceTeammateServiceError(
						400,
						validation.code,
						validation.message,
					);
				}
				teammateId = (
					await input.registry.create(
						{ projectRoot, ...mutation.teammate },
						context,
					)
				).id;
				break;
			}
			case "update": {
				if (
					mutation.teammate.model !== undefined ||
					mutation.teammate.reasoningEffort !== undefined
				) {
					const existing = await input.registry.get(
						projectRoot,
						mutation.teammateId,
					);
					const validation = validateTeammateModelSelection(
						input.modelSelections(),
						{
							model: mutation.teammate.model,
							reasoningEffort: mutation.teammate.reasoningEffort,
							existing,
						},
					);
					if (!validation.ok) {
						throw new WorkspaceTeammateServiceError(
							400,
							validation.code,
							validation.message,
						);
					}
				}
				teammateId = (
					await input.registry.update(
						{
							projectRoot,
							id: mutation.teammateId,
							patch: mutation.teammate,
						},
						context,
					)
				).id;
				break;
			}
			case "delete":
				await input.registry.delete(
					{ projectRoot, id: mutation.teammateId },
					context,
				);
				teammateId = mutation.teammateId;
				break;
			case "refresh":
				await input.registry.refresh(
					{ projectRoot, mode: "read_only_diagnostics" },
					context,
				);
				break;
		}
		// The definition is already committed. Notification failure cannot make its
		// successful receipt ambiguous or invite a second mutation.
		try {
			input.onChanged?.();
		} catch {
			/* Reads still observe the registry. */
		}
		return frozenDTO({
			status: "completed",
			...(teammateId ? { teammate_id: teammateId } : {}),
		});
	}

	return {
		async list() {
			try {
				const definitions = await input.registry.list(projectRoot);
				const selections = input.modelSelections();
				return frozenDTO({
					status: "ok",
					default_model_selection: currentModelSelection(selections, "agent"),
					teammates: definitions.map((definition) => ({
						...teammateSummaryToDTO(definition),
						model_selection: teammateModelSelection(selections, definition),
					})),
				});
			} catch (error) {
				throw safeError(error);
			}
		},
		async read(teammateId) {
			if (!teammateIdSchema.safeParse(teammateId).success)
				throw invalidRequest();
			try {
				const definition = await input.registry.get(projectRoot, teammateId);
				return definition
					? frozenDTO({
							status: "ok",
							teammate: {
								...teammateSummaryToDTO(definition),
								prompt: definition.prompt,
								model_selection: teammateModelSelection(
									input.modelSelections(),
									definition,
								),
							},
						})
					: frozenDTO({ status: "not_found", teammate_id: teammateId });
			} catch (error) {
				throw safeError(error);
			}
		},
		async mutate(request) {
			const mutation = parseMutation(request);
			const fingerprint = sortedJson(mutation);
			const existing = receipts.get(mutation.clientCommandId);
			if (existing) {
				if (existing.fingerprint !== fingerprint) {
					throw new WorkspaceTeammateServiceError(
						409,
						"teammate.command_conflict",
						"This request identity was already used for a different Teammate change.",
					);
				}
				return existing.result;
			}
			const receipt = {
				fingerprint,
				result: perform(mutation).catch((error: unknown) => {
					// Failed operations may be retried after a lock or I/O issue clears.
					// Registry-generated create identity survives service/host restarts.
					receipts.delete(mutation.clientCommandId);
					throw safeError(error);
				}),
			};
			receipts.set(mutation.clientCommandId, receipt);
			return receipt.result;
		},
	};
}

function parseMutation(
	request: WorkspaceTeammateMutationInput,
): ParsedMutation {
	if (request.operation === "create") {
		const parsed = createBody.safeParse(request.body);
		if (!parsed.success || request.teammateId !== undefined)
			throw invalidRequest();
		const { defaultAbilityRequest, ...rest } = parsed.data.teammate;
		validateUiField(rest.ui);
		const ability = parseAbilityField(defaultAbilityRequest);
		return {
			operation: "create",
			clientCommandId: parsed.data.client_command_id,
			teammate: { ...rest, ...(ability.value ? { defaultAbilityRequest: ability.value } : {}) },
		};
	}
	if (request.operation === "update") {
		const parsed = updateBody.safeParse(request.body);
		const id = teammateIdSchema.safeParse(request.teammateId);
		if (!parsed.success || !id.success) throw invalidRequest();
		const { defaultAbilityRequest, ...rest } = parsed.data.teammate;
		validateUiField(rest.ui);
		// null clears the authored request; an object must have the authored shape; omitted keeps it.
		const ability = defaultAbilityRequest === null ? { value: null } : parseAbilityField(defaultAbilityRequest);
		return {
			operation: "update",
			clientCommandId: parsed.data.client_command_id,
			teammateId: id.data,
			// Present and empty (or null) clears the authored request; omitted keeps it.
			teammate: { ...rest, ...(defaultAbilityRequest !== undefined ? { defaultAbilityRequest: ability.value ?? null } : {}) },
		};
	}
	const parsed = envelope.safeParse(request.body);
	if (!parsed.success) throw invalidRequest();
	if (request.operation === "delete") {
		const id = teammateIdSchema.safeParse(request.teammateId);
		if (!id.success) throw invalidRequest();
		return {
			operation: "delete",
			clientCommandId: parsed.data.client_command_id,
			teammateId: id.data,
		};
	}
	if (request.operation === "refresh" && request.teammateId === undefined) {
		return {
			operation: "refresh",
			clientCommandId: parsed.data.client_command_id,
		};
	}
	throw invalidRequest();
}

/** The shared ability parser's path and example become the 400 reason, as on the Session routes and the Teammate tools. */
function validateUiField(value: unknown): void {
	const parsed = parseTeammateUi(value);
	if (!parsed.ok) throw new WorkspaceTeammateServiceError(400, parsed.code, parsed.message);
}

function parseAbilityField(value: unknown): { value: TeammateDefaultAbilityRequest | undefined } {
	const parsed = parseTeammateDefaultAbilityRequest(value, "teammate.defaultAbilityRequest");
	if (!parsed.ok)
		throw new WorkspaceTeammateServiceError(400, "teammate.invalid_default_ability_request", parsed.message);
	const writable = validateTeammateDefaultAbilityRequestForWrite(parsed.value, "teammate.defaultAbilityRequest");
	if (!writable.ok)
		throw new WorkspaceTeammateServiceError(400, "teammate.invalid_default_ability_request", writable.message);
	return { value: parsed.value };
}

function invalidRequest(): WorkspaceTeammateServiceError {
	return new WorkspaceTeammateServiceError(
		400,
		"teammate.invalid_request",
		"A valid client_command_id and supported Teammate fields are required. Teammate identity cannot be supplied or changed.",
	);
}

function safeError(error: unknown): WorkspaceTeammateServiceError {
	if (error instanceof WorkspaceTeammateServiceError) return error;
	const name = error instanceof Error ? error.name : "";
	if (error instanceof Error && name === "teammate.default_ability_request.invalid") {
		return new WorkspaceTeammateServiceError(400, name, error.message);
	}
	if (name === "teammate.not_found") {
		return new WorkspaceTeammateServiceError(
			404,
			name,
			"Teammate was not found.",
		);
	}
	if (name === "teammate.name.duplicate") {
		return new WorkspaceTeammateServiceError(
			409,
			name,
			"Another Teammate already uses this name. Choose a different name.",
		);
	}
	if (
		name === "teammate.create_request_conflict" ||
		name === "teammate.id.duplicate" ||
		(error instanceof Error && "code" in error && error.code === "EEXIST")
	) {
		return new WorkspaceTeammateServiceError(
			409,
			"teammate.command_conflict",
			"This Teammate identity already exists with different content.",
		);
	}
	return new WorkspaceTeammateServiceError(
		500,
		"teammate.operation_failed",
		"The Teammate operation could not be confirmed. Refresh the definitions before retrying.",
	);
}

/** Clone before freezing so DTO readers cannot freeze or mutate registry data. */
function frozenDTO<T>(value: T): T {
	const copy = structuredClone(value);
	function freeze(item: unknown): void {
		if (item === null || typeof item !== "object") return;
		for (const child of Object.values(item)) freeze(child);
		Object.freeze(item);
	}
	freeze(copy);
	return copy;
}
