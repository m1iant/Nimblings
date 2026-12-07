import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	DEFAULT_IMAGE_API_BASE_URL,
	isConfigRecord,
	mcpServersSchema,
	redactedMcpServers,
	resolveImageGenerationConfig,
	resolveMcpServers,
	resolveProductModelRuntimeConfig,
	resolveSkillCaptainConfig,
	SETTINGS_FIELDS,
	validImageApiBaseUrl,
	validImageGenerationModel,
	type AuthoredModelRuntimeConfig,
	type SettingsFieldDefinition,
} from "../../config";
import type { SettingsValue } from "./settingsContracts";
import { SettingsServiceError } from "./settingsService";

export function validateField(
	field: SettingsFieldDefinition,
	value: unknown,
	projectRoot?: string,
): asserts value is SettingsValue {
	let valid: boolean;
	switch (field.type) {
		case "mcp_servers":
			valid = mcpServersSchema.safeParse(value).success;
			break;
		case "boolean":
			valid = typeof value === "boolean";
			break;
		case "number":
			valid =
				(value === null && field.allow_unlimited === true) ||
				(typeof value === "number" &&
				Number.isSafeInteger(value) &&
				value >= (field.min ?? 0) &&
				value <= (field.max ?? Number.MAX_SAFE_INTEGER));
			break;
		case "string_list":
			valid =
				Array.isArray(value) &&
				value.length <= 100 &&
				value.every(
					(item) =>
						typeof item === "string" &&
						item.trim().length > 0 &&
						item.length <= 4096,
				);
			break;
		case "select":
			valid = field.options?.some((option) => option.value === value) ?? false;
			break;
		default:
			valid =
				typeof value === "string" &&
				value.trim() === value &&
				value.length > 0 &&
				value.length <= 2048;
	}
	if (valid && field.key.endsWith("api_key_env"))
		valid =
			typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
	if (valid && field.key === "image_generation.api_base_url")
		valid = validImageApiBaseUrl(value);
	if (valid && field.key === "image_generation.model")
		valid = validImageGenerationModel(value);
	if (valid && field.key === "skills.roots" && projectRoot)
		valid =
			resolveSkillCaptainConfig({
				projectRoot,
				config: { roots: value as string[] },
			}).diagnostics.length === 0;
	if (!valid)
		throw new SettingsServiceError(400, `${field.label} has an invalid value.`);
}

export function safeFieldValue(
	field: SettingsFieldDefinition,
	value: unknown,
): SettingsValue | undefined {
	if (value === undefined || field.type === "secret") return undefined;
	if (field.type === "mcp_servers") return redactedMcpServers(value);
	try {
		validateField(field, value);
		return value;
	} catch {
		return undefined;
	}
}

export function validateEffective(
	value: Record<string, unknown>,
	projectRoot: string,
) {
	for (const field of SETTINGS_FIELDS) {
		const entry = getField(value, field.key);
		if (entry !== undefined) validateField(field, entry, projectRoot);
	}
	if (resolveMcpServers(value.mcp, projectRoot).diagnostics.length) throw new SettingsServiceError(400, "The effective MCP configuration is invalid.");
	const model = resolveProductModelRuntimeConfig(
		value.models as AuthoredModelRuntimeConfig | undefined,
	);
	if (!model.ok)
		throw new SettingsServiceError(
			400,
			"The effective model configuration is invalid. Configure every selected provider with a model and valid authentication settings.",
		);
	const images = resolveImageGenerationConfig(value.image_generation);
	if (images.diagnostics.length)
		throw new SettingsServiceError(
			400,
			"The effective image configuration is invalid.",
		);
	if (
		images.config.apiBaseUrl !== DEFAULT_IMAGE_API_BASE_URL &&
		(!model.config.providers.openai ||
			model.config.providers.openai.authSource === "codex_chatgpt")
	)
		throw new SettingsServiceError(
			400,
			"A custom image endpoint requires an OpenAI API Key.",
		);
}

export function resolvedSettingsValues(
	value: Record<string, unknown>,
): Record<string, unknown> {
	const result = structuredClone(value);
	for (const field of SETTINGS_FIELDS)
		if (
			getField(result, field.key) === undefined &&
			field.default_value !== undefined &&
			!field.key.startsWith("models.")
		)
			setField(result, field.key, field.type === "mcp_servers" ? [] : field.default_value);
	const resolved = resolveProductModelRuntimeConfig(
		value.models as AuthoredModelRuntimeConfig | undefined,
	);
	if (resolved.ok) {
		const models = resolved.config;
		setField(result, "models.default_provider_id", models.defaultProviderId);
		setField(result, "models.default_model_id", models.defaultModelId);
		for (const [id, provider] of Object.entries(models.providers)) {
			for (const [key, entry] of Object.entries({
				model_id: provider.modelId,
				auth_source: provider.authSource,
				api_key_env: provider.apiKeyEnv,
				api_key: provider.apiKey,
				reasoning_effort: provider.reasoningEffort,
			}))
				if (entry !== undefined)
					setField(result, `models.providers.${id}.${key}`, entry);
		}
		for (const [slot, selection] of Object.entries(models.selections)) {
			setField(result, `models.${slot}.provider_id`, selection.providerId);
			setField(result, `models.${slot}.model_id`, selection.modelId);
			const effort =
				selection.reasoningEffort ??
				models.providers[selection.providerId]?.reasoningEffort;
			if (effort !== undefined)
				setField(result, `models.${slot}.reasoning_effort`, effort);
		}
	}
	return result;
}

export function getField(value: unknown, key: string): unknown {
	for (const part of key.split(".")) {
		if (!isConfigRecord(value) || !Object.hasOwn(value, part)) return undefined;
		value = value[part];
	}
	return value;
}

export function setField(value: Record<string, unknown>, key: string, entry: unknown) {
	const parts = key.split(".");
	const leaf = parts.pop();
	if (!leaf) return;
	const parents: [Record<string, unknown>, string][] = [];
	let cursor = value;
	for (const part of parts) {
		if (!isConfigRecord(cursor[part])) {
			if (entry === undefined) return;
			cursor[part] = {};
		}
		parents.push([cursor, part]);
		cursor = cursor[part] as Record<string, unknown>;
	}
	if (entry === undefined) {
		delete cursor[leaf];
		for (const [parent, part] of parents.reverse()) {
			if (Object.keys(parent[part] as object).length) break;
			delete parent[part];
		}
	} else cursor[leaf] = structuredClone(entry);
}

export function scopeInfo(value: { path: string; exists: boolean; revision: string }) {
	return { path: value.path, exists: value.exists, revision: value.revision };
}

export function diskRevision(path: string) {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "ENOENT"
		)
			return "missing";
		return "unreadable";
	}
}
