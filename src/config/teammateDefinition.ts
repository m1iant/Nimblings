import { createHash } from "node:crypto";
import { basename, join, relative, resolve, sep } from "node:path";

import { sortedJson, type ModelReasoningEffort } from "../core";
import { MODEL_REASONING_EFFORTS } from "../core";
import { parseTeammateDefaultAbilityRequest } from "./teammateAbilityRequest";
import { parseTeammateUi } from "../teammateIcons";
import type { ConfigDiagnostic } from "./configDiagnostic";

export type TeammateReasoningEffort = "inherit" | ModelReasoningEffort;

export type TeammatePatternSet = {
	allow?: "*" | string[];
	deny?: string[];
};

export type TeammateDefaultAbilityRequest = {
	tools?: TeammatePatternSet;
	skills?: TeammatePatternSet;
	mcpServers?: TeammatePatternSet;
};

export type TeammateDefinition = {
	schemaVersion: 1;
	id: string;
	name: string;
	description: string;
	model?: "inherit" | string;
	reasoningEffort?: TeammateReasoningEffort;
	maxTurns?: number;
	tags?: string[];
	ui?: {
		color?: string;
		icon?: string;
	};
	defaultAbilityRequest?: TeammateDefaultAbilityRequest;
	prompt: string;
	sourcePath: string;
	projectRelativePath: string;
	definitionHash: string;
};

export type TeammateDefinitionDraft = {
	id: string;
	name: string;
	description: string;
	prompt: string;
	model?: "inherit" | string;
	reasoningEffort?: TeammateReasoningEffort;
	maxTurns?: number;
	tags?: string[];
	ui?: {
		color?: string;
		icon?: string;
	};
	defaultAbilityRequest?: TeammateDefaultAbilityRequest;
	sourcePath?: string;
	projectRoot?: string;
};

const TEAMMATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function buildTeammateDefinition(input: TeammateDefinitionDraft):
	| {
			ok: true;
			definition: TeammateDefinition;
			diagnostics: ConfigDiagnostic[];
	  }
	| { ok: false; diagnostics: ConfigDiagnostic[] } {
	const diagnostics: ConfigDiagnostic[] = [];
	const id = requiredString(input.id, "teammate.id.required", diagnostics);
	const name = requiredString(
		input.name,
		"teammate.name.required",
		diagnostics,
	);
	const description = requiredString(
		input.description,
		"teammate.description.required",
		diagnostics,
	);
	const prompt = requiredString(
		input.prompt,
		"teammate.prompt.required",
		diagnostics,
	);
	if (id && !TEAMMATE_ID_PATTERN.test(id)) {
		diagnostics.push({
			code: "teammate.id.invalid",
			message: "Teammate id must be ASCII alphanumeric plus _ or -.",
			teammate_id: id,
		});
	}
	if (input.reasoningEffort && !isReasoningEffort(input.reasoningEffort)) {
		diagnostics.push({
			code: "teammate.reasoning_effort.invalid",
			message: "Teammate reasoning effort is invalid.",
			teammate_id: id,
		});
	}
	if (
		input.maxTurns !== undefined &&
		(!Number.isInteger(input.maxTurns) || input.maxTurns <= 0)
	) {
		diagnostics.push({
			code: "teammate.max_turns.invalid",
			message: "Teammate maxTurns must be a positive integer.",
			teammate_id: id,
		});
	}
	if (input.tags && !input.tags.every((tag) => tag.trim().length > 0)) {
		diagnostics.push({
			code: "teammate.tags.invalid",
			message: "Teammate tags must be non-empty strings.",
			teammate_id: id,
		});
	}
	const ability = parseTeammateDefaultAbilityRequest(input.defaultAbilityRequest);
	const ui = parseTeammateUi(input.ui);
	if (!ui.ok) diagnostics.push({ code: ui.code, message: ui.message, teammate_id: id });
	if (!ability.ok) {
		diagnostics.push({
			code: "teammate.default_ability_request.invalid",
			message: ability.message,
			teammate_id: id,
		});
	}
	if (diagnostics.length > 0 || !id || !name || !description || !prompt) {
		return { ok: false, diagnostics };
	}

	const projectRoot = input.projectRoot ? resolve(input.projectRoot) : "";
	const sourcePath = input.sourcePath
		? resolve(input.sourcePath)
		: projectRoot
			? defaultTeammatePath(projectRoot, id)
			: `${id}.md`;
	const projectRelativePath = projectRoot
		? normalizePath(relative(projectRoot, sourcePath))
		: basename(sourcePath);
	const model = optionalStringField(input.model);
	const withoutHash = {
		schemaVersion: 1 as const,
		id,
		name,
		description,
		...(model ? { model } : {}),
		...(input.reasoningEffort
			? { reasoningEffort: input.reasoningEffort }
			: {}),
		...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
		...(input.tags ? { tags: input.tags } : {}),
		...(ui.ok && ui.value ? { ui: ui.value } : {}),
		...(ability.ok && ability.value ? { defaultAbilityRequest: ability.value } : {}),
		prompt,
		sourcePath,
		projectRelativePath,
	};
	const definition: TeammateDefinition = {
		...withoutHash,
		definitionHash: computeTeammateDefinitionHash(withoutHash),
	};
	return { ok: true, definition, diagnostics: [] };
}

export function computeTeammateDefinitionHash(
	definition: Omit<TeammateDefinition, "definitionHash">,
): string {
	const hashInput = {
		schemaVersion: definition.schemaVersion,
		id: definition.id,
		name: definition.name,
		description: definition.description,
		model: definition.model,
		reasoningEffort: definition.reasoningEffort,
		maxTurns: definition.maxTurns,
		tags: definition.tags,
		ui: definition.ui,
		defaultAbilityRequest: definition.defaultAbilityRequest,
		prompt: definition.prompt,
	};
	return createHash("sha256").update(sortedJson(hashInput)).digest("hex");
}

function requiredString(
	value: string | undefined,
	code: string,
	diagnostics: ConfigDiagnostic[],
): string | undefined {
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	diagnostics.push({ code, message: code });
	return undefined;
}

export function stringField(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function optionalStringField(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;
}

function defaultTeammatePath(projectRoot: string, id: string): string {
	return join(projectRoot, ".nimblings", "teammates", `${id}.md`);
}

export function teammateNameKey(name: string): string {
	return name.trim().normalize("NFKC").toLowerCase();
}

function normalizePath(path: string): string {
	return path.split(sep).join("/");
}

function isReasoningEffort(value: string): boolean {
	return value === "inherit" || (MODEL_REASONING_EFFORTS as readonly string[]).includes(value);
}
