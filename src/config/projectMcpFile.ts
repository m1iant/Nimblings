import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { McpServerConfig } from "../mcp";
import type { ConfigDiagnostic } from "./configDiagnostic";
import { isConfigRecord } from "./configFiles";
import { findForbiddenConfigKeys, findPlaintextSecrets } from "./credentialsStore";
import {
	mcpServerSchema,
	resolveMcpServerEntry,
	type AuthoredMcpServer,
} from "./mcpServers";

const HTTP_TRANSPORT_TYPES = new Set([
	"http",
	"streamable-http",
	"streamable_http",
]);

export type ProjectMcpFileResult = {
	found: boolean;
	path: string;
	servers: McpServerConfig[];
	diagnostics: ConfigDiagnostic[];
};

export async function readProjectMcpJsonFile(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<ProjectMcpFileResult> {
	const path = resolve(join(projectRoot, ".mcp.json"));
	try {
		const preStat = lstatSync(path);
		if (preStat.isSymbolicLink() || !preStat.isFile()) {
			return {
				found: true,
				path,
				servers: [],
				diagnostics: [
					{
						code: "mcp.project_file_unreadable",
						path: ".mcp.json",
						message: "Project .mcp.json must be a regular file.",
					},
				],
			};
		}
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return { found: false, path, servers: [], diagnostics: [] };
		}
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_unreadable",
					path: ".mcp.json",
					message: "Project .mcp.json could not be read.",
				},
			],
		};
	}
	let text: string;
	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return { found: false, path, servers: [], diagnostics: [] };
		}
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_unreadable",
					path: ".mcp.json",
					message: "Project .mcp.json could not be read.",
				},
			],
		};
	}
	try {
		if (!fstatSync(fd).isFile()) {
			return {
				found: true,
				path,
				servers: [],
				diagnostics: [
					{
						code: "mcp.project_file_unreadable",
						path: ".mcp.json",
						message: "Project .mcp.json must be a regular file.",
					},
				],
			};
		}
		text = readFileSync(fd, "utf8");
	} catch {
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_unreadable",
					path: ".mcp.json",
					message: "Project .mcp.json could not be read.",
				},
			],
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Best-effort close.
		}
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_json_invalid",
					path: ".mcp.json",
					message: "Project .mcp.json contains invalid JSON.",
				},
			],
		};
	}

	if (!isConfigRecord(parsed)) {
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_invalid",
					path: ".mcp.json",
					message: "Project .mcp.json must be a JSON object.",
				},
			],
		};
	}

	const reservedKeys = findForbiddenConfigKeys(parsed);
	if (reservedKeys.length > 0) {
		return {
			found: true,
			path,
			servers: [],
			diagnostics: reservedKeys.map((keyPath) => ({
				code: "mcp.project_file_entry_invalid",
				path: `.mcp.json#${keyPath}`,
				message: "Project .mcp.json must not contain reserved object keys.",
			})),
		};
	}

	const rawServers = parsed.mcpServers;
	if (rawServers === undefined) {
		return { found: true, path, servers: [], diagnostics: [] };
	}
	if (!isConfigRecord(rawServers)) {
		return {
			found: true,
			path,
			servers: [],
			diagnostics: [
				{
					code: "mcp.project_file_invalid",
					path: ".mcp.json#mcpServers",
					message: "Project .mcp.json mcpServers must be an object map.",
				},
			],
		};
	}

	const diagnostics: ConfigDiagnostic[] = [];
	const servers: McpServerConfig[] = [];
	for (const [serverId, rawEntry] of Object.entries(rawServers)) {
		if (servers.length >= 32) {
			diagnostics.push({
				code: "mcp.project_file_limit_exceeded",
				path: `.mcp.json#mcpServers.${serverId}`,
				message: "Project .mcp.json exceeds the maximum of 32 MCP servers.",
			});
			break;
		}
		const mapped = mapProjectMcpEntry(serverId, rawEntry);
		if (!mapped.ok) {
			diagnostics.push({
				code: "mcp.project_file_entry_invalid",
				path: `.mcp.json#mcpServers.${serverId}`,
				message: mapped.message,
			});
			continue;
		}
		const secretPaths = findPlaintextSecrets({
			mcp: { servers: [mapped.server] },
		});
		if (secretPaths.length > 0) {
			diagnostics.push({
				code: "mcp.project_file_plaintext_secret_forbidden",
				path: `.mcp.json#mcpServers.${serverId}`,
				message: `Plaintext secrets are forbidden in .mcp.json for server "${serverId}". Use \${ENV_VAR} placeholders or save credentials in ~/.nimblings/credentials.json.`,
			});
			continue;
		}
		const validated = mcpServerSchema.safeParse(mapped.server);
		if (!validated.success) {
			diagnostics.push({
				code: "mcp.project_file_entry_invalid",
				path: `.mcp.json#mcpServers.${serverId}`,
				message: `Invalid MCP server definition "${serverId}" in .mcp.json.`,
			});
			continue;
		}
		servers.push(resolveMcpServerEntry(validated.data, projectRoot, env));
	}

	return { found: true, path, servers, diagnostics };
}

export function mergeProjectMcpServers(input: {
	layeredServers: readonly McpServerConfig[];
	projectConfigExplicitlySetMcpServers: boolean;
	projectMcpFileServers: readonly McpServerConfig[];
}): McpServerConfig[] {
	if (
		input.projectConfigExplicitlySetMcpServers ||
		input.projectMcpFileServers.length === 0
	) {
		return [...input.layeredServers];
	}
	const byId = new Map<string, McpServerConfig>();
	for (const server of input.layeredServers) {
		byId.set(server.server_id, server);
	}
	for (const server of input.projectMcpFileServers) {
		byId.set(server.server_id, server);
	}
	return [...byId.values()].slice(0, 32);
}

function mapProjectMcpEntry(
	serverId: string,
	raw: unknown,
): { ok: true; server: AuthoredMcpServer } | { ok: false; message: string } {
	if (!isConfigRecord(raw)) {
		return {
			ok: false,
			message: `MCP server "${serverId}" in .mcp.json must be an object.`,
		};
	}

	const rawType =
		typeof raw.type === "string"
			? raw.type.trim().toLowerCase()
			: typeof raw.transport === "string"
				? raw.transport.trim().toLowerCase()
				: undefined;
	const enabled =
		typeof raw.enabled === "boolean"
			? raw.enabled
			: raw.disabled === true
				? false
				: undefined;
	const displayName =
		optionalString(raw.display_name) ?? optionalString(raw.displayName);
	const toolAllow =
		optionalStringArray(raw.tool_allow) ?? optionalStringArray(raw.toolAllow);
	const toolDeny =
		optionalStringArray(raw.tool_deny) ?? optionalStringArray(raw.toolDeny);
	const timeoutMs =
		optionalNumber(raw.timeout_ms) ??
		optionalNumber(raw.timeoutMs) ??
		optionalNumber(raw.timeout);

	let transport: AuthoredMcpServer["transport"];
	if (
		typeof raw.command === "string" &&
		(!rawType || rawType === "stdio")
	) {
		const envMap = optionalStringRecord(raw.env);
		const args = optionalStringArray(raw.args);
		const cwd = optionalString(raw.cwd);
		transport = {
			kind: "stdio",
			command: raw.command,
			...(args ? { args } : {}),
			...(cwd ? { cwd } : {}),
			...(envMap ? { env: envMap } : {}),
		};
	} else if (
		typeof raw.url === "string" &&
		(!rawType || HTTP_TRANSPORT_TYPES.has(rawType))
	) {
		const headers = optionalStringRecord(raw.headers);
		transport = {
			kind: "streamable_http",
			url: raw.url,
			...(headers ? { headers } : {}),
			...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
		};
	} else {
		return {
			ok: false,
			message: `MCP server "${serverId}" in .mcp.json uses an unsupported or incomplete transport${rawType ? ` (${rawType})` : ""}.`,
		};
	}

	return {
		ok: true,
		server: {
			server_id: serverId,
			...(displayName ? { display_name: displayName } : {}),
			...(enabled !== undefined ? { enabled } : {}),
			transport,
			...(toolAllow ? { tool_allow: toolAllow } : {}),
			...(toolDeny ? { tool_deny: toolDeny } : {}),
		},
	};
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every((item) => typeof item === "string")) return undefined;
	return [...value];
}

function optionalStringRecord(
	value: unknown,
): Record<string, string> | undefined {
	if (!isConfigRecord(value)) return undefined;
	const entries = Object.entries(value);
	if (!entries.every(([, item]) => typeof item === "string")) return undefined;
	return Object.fromEntries(entries as [string, string][]);
}
