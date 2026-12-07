import { resolve } from "node:path";
import { z } from "zod";
import type { McpServerConfig } from "../mcp";
import type { ConfigDiagnostic } from "./configDiagnostic";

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
const secretMap = (key: z.ZodString) =>
	z
		.record(
			key,
			z
				.string()
				.max(8192)
				.refine((value) => !/[\0\r\n]/.test(value)),
		)
		.refine((value) => Object.keys(value).length <= 100);
const timeout = z.number().int().min(100).max(120_000);
const serverSchema = z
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
					url: text.refine((value) => {
						try {
							const url = new URL(value);
							return (
								["http:", "https:"].includes(url.protocol) &&
								!url.username &&
								!url.password &&
								!url.search &&
								!url.hash
							);
						} catch {
							return false;
						}
					}),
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
	.array(serverSchema)
	.max(32)
	.refine(
		(servers) =>
			new Set(servers.map((server) => server.server_id)).size ===
			servers.length,
	);
export type AuthoredMcpServer = z.infer<typeof serverSchema>;

/** A Project array replaces the Global array; omission inherits it. */
export function resolveMcpServers(
	section: unknown,
	projectRoot: string,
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
		servers: (parsed.data.servers ?? []).map(
			(server): McpServerConfig => ({
				...server,
				transport:
					server.transport.kind === "stdio"
						? {
								...server.transport,
								cwd: resolve(projectRoot, server.transport.cwd ?? "."),
							}
						: server.transport,
			}),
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
						entry.transport.kind === server.transport.kind,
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
