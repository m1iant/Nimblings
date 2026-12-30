import { resolve } from "node:path";
import { z } from "zod";
import type { McpServerConfig } from "../mcp";
import type { ConfigDiagnostic } from "./configDiagnostic";
import {
	isSafeEndpointUrl,
	isSafeMcpArgList,
	normalizeEndpointUrl,
	normalizeMcpStdioCwd,
} from "./credentialsStore";

export const MCP_CONFIGURED_SECRET = "[configured]";
const text = z
	.string()
	.min(1)
	.max(4096)
	.refine((value) => !value.includes("\0"));
const names = z
	.array(
		z
			.string()
			.regex(/^[A-Za-z0-9_.-]+$/)
			.max(256),
	)
	.max(256);
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const secretMap = (key: z.ZodString) =>
	z
		.record(
			key.refine((k) => !RESERVED_OBJECT_KEYS.has(k)),
			z
				.string()
				.max(8192)
				.refine((value) => !/[\0\r\n]/.test(value)),
		)
		.refine(
			(value) =>
				Object.keys(value).length <= 100 &&
				Object.keys(value).every((k) => !RESERVED_OBJECT_KEYS.has(k)),
		);
const timeout = z.number().int().min(100).max(120_000);
const ENV_PLACEHOLDER_GLOBAL = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function isSafeStreamableHttpUrl(value: string): boolean {
	return isSafeEndpointUrl(value, { allowEnvPlaceholderQuery: true });
}

export function expandMcpEnvTemplate(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return value.replace(
		ENV_PLACEHOLDER_GLOBAL,
		(_, name: string) => env[name] ?? "",
	);
}

function expandMcpUrlTemplate(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const queryIndex = value.indexOf("?");
	if (queryIndex < 0) return expandMcpEnvTemplate(value, env);
	const base = expandMcpEnvTemplate(value.slice(0, queryIndex), env);
	const query = value
		.slice(queryIndex + 1)
		.replace(ENV_PLACEHOLDER_GLOBAL, (_, name: string) =>
			encodeURIComponent(env[name] ?? ""),
		);
	return `${base}?${query}`;
}

function expandMcpSecretMap(
	values: Record<string, string> | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
	if (!values) return undefined;
	return Object.fromEntries(
		Object.entries(values).map(([key, value]) => [
			key,
			expandMcpEnvTemplate(value, env),
		]),
	);
}

export const mcpServerSchema = z
	.object({
		server_id: z
			.string()
			.regex(/^[A-Za-z0-9_-]+$/)
			.max(128),
		display_name: text.optional(),
		enabled: z.boolean().optional(),
		transport: z.discriminatedUnion("kind", [
			z
				.object({
					kind: z.literal("stdio"),
					command: text,
					args: z
						.array(
							z
								.string()
								.max(8192)
								.refine((value) => !value.includes("\0")),
						)
						.max(100)
						.refine(isSafeMcpArgList)
						.optional(),
					cwd: text.optional(),
					env: secretMap(
						z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
					).optional(),
				})
				.strict(),
			z
				.object({
					kind: z.literal("streamable_http"),
					url: text.refine(isSafeStreamableHttpUrl),
					headers: secretMap(
						z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/),
					).optional(),
					timeout_ms: timeout.optional(),
				})
				.strict(),
		]),
		tool_allow: names.optional(),
		tool_deny: names.optional(),
		discovery: z
			.object({
				timeout_ms: timeout.optional(),
				reconnect_on_runtime_break: z.boolean().optional(),
			})
			.strict()
			.optional(),
	})
	.strict();
export const mcpServersSchema = z
	.array(mcpServerSchema)
	.max(32)
	.refine(
		(servers) =>
			new Set(servers.map((server) => server.server_id)).size ===
			servers.length,
	);
export type AuthoredMcpServer = z.infer<typeof mcpServerSchema>;

export function resolveMcpServerEntry(
	server: AuthoredMcpServer,
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): McpServerConfig {
	return {
		...server,
		transport:
			server.transport.kind === "stdio"
				? {
						...server.transport,
						cwd: resolve(projectRoot, normalizeMcpStdioCwd(server.transport.cwd)),
						...(server.transport.env
							? { env: expandMcpSecretMap(server.transport.env, env) }
							: {}),
					}
				: {
						...server.transport,
						url: expandMcpUrlTemplate(server.transport.url, env),
						...(server.transport.headers
							? { headers: expandMcpSecretMap(server.transport.headers, env) }
							: {}),
					},
	};
}

/** A Project array replaces the Global array; omission inherits it. */
export function resolveMcpServers(
	section: unknown,
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): { servers: McpServerConfig[]; diagnostics: ConfigDiagnostic[] } {
	if (section === undefined) return { servers: [], diagnostics: [] };
	const parsed = z
		.object({ servers: mcpServersSchema.optional() })
		.strict()
		.safeParse(section);
	if (!parsed.success)
		return {
			servers: [],
			diagnostics: [
				{
					code: "mcp.config_invalid",
					path: "mcp.servers",
					message:
						"MCP servers must be unique valid stdio or Streamable HTTP definitions.",
				},
			],
		};
	return {
		servers: (parsed.data.servers ?? []).map((server) =>
			resolveMcpServerEntry(server, projectRoot, env),
		),
		diagnostics: [],
	};
}

export function redactedMcpServers(value: unknown): string | undefined {
	const parsed = mcpServersSchema.safeParse(value);
	if (!parsed.success) return undefined;
	for (const server of parsed.data) {
		const values =
			server.transport.kind === "stdio"
				? server.transport.env
				: server.transport.headers;
		if (values)
			for (const key of Object.keys(values))
				values[key] = MCP_CONFIGURED_SECRET;
	}
	return JSON.stringify(parsed.data);
}

/** Markers cannot fetch secrets from another scope, server, transport or field. */
export function decodeMcpServersEdit(
	value: unknown,
	previous: unknown,
): AuthoredMcpServer[] {
	if (typeof value !== "string" || value.length > 256_000)
		throw new Error("Invalid MCP server list.");
	let parsed: AuthoredMcpServer[];
	try {
		parsed = mcpServersSchema.parse(JSON.parse(value));
	} catch {
		throw new Error(
			"MCP servers must be unique valid stdio or Streamable HTTP definitions.",
		);
	}
	const saved = mcpServersSchema.safeParse(previous);
	for (const server of parsed) {
		const prior = saved.success
			? saved.data.find(
					(entry) =>
						entry.server_id === server.server_id &&
						entry.transport.kind === server.transport.kind &&
						(entry.transport.kind === "streamable_http" &&
						server.transport.kind === "streamable_http"
							? normalizeEndpointUrl(entry.transport.url) ===
								normalizeEndpointUrl(server.transport.url)
							: entry.transport.kind === "stdio" &&
									server.transport.kind === "stdio"
								? entry.transport.command === server.transport.command &&
									JSON.stringify(entry.transport.args ?? []) ===
										JSON.stringify(server.transport.args ?? []) &&
									normalizeMcpStdioCwd(entry.transport.cwd) ===
										normalizeMcpStdioCwd(server.transport.cwd)
								: false),
				)
			: undefined;
		const values =
			server.transport.kind === "stdio"
				? server.transport.env
				: server.transport.headers;
		const oldValues =
			prior?.transport.kind === "stdio"
				? prior.transport.env
				: prior?.transport.headers;
		if (values)
			for (const [key, secret] of Object.entries(values)) {
				if (secret !== MCP_CONFIGURED_SECRET) continue;
				if (!oldValues || !Object.hasOwn(oldValues, key))
					throw new Error(
						"Re-enter MCP credentials when copying a server or changing its identity, transport, or scope.",
					);
				values[key] = oldValues[key];
			}
	}
	return parsed;
}
