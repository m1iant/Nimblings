import {
	TEAMMATE_CREATE_TOOL_DESCRIPTION,
	TEAMMATE_DELETE_TOOL_DESCRIPTION,
	TEAMMATE_LIST_TOOL_DESCRIPTION,
	TEAMMATE_REFRESH_TOOL_DESCRIPTION,
	TEAMMATE_UPDATE_TOOL_DESCRIPTION,
} from "../../prompts";
import { MODEL_REASONING_EFFORTS, TrustedToolInputValidationError, type JsonValue } from "../../core";
import type { TeammateReasoningEffort } from "../../config";
import { TEAMMATE_ICON_MEANING_IDS, teammateIconCatalog, teammateIconMeaningError } from "../../teammateIcons";
import {
	parseTeammateDefaultAbilityRequest,
	validateTeammateDefaultAbilityRequestForWrite,
} from "../../config";
import type {
	AnyToolHandler,
	ToolExecutionContext,
	ToolHandler,
	ToolResult,
} from "../types";
import { objectArg, toolInputError } from "./toolInputReaders";
import { toolFailure } from "./toolActionResult";

export const TEAMMATE_LIST_TOOL_ID = "tool:teammate.list";
export const TEAMMATE_CREATE_TOOL_ID = "tool:teammate.create";
export const TEAMMATE_UPDATE_TOOL_ID = "tool:teammate.update";
export const TEAMMATE_DELETE_TOOL_ID = "tool:teammate.delete";
export const TEAMMATE_REFRESH_TOOL_ID = "tool:teammate.refresh";

type TeammateToolAuthorityResult =
	| { allowed: true }
	| {
			allowed: false;
			code: string;
			message: string;
			structured?: JsonValue;
	  };

export type TeammateToolAuthority = (
	context: ToolExecutionContext,
) => Promise<TeammateToolAuthorityResult> | TeammateToolAuthorityResult;

export type TeammateToolCapabilityResult =
	| {
			ok: true;
			summary: string;
			structured?: JsonValue;
			modelText?: string;
			uiText?: string;
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured?: JsonValue;
	  };

const MAX_TEAMMATE_RESULT_ITEMS = 100;

export type TeammateToolCapabilities = {
	assertCaptainActor: TeammateToolAuthority;
	list(
		input: TeammateListRequest,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
	create(
		input: TeammateCreateRequest,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
	update(
		input: TeammateUpdateRequest,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
	delete(
		input: TeammateDeleteRequest,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
	refresh(
		input: TeammateRefreshRequest,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
};

export type TeammateListRequest = {
	project_root?: string;
	view?: "teammates" | "icons";
};

export type TeammateCreateRequest = {
	project_root?: string;
	id: string;
	name: string;
	description: string;
	prompt: string;
	model?: string;
	reasoning_effort?: TeammateReasoningEffort;
	max_turns?: number;
	tags?: string[];
	ui?: TeammateToolUi;
	default_ability_request?: JsonValue;
};

/** The model names a meaning; the program picks and saves the concrete avatar. */
export type TeammateToolUi = { color?: string; icon_meaning?: string };

export type TeammateUpdateRequest = {
	project_root?: string;
	id: string;
	patch: Partial<Omit<TeammateCreateRequest, "project_root" | "id" | "max_turns">> & {
		max_turns?: number | null;
	};
};

export type TeammateDeleteRequest = {
	project_root?: string;
	id: string;
};

export type TeammateRefreshRequest = {
	project_root?: string;
	mode: "read_only_diagnostics" | "mutating";
};

export function createTeammateToolHandlers(
	capabilities: TeammateToolCapabilities,
): AnyToolHandler[] {
	return [
		teammateListHandler(capabilities),
		teammateCreateHandler(capabilities),
		teammateUpdateHandler(capabilities),
		teammateDeleteHandler(capabilities),
		teammateRefreshHandler(capabilities),
	];
}

function teammateListHandler(
	capabilities: TeammateToolCapabilities,
): ToolHandler<TeammateListRequest> {
	return teammateHandler<TeammateListRequest>({
		tool_id: TEAMMATE_LIST_TOOL_ID,
		display_name: "List Teammates",
		description: TEAMMATE_LIST_TOOL_DESCRIPTION,
		mutating: false,
		input_schema: {
			type: "object",
			properties: { project_root: { type: "string" }, view: { type: "string", enum: ["teammates", "icons"] } },
			additionalProperties: false,
		},
		authorize: capabilities.assertCaptainActor,
		validate(value) {
			const record = objectArg(value, TEAMMATE_LIST_TOOL_ID);
			return { project_root: optionalString(record, "project_root"), view: optionalEnum(record, "view", ["teammates", "icons"] as const, "teammates") };
		},
		async execute(request, context) {
			const listed = await capabilities.list(request, context);
			if (request.view !== "icons" || !listed.ok) return listed;
			return {
				ok: true,
				summary: "Read the built-in avatar meanings and which Teammates show each avatar; Nimbling icons are reserved.",
				structured: teammateIconCatalog(listedTeammateIcons(listed.structured)),
			};
		},
	});
}

function teammateCreateHandler(
	capabilities: TeammateToolCapabilities,
): ToolHandler<TeammateCreateRequest> {
	return teammateHandler({
		tool_id: TEAMMATE_CREATE_TOOL_ID,
		display_name: "Create Teammate",
		description:
			TEAMMATE_CREATE_TOOL_DESCRIPTION,
		mutating: true,
		input_schema: teammateCreateSchema(),
		authorize: capabilities.assertCaptainActor,
		validate(value) {
			const record = objectArg(value, TEAMMATE_CREATE_TOOL_ID);
			return {
				project_root: optionalString(record, "project_root"),
				id: requiredString(record, "id", TEAMMATE_CREATE_TOOL_ID),
				name: requiredString(record, "name", TEAMMATE_CREATE_TOOL_ID),
				description: requiredString(
					record,
					"description",
					TEAMMATE_CREATE_TOOL_ID,
				),
				prompt: requiredString(record, "prompt", TEAMMATE_CREATE_TOOL_ID),
				model: optionalString(record, "model"),
				reasoning_effort: optionalReasoning(record, "reasoning_effort"),
				max_turns: optionalPositiveInteger(record, "max_turns"),
				tags: optionalStringArray(record, "tags"),
				ui: teammateUiValue(record.ui, "ui"),
				default_ability_request: abilityRequestValue(
					record.default_ability_request,
					"default_ability_request",
				),
			};
		},
		execute: capabilities.create,
	});
}

function teammateUpdateHandler(
	capabilities: TeammateToolCapabilities,
): ToolHandler<TeammateUpdateRequest> {
	return teammateHandler({
		tool_id: TEAMMATE_UPDATE_TOOL_ID,
		display_name: "Update Teammate",
		description:
			TEAMMATE_UPDATE_TOOL_DESCRIPTION,
		mutating: true,
		input_schema: {
			type: "object",
			required: ["id", "patch"],
			properties: {
				project_root: { type: "string" },
				id: { type: "string" },
				patch: teammatePatchSchema(),
			},
			additionalProperties: false,
		},
		authorize: capabilities.assertCaptainActor,
		validate(value) {
			const record = objectArg(value, TEAMMATE_UPDATE_TOOL_ID);
			return {
				project_root: optionalString(record, "project_root"),
				id: requiredString(record, "id", TEAMMATE_UPDATE_TOOL_ID),
				patch: normalizePatch(record.patch),
			};
		},
		execute: capabilities.update,
	});
}

function teammateDeleteHandler(
	capabilities: TeammateToolCapabilities,
): ToolHandler<TeammateDeleteRequest> {
	return teammateHandler({
		tool_id: TEAMMATE_DELETE_TOOL_ID,
		display_name: "Delete Teammate",
		description:
			TEAMMATE_DELETE_TOOL_DESCRIPTION,
		mutating: true,
		input_schema: {
			type: "object",
			required: ["id"],
			properties: {
				project_root: { type: "string" },
				id: { type: "string" },
			},
			additionalProperties: false,
		},
		authorize: capabilities.assertCaptainActor,
		validate(value) {
			const record = objectArg(value, TEAMMATE_DELETE_TOOL_ID);
			return {
				project_root: optionalString(record, "project_root"),
				id: requiredString(record, "id", TEAMMATE_DELETE_TOOL_ID),
			};
		},
		execute: capabilities.delete,
	});
}

function teammateRefreshHandler(
	capabilities: TeammateToolCapabilities,
): ToolHandler<TeammateRefreshRequest> {
	return teammateHandler({
		tool_id: TEAMMATE_REFRESH_TOOL_ID,
		display_name: "Refresh Teammates",
		description:
			TEAMMATE_REFRESH_TOOL_DESCRIPTION,
		mutating: true,
		input_schema: {
			type: "object",
			properties: {
				project_root: { type: "string" },
				mode: {
					type: "string",
					enum: ["read_only_diagnostics", "mutating"],
				},
			},
			additionalProperties: false,
		},
		authorize: capabilities.assertCaptainActor,
		validate(value) {
			const record = objectArg(value, TEAMMATE_REFRESH_TOOL_ID);
			return {
				project_root: optionalString(record, "project_root"),
				mode: optionalEnum(
					record,
					"mode",
					["read_only_diagnostics", "mutating"] as const,
					"read_only_diagnostics",
				),
			};
		},
		execute: capabilities.refresh,
	});
}

function teammateHandler<TInput>(input: {
	tool_id: string;
	display_name: string;
	description: string;
	mutating: boolean;
	input_schema: JsonValue;
	authorize: TeammateToolAuthority;
	validate(value: JsonValue): TInput;
	execute(
		input: TInput,
		context: ToolExecutionContext,
	): Promise<TeammateToolCapabilityResult> | TeammateToolCapabilityResult;
}): ToolHandler<TInput> {
	return {
		spec: {
			tool_id: input.tool_id,
			display_name: input.display_name,
			description: input.description,
			input_schema: input.input_schema,
			kind: "teammate",
			mutating: input.mutating,
			spec_hash: `${input.tool_id}:builtin`,
			source: { component: "config", ref: input.tool_id },
			annotations: {
				read_only: !input.mutating,
				mutating: input.mutating,
				requires_captain_actor: true,
			},
		},
		validate: input.validate,
		async execute(request, context) {
			const allowed = await input.authorize(context);
			if (!allowed.allowed) {
				return toolFailure(allowed.code, allowed.message, allowed.structured);
			}
			const result = await input.execute(request, context);
			if (!result.ok) {
				return toolFailure(result.code, result.message, result.structured);
			}
			return compactTeammateToolResult(input.tool_id, result);
		},
	};
}

function teammateCreateSchema(): JsonValue {
	return {
		type: "object",
		required: ["id", "name", "description", "prompt"],
		properties: {
			project_root: { type: "string" },
			id: { type: "string" },
			name: { type: "string" },
			description: { type: "string" },
			prompt: { type: "string" },
			model: { type: "string" },
			reasoning_effort: {
				type: "string",
				enum: ["inherit", ...MODEL_REASONING_EFFORTS],
			},
			max_turns: { type: "integer" },
			tags: { type: "array", items: { type: "string" } },
			ui: teammateUiSchema(),
			default_ability_request: teammateAbilityRequestSchema(),
		},
		additionalProperties: false,
	};
}

function patternSetSchema(): JsonValue {
	// A section may be null ("not authored"), as the shared parser and the routes accept it.
	return {
		anyOf: [
			{ type: "null" },
			{
				type: "object",
				properties: {
					allow: { anyOf: [{ const: "*" }, { type: "array", items: { type: "string" } }] },
					deny: { type: "array", items: { type: "string" } },
				},
				additionalProperties: false,
			},
		],
	};
}

/** Default limits for Agents running as this Teammate; a Graph node's own ability_request narrows further. */
function teammateAbilityRequestSchema(): JsonValue {
	return {
		type: "object",
		description:
			"Default ability limits for Agents that run as this Teammate (spawned Teammates and Teammate-bound AINodes): tools, skills and mcp_servers each take {allow?: \"*\" | string[], deny?: string[]}. Omit a section to inherit it from the parent. These are the tools the Teammate lists in every node it runs; a node's own ability_request only refuses calls there.",
		properties: {
			tools: patternSetSchema(),
			skills: patternSetSchema(),
			mcp_servers: patternSetSchema(),
			mcpServers: patternSetSchema(),
		},
		additionalProperties: false,
	};
}

function teammatePatchSchema(): JsonValue {
	return {
		type: "object",
		properties: {
			name: { type: "string" },
			description: { type: "string" },
			prompt: { type: "string" },
			model: { type: "string" },
			reasoning_effort: {
				type: "string",
				enum: ["inherit", ...MODEL_REASONING_EFFORTS],
			},
			max_turns: {
				type: ["integer", "null"],
				minimum: 1,
				description: "Positive authored turn limit; null removes the limit to inherit. Omit to leave unchanged.",
			},
			tags: { type: "array", items: { type: "string" } },
			ui: teammateUiSchema(),
			default_ability_request: {
				anyOf: [{ type: "null" }, teammateAbilityRequestSchema()],
				description: "Omit to keep the authored default ability request; null removes it; an object replaces it.",
			},
		},
		additionalProperties: false,
	};
}

function normalizePatch(
	value: JsonValue | undefined,
): TeammateUpdateRequest["patch"] {
	const record = objectArg(value, `${TEAMMATE_UPDATE_TOOL_ID} patch`);
	const patch: TeammateUpdateRequest["patch"] = {};
	for (const [key, item] of Object.entries(record)) {
		if (
			![
				"name",
				"description",
				"prompt",
				"model",
				"reasoning_effort",
				"max_turns",
				"tags",
				"ui",
				"default_ability_request",
			].includes(key)
		) {
			throw toolInputError(
				`${TEAMMATE_UPDATE_TOOL_ID} patch.${key} is not allowed.`,
			);
		}
		if (key === "tags") patch.tags = stringArrayValue(item, "tags");
		else if (key === "max_turns")
			patch.max_turns = item === null ? null : positiveIntegerValue(item, "max_turns");
		else if (key === "ui") patch.ui = teammateUiValue(item, "patch.ui");
		else if (key === "default_ability_request")
			// null clears the authored request (same contract as the Session route and the registry); an object replaces it.
			patch.default_ability_request = item === null ? null : abilityRequestValue(item, "patch.default_ability_request");
		else if (key === "reasoning_effort")
			patch.reasoning_effort = enumValue(item, "reasoning_effort", [
				"inherit",
				...MODEL_REASONING_EFFORTS,
			] as const);
		else
			patch[key as "name" | "description" | "prompt" | "model"] = stringValue(
				item,
				key,
			);
	}
	if (Object.keys(patch).length === 0) {
		throw toolInputError(
			`${TEAMMATE_UPDATE_TOOL_ID} patch must not be empty.`,
		);
	}
	return patch;
}

function compactTeammateToolResult(
	toolId: string,
	result: Extract<TeammateToolCapabilityResult, { ok: true }>,
): ToolResult {
	const structured = objectValueOrUndefined(result.structured);
	let compact = result.structured;
	if (toolId === TEAMMATE_LIST_TOOL_ID && structured && structured.kind !== "teammate.icons") {
		const teammates = (
			Array.isArray(structured.teammates) ? structured.teammates : []
		)
			.map(teammateSummary)
			.filter((value): value is Record<string, JsonValue> => Boolean(value));
		compact = {
			kind: "teammate.list",
			total_count: teammates.length,
			teammates: teammates.slice(0, MAX_TEAMMATE_RESULT_ITEMS),
			truncated: teammates.length > MAX_TEAMMATE_RESULT_ITEMS,
		};
	} else if (toolId === TEAMMATE_CREATE_TOOL_ID && structured) {
		const teammateId = teammateIdForMutation(structured);
		if (teammateId) {
			compact = {
				kind: "teammate.created",
				teammate_id: teammateId,
				created: true,
			};
		}
	} else if (toolId === TEAMMATE_UPDATE_TOOL_ID && structured) {
		const teammateId = teammateIdForMutation(structured);
		if (teammateId) {
			compact = {
				kind: "teammate.updated",
				teammate_id: teammateId,
				updated: true,
			};
		}
	} else if (toolId === TEAMMATE_DELETE_TOOL_ID && structured) {
		const teammateId = teammateIdForMutation(structured);
		if (teammateId) {
			compact = {
				kind: "teammate.deleted",
				teammate_id: teammateId,
				deleted: true,
			};
		}
	} else if (toolId === TEAMMATE_REFRESH_TOOL_ID && structured) {
		const diagnostics = Array.isArray(structured.diagnostics)
			? structured.diagnostics.slice(0, MAX_TEAMMATE_RESULT_ITEMS)
			: [];
		const totalDiagnostics = Array.isArray(structured.diagnostics)
			? structured.diagnostics.length
			: 0;
		const sourceTeammates = Array.isArray(structured.teammates)
			? structured.teammates.length
			: 0;
		compact = {
			kind: "teammate.refreshed",
			mode: optionalStringValue(structured.mode) ?? "read_only_diagnostics",
			refreshed_count: sourceTeammates,
			diagnostics,
			diagnostics_truncated: totalDiagnostics > diagnostics.length,
		};
	}
	return {
		ok: true,
		summary: result.summary,
		...(result.uiText ? { uiText: result.uiText } : {}),
		...(compact !== undefined ? { structured: compact } : {}),
	};
}
function teammateSummary(
	value: JsonValue,
): Record<string, JsonValue> | undefined {
	const record = objectValueOrUndefined(value);
	if (!record) return undefined;
	const teammateId =
		optionalStringValue(record.teammate_id) ?? optionalStringValue(record.id);
	if (!teammateId) return undefined;
	const description = optionalStringValue(record.description)?.replace(/\s+/g, " ").trim();
	const characters = Array.from(description ?? "");
	const tags = Array.isArray(record.tags)
		? record.tags.flatMap(tag => typeof tag === "string" && tag.trim() ? [tag.trim()] : [])
		: [];
	return {
		teammate_id: teammateId,
		...(description ? { description: characters.length > 200 ? characters.slice(0, 199).join("") + "…" : description } : {}),
		...(tags.length ? { tags } : {}),
		name: optionalStringValue(record.name) ?? teammateId,
		status: optionalStringValue(record.status) ?? "active",
		...(objectValueOrUndefined(record.ui) ? { ui: record.ui } : {}),
	};
}

function teammateUiSchema(): JsonValue {
	return { type: "object", properties: {
		color: { type: "string" },
		icon_meaning: { type: "string", enum: TEAMMATE_ICON_MEANING_IDS, description: "Avatar meaning id from teammate.list {view: icons}. The program picks an avatar of this meaning that no other Teammate shows." },
	}, additionalProperties: false };
}

function teammateUiValue(value: JsonValue | undefined, path: string): TeammateToolUi | undefined {
	if (value === undefined) return undefined;
	const fail = (key: string, message: string): never => {
		throw new TrustedToolInputValidationError({ code: "tool_input_invalid", path: `$.${path}${key}`, message });
	};
	const ui = objectValueOrUndefined(value) ?? fail("", `${path} must be an object with optional color and icon_meaning strings.`);
	for (const key of Object.keys(ui)) {
		if (key === "icon")
			fail(".icon", `${path}.icon is chosen by the program. Pass ${path}.icon_meaning (one of ${TEAMMATE_ICON_MEANING_IDS.join(", ")}) instead; the program picks an avatar of that meaning that no other Teammate shows.`);
		else if (key !== "color" && key !== "icon_meaning")
			fail(`.${key}`, `${path}.${key} is not allowed; ${path} accepts only color and icon_meaning.`);
	}
	if (ui.color !== undefined && typeof ui.color !== "string") fail(".color", `${path}.color must be a string.`);
	const meaningError = ui.icon_meaning === undefined ? undefined : teammateIconMeaningError(ui.icon_meaning);
	if (meaningError) fail(".icon_meaning", meaningError.replace("ui.icon_meaning", `${path}.icon_meaning`));
	return {
		...(typeof ui.color === "string" ? { color: ui.color } : {}),
		...(typeof ui.icon_meaning === "string" ? { icon_meaning: ui.icon_meaning } : {}),
	};
}

function listedTeammateIcons(structured: JsonValue | undefined): { teammate_id: string; icon?: string }[] {
	const teammates = objectValueOrUndefined(structured)?.teammates;
	return (Array.isArray(teammates) ? teammates : []).flatMap((value) => {
		const record = objectValueOrUndefined(value);
		const teammateId = optionalStringValue(record?.teammate_id) ?? optionalStringValue(record?.id);
		if (!teammateId) return [];
		const icon = optionalStringValue(objectValueOrUndefined(record?.ui)?.icon);
		return [{ teammate_id: teammateId, ...(icon ? { icon } : {}) }];
	});
}

function teammateIdForMutation(
	structured: Record<string, JsonValue>,
): string | undefined {
	const teammate = objectValueOrUndefined(structured.teammate);
	return (
		optionalStringValue(teammate?.teammate_id) ??
		optionalStringValue(teammate?.id) ??
		optionalStringValue(structured.teammate_id)
	);
}

function objectValueOrUndefined(
	value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;
}

function optionalStringValue(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string {
	return stringValue(record[key], `${toolId} ${key}`);
}

function optionalString(
	record: Record<string, JsonValue>,
	key: string,
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	return stringValue(value, key);
}

function optionalReasoning(
	record: Record<string, JsonValue>,
	key: string,
): TeammateCreateRequest["reasoning_effort"] {
	const value = record[key];
	if (value === undefined) return undefined;
	return enumValue(value, key, [
		"inherit",
		...MODEL_REASONING_EFFORTS,
	] as const);
}

function optionalPositiveInteger(
	record: Record<string, JsonValue>,
	key: string,
): number | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	return positiveIntegerValue(value, key);
}

function optionalStringArray(
	record: Record<string, JsonValue>,
	key: string,
): string[] | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	return stringArrayValue(value, key);
}

function optionalEnum<TValue extends string>(
	record: Record<string, JsonValue>,
	key: string,
	values: readonly TValue[],
	defaultValue: TValue,
): TValue {
	const value = record[key];
	if (value === undefined) return defaultValue;
	return enumValue(value, key, values);
}

function stringValue(value: JsonValue | undefined, label: string): string {
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	throw toolInputError(`${label} must be a non-empty string.`);
}

function positiveIntegerValue(
	value: JsonValue | undefined,
	label: string,
): number {
	if (typeof value === "number" && Number.isInteger(value) && value > 0) {
		return value;
	}
	throw toolInputError(`${label} must be a positive integer.`);
}

function stringArrayValue(
	value: JsonValue | undefined,
	label: string,
): string[] {
	if (
		Array.isArray(value) &&
		value.every((item) => typeof item === "string" && item.trim().length > 0)
	) {
		return value.map((item) => String(item).trim());
	}
	throw toolInputError(`${label} must be an array of non-empty strings.`);
}

function enumValue<TValue extends string>(
	value: JsonValue | undefined,
	label: string,
	values: readonly TValue[],
): TValue {
	if (typeof value === "string" && values.includes(value as TValue)) {
		return value as TValue;
	}
	throw toolInputError(`${label} must be one of ${values.join(", ")}.`);
}

/** Validates the authored shape and returns it normalized (tools / skills / mcpServers), so a wrong key never silently drops a restriction. */
function abilityRequestValue(value: JsonValue | undefined, path: string): JsonValue | undefined {
	if (value === undefined) return undefined;
	const parsed = parseTeammateDefaultAbilityRequest(value, path);
	if (!parsed.ok)
		throw new TrustedToolInputValidationError({ code: "tool_input_invalid", path: `$.${parsed.path}`, message: parsed.message });
	const writable = validateTeammateDefaultAbilityRequestForWrite(parsed.value, path);
	if (!writable.ok)
		throw new TrustedToolInputValidationError({ code: "tool_input_invalid", path: `$.${writable.path}`, message: writable.message });
	return parsed.value === undefined ? {} : (JSON.parse(JSON.stringify(parsed.value)) as JsonValue);
}
