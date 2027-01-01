import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { ConfigDiagnostic } from "./configDiagnostic";
import { WORKSPACE_ID_PATTERN } from "./workspaceIndex";

export type McpServerCredentials = {
	env?: Record<string, string>;
	headers?: Record<string, string>;
};

export type ProviderTargetBinding = {
	base_url: string;
};

export type ProxyTargetBinding = {
	url: string;
};

export type McpServerTargetBinding =
	| {
			kind: "stdio";
			command: string;
			args: string[];
			cwd: string;
	  }
	| {
			kind: "streamable_http";
			url: string;
	  };

export type ScopedCredentialTargets = {
	providers?: Record<string, ProviderTargetBinding>;
	custom_providers?: Record<string, ProviderTargetBinding>;
	proxies?: Record<string, ProxyTargetBinding>;
	mcp_servers?: Record<string, McpServerTargetBinding>;
};

export type ScopedCredentials = {
	providers?: Record<string, string>;
	custom_providers?: Record<string, string>;
	proxies?: Record<string, string>;
	mcp_servers?: Record<string, McpServerCredentials>;
	targets?: ScopedCredentialTargets;
};

export type CredentialsStoreRecord = {
	version: 1;
	global?: ScopedCredentials;
	workspaces?: Record<string, ScopedCredentials>;
};

export type CredentialsFileReadResult = {
	path: string;
	exists: boolean;
	revision: string;
	value: CredentialsStoreRecord | undefined;
	diagnostics: ConfigDiagnostic[];
};

const ENV_PLACEHOLDER_VALUE =
	/^(?:(?:Bearer|Basic)\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u;
const ENV_PLACEHOLDER_EXACT = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u;
const SECRET_CONTROL_CHARS = /[\0\r\n]/u;
const SECRET_QUERY_KEY_PATTERN =
	/(?:^|[_-])(key|apikey|token|secret|password|passwd|auth|bearer|credential|sig|signature)$/i;
const SECRET_CLI_FLAG_INLINE =
	/^--?(?:[a-z0-9_-]*[_-])?(?:api[-_]?key|apikey|token|secret|password|passwd|auth[-_]?token|access[-_]?token|bearer|credential)=(.+)$/i;
const SECRET_CLI_FLAG_NAME =
	/^--?(?:[a-z0-9_-]*[_-])?(?:api[-_]?key|apikey|token|secret|password|passwd|auth[-_]?token|access[-_]?token|bearer|credential)$/i;
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCK_RETRY_MIN_MS = 10;
const LOCK_RETRY_MAX_MS = 100;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const OWNER_FILE_PATTERN = /^owner-([0-9a-f]{24})\.json$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeMapKey(key: string): boolean {
	return key.length > 0 && !RESERVED_OBJECT_KEYS.has(key);
}

function makeNullProtoMap<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

function toPlainSortedRecord<T>(map: Record<string, T>): Record<string, T> {
	const out: Record<string, T> = {};
	for (const key of Object.keys(map).sort()) {
		if (!isSafeMapKey(key)) continue;
		Object.defineProperty(out, key, {
			value: map[key],
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out;
}

export function normalizeEndpointUrl(value: string): string {
	return value.trim().replace(/\/+$/g, "");
}

export function normalizeMcpStdioCwd(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) return ".";
	const normalized = normalize(value);
	return normalized === "" ? "." : normalized;
}

/** Recursively detects reserved prototype-polluting object keys anywhere in a parsed config object. */
export function findForbiddenConfigKeys(
	record: unknown,
	prefix = "",
): string[] {
	const paths: string[] = [];
	if (Array.isArray(record)) {
		for (let i = 0; i < record.length; i++) {
			paths.push(...findForbiddenConfigKeys(record[i], `${prefix}[${i}]`));
		}
		return paths;
	}
	if (!isRecord(record)) return paths;
	for (const [key, value] of Object.entries(record)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (RESERVED_OBJECT_KEYS.has(key)) {
			paths.push(path);
			continue;
		}
		paths.push(...findForbiddenConfigKeys(value, path));
	}
	return paths;
}

/** Strips reserved prototype-polluting keys recursively from a config record. */
export function stripForbiddenConfigKeys<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => stripForbiddenConfigKeys(item)) as T;
	}
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (RESERVED_OBJECT_KEYS.has(key)) continue;
		Object.defineProperty(out, key, {
			value: stripForbiddenConfigKeys(entry),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out as T;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/** Rejects http(s) URLs carrying userinfo credentials, fragments, or literal sensitive query params. */
export function isSafeEndpointUrl(
	value: string,
	options: { allowEnvPlaceholderQuery?: boolean } = {},
): boolean {
	if (typeof value !== "string" || value.length === 0 || SECRET_CONTROL_CHARS.test(value)) {
		return false;
	}
	try {
		const url = new URL(value);
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			!url.hostname ||
			url.username ||
			url.password ||
			url.hash
		) {
			return false;
		}
		for (const [paramKey, paramValue] of url.searchParams.entries()) {
			if (
				SECRET_QUERY_KEY_PATTERN.test(paramKey) &&
				paramValue.length > 0 &&
				(!options.allowEnvPlaceholderQuery || !ENV_PLACEHOLDER_EXACT.test(paramValue))
			) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const MODEL_PROXY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidModelProxyId(id: string): boolean {
	return (
		typeof id === "string" &&
		MODEL_PROXY_ID_PATTERN.test(id) &&
		id.toLowerCase() !== "direct" &&
		isSafeMapKey(id)
	);
}

export function defaultPortForProxyProtocol(protocol: string): number {
	if (protocol === "https:") return 443;
	if (protocol === "http:") return 80;
	return 1080;
}

/** Rejects proxy URLs with unsupported schemes, embedded credentials, paths, query strings, or fragments. */
export function isSafeProxyUrl(value: string): boolean {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.trim() !== value ||
		/\s/u.test(value) ||
		value.includes("@") ||
		SECRET_CONTROL_CHARS.test(value) ||
		!/^(?:http|https|socks5|socks5h):\/\//i.test(value)
	) {
		return false;
	}
	try {
		const url = new URL(value);
		if (
			!SUPPORTED_PROXY_PROTOCOLS.has(url.protocol) ||
			!url.hostname ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			(url.pathname !== "" && url.pathname !== "/")
		) {
			return false;
		}
		if (url.port) {
			const port = Number(url.port);
			if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

export function normalizeProxyUrl(value: string): string {
	const trimmed = value.trim();
	if (!isSafeProxyUrl(trimmed)) return trimmed.replace(/\/+$/g, "");
	const url = new URL(trimmed);
	const port = url.port ? Number(url.port) : defaultPortForProxyProtocol(url.protocol);
	return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

/** Pure ${ENV_VAR} (or Bearer/Basic ${ENV_VAR}) references are shareable non-secret templates. */
export function isMcpEnvPlaceholderValue(value: string): boolean {
	return ENV_PLACEHOLDER_VALUE.test(value.trim());
}

/** Returns indices of MCP stdio CLI args containing literal secret flags or embedded-credential URLs. */
export function findPlaintextSecretCliArgIndices(args: readonly unknown[]): number[] {
	const indices: number[] = [];
	const seen = new Set<number>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (typeof arg !== "string") continue;
		const trimmed = arg.trim();
		const inlineMatch = SECRET_CLI_FLAG_INLINE.exec(trimmed);
		if (inlineMatch) {
			const val = inlineMatch[1]?.trim() ?? "";
			if (val.length > 0 && !isMcpEnvPlaceholderValue(val)) {
				if (!seen.has(i)) {
					seen.add(i);
					indices.push(i);
				}
			}
			continue;
		}
		if (SECRET_CLI_FLAG_NAME.test(trimmed)) {
			const next = args[i + 1];
			if (typeof next === "string") {
				const nextTrimmed = next.trim();
				if (
					nextTrimmed.length > 0 &&
					!nextTrimmed.startsWith("-") &&
					!isMcpEnvPlaceholderValue(nextTrimmed)
				) {
					if (!seen.has(i + 1)) {
						seen.add(i + 1);
						indices.push(i + 1);
					}
					i++;
				}
			}
			continue;
		}
		if (/^https?:\/\//i.test(trimmed) && !isSafeEndpointUrl(trimmed, { allowEnvPlaceholderQuery: true })) {
			if (!seen.has(i)) {
				seen.add(i);
				indices.push(i);
			}
		}
	}
	return indices;
}

export function isSafeMcpArgList(args: readonly string[]): boolean {
	return findPlaintextSecretCliArgIndices(args).length === 0;
}

/** Returns field paths of every plaintext secret found in a config object. */
export function findPlaintextSecrets(record: Record<string, unknown>): string[] {
	const paths: string[] = [];
	const models = record.models;
	if (isRecord(models)) {
		if (isRecord(models.providers)) {
			for (const [providerId, providerValue] of Object.entries(models.providers)) {
				if (!isSafeMapKey(providerId)) {
					paths.push(`models.providers.${providerId}`);
					continue;
				}
				if (!isRecord(providerValue)) continue;
				if (Object.hasOwn(providerValue, "api_key")) {
					paths.push(`models.providers.${providerId}.api_key`);
				}
				if (
					typeof providerValue.base_url === "string" &&
					providerValue.base_url.trim().length > 0 &&
					!isSafeEndpointUrl(providerValue.base_url.trim())
				) {
					paths.push(`models.providers.${providerId}.base_url`);
				}
			}
		}
		if (Array.isArray(models.custom_providers)) {
			for (let i = 0; i < models.custom_providers.length; i++) {
				const item = models.custom_providers[i];
				if (!isRecord(item)) continue;
				if (Object.hasOwn(item, "api_key")) {
					paths.push(`models.custom_providers[${i}].api_key`);
				}
				if (
					typeof item.base_url === "string" &&
					item.base_url.trim().length > 0 &&
					!isSafeEndpointUrl(item.base_url.trim())
				) {
					paths.push(`models.custom_providers[${i}].base_url`);
				}
			}
		}
		if (Array.isArray(models.proxies)) {
			for (let i = 0; i < models.proxies.length; i++) {
				const item = models.proxies[i];
				if (!isRecord(item)) continue;
				if (Object.hasOwn(item, "password")) {
					paths.push(`models.proxies[${i}].password`);
				}
				if (
					typeof item.url === "string" &&
					item.url.trim().length > 0 &&
					!isSafeProxyUrl(item.url.trim())
				) {
					paths.push(`models.proxies[${i}].url`);
				}
			}
		}
	}
	const mcp = record.mcp;
	if (isRecord(mcp) && Array.isArray(mcp.servers)) {
		for (let i = 0; i < mcp.servers.length; i++) {
			const server = mcp.servers[i];
			if (!isRecord(server) || !isRecord(server.transport)) continue;
			const transport = server.transport;
			if (transport.kind === "stdio") {
				if (isRecord(transport.env)) {
					for (const [envKey, envValue] of Object.entries(transport.env)) {
						if (
							!isSafeMapKey(envKey) ||
							typeof envValue !== "string" ||
							!isMcpEnvPlaceholderValue(envValue)
						) {
							paths.push(`mcp.servers[${i}].transport.env.${envKey}`);
						}
					}
				}
				if (Array.isArray(transport.args)) {
					for (const argIndex of findPlaintextSecretCliArgIndices(transport.args)) {
						paths.push(`mcp.servers[${i}].transport.args[${argIndex}]`);
					}
				}
			} else if (transport.kind === "streamable_http") {
				if (
					typeof transport.url === "string" &&
					transport.url.trim().length > 0 &&
					!isSafeEndpointUrl(transport.url.trim(), { allowEnvPlaceholderQuery: true })
				) {
					paths.push(`mcp.servers[${i}].transport.url`);
				}
				if (isRecord(transport.headers)) {
					for (const [headerKey, headerValue] of Object.entries(transport.headers)) {
						if (
							!isSafeMapKey(headerKey) ||
							typeof headerValue !== "string" ||
							!isMcpEnvPlaceholderValue(headerValue)
						) {
							paths.push(`mcp.servers[${i}].transport.headers.${headerKey}`);
						}
					}
				}
			}
		}
	}
	return paths;
}

/** Splits plaintext secrets out of a config object, recording target bindings for safe hydration. */
export function extractSecretsFromConfig(record: Record<string, unknown>): {
	cleanConfig: Record<string, unknown>;
	credentials: ScopedCredentials;
} {
	const clean = structuredClone(record);
	const providers = makeNullProtoMap<string>();
	const customProviders = makeNullProtoMap<string>();
	const proxies = makeNullProtoMap<string>();
	const mcpServers = makeNullProtoMap<McpServerCredentials>();
	const providerTargets = makeNullProtoMap<ProviderTargetBinding>();
	const customTargets = makeNullProtoMap<ProviderTargetBinding>();
	const proxyTargets = makeNullProtoMap<ProxyTargetBinding>();
	const mcpTargets = makeNullProtoMap<McpServerTargetBinding>();

	if (isRecord(clean.models)) {
		if (isRecord(clean.models.providers)) {
			for (const [providerId, providerValue] of Object.entries(
				clean.models.providers,
			)) {
				if (!isSafeMapKey(providerId)) {
					delete clean.models.providers[providerId];
					continue;
				}
				if (!isRecord(providerValue)) continue;
				const rawBaseUrl =
					typeof providerValue.base_url === "string"
						? providerValue.base_url.trim()
						: "";
				if (rawBaseUrl.length > 0 && !isSafeEndpointUrl(rawBaseUrl)) {
					delete providerValue.base_url;
				}
				if (Object.hasOwn(providerValue, "api_key")) {
					const rawKey = providerValue.api_key;
					if (typeof rawKey === "string" && rawKey.trim().length > 0) {
						providers[providerId] = rawKey.trim();
						const boundBaseUrl =
							typeof providerValue.base_url === "string"
								? normalizeEndpointUrl(providerValue.base_url)
								: "";
						providerTargets[providerId] = { base_url: boundBaseUrl };
					}
					delete providerValue.api_key;
				}
				if (Object.keys(providerValue).length === 0) {
					delete clean.models.providers[providerId];
				}
			}
			if (Object.keys(clean.models.providers).length === 0) {
				delete clean.models.providers;
			}
		}
		if (Array.isArray(clean.models.custom_providers)) {
			for (const item of clean.models.custom_providers) {
				if (!isRecord(item)) continue;
				const id = typeof item.id === "string" ? item.id.trim() : "";
				const rawBaseUrl =
					typeof item.base_url === "string" ? item.base_url.trim() : "";
				if (rawBaseUrl.length > 0 && !isSafeEndpointUrl(rawBaseUrl)) {
					delete item.base_url;
				}
				if (Object.hasOwn(item, "api_key")) {
					const rawKey = item.api_key;
					if (
						isSafeMapKey(id) &&
						typeof rawKey === "string" &&
						rawKey.trim().length > 0
					) {
						customProviders[id] = rawKey.trim();
						const boundBaseUrl =
							typeof item.base_url === "string"
								? normalizeEndpointUrl(item.base_url)
								: "";
						if (boundBaseUrl) {
							customTargets[id] = { base_url: boundBaseUrl };
						}
					}
					delete item.api_key;
				}
			}
		}
		if (Array.isArray(clean.models.proxies)) {
			for (const item of clean.models.proxies) {
				if (!isRecord(item)) continue;
				const id = typeof item.id === "string" ? item.id.trim() : "";
				const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
				if (rawUrl.length > 0 && !isSafeProxyUrl(rawUrl)) {
					delete item.url;
				}
				if (Object.hasOwn(item, "password")) {
					const rawPassword = item.password;
					const boundUrl =
						typeof item.url === "string" && isSafeProxyUrl(item.url.trim())
							? normalizeProxyUrl(item.url)
							: "";
					if (
						isValidModelProxyId(id) &&
						boundUrl.length > 0 &&
						typeof rawPassword === "string" &&
						rawPassword.length > 0 &&
						!SECRET_CONTROL_CHARS.test(rawPassword)
					) {
						proxies[id] = rawPassword;
						proxyTargets[id] = { url: boundUrl };
					}
					delete item.password;
				}
			}
		}
		if (Object.keys(clean.models).length === 0) {
			delete clean.models;
		}
	}

	if (isRecord(clean.mcp) && Array.isArray(clean.mcp.servers)) {
		for (const server of clean.mcp.servers) {
			if (!isRecord(server) || !isRecord(server.transport)) continue;
			const serverId =
				typeof server.server_id === "string" ? server.server_id.trim() : "";
			const transport = server.transport;
			if (transport.kind === "stdio") {
				if (Array.isArray(transport.args)) {
					const badArgs = new Set(findPlaintextSecretCliArgIndices(transport.args));
					if (badArgs.size > 0) {
						transport.args = transport.args.filter((_, idx) => !badArgs.has(idx));
					}
				}
				if (isRecord(transport.env)) {
					const secretEnv = makeNullProtoMap<string>();
					for (const [envKey, envValue] of Object.entries(transport.env)) {
						if (!isSafeMapKey(envKey)) {
							delete transport.env[envKey];
							continue;
						}
						if (typeof envValue === "string" && isMcpEnvPlaceholderValue(envValue)) {
							continue;
						}
						if (isSafeMapKey(serverId) && typeof envValue === "string") {
							secretEnv[envKey] = envValue;
						}
						delete transport.env[envKey];
					}
					if (Object.keys(transport.env).length === 0) {
						delete transport.env;
					}
					if (isSafeMapKey(serverId) && Object.keys(secretEnv).length > 0) {
						mcpServers[serverId] = {
							...mcpServers[serverId],
							env: toPlainSortedRecord(secretEnv),
						};
						if (typeof transport.command === "string" && transport.command.trim()) {
							const boundArgs = Array.isArray(transport.args)
								? transport.args.filter((a): a is string => typeof a === "string")
								: [];
							mcpTargets[serverId] = {
								kind: "stdio",
								command: transport.command,
								args: boundArgs,
								cwd: normalizeMcpStdioCwd(transport.cwd),
							};
						}
					}
				}
			} else if (transport.kind === "streamable_http") {
				const rawUrl =
					typeof transport.url === "string" ? transport.url.trim() : "";
				if (
					rawUrl.length > 0 &&
					!isSafeEndpointUrl(rawUrl, { allowEnvPlaceholderQuery: true })
				) {
					delete transport.url;
				}
				if (isRecord(transport.headers)) {
					const secretHeaders = makeNullProtoMap<string>();
					for (const [headerKey, headerValue] of Object.entries(
						transport.headers,
					)) {
						if (!isSafeMapKey(headerKey)) {
							delete transport.headers[headerKey];
							continue;
						}
						if (
							typeof headerValue === "string" &&
							isMcpEnvPlaceholderValue(headerValue)
						) {
							continue;
						}
						if (isSafeMapKey(serverId) && typeof headerValue === "string") {
							secretHeaders[headerKey] = headerValue;
						}
						delete transport.headers[headerKey];
					}
					if (Object.keys(transport.headers).length === 0) {
						delete transport.headers;
					}
					if (isSafeMapKey(serverId) && Object.keys(secretHeaders).length > 0) {
						mcpServers[serverId] = {
							...mcpServers[serverId],
							headers: toPlainSortedRecord(secretHeaders),
						};
						if (typeof transport.url === "string" && transport.url.trim()) {
							mcpTargets[serverId] = {
								kind: "streamable_http",
								url: normalizeEndpointUrl(transport.url),
							};
						}
					}
				}
			}
		}
	}

	const targets: ScopedCredentialTargets = {};
	if (Object.keys(providerTargets).length > 0) {
		targets.providers = toPlainSortedRecord(providerTargets);
	}
	if (Object.keys(customTargets).length > 0) {
		targets.custom_providers = toPlainSortedRecord(customTargets);
	}
	if (Object.keys(proxyTargets).length > 0) {
		targets.proxies = toPlainSortedRecord(proxyTargets);
	}
	if (Object.keys(mcpTargets).length > 0) {
		targets.mcp_servers = toPlainSortedRecord(mcpTargets);
	}

	return {
		cleanConfig: clean,
		credentials: pruneScopedCredentials({
			providers: toPlainSortedRecord(providers),
			custom_providers: toPlainSortedRecord(customProviders),
			proxies: toPlainSortedRecord(proxies),
			mcp_servers: toPlainSortedRecord(mcpServers),
			targets,
		}),
	};
}

/** Strips all plaintext secrets from a config object without keeping them. */
export function stripPlaintextSecrets(
	record: Record<string, unknown>,
): Record<string, unknown> {
	return extractSecretsFromConfig(record).cleanConfig;
}

/**
 * Hydrates scoped credentials into a cloned config layer in memory, enforcing
 * target bindings so changed endpoints/commands never receive an old secret.
 */
export function applyScopedCredentials(
	record: Record<string, unknown>,
	credentials: ScopedCredentials | undefined,
): Record<string, unknown> {
	const result = structuredClone(record);
	if (!credentials || isScopedCredentialsEmpty(credentials)) return result;

	if (credentials.providers && Object.keys(credentials.providers).length > 0) {
		for (const [providerId, apiKey] of Object.entries(credentials.providers)) {
			if (!isSafeMapKey(providerId)) continue;
			const existingModels = isRecord(result.models) ? result.models : undefined;
			const existingProviders =
				existingModels && isRecord(existingModels.providers)
					? existingModels.providers
					: undefined;
			const existingProvider =
				existingProviders && isRecord(existingProviders[providerId])
					? (existingProviders[providerId] as Record<string, unknown>)
					: undefined;
			const boundTarget = credentials.targets?.providers?.[providerId];
			if (boundTarget !== undefined) {
				const currentBaseUrl =
					existingProvider && typeof existingProvider.base_url === "string"
						? normalizeEndpointUrl(existingProvider.base_url)
						: "";
				if (currentBaseUrl !== boundTarget.base_url) {
					continue;
				}
			}
			if (!isRecord(result.models)) result.models = {};
			const models = result.models as Record<string, unknown>;
			if (!isRecord(models.providers)) models.providers = {};
			const providers = models.providers as Record<string, unknown>;
			providers[providerId] = { ...(existingProvider ?? {}), api_key: apiKey };
		}
	}

	if (
		credentials.custom_providers &&
		isRecord(result.models) &&
		Array.isArray(result.models.custom_providers)
	) {
		for (const item of result.models.custom_providers) {
			if (!isRecord(item) || typeof item.id !== "string") continue;
			const id = item.id.trim();
			if (!isSafeMapKey(id)) continue;
			if (!Object.hasOwn(credentials.custom_providers, id)) continue;
			const key = credentials.custom_providers[id];
			if (key === undefined) continue;
			const boundTarget = credentials.targets?.custom_providers?.[id];
			if (boundTarget !== undefined) {
				const currentBaseUrl =
					typeof item.base_url === "string"
						? normalizeEndpointUrl(item.base_url)
						: "";
				if (currentBaseUrl !== boundTarget.base_url) {
					continue;
				}
			}
			item.api_key = key;
		}
	}

	if (
		credentials.proxies &&
		isRecord(result.models) &&
		Array.isArray(result.models.proxies)
	) {
		for (const item of result.models.proxies) {
			if (!isRecord(item) || typeof item.id !== "string") continue;
			const id = item.id.trim();
			if (!isValidModelProxyId(id)) continue;
			if (!Object.hasOwn(credentials.proxies, id)) continue;
			const password = credentials.proxies[id];
			if (password === undefined) continue;
			const boundTarget = credentials.targets?.proxies?.[id];
			if (
				!boundTarget ||
				typeof boundTarget.url !== "string" ||
				!isSafeProxyUrl(boundTarget.url.trim())
			) {
				continue;
			}
			const currentUrl =
				typeof item.url === "string" && isSafeProxyUrl(item.url.trim())
					? normalizeProxyUrl(item.url)
					: "";
			if (!currentUrl || currentUrl !== normalizeProxyUrl(boundTarget.url)) {
				continue;
			}
			item.password = password;
		}
	}

	if (
		credentials.mcp_servers &&
		isRecord(result.mcp) &&
		Array.isArray(result.mcp.servers)
	) {
		for (const server of result.mcp.servers) {
			if (
				!isRecord(server) ||
				typeof server.server_id !== "string" ||
				!isRecord(server.transport)
			) {
				continue;
			}
			const serverId = server.server_id.trim();
			if (!isSafeMapKey(serverId)) continue;
			if (!Object.hasOwn(credentials.mcp_servers, serverId)) continue;
			const serverCreds = credentials.mcp_servers[serverId];
			if (!serverCreds) continue;
			const transport = server.transport;
			const boundTarget = credentials.targets?.mcp_servers?.[serverId];
			if (
				transport.kind === "stdio" &&
				serverCreds.env &&
				Object.keys(serverCreds.env).length > 0
			) {
				if (boundTarget !== undefined) {
					const currentCommand =
						typeof transport.command === "string" ? transport.command : "";
					const currentArgs = Array.isArray(transport.args)
						? transport.args.filter((a): a is string => typeof a === "string")
						: [];
					const currentCwd = normalizeMcpStdioCwd(transport.cwd);
					if (
						boundTarget.kind !== "stdio" ||
						currentCommand !== boundTarget.command ||
						!stringArraysEqual(currentArgs, boundTarget.args) ||
						currentCwd !== boundTarget.cwd
					) {
						continue;
					}
				}
				const existingEnv = isRecord(transport.env)
					? (transport.env as Record<string, unknown>)
					: {};
				transport.env = { ...existingEnv, ...serverCreds.env };
			} else if (
				transport.kind === "streamable_http" &&
				serverCreds.headers &&
				Object.keys(serverCreds.headers).length > 0
			) {
				if (boundTarget !== undefined) {
					const currentUrl =
						typeof transport.url === "string"
							? normalizeEndpointUrl(transport.url)
							: "";
					if (
						boundTarget.kind !== "streamable_http" ||
						currentUrl !== boundTarget.url
					) {
						continue;
					}
				}
				const existingHeaders = isRecord(transport.headers)
					? (transport.headers as Record<string, unknown>)
					: {};
				transport.headers = { ...existingHeaders, ...serverCreds.headers };
			}
		}
	}

	return result;
}

export function isScopedCredentialsEmpty(
	credentials: ScopedCredentials | undefined,
): boolean {
	if (!credentials) return true;
	const hasProviders =
		credentials.providers !== undefined &&
		Object.keys(credentials.providers).length > 0;
	const hasCustom =
		credentials.custom_providers !== undefined &&
		Object.keys(credentials.custom_providers).length > 0;
	const hasProxies =
		credentials.proxies !== undefined &&
		Object.keys(credentials.proxies).length > 0;
	const hasMcp =
		credentials.mcp_servers !== undefined &&
		Object.keys(credentials.mcp_servers).length > 0;
	return !hasProviders && !hasCustom && !hasProxies && !hasMcp;
}

export function pruneScopedCredentials(
	credentials: ScopedCredentials | undefined,
): ScopedCredentials {
	if (!credentials) return {};
	const out: ScopedCredentials = {};
	if (credentials.providers) {
		const providers = makeNullProtoMap<string>();
		for (const [k, v] of Object.entries(credentials.providers)) {
			if (isSafeMapKey(k)) providers[k] = v;
		}
		if (Object.keys(providers).length > 0) {
			out.providers = toPlainSortedRecord(providers);
		}
	}
	if (credentials.custom_providers) {
		const custom = makeNullProtoMap<string>();
		for (const [k, v] of Object.entries(credentials.custom_providers)) {
			if (isSafeMapKey(k)) custom[k] = v;
		}
		if (Object.keys(custom).length > 0) {
			out.custom_providers = toPlainSortedRecord(custom);
		}
	}
	if (credentials.proxies) {
		const proxyMap = makeNullProtoMap<string>();
		for (const [k, v] of Object.entries(credentials.proxies)) {
			if (isSafeMapKey(k)) proxyMap[k] = v;
		}
		if (Object.keys(proxyMap).length > 0) {
			out.proxies = toPlainSortedRecord(proxyMap);
		}
	}
	if (credentials.mcp_servers) {
		const mcp = makeNullProtoMap<McpServerCredentials>();
		for (const [serverId, entry] of Object.entries(credentials.mcp_servers)) {
			if (!isSafeMapKey(serverId)) continue;
			const cleaned: McpServerCredentials = {};
			if (entry.env) {
				const envMap = makeNullProtoMap<string>();
				for (const [ek, ev] of Object.entries(entry.env)) {
					if (isSafeMapKey(ek)) envMap[ek] = ev;
				}
				if (Object.keys(envMap).length > 0) {
					cleaned.env = toPlainSortedRecord(envMap);
				}
			}
			if (entry.headers) {
				const hdrMap = makeNullProtoMap<string>();
				for (const [hk, hv] of Object.entries(entry.headers)) {
					if (isSafeMapKey(hk)) hdrMap[hk] = hv;
				}
				if (Object.keys(hdrMap).length > 0) {
					cleaned.headers = toPlainSortedRecord(hdrMap);
				}
			}
			if (cleaned.env || cleaned.headers) {
				mcp[serverId] = cleaned;
			}
		}
		if (Object.keys(mcp).length > 0) {
			out.mcp_servers = toPlainSortedRecord(mcp);
		}
	}
	if (credentials.targets) {
		const targets: ScopedCredentialTargets = {};
		if (credentials.targets.providers && out.providers) {
			const pt = makeNullProtoMap<ProviderTargetBinding>();
			for (const [id, binding] of Object.entries(credentials.targets.providers)) {
				if (isSafeMapKey(id) && Object.hasOwn(out.providers, id)) {
					pt[id] = { base_url: binding.base_url };
				}
			}
			if (Object.keys(pt).length > 0) targets.providers = toPlainSortedRecord(pt);
		}
		if (credentials.targets.custom_providers && out.custom_providers) {
			const ct = makeNullProtoMap<ProviderTargetBinding>();
			for (const [id, binding] of Object.entries(
				credentials.targets.custom_providers,
			)) {
				if (isSafeMapKey(id) && Object.hasOwn(out.custom_providers, id)) {
					ct[id] = { base_url: binding.base_url };
				}
			}
			if (Object.keys(ct).length > 0) {
				targets.custom_providers = toPlainSortedRecord(ct);
			}
		}
		if (credentials.targets.proxies && out.proxies) {
			const prt = makeNullProtoMap<ProxyTargetBinding>();
			for (const [id, binding] of Object.entries(credentials.targets.proxies)) {
				if (isSafeMapKey(id) && Object.hasOwn(out.proxies, id)) {
					prt[id] = { url: binding.url };
				}
			}
			if (Object.keys(prt).length > 0) {
				targets.proxies = toPlainSortedRecord(prt);
			}
		}
		if (credentials.targets.mcp_servers && out.mcp_servers) {
			const mt = makeNullProtoMap<McpServerTargetBinding>();
			for (const [id, binding] of Object.entries(
				credentials.targets.mcp_servers,
			)) {
				if (isSafeMapKey(id) && Object.hasOwn(out.mcp_servers, id)) {
					mt[id] =
						binding.kind === "stdio"
							? {
									kind: "stdio",
									command: binding.command,
									args: [...binding.args],
									cwd: normalizeMcpStdioCwd(binding.cwd),
								}
							: { kind: "streamable_http", url: binding.url };
				}
			}
			if (Object.keys(mt).length > 0) targets.mcp_servers = toPlainSortedRecord(mt);
		}
		if (targets.providers || targets.custom_providers || targets.proxies || targets.mcp_servers) {
			out.targets = targets;
		}
	}
	return out;
}

export function scopedCredentialsDigest(
	credentials: ScopedCredentials | undefined,
): string {
	const pruned = pruneScopedCredentials(credentials);
	if (isScopedCredentialsEmpty(pruned)) return "";
	return createHash("sha256").update(stableStringify(pruned)).digest("hex");
}

/**
 * Merges credentials extracted from a Settings save with existing stored credentials,
 * preserving unhydrated (e.g. target-mismatched) entries whose fields were not edited.
 */
export function mergeUpdatedScopedCredentials(input: {
	existing: ScopedCredentials | undefined;
	extracted: ScopedCredentials;
	changedKeys: ReadonlySet<string>;
}): ScopedCredentials {
	const { existing, extracted, changedKeys } = input;
	const providers = makeNullProtoMap<string>();
	const providerTargets = makeNullProtoMap<ProviderTargetBinding>();
	const allProviderIds = new Set([
		...Object.keys(existing?.providers ?? {}),
		...Object.keys(extracted.providers ?? {}),
	]);
	for (const providerId of allProviderIds) {
		if (!isSafeMapKey(providerId)) continue;
		const touched =
			changedKeys.has(`models.providers.${providerId}.api_key`) ||
			changedKeys.has(`models.providers.${providerId}.base_url`);
		if (touched) {
			if (extracted.providers && Object.hasOwn(extracted.providers, providerId)) {
				providers[providerId] = extracted.providers[providerId];
				const binding = extracted.targets?.providers?.[providerId];
				if (binding) providerTargets[providerId] = binding;
			}
		} else if (extracted.providers && Object.hasOwn(extracted.providers, providerId)) {
			providers[providerId] = extracted.providers[providerId];
			const binding = extracted.targets?.providers?.[providerId];
			if (binding) providerTargets[providerId] = binding;
		} else if (existing?.providers && Object.hasOwn(existing.providers, providerId)) {
			providers[providerId] = existing.providers[providerId];
			const binding = existing.targets?.providers?.[providerId];
			if (binding) providerTargets[providerId] = binding;
		}
	}

	const customTouched = changedKeys.has("models.custom_providers");
	const customProviders = customTouched
		? extracted.custom_providers
		: existing?.custom_providers;
	const customTargets = customTouched
		? extracted.targets?.custom_providers
		: existing?.targets?.custom_providers;

	const proxiesTouched = changedKeys.has("models.proxies");
	const proxies = proxiesTouched ? extracted.proxies : existing?.proxies;
	const proxyTargets = proxiesTouched
		? extracted.targets?.proxies
		: existing?.targets?.proxies;

	const mcpTouched = changedKeys.has("mcp.servers");
	const mcpServers = mcpTouched ? extracted.mcp_servers : existing?.mcp_servers;
	const mcpTargets = mcpTouched
		? extracted.targets?.mcp_servers
		: existing?.targets?.mcp_servers;

	return pruneScopedCredentials({
		providers: toPlainSortedRecord(providers),
		...(customProviders ? { custom_providers: customProviders } : {}),
		...(proxies ? { proxies } : {}),
		...(mcpServers ? { mcp_servers: mcpServers } : {}),
		targets: {
			...(Object.keys(providerTargets).length > 0
				? { providers: toPlainSortedRecord(providerTargets) }
				: {}),
			...(customTargets ? { custom_providers: customTargets } : {}),
			...(proxyTargets ? { proxies: proxyTargets } : {}),
			...(mcpTargets ? { mcp_servers: mcpTargets } : {}),
		},
	});
}

/** Validates a credentials store record with the exact schema rules used on read. */
export function validateCredentialsStoreRecord(
	raw: unknown,
): CredentialsStoreRecord | undefined {
	return parseCredentialsStoreRecord(raw);
}

/** Reads ~/.nimblings/credentials.json safely via O_NOFOLLOW + fstatSync, checking permissions and schema. */
export function readCredentialsFileSync(
	path: string,
): CredentialsFileReadResult {
	const diagnostics: ConfigDiagnostic[] = [];
	try {
		const preStat = lstatSync(path);
		if (preStat.isSymbolicLink() || !preStat.isFile()) {
			diagnostics.push({
				code: "credentials.unreadable",
				message: preStat.isSymbolicLink()
					? "Credentials file must be a regular file, not a symlink."
					: "Credentials file must be a regular file.",
				path,
			});
			return {
				path,
				exists: true,
				revision: "unreadable",
				value: undefined,
				diagnostics,
			};
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return {
				path,
				exists: false,
				revision: "missing",
				value: { version: 1 },
				diagnostics,
			};
		}
		diagnostics.push({
			code: "credentials.unreadable",
			message: "Credentials file could not be read.",
			path,
		});
		return {
			path,
			exists: true,
			revision: "unreadable",
			value: undefined,
			diagnostics,
		};
	}

	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return {
				path,
				exists: false,
				revision: "missing",
				value: { version: 1 },
				diagnostics,
			};
		}
		diagnostics.push({
			code: "credentials.unreadable",
			message:
				code === "ELOOP"
					? "Credentials file must be a regular file, not a symlink."
					: "Credentials file could not be read.",
			path,
		});
		return {
			path,
			exists: true,
			revision: "unreadable",
			value: undefined,
			diagnostics,
		};
	}

	let text: string;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			diagnostics.push({
				code: "credentials.unreadable",
				message: "Credentials file must be a regular file.",
				path,
			});
			return {
				path,
				exists: true,
				revision: "unreadable",
				value: undefined,
				diagnostics,
			};
		}
		if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
			diagnostics.push({
				code: "credentials.permissions_insecure",
				message:
					"Credentials file permissions must be strictly 0600 on ~/.nimblings/credentials.json.",
				path,
			});
			return {
				path,
				exists: true,
				revision: "unreadable",
				value: undefined,
				diagnostics,
			};
		}
		text = readFileSync(fd, "utf8");
	} catch {
		diagnostics.push({
			code: "credentials.unreadable",
			message: "Credentials file could not be read.",
			path,
		});
		return {
			path,
			exists: true,
			revision: "unreadable",
			value: undefined,
			diagnostics,
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Best-effort close.
		}
	}

	const revision = createHash("sha256").update(text).digest("hex");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		diagnostics.push({
			code: "credentials.json_invalid",
			message: "Credentials JSON is invalid.",
			path,
		});
		return { path, exists: true, revision, value: undefined, diagnostics };
	}

	const validated = parseCredentialsStoreRecord(parsed);
	if (!validated) {
		diagnostics.push({
			code: "credentials.schema_invalid",
			message: "Credentials file structure is invalid.",
			path,
		});
		return { path, exists: true, revision, value: undefined, diagnostics };
	}

	return {
		path,
		exists: true,
		revision,
		value: validated,
		diagnostics,
	};
}

/**
 * Stages a validated 0o600 temp file for credentials.json without touching the target path.
 * Callers can rename the returned temp path after staging sibling files, or unlink it on abort.
 */
export function stageCredentialsTempFile(
	path: string,
	record: CredentialsStoreRecord,
): string {
	const validated = parseCredentialsStoreRecord(
		normalizeCredentialsStoreForWrite(record),
	);
	if (!validated) {
		throw new Error("Refusing to write invalid credentials store record.");
	}
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const parentStat = lstatSync(parent);
	if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
		throw new Error(`Unsafe credentials parent directory: ${parent}`);
	}

	try {
		const existingStat = lstatSync(path);
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
			throw new Error(`Refusing to overwrite non-regular credentials file: ${path}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(
			temporary,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			0o600,
		);
		writeFileSync(fd, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
		fchmodSync(fd, 0o600);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		return temporary;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
		try {
			unlinkSync(temporary);
		} catch {
			// Best-effort cleanup.
		}
		throw error;
	}
}

/** Atomically writes ~/.nimblings/credentials.json with strict schema validation and 0o600 permissions. */
export function writeCredentialsFileAtomic(
	path: string,
	record: CredentialsStoreRecord,
): void {
	const temporary = stageCredentialsTempFile(path, record);
	try {
		renameSync(temporary, path);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {
			// Best-effort cleanup.
		}
		throw error;
	}
}

/**
 * Cross-process mutual exclusion around credentials.json using atomic directory publish
 * with per-holder owner tokens and safe dead-PID reclamation.
 */
export function withCredentialsLock<T>(
	credentialsPath: string,
	fn: () => T,
	lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
): T {
	const parent = dirname(credentialsPath);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const parentStat = lstatSync(parent);
	if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
		throw new Error(`Unsafe credentials parent directory: ${parent}`);
	}

	const lockDir = `${credentialsPath}.lock`;
	const token = randomBytes(12).toString("hex");
	const ownerFileName = `owner-${token}.json`;
	const stageDir = createStagedLockDir(parent, token, ownerFileName);
	const deadline = Date.now() + lockTimeoutMs;
	let delayMs = LOCK_RETRY_MIN_MS;
	let acquired = false;

	try {
		while (!acquired) {
			try {
				renameSync(stageDir, lockDir);
				acquired = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (
					code !== "EEXIST" &&
					code !== "ENOTEMPTY" &&
					code !== "ENOTDIR" &&
					code !== "EPERM"
				) {
					throw error;
				}
				if (tryReclaimDeadLockDir(lockDir)) continue;
				if (Date.now() >= deadline) {
					throw new Error(
						`Timed out waiting for credentials lock at ${lockDir}.`,
					);
				}
				sleepSync(delayMs);
				delayMs = Math.min(LOCK_RETRY_MAX_MS, delayMs * 2);
			}
		}
	} catch (error) {
		tryRemoveDirRecursive(stageDir);
		throw error;
	}

	try {
		return fn();
	} finally {
		tryUnlink(join(lockDir, ownerFileName));
		tryRmdirIfEmpty(lockDir);
	}
}

function createStagedLockDir(
	parentDir: string,
	token: string,
	ownerFileName: string,
): string {
	const stageDir = join(
		parentDir,
		`credentials.json.lock.stage.${process.pid}.${token}`,
	);
	mkdirSync(stageDir, { mode: 0o700 });
	const ownerPath = join(stageDir, ownerFileName);
	try {
		const fd = openSync(
			ownerPath,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			0o600,
		);
		try {
			writeFileSync(
				fd,
				JSON.stringify({ pid: process.pid, token, created_at: Date.now() }),
				"utf8",
			);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		tryRemoveDirRecursive(stageDir);
		throw error;
	}
	return stageDir;
}

function tryReclaimDeadLockDir(lockDir: string): boolean {
	let lockStats: ReturnType<typeof lstatSync>;
	try {
		lockStats = lstatSync(lockDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
	if (lockStats.isSymbolicLink() || !lockStats.isDirectory()) {
		throw new Error(
			`Credentials lock path must be a real directory, not a symlink or file: ${lockDir}`,
		);
	}

	let entries: string[];
	try {
		entries = readdirSync(lockDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
	if (entries.length === 0) {
		tryRmdirIfEmpty(lockDir);
		return true;
	}

	let reclaimedAny = false;
	for (const entry of entries) {
		if (!OWNER_FILE_PATTERN.test(entry)) continue;
		const entryPath = join(lockDir, entry);
		if (isOwnerFileReclaimable(entryPath)) {
			tryUnlink(entryPath);
			reclaimedAny = true;
		}
	}
	if (reclaimedAny) tryRmdirIfEmpty(lockDir);
	return reclaimedAny;
}

function isOwnerFileReclaimable(ownerPath: string): boolean {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(ownerPath);
	} catch {
		return false;
	}
	if (stats.isSymbolicLink() || !stats.isFile()) return false;
	try {
		const raw = readFileSync(ownerPath, "utf8");
		const parsed = JSON.parse(raw) as { pid?: unknown };
		if (
			typeof parsed.pid === "number" &&
			Number.isInteger(parsed.pid) &&
			parsed.pid > 0
		) {
			return !isProcessAlive(parsed.pid);
		}
		return false;
	} catch {
		return false;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

function tryUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Best-effort.
	}
}

function tryRmdirIfEmpty(dir: string): void {
	try {
		rmdirSync(dir);
	} catch {
		// Best-effort; ENOTEMPTY means another live owner exists.
	}
}

function tryRemoveDirRecursive(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort.
	}
}

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

function normalizeCredentialsStoreForWrite(
	record: CredentialsStoreRecord,
): CredentialsStoreRecord {
	const out: CredentialsStoreRecord = { version: 1 };
	const global = pruneScopedCredentials(record.global);
	if (!isScopedCredentialsEmpty(global)) {
		out.global = global;
	}
	if (record.workspaces) {
		const workspaces = makeNullProtoMap<ScopedCredentials>();
		for (const workspaceId of Object.keys(record.workspaces).sort()) {
			if (!WORKSPACE_ID_PATTERN.test(workspaceId)) continue;
			const pruned = pruneScopedCredentials(record.workspaces[workspaceId]);
			if (!isScopedCredentialsEmpty(pruned)) {
				workspaces[workspaceId] = pruned;
			}
		}
		if (Object.keys(workspaces).length > 0) {
			out.workspaces = toPlainSortedRecord(workspaces);
		}
	}
	return out;
}

function parseCredentialsStoreRecord(
	raw: unknown,
): CredentialsStoreRecord | undefined {
	if (!isRecord(raw) || raw.version !== 1) return undefined;
	for (const key of Object.keys(raw)) {
		if (key !== "version" && key !== "global" && key !== "workspaces") {
			return undefined;
		}
	}
	const out: CredentialsStoreRecord = { version: 1 };
	if (raw.global !== undefined) {
		const global = parseScopedCredentials(raw.global);
		if (!global) return undefined;
		if (!isScopedCredentialsEmpty(global)) out.global = global;
	}
	if (raw.workspaces !== undefined) {
		if (!isRecord(raw.workspaces)) return undefined;
		const workspaces = makeNullProtoMap<ScopedCredentials>();
		for (const [workspaceId, entry] of Object.entries(raw.workspaces)) {
			if (!isSafeMapKey(workspaceId) || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
				return undefined;
			}
			const scoped = parseScopedCredentials(entry);
			if (!scoped) return undefined;
			if (!isScopedCredentialsEmpty(scoped)) {
				workspaces[workspaceId] = scoped;
			}
		}
		if (Object.keys(workspaces).length > 0) {
			out.workspaces = toPlainSortedRecord(workspaces);
		}
	}
	return out;
}

function parseScopedCredentials(raw: unknown): ScopedCredentials | undefined {
	if (!isRecord(raw)) return undefined;
	for (const key of Object.keys(raw)) {
		if (
			key !== "providers" &&
			key !== "custom_providers" &&
			key !== "proxies" &&
			key !== "mcp_servers" &&
			key !== "targets"
		) {
			return undefined;
		}
	}
	const out: ScopedCredentials = {};
	if (raw.providers !== undefined) {
		const providers = parseSecretStringMap(raw.providers, true);
		if (!providers) return undefined;
		out.providers = providers;
	}
	if (raw.custom_providers !== undefined) {
		const custom = parseSecretStringMap(raw.custom_providers, true);
		if (!custom) return undefined;
		out.custom_providers = custom;
	}
	if (raw.proxies !== undefined) {
		const proxies = parseSecretStringMap(raw.proxies, false);
		if (!proxies) return undefined;
		out.proxies = proxies;
	}
	if (raw.mcp_servers !== undefined) {
		if (!isRecord(raw.mcp_servers)) return undefined;
		const mcp = makeNullProtoMap<McpServerCredentials>();
		for (const [serverId, serverEntry] of Object.entries(raw.mcp_servers)) {
			if (!isSafeMapKey(serverId) || !isRecord(serverEntry)) return undefined;
			for (const k of Object.keys(serverEntry)) {
				if (k !== "env" && k !== "headers") return undefined;
			}
			const parsedServer: McpServerCredentials = {};
			if (serverEntry.env !== undefined) {
				const env = parseSecretStringMap(serverEntry.env, false);
				if (!env) return undefined;
				parsedServer.env = env;
			}
			if (serverEntry.headers !== undefined) {
				const headers = parseSecretStringMap(serverEntry.headers, false);
				if (!headers) return undefined;
				parsedServer.headers = headers;
			}
			mcp[serverId] = parsedServer;
		}
		out.mcp_servers = toPlainSortedRecord(mcp);
	}
	if (raw.targets !== undefined) {
		const targets = parseScopedCredentialTargets(raw.targets);
		if (!targets) return undefined;
		out.targets = targets;
	}
	if (out.proxies) {
		for (const id of Object.keys(out.proxies)) {
			if (!isValidModelProxyId(id) || !out.targets?.proxies?.[id]) {
				return undefined;
			}
		}
	}
	return pruneScopedCredentials(out);
}

function parseScopedCredentialTargets(
	raw: unknown,
): ScopedCredentialTargets | undefined {
	if (!isRecord(raw)) return undefined;
	for (const key of Object.keys(raw)) {
		if (
			key !== "providers" &&
			key !== "custom_providers" &&
			key !== "proxies" &&
			key !== "mcp_servers"
		) {
			return undefined;
		}
	}
	const out: ScopedCredentialTargets = {};
	if (raw.providers !== undefined) {
		const providers = parseProviderTargetMap(raw.providers);
		if (!providers) return undefined;
		out.providers = providers;
	}
	if (raw.custom_providers !== undefined) {
		const custom = parseProviderTargetMap(raw.custom_providers);
		if (!custom) return undefined;
		out.custom_providers = custom;
	}
	if (raw.proxies !== undefined) {
		const proxies = parseProxyTargetMap(raw.proxies);
		if (!proxies) return undefined;
		out.proxies = proxies;
	}
	if (raw.mcp_servers !== undefined) {
		if (!isRecord(raw.mcp_servers)) return undefined;
		const mcp = makeNullProtoMap<McpServerTargetBinding>();
		for (const [serverId, entry] of Object.entries(raw.mcp_servers)) {
			if (!isSafeMapKey(serverId) || !isRecord(entry)) return undefined;
			if (entry.kind === "stdio") {
				for (const k of Object.keys(entry)) {
					if (k !== "kind" && k !== "command" && k !== "args" && k !== "cwd") {
						return undefined;
					}
				}
				if (
					typeof entry.command !== "string" ||
					entry.command.length === 0 ||
					SECRET_CONTROL_CHARS.test(entry.command) ||
					!Array.isArray(entry.args) ||
					!entry.args.every(
						(a) => typeof a === "string" && !SECRET_CONTROL_CHARS.test(a),
					) ||
					(entry.cwd !== undefined &&
						(typeof entry.cwd !== "string" || SECRET_CONTROL_CHARS.test(entry.cwd)))
				) {
					return undefined;
				}
				mcp[serverId] = {
					kind: "stdio",
					command: entry.command,
					args: [...entry.args],
					cwd: normalizeMcpStdioCwd(entry.cwd),
				};
			} else if (entry.kind === "streamable_http") {
				for (const k of Object.keys(entry)) {
					if (k !== "kind" && k !== "url") return undefined;
				}
				if (
					typeof entry.url !== "string" ||
					entry.url.length === 0 ||
					SECRET_CONTROL_CHARS.test(entry.url)
				) {
					return undefined;
				}
				mcp[serverId] = {
					kind: "streamable_http",
					url: entry.url,
				};
			} else {
				return undefined;
			}
		}
		out.mcp_servers = toPlainSortedRecord(mcp);
	}
	return out;
}

function parseProviderTargetMap(
	raw: unknown,
): Record<string, ProviderTargetBinding> | undefined {
	if (!isRecord(raw)) return undefined;
	const out = makeNullProtoMap<ProviderTargetBinding>();
	for (const [id, entry] of Object.entries(raw)) {
		if (!isSafeMapKey(id) || !isRecord(entry)) return undefined;
		for (const k of Object.keys(entry)) {
			if (k !== "base_url") return undefined;
		}
		if (
			typeof entry.base_url !== "string" ||
			SECRET_CONTROL_CHARS.test(entry.base_url)
		) {
			return undefined;
		}
		out[id] = { base_url: entry.base_url };
	}
	return toPlainSortedRecord(out);
}

function parseProxyTargetMap(
	raw: unknown,
): Record<string, ProxyTargetBinding> | undefined {
	if (!isRecord(raw)) return undefined;
	const out = makeNullProtoMap<ProxyTargetBinding>();
	for (const [id, entry] of Object.entries(raw)) {
		if (!isValidModelProxyId(id) || !isRecord(entry)) return undefined;
		for (const k of Object.keys(entry)) {
			if (k !== "url") return undefined;
		}
		if (
			typeof entry.url !== "string" ||
			SECRET_CONTROL_CHARS.test(entry.url) ||
			!isSafeProxyUrl(entry.url.trim())
		) {
			return undefined;
		}
		out[id] = { url: normalizeProxyUrl(entry.url) };
	}
	return toPlainSortedRecord(out);
}

function parseSecretStringMap(
	raw: unknown,
	requireNonEmpty: boolean,
): Record<string, string> | undefined {
	if (!isRecord(raw)) return undefined;
	const out = makeNullProtoMap<string>();
	for (const [key, value] of Object.entries(raw)) {
		if (
			!isSafeMapKey(key) ||
			typeof value !== "string" ||
			SECRET_CONTROL_CHARS.test(value) ||
			(requireNonEmpty && value.trim().length === 0)
		) {
			return undefined;
		}
		out[key] = value;
	}
	return toPlainSortedRecord(out);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys
		.map(
			(k) =>
				`${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`,
		)
		.join(",")}}`;
}
