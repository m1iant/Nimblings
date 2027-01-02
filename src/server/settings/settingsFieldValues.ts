import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	DEFAULT_IMAGE_API_BASE_URL,
	isConfigRecord,
	isSafeEndpointUrl,
	isSafeProxyUrl,
	isValidModelProxyId,
	mcpServersSchema,
	MODEL_PROXY_DIRECT,
	normalizeEndpointUrl,
	normalizeProxyUrl,
	redactedMcpServers,
	resolveImageGenerationConfig,
	resolveEnvKeyAdmission,
	resolveLocalOAuthAdmission,
	resolveMcpServers,
	resolveProductModelRuntimeConfig,
	resolveSkillCaptainConfig,
	SETTINGS_FIELDS,
	validImageApiBaseUrl,
	validImageGenerationModel,
	type AuthoredModelRuntimeConfig,
	type SettingsFieldDefinition,
} from "../../config";
import type {
	SettingsRevisions,
	SettingsSaveDTO,
	SettingsValue,
} from "./settingsContracts";
import { SettingsServiceError } from "./settingsService";

export function validateApply(value: unknown): SettingsRevisions {
	if (
		!isConfigRecord(value) ||
		Object.keys(value).some((key) => key !== "revisions") ||
		!isConfigRecord(value.revisions) ||
		Object.keys(value.revisions).length !== 2 ||
		!["global", "project"].every(
			(key) =>
				typeof (value.revisions as Record<string, unknown>)[key] === "string" &&
				((value.revisions as Record<string, string>)[key]?.length ?? 0) <= 128,
		)
	)
		throw new SettingsServiceError(
			400,
			"Provide the saved Global and Project revisions to apply.",
		);
	return value.revisions as SettingsRevisions;
}

export function validateSave(value: unknown): SettingsSaveDTO {
	if (
		!isConfigRecord(value) ||
		typeof value.revision !== "string" ||
		value.revision.length > 128 ||
		!Array.isArray(value.changes) ||
		value.changes.length < 1 ||
		value.changes.length > SETTINGS_FIELDS.length ||
		Object.keys(value).some((key) => key !== "revision" && key !== "changes")
	)
		throw new SettingsServiceError(
			400,
			"Provide a revision and a nonempty list of settings changes.",
		);
	const keys = new Set<string>();
	for (const change of value.changes) {
		if (
			!isConfigRecord(change) ||
			typeof change.key !== "string" ||
			keys.has(change.key) ||
			Object.keys(change).some(
				(key) => !["key", "value", "reset"].includes(key),
			) ||
			(change.reset === true
				? "value" in change
				: !("value" in change) || "reset" in change)
		)
			throw new SettingsServiceError(
				400,
				"Each settings field must occur once with a value or reset: true.",
			);
		keys.add(change.key);
	}
	return value as SettingsSaveDTO;
}

export function computeFieldCredentialStatus(input: {
	config: Record<string, unknown>;
	provider: string | undefined;
	globalConfig: Record<string, unknown>;
	globalConfigExists: boolean;
	allowHostDiscovery: boolean;
	readEnv: (name: string) => string | undefined;
}): "codex_login" | "claude_oauth" | "configured" | "not_set" {
	const prefix = `models.providers.${input.provider}`;
	const authSource = getField(input.config, `${prefix}.auth_source`);
	const localOauthDisabled =
		getField(input.config, `${prefix}.local_oauth_enabled`) === false;
	if (authSource === "unavailable") return "not_set";
	if (authSource === "codex_chatgpt") {
		if (
			localOauthDisabled ||
			!resolveLocalOAuthAdmission({
				providerId: "openai",
				globalConfig: input.globalConfig,
				effectiveConfig: input.config,
				globalConfigExists: input.globalConfigExists,
			}).admitted
		) {
			return "not_set";
		}
		return "codex_login";
	}
	if (authSource === "claude_oauth") {
		if (
			localOauthDisabled ||
			!resolveLocalOAuthAdmission({
				providerId: "anthropic",
				globalConfig: input.globalConfig,
				effectiveConfig: input.config,
				globalConfigExists: input.globalConfigExists,
			}).admitted
		) {
			return "not_set";
		}
		return "claude_oauth";
	}
	const key = getField(input.config, `${prefix}.api_key`);
	const env = getField(input.config, `${prefix}.api_key_env`);
	const baseUrl = getField(input.config, `${prefix}.base_url`);
	if (authSource === "api_key") {
		return typeof key === "string" && key.trim() ? "configured" : "not_set";
	}
	const envName = typeof env === "string" ? env.trim() : "";
	const envAllowed =
		input.allowHostDiscovery &&
		envName !== "" &&
		(input.provider === undefined ||
			resolveEnvKeyAdmission({
				providerId: input.provider,
				apiKeyEnv: envName,
				baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
				globalConfig: input.globalConfig,
			}).admitted);
	return (typeof key === "string" && key.trim()) ||
		(envAllowed && input.readEnv(envName)?.trim())
		? "configured"
		: "not_set";
}

export function redactedModelProxies(value: unknown): string {
	if (!Array.isArray(value)) return "[]";
	const items = value
		.filter((item): item is Record<string, unknown> => isConfigRecord(item))
		.map((item) => {
			const id = typeof item.id === "string" ? item.id : "";
			const label = typeof item.label === "string" ? item.label : undefined;
			const url = typeof item.url === "string" ? item.url : "";
			const username = typeof item.username === "string" ? item.username : undefined;
			const passwordSet = typeof item.password === "string" && item.password.length > 0;
			return {
				id,
				...(label !== undefined ? { label } : {}),
				url,
				...(username !== undefined ? { username } : {}),
				password_set: passwordSet,
			};
		});
	return JSON.stringify(items);
}

export function decodeModelProxiesEdit(
	raw: unknown,
	existing: unknown,
): Record<string, unknown>[] {
	const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!Array.isArray(parsed)) {
		throw new Error("Model proxies must be a JSON array.");
	}
	const allExistingIds = new Set<string>();
	const existingEntries = new Map<string, { password: string; url: string }>();
	if (Array.isArray(existing)) {
		for (const item of existing) {
			if (isConfigRecord(item) && typeof item.id === "string") {
				const trimmedId = item.id.trim();
				if (!isValidModelProxyId(trimmedId)) continue;
				allExistingIds.add(trimmedId);
				if (typeof item.password === "string" && item.password.length > 0) {
					const normalizedUrl =
						typeof item.url === "string" && isSafeProxyUrl(item.url.trim())
							? normalizeProxyUrl(item.url)
							: "";
					if (normalizedUrl) {
						existingEntries.set(trimmedId, {
							password: item.password,
							url: normalizedUrl,
						});
					}
				}
			}
		}
	}
	const seenIds = new Set<string>();
	const claimedPreviousIds = new Set<string>();
	const staged: {
		id: string;
		previousId?: string;
		item: Record<string, unknown>;
	}[] = [];

	for (const item of parsed) {
		if (!isConfigRecord(item)) {
			throw new Error("Each proxy must be an object.");
		}
		const id = typeof item.id === "string" ? item.id.trim() : "";
		if (!isValidModelProxyId(id)) {
			throw new Error(
				`Proxy id '${id || "(empty)"}' must be a valid slug and must not be reserved (such as '${MODEL_PROXY_DIRECT}', 'constructor', 'prototype', or '__proto__').`,
			);
		}
		if (seenIds.has(id)) {
			throw new Error(`Duplicate proxy id '${id}'.`);
		}
		seenIds.add(id);

		let previousId: string | undefined;
		if (item.previous_id !== undefined && item.previous_id !== null && item.previous_id !== "") {
			if (typeof item.previous_id !== "string") {
				throw new Error(`Invalid previous_id for proxy '${id}'.`);
			}
			const trimmedPrev = item.previous_id.trim();
			if (!isValidModelProxyId(trimmedPrev)) {
				throw new Error(`Invalid previous_id '${trimmedPrev}' for proxy '${id}'.`);
			}
			if (!allExistingIds.has(trimmedPrev)) {
				throw new Error(
					`Cannot rename proxy '${id}': previous_id '${trimmedPrev}' does not match any existing saved proxy.`,
				);
			}
			if (claimedPreviousIds.has(trimmedPrev)) {
				throw new Error(`Ambiguous proxy rename: multiple proxies reference previous_id '${trimmedPrev}'.`);
			}
			claimedPreviousIds.add(trimmedPrev);
			previousId = trimmedPrev;
		}
		staged.push({ id, previousId, item });
	}

	for (const entry of staged) {
		if (entry.previousId && entry.previousId !== entry.id && seenIds.has(entry.previousId)) {
			throw new Error(
				`Ambiguous proxy rename: '${entry.previousId}' cannot be renamed to '${entry.id}' while another proxy keeps id '${entry.previousId}'.`,
			);
		}
	}

	return staged.map(({ id, previousId, item }) => {
		const urlRaw = typeof item.url === "string" ? item.url.trim() : "";
		if (!urlRaw) throw new Error(`Proxy URL is required for proxy '${id}'.`);
		if (!isSafeProxyUrl(urlRaw)) {
			throw new Error(
				`Proxy URL for '${id}' must be a valid http, https, socks5, or socks5h URL without embedded credentials or path.`,
			);
		}
		const normalizedUrl = normalizeProxyUrl(urlRaw);
		const out: Record<string, unknown> = {
			id,
			...(typeof item.label === "string" && item.label.trim()
				? { label: item.label.trim() }
				: {}),
			url: normalizedUrl,
		};
		if (typeof item.username === "string" && item.username.trim()) {
			if (/[\0\r\n]/u.test(item.username)) {
				throw new Error(
					`Username for proxy '${id}' must not contain control characters or newlines.`,
				);
			}
			out.username = item.username.trim();
		}
		const clearPassword = item.clear_password === true;
		if (typeof item.password === "string" && item.password.length > 0) {
			if (/[\0\r\n]/u.test(item.password)) {
				throw new Error(
					`Password for proxy '${id}' must not contain control characters or newlines.`,
				);
			}
			out.password = item.password;
		} else if (!clearPassword) {
			const lookupId = previousId ?? id;
			const prior = existingEntries.get(lookupId);
			if (prior && prior.url === normalizedUrl) {
				out.password = prior.password;
			}
		}
		const protocol = new URL(normalizedUrl).protocol;
		if (protocol === "socks5:" || protocol === "socks5h:") {
			const username = typeof out.username === "string" ? out.username : undefined;
			const password = typeof out.password === "string" ? out.password : undefined;
			if (Boolean(username) !== Boolean(password)) {
				throw new Error(
					`SOCKS5 proxy '${id}' requires both username and password when authentication is enabled.`,
				);
			}
			if (
				(username && Buffer.byteLength(username, "utf8") > 255) ||
				(password && Buffer.byteLength(password, "utf8") > 255)
			) {
				throw new Error(
					`SOCKS5 proxy '${id}' username and password must each be at most 255 UTF-8 bytes.`,
				);
			}
		}
		return out;
	});
}

export function redactedCustomProviders(value: unknown): string {
	if (!Array.isArray(value)) return "[]";
	const items = value
		.filter((item): item is Record<string, unknown> => isConfigRecord(item))
		.map((item) => {
			const { api_key, ...rest } = item;
			return {
				...rest,
				api_key_set: typeof api_key === "string" && api_key.trim().length > 0,
			};
		});
	return JSON.stringify(items);
}

export function decodeCustomProvidersEdit(
	raw: unknown,
	existing: unknown,
): Record<string, unknown>[] {
	const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!Array.isArray(parsed)) {
		throw new Error("Custom providers must be a JSON array.");
	}
	const existingEntries = new Map<string, { apiKey: string; baseUrl: string }>();
	if (Array.isArray(existing)) {
		for (const item of existing) {
			if (
				isConfigRecord(item) &&
				typeof item.id === "string" &&
				typeof item.api_key === "string" &&
				item.api_key.trim()
			) {
				existingEntries.set(item.id, {
					apiKey: item.api_key,
					baseUrl:
						typeof item.base_url === "string"
							? normalizeEndpointUrl(item.base_url)
							: "",
				});
			}
		}
	}
	return parsed.map((item) => {
		if (!isConfigRecord(item)) {
			throw new Error("Each custom provider must be an object.");
		}
		const id = typeof item.id === "string" ? item.id.trim() : "";
		if (!id) throw new Error("Custom provider id is required.");
		const protocol =
			item.protocol === "anthropic_messages"
				? "anthropic_messages"
				: "openai_responses";
		const baseUrl = typeof item.base_url === "string" ? item.base_url.trim() : "";
		if (!baseUrl) throw new Error(`Base URL is required for provider '${id}'.`);
		if (!isSafeEndpointUrl(baseUrl)) {
			throw new Error(
				`Base URL for provider '${id}' must be a valid http(s) URL without embedded credentials or sensitive query parameters.`,
			);
		}
		const normalizedBaseUrl = normalizeEndpointUrl(baseUrl);
		const authSource = item.auth_source === "api_key" ? "api_key" : "api_key_env";
		const out: Record<string, unknown> = {
			id,
			...(typeof item.label === "string" && item.label.trim()
				? { label: item.label.trim() }
				: {}),
			protocol,
			base_url: normalizedBaseUrl,
			auth_source: authSource,
		};
		if (typeof item.api_key_env === "string" && item.api_key_env.trim()) {
			out.api_key_env = item.api_key_env.trim();
		}
		if (typeof item.default_model_id === "string" && item.default_model_id.trim()) {
			out.default_model_id = item.default_model_id.trim();
		}
		if (typeof item.proxy_id === "string" && item.proxy_id.trim()) {
			const proxyId = item.proxy_id.trim();
			if (proxyId !== MODEL_PROXY_DIRECT && !isValidModelProxyId(proxyId)) {
				throw new Error(`Invalid proxy id '${proxyId}' for provider '${id}'.`);
			}
			out.proxy_id = proxyId;
		}
		const clearKey = item.clear_api_key === true;
		if (typeof item.api_key === "string" && item.api_key.trim()) {
			if (/[\0\r\n]/u.test(item.api_key)) {
				throw new Error(
					`API key for provider '${id}' must not contain control characters or newlines.`,
				);
			}
			out.api_key = item.api_key.trim();
		} else if (!clearKey) {
			const prior = existingEntries.get(id);
			if (prior && prior.baseUrl === normalizedBaseUrl) {
				out.api_key = prior.apiKey;
			}
		}
		return out;
	});
}

export function decodeModelAliasesEdit(raw: unknown): Record<string, unknown>[] {
	const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!Array.isArray(parsed)) {
		throw new Error("Model aliases must be a JSON array.");
	}
	return parsed.map((item) => {
		if (!isConfigRecord(item)) throw new Error("Each alias must be an object.");
		const name = typeof item.name === "string" ? item.name.trim() : "";
		const providerId = typeof item.provider_id === "string" ? item.provider_id.trim() : "";
		const modelId = typeof item.model_id === "string" ? item.model_id.trim() : "";
		if (!name || !providerId || !modelId) {
			throw new Error("Each alias requires name, provider_id, and model_id.");
		}
		return {
			name,
			provider_id: providerId,
			model_id: modelId,
		};
	});
}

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
		case "custom_providers":
			valid = Array.isArray(value) || typeof value === "string";
			break;
		case "model_proxies":
			valid = Array.isArray(value) || typeof value === "string";
			break;
		case "model_aliases":
			valid = Array.isArray(value) || typeof value === "string";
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
			valid =
				(field.options?.some((option) => option.value === value) ?? false) ||
				(field.key.endsWith("provider_id") &&
					typeof value === "string" &&
					/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value));
			break;
		default:
			valid =
				typeof value === "string" &&
				value.trim() === value &&
				value.length > 0 &&
				value.length <= 2048 &&
				!/[\0\r\n]/u.test(value);
	}
	if (valid && field.key.endsWith("api_key_env"))
		valid =
			typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
	if (valid && field.key.endsWith(".base_url"))
		valid = typeof value === "string" && isSafeEndpointUrl(value);
	if (
		valid &&
		(field.key === "models.default_proxy_id" || field.key.endsWith(".proxy_id"))
	)
		valid =
			typeof value === "string" &&
			(value === MODEL_PROXY_DIRECT || isValidModelProxyId(value));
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
	if (field.type === "custom_providers") return redactedCustomProviders(value);
	if (field.type === "model_proxies") return redactedModelProxies(value);
	if (field.type === "model_aliases")
		return Array.isArray(value) ? JSON.stringify(value) : "[]";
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
	if (!model.ok) {
		const proxyDiagnostics = model.diagnostics.filter((diagnostic) =>
			diagnostic.code.startsWith("model_runtime.proxy"),
		);
		if (proxyDiagnostics.length > 0) {
			throw new SettingsServiceError(
				400,
				proxyDiagnostics
					.map((diagnostic) =>
						diagnostic.path
							? `${diagnostic.path}: ${diagnostic.message}`
							: diagnostic.message,
					)
					.join(" "),
			);
		}
		throw new SettingsServiceError(
			400,
			"The effective model configuration is invalid. Configure every selected provider with a model and valid authentication settings.",
		);
	}
	const images = resolveImageGenerationConfig(value.image_generation);
	if (images.diagnostics.length)
		throw new SettingsServiceError(
			400,
			"The effective image configuration is invalid.",
		);
	if (
		images.config.apiBaseUrl !== DEFAULT_IMAGE_API_BASE_URL &&
		(!model.config.providers.openai ||
			(model.config.providers.openai.authSource !== "api_key" &&
				model.config.providers.openai.authSource !== "api_key_env"))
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
			(!field.key.startsWith("models.") || field.key.endsWith(".local_oauth_enabled"))
		)
			setField(result, field.key, field.type === "mcp_servers" ? [] : field.default_value);
	const resolved = resolveProductModelRuntimeConfig(
		value.models as AuthoredModelRuntimeConfig | undefined,
	);
	if (resolved.ok) {
		const models = resolved.config;
		setField(result, "models.default_provider_id", models.defaultProviderId);
		setField(result, "models.default_model_id", models.defaultModelId);
		if (models.defaultProxyId !== undefined) {
			setField(result, "models.default_proxy_id", models.defaultProxyId);
		}
		for (const [id, provider] of Object.entries(models.providers)) {
			if (!provider) continue;
			for (const [key, entry] of Object.entries({
				model_id: provider.modelId,
				base_url: provider.baseUrl,
				auth_source: provider.authSource,
				local_oauth_enabled: provider.localOauthEnabled,
				...(provider.apiKeyEnv ? { api_key_env: provider.apiKeyEnv } : {}),
				api_key: provider.apiKey,
				reasoning_effort: provider.reasoningEffort,
				proxy_id: provider.proxyId,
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
		if (models.teammateDefault) {
			const td = models.teammateDefault;
			setField(result, "models.teammate_default.provider_id", td.providerId);
			setField(result, "models.teammate_default.model_id", td.modelId);
			const effort =
				td.reasoningEffort ?? models.providers[td.providerId]?.reasoningEffort;
			if (effort !== undefined)
				setField(result, "models.teammate_default.reasoning_effort", effort);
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
