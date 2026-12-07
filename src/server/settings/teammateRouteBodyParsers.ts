import type {
	TeammateDefaultAbilityRequest,
	TeammateDefinitionDraft,
} from "../../config";
import {
	parseTeammateDefaultAbilityRequest,
	validateTeammateDefaultAbilityRequestForWrite,
} from "../../config";
import { MODEL_REASONING_EFFORTS } from "../../core";
import { parseTeammateUi } from "../../teammateIcons";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	isStableId,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
	requiredRouteString,
} from "../http/routeBodyPrimitives";
import type {
	TeammateCreateRouteParams,
	TeammateDeleteRouteParams,
	TeammateMutationRouteReadDTO,
	TeammateRefreshRouteParams,
	TeammateUpdateRouteParams,
	CreateTeammateCommandInput,
	DeleteTeammateCommandInput,
	RefreshTeammatesCommandInput,
	UpdateTeammateCommandInput,
} from "./teammateRouteContracts";
import { invalidTeammateMutationRouteRequest } from "../http/routeInvalidResponses";

type ParsedTeammateCreateRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: NonNullable<CreateTeammateCommandInput["requestedBy"]>;
			payload: Omit<
				CreateTeammateCommandInput,
				"clientCommandId" | "projectRoot" | "requestedBy"
			>;
	  }
	| Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }>;

type ParsedTeammateUpdateRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: NonNullable<UpdateTeammateCommandInput["requestedBy"]>;
			patch: UpdateTeammateCommandInput["patch"];
	  }
	| Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }>;

type ParsedTeammateDeleteRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: NonNullable<DeleteTeammateCommandInput["requestedBy"]>;
	  }
	| Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }>;

type ParsedTeammateRefreshRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: NonNullable<RefreshTeammatesCommandInput["requestedBy"]>;
			mode: RefreshTeammatesCommandInput["mode"];
	  }
	| Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }>;

export function parseTeammateCreateRouteBody(
	context: AppServerContext,
	params: TeammateCreateRouteParams,
	body: unknown,
): ParsedTeammateCreateRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Teammate create");
	if (envelope.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const id = envelope.payload.id;
	if (id !== undefined && !isStableId(id)) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_teammate_id",
			message: "Teammate create route payload.id must be a stable id when present.",
		});
	}

	const name = requiredRouteString(envelope.payload, "name");
	if (name === undefined) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_name",
			message: "Teammate create route payload requires string name.",
			teammateId: id,
		});
	}

	const description = requiredRouteString(envelope.payload, "description");
	if (description === undefined) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_description",
			message: "Teammate create route payload requires string description.",
			teammateId: id,
		});
	}

	const prompt = requiredRouteString(envelope.payload, "prompt");
	if (prompt === undefined) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_prompt",
			message: "Teammate create route payload requires string prompt.",
			teammateId: id,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Teammate create",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
			teammateId: id,
		});
	}

	const optional = parseTeammateOptionalRouteFields(
		context,
		params,
		envelope.payload,
		"Teammate create",
		id,
	);
	if (optional.status === "invalid_request") return optional;

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		payload: {
			id,
			name,
			description,
			prompt,
			...optional.fields,
			// "clear" has no meaning on create; a null request is simply not authored.
			defaultAbilityRequest: optional.fields.defaultAbilityRequest ?? undefined,
		},
	};
}

export function parseTeammateUpdateRouteBody(
	context: AppServerContext,
	params: TeammateUpdateRouteParams,
	body: unknown,
): ParsedTeammateUpdateRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Teammate update");
	if (envelope.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	if ("id" in envelope.payload) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_teammate_id_patch",
			message:
				"Teammate update route uses the path teammateId; payload must not include id.",
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Teammate update",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	const patch: UpdateTeammateCommandInput["patch"] = {};
	for (const field of ["name", "description", "prompt", "model"] as const) {
		const value = envelope.payload[field];
		if (value === undefined) continue;
		if (typeof value !== "string") {
			return invalidTeammateMutationRouteRequest(context, params, {
				code: `invalid_${field}`,
				message: `Teammate update route payload.${field} must be a string when present.`,
			});
		}
		patch[field] = value;
	}

	const optional = parseTeammateOptionalRouteFields(
		context,
		params,
		envelope.payload.max_turns === null
			? { ...envelope.payload, max_turns: undefined }
			: envelope.payload,
		"Teammate update",
		params.teammateId,
	);
	if (optional.status === "invalid_request") return optional;

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		patch: {
			...patch,
			...optional.fields,
			...(envelope.payload.max_turns === null ? { maxTurns: null } : {}),
		},
	};
}

export function parseTeammateDeleteRouteBody(
	context: AppServerContext,
	params: TeammateDeleteRouteParams,
	body: unknown,
): ParsedTeammateDeleteRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Teammate delete");
	if (envelope.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const keys = Object.keys(envelope.payload);
	if (keys.some((key) => key !== "requested_by")) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_payload",
			message: "Teammate delete route payload may only contain requested_by.",
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Teammate delete",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseTeammateRefreshRouteBody(
	context: AppServerContext,
	params: TeammateRefreshRouteParams,
	body: unknown,
): ParsedTeammateRefreshRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Teammate refresh");
	if (envelope.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const mode = envelope.payload.mode;
	if (mode !== "read_only_diagnostics" && mode !== "mutating") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_refresh_mode",
			message:
				"Teammate refresh route payload.mode must be read_only_diagnostics or mutating.",
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Teammate refresh",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		mode,
	};
}

function parseTeammateOptionalRouteFields(
	context: AppServerContext,
	params:
		| TeammateCreateRouteParams
		| TeammateUpdateRouteParams
		| TeammateDeleteRouteParams
		| TeammateRefreshRouteParams,
	payload: Record<string, unknown>,
	label: string,
	teammateId?: string,
):
	| {
			status: "ok";
			fields: Partial<
				Omit<TeammateDefinitionDraft, "id" | "sourcePath" | "projectRoot" | "defaultAbilityRequest">
			> & { defaultAbilityRequest?: TeammateDefaultAbilityRequest | null };
	  }
	| Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }> {
	const model = payload.model;
	if (model !== undefined && typeof model !== "string") {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_model",
			message: `${label} route payload.model must be a string when present.`,
			teammateId: teammateId,
		});
	}

	const reasoningEffort = payload.reasoning_effort;
	if (
		reasoningEffort !== undefined &&
		!isTeammateReasoningEffort(reasoningEffort)
	) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_reasoning_effort",
			message: `${label} route payload.reasoning_effort is invalid.`,
			teammateId: teammateId,
		});
	}

	const maxTurns = payload.max_turns;
	if (
		maxTurns !== undefined &&
		(!Number.isInteger(maxTurns) || (maxTurns as number) <= 0)
	) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_max_turns",
			message: `${label} route payload.max_turns must be a positive integer when present.`,
			teammateId: teammateId,
		});
	}

	const tags = payload.tags;
	if (
		tags !== undefined &&
		(!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string"))
	) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_tags",
			message: `${label} route payload.tags must be a string array when present.`,
			teammateId: teammateId,
		});
	}

	const ui = payload.ui;
	const parsedUi = parseTeammateUi(ui);
	if (!parsedUi.ok) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: parsedUi.code,
			message: `${label} route payload.${parsedUi.message}`,
			teammateId: teammateId,
		});
	}

	const defaultAbilityRequest = payload.default_ability_request;
	// null clears the authored request on update; any other value must have the authored shape.
	const parsedAbility = defaultAbilityRequest === null
		? { ok: true as const, value: undefined }
		: parseTeammateDefaultAbilityRequest(defaultAbilityRequest, "payload.default_ability_request");
	if (!parsedAbility.ok) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_default_ability_request",
			message: `${label} route ${parsedAbility.message}`,
			teammateId: teammateId,
		});
	}
	const writableAbility = validateTeammateDefaultAbilityRequestForWrite(parsedAbility.value, "payload.default_ability_request");
	if (!writableAbility.ok) {
		return invalidTeammateMutationRouteRequest(context, params, {
			code: "invalid_default_ability_request",
			message: `${label} route ${writableAbility.message}`,
			teammateId: teammateId,
		});
	}

	return {
		status: "ok",
		fields: {
			...(model !== undefined ? { model } : {}),
			...(reasoningEffort !== undefined
				? { reasoningEffort: reasoningEffort }
				: {}),
			...(maxTurns !== undefined ? { maxTurns: maxTurns as number } : {}),
			...(tags !== undefined ? { tags: tags as string[] } : {}),
			...(ui !== undefined ? { ui: parsedUi.value } : {}),
			// Present and empty (or null) means "no authored request": the update clears it; omitted keeps it.
			...(defaultAbilityRequest !== undefined
				? { defaultAbilityRequest: defaultAbilityRequest === null ? null : parsedAbility.value ?? null }
				: {}),
		},
	};
}

function isTeammateReasoningEffort(
	value: unknown,
): value is TeammateDefinitionDraft["reasoningEffort"] {
	return (
		value === "inherit" ||
		(typeof value === "string" && (MODEL_REASONING_EFFORTS as readonly string[]).includes(value))
	);
}
