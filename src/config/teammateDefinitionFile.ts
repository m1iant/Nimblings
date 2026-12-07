import { basename, resolve } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { type JsonValue, assertJsonSafe } from "../core";
import { TEAMMATE_ICON_IDS } from "../teammateIcons";
import { parseTeammateDefaultAbilityRequest } from "./teammateAbilityRequest";
import {
	type TeammateDefaultAbilityRequest,
	type TeammateDefinition,
	type TeammateDefinitionDraft,
	optionalStringField,
	stringField,
	buildTeammateDefinition,
} from "./teammateDefinition";
import type { ConfigDiagnostic } from "./configDiagnostic";

export function parseTeammateDefinitionFile(input: {
	projectRoot: string;
	filePath: string;
	text: string;
}):
	| {
			ok: true;
			definition: TeammateDefinition;
			diagnostics: ConfigDiagnostic[];
	  }
	| { ok: false; diagnostics: ConfigDiagnostic[] } {
	const sourcePath = resolve(input.filePath);
	const projectRoot = resolve(input.projectRoot);
	const frontmatter = splitFrontmatter(input.text);
	if (!frontmatter.ok)
		return { ok: false, diagnostics: [frontmatter.diagnostic] };

	let parsed: unknown;
	try {
		parsed = parseYaml(frontmatter.frontmatter);
	} catch (error) {
		return {
			ok: false,
			diagnostics: [
				{
					code: "teammate.frontmatter.invalid_yaml",
					message:
						error instanceof Error
							? error.message
							: "Invalid Teammate YAML frontmatter.",
					path: sourcePath,
				},
			],
		};
	}

	const draft = authoredFrontmatterToDraft(parsed, {
		prompt: frontmatter.body.trim(),
		sourcePath,
		projectRoot,
	});
	const icon = draft.draft.ui?.icon;
	if (typeof icon === "string" && /^[a-z][a-z0-9-]*$/.test(icon) && !TEAMMATE_ICON_IDS.includes(icon)) {
		// A removed avatar falls back to automatic selection without hiding the Teammate.
		delete draft.draft.ui?.icon;
	}
	const validated = buildTeammateDefinition(draft.draft);
	const diagnostics = [...draft.diagnostics, ...validated.diagnostics];
	if (basename(sourcePath, ".md") !== draft.draft.id) {
		diagnostics.push({
			code: "teammate.id.filename_mismatch",
			message: `Teammate id ${draft.draft.id} does not match filename ${basename(sourcePath)}.`,
			path: sourcePath,
			teammate_id: draft.draft.id,
		});
	}
	if (!validated.ok) return { ok: false, diagnostics };
	// A missing required field or a wrong default_ability_request shape keeps the file out of the
	// registry: loading it without the authored limits would silently widen what the Teammate may do.
	if (diagnostics.some((diagnostic) => diagnostic.code.endsWith("required") || diagnostic.code === "teammate.default_ability_request.invalid")) {
		return { ok: false, diagnostics };
	}
	return { ok: true, definition: validated.definition, diagnostics };
}

export function formatTeammateDefinitionFile(input: {
	definition: TeammateDefinitionDraft | TeammateDefinition;
}): string {
	const draft =
		"schemaVersion" in input.definition
			? definitionToDraft(input.definition)
			: input.definition;
	const frontmatter = {
		schema_version: 1,
		id: draft.id,
		name: draft.name,
		description: draft.description,
		...(draft.model ? { model: draft.model } : {}),
		...(draft.reasoningEffort
			? { reasoning_effort: draft.reasoningEffort }
			: {}),
		...(draft.maxTurns !== undefined ? { max_turns: draft.maxTurns } : {}),
		...(draft.tags ? { tags: draft.tags } : {}),
		...(draft.ui ? { ui: draft.ui } : {}),
		...(draft.defaultAbilityRequest
			? {
					default_ability_request: abilityToAuthored(
						draft.defaultAbilityRequest,
					),
				}
			: {}),
	};
	return `---\n${stringifyYaml(frontmatter).trimEnd()}\n---\n${draft.prompt.trim()}\n`;
}

function splitFrontmatter(
	text: string,
):
	| { ok: true; frontmatter: string; body: string }
	| { ok: false; diagnostic: ConfigDiagnostic } {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) {
		return {
			ok: false,
			diagnostic: {
				code: "teammate.frontmatter.missing",
				message: "Teammate file must start with YAML frontmatter.",
			},
		};
	}
	return { ok: true, frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

function authoredFrontmatterToDraft(
	value: unknown,
	input: { prompt: string; sourcePath: string; projectRoot: string },
): { draft: TeammateDefinitionDraft; diagnostics: ConfigDiagnostic[] } {
	const diagnostics: ConfigDiagnostic[] = [];
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		diagnostics.push({
			code: "teammate.frontmatter.not_object",
			message: "Teammate frontmatter must be an object.",
			path: input.sourcePath,
		});
		return {
			draft: {
				id: "",
				name: "",
				description: "",
				prompt: input.prompt,
				sourcePath: input.sourcePath,
				projectRoot: input.projectRoot,
			},
			diagnostics,
		};
	}
	const record = value as Record<string, unknown>;
	if (record.schema_version !== 1) {
		diagnostics.push({
			code: "teammate.schema_version.invalid",
			message: "Teammate schema_version must be 1.",
			path: input.sourcePath,
		});
	}
	const draft: TeammateDefinitionDraft = {
		id: stringField(record.id),
		name: stringField(record.name),
		description: stringField(record.description),
		prompt: input.prompt,
		sourcePath: input.sourcePath,
		projectRoot: input.projectRoot,
		model: optionalStringField(record.model),
		reasoningEffort: optionalStringField(record.reasoning_effort) as
			| TeammateDefinitionDraft["reasoningEffort"]
			| undefined,
		maxTurns: optionalNumberField(record.max_turns),
		tags: optionalStringArray(record.tags),
		ui: record.ui as TeammateDefinitionDraft["ui"],
		defaultAbilityRequest: optionalAbility(record.default_ability_request, diagnostics, input.sourcePath),
	};
	return { draft, diagnostics };
}

function optionalNumberField(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string");
}

/** A wrong shape (for example a RequestedAbilityPolicy's `toolIds`) is a diagnostic, never a silently unrestricted Teammate. */
function optionalAbility(
	value: unknown,
	diagnostics: ConfigDiagnostic[],
	sourcePath: string,
): TeammateDefaultAbilityRequest | undefined {
	const parsed = parseTeammateDefaultAbilityRequest(value);
	if (parsed.ok) return parsed.value;
	diagnostics.push({
		code: "teammate.default_ability_request.invalid",
		message: parsed.message,
		path: sourcePath,
	});
	return undefined;
}

function abilityToAuthored(value: TeammateDefaultAbilityRequest): JsonValue {
	return toJson({
		...(value.tools ? { tools: value.tools } : {}),
		...(value.skills ? { skills: value.skills } : {}),
		...(value.mcpServers ? { mcp_servers: value.mcpServers } : {}),
	});
}

export function definitionToDraft(
	definition: TeammateDefinition,
): TeammateDefinitionDraft {
	return {
		id: definition.id,
		name: definition.name,
		description: definition.description,
		prompt: definition.prompt,
		model: definition.model,
		reasoningEffort: definition.reasoningEffort,
		maxTurns: definition.maxTurns,
		tags: definition.tags,
		ui: definition.ui,
		defaultAbilityRequest: definition.defaultAbilityRequest,
		sourcePath: definition.sourcePath,
	};
}

function toJson(value: unknown): JsonValue {
	return assertJsonSafe(JSON.parse(JSON.stringify(value)));
}
