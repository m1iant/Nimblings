import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isSafeStreamableHttpUrl,
	loadProjectConfig,
	readProjectMcpJsonFile,
	resolveMcpServers,
} from "../../../../../config";

const root = resolve(
	process.env.NIMBLINGS_TEST_OUTPUT_DIR ??
		"src/test/test-results/project-mcp-file",
);
const fixtures: string[] = [];

afterEach(() => {
	for (const path of fixtures.splice(0)) {
		rmSync(path, { recursive: true, force: true });
		expect(existsSync(path)).toBe(false);
	}
});

function createFixtureDir(): string {
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(join(root, "case-"));
	fixtures.push(dir);
	return dir;
}

describe("MCP .mcp.json compatibility, query URLs, and env expansion", () => {
	it("validates streamable_http URLs with non-secret or env-templated query params while rejecting plaintext secrets", () => {
		expect(isSafeStreamableHttpUrl("https://mcp.deepwiki.com/mcp")).toBe(true);
		expect(
			isSafeStreamableHttpUrl(
				"https://mcp.example.com/v1/mcp?version=2&mode=readonly",
			),
		).toBe(true);
		expect(
			isSafeStreamableHttpUrl(
				"https://mcp.example.com/v1/mcp?api_key=${MY_MCP_KEY}&region=us",
			),
		).toBe(true);
		expect(
			isSafeStreamableHttpUrl("https://example.invalid/mcp?key=secret"),
		).toBe(false);
		expect(
			isSafeStreamableHttpUrl("https://example.invalid/mcp?api_token=abc123"),
		).toBe(false);
		expect(
			isSafeStreamableHttpUrl("https://user:pass@example.invalid/mcp"),
		).toBe(false);
		expect(
			isSafeStreamableHttpUrl("https://example.invalid/mcp#fragment"),
		).toBe(false);
	});

	it("expands ${ENV_VAR} templates in headers, stdio env, and query URLs at resolution time", () => {
		const dir = createFixtureDir();
		const env = {
			MCP_AUTH_TOKEN: "tok_live_123",
			MCP_QUERY_KEY: "a&b=c",
			MCP_STDIO_SECRET: "stdio_val",
		};
		const resolved = resolveMcpServers(
			{
				servers: [
					{
						server_id: "remote_env",
						transport: {
							kind: "streamable_http",
							url: "https://mcp.example.com/mcp?api_key=${MCP_QUERY_KEY}&v=2",
							headers: { Authorization: "Bearer ${MCP_AUTH_TOKEN}" },
						},
					},
					{
						server_id: "local_env",
						transport: {
							kind: "stdio",
							command: "node",
							args: ["server.js"],
							env: { SECRET_KEY: "${MCP_STDIO_SECRET}" },
						},
					},
				],
			},
			dir,
			env,
		);
		expect(resolved.diagnostics).toEqual([]);
		expect(resolved.servers[0]?.transport).toMatchObject({
			kind: "streamable_http",
			url: "https://mcp.example.com/mcp?api_key=a%26b%3Dc&v=2",
			headers: { Authorization: "Bearer tok_live_123" },
		});
		expect(resolved.servers[1]?.transport).toMatchObject({
			kind: "stdio",
			cwd: dir,
			env: { SECRET_KEY: "stdio_val" },
		});
	});

	it("reads standard .mcp.json http, streamable_http, and stdio servers and reports invalid entries without dropping valid ones", async () => {
		const dir = createFixtureDir();
		writeFileSync(
			join(dir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					deepwiki: {
						type: "http",
						url: "https://mcp.deepwiki.com/mcp",
					},
					gitmcp: {
						url: "https://gitmcp.io/docs?mode=readonly",
						headers: { Authorization: "Bearer ${GITMCP_TOKEN}" },
						timeoutMs: 12000,
					},
					local_cli: {
						command: "npx",
						args: ["-y", "@modelcontextprotocol/server-everything"],
						cwd: "tools",
						disabled: true,
					},
					unsupported_sse: {
						type: "sse",
						url: "https://legacy.invalid/sse",
					},
					leaked_secret: {
						type: "http",
						url: "https://example.invalid/mcp?token=plaintext",
					},
				},
			}),
		);

		const result = await readProjectMcpJsonFile(dir, {
			GITMCP_TOKEN: "test-gitmcp-token",
		});
		expect(result.found).toBe(true);
		expect(result.servers.map((server) => server.server_id)).toEqual([
			"deepwiki",
			"gitmcp",
			"local_cli",
		]);
		expect(result.servers[0]?.transport).toEqual({
			kind: "streamable_http",
			url: "https://mcp.deepwiki.com/mcp",
		});
		expect(result.servers[1]?.transport).toEqual({
			kind: "streamable_http",
			url: "https://gitmcp.io/docs?mode=readonly",
			headers: { Authorization: "Bearer test-gitmcp-token" },
			timeout_ms: 12000,
		});
		expect(result.servers[2]).toMatchObject({
			server_id: "local_cli",
			enabled: false,
			transport: {
				kind: "stdio",
				command: "npx",
				args: ["-y", "@modelcontextprotocol/server-everything"],
				cwd: join(dir, "tools"),
			},
		});
		expect(result.diagnostics.map((d) => d.code)).toEqual([
			"mcp.project_file_entry_invalid",
			"mcp.project_file_plaintext_secret_forbidden",
		]);
	});

	it("merges .mcp.json with Global config and respects explicit Project mcp.servers override", async () => {
		const rootDir = createFixtureDir();
		const dir = join(rootDir, "project");
		const globalDir = join(rootDir, "global");
		mkdirSync(dir, { recursive: true });
		mkdirSync(globalDir, { recursive: true });
		const globalPath = join(globalDir, "config.json");
		const projectPath = join(dir, "project.json");
		writeFileSync(
			globalPath,
			JSON.stringify({
				mcp: {
					servers: [
						{
							server_id: "shared",
							transport: {
								kind: "streamable_http",
								url: "https://global.example.com/mcp",
							},
						},
						{
							server_id: "global_only",
							transport: {
								kind: "streamable_http",
								url: "https://only-global.example.com/mcp",
							},
						},
					],
				},
			}),
		);
		writeFileSync(projectPath, "{}");
		writeFileSync(
			join(dir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					shared: {
						type: "http",
						url: "https://project-override.example.com/mcp",
					},
					deepwiki: {
						type: "http",
						url: "https://mcp.deepwiki.com/mcp",
					},
				},
			}),
		);

		const merged = await loadProjectConfig({
			projectRoot: dir,
			globalConfigPath: globalPath,
			configPath: projectPath,
		});
		expect(merged.diagnostics).toEqual([]);
		expect(merged.config.mcpServers.map((s) => s.server_id)).toEqual([
			"shared",
			"global_only",
			"deepwiki",
		]);
		expect(merged.config.mcpServers[0]?.transport).toMatchObject({
			url: "https://project-override.example.com/mcp",
		});

		writeFileSync(projectPath, JSON.stringify({ mcp: { servers: [] } }));
		const suppressed = await loadProjectConfig({
			projectRoot: dir,
			globalConfigPath: globalPath,
			configPath: projectPath,
		});
		expect(suppressed.config.mcpServers).toEqual([]);
	});
});
