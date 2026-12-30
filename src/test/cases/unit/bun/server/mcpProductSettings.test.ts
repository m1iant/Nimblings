import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	McpCallToolInput,
	McpClientFactory,
	McpProtocolClient,
} from "../../../../../mcp";
import type { SettingsService } from "../../../../../server/settings/settingsService";
import { createSettingsService } from "../../../../../server/settings/settingsService";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { handleSettingsRoute } from "../../../../../server/http/settingsRoutes";
import { Readable } from "node:stream";
import { loadProjectConfig } from "../../../../../config/projectConfig";
import { createAppServerContextWithoutCaptain } from "../../../../../server/bootstrap/createAppServerContext";
import {
	createWorkspaceMcpRuntime,
	detachWorkspaceMcpContext,
} from "../../../../../server/runtime/workspaceMcpRuntime";
import { closeSessionDb, openSessionDb } from "../../../../../storage";
import { createToolCancellationController } from "../../../../../tools";
import type { ConfiguredMcpAppServerContext } from "../../../../../server/runtime/mcpRuntime";
import type { ToolExecutionContext } from "../../../../../tools";

const listener = vi.hoisted(() => ({
	settings: undefined as SettingsService | undefined,
}));
vi.mock("../../../../../server/http/nodeListener", async (original) => ({
	...(await original<typeof import("../../../../../server/http/nodeListener")>()),
	listenAppServerNodeHttpServer: async (
		_: unknown,
		input: { settingsService: SettingsService },
	) => {
		listener.settings = input.settingsService;
		return {
			url: "http://127.0.0.1:0",
			close: async () => {},
			disconnectLiveStreams: () => {},
		};
	},
}));

import { startNimblingsServer } from "../../../../../server/bootstrap/start";

const root = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? "src/test/test-results/mcp-product-settings");
const fixtures: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	for (const path of fixtures.splice(0)) {
		rmSync(path, { recursive: true, force: true });
		expect(existsSync(path)).toBe(false);
	}
});
function fixture() {
	mkdirSync(root, { recursive: true });
	const path = mkdtempSync(join(root, "case-"));
	fixtures.push(path);
	const projectDir = join(path, "project");
	const globalDir = join(path, "global");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(globalDir, { recursive: true });
	const input = {
		projectRoot: projectDir,
		globalConfigPath: join(globalDir, "config.json"),
		configPath: join(projectDir, "project.json"),
		userHome: join(path, "home"),
	};
	writeFileSync(input.globalConfigPath, "{}");
	writeFileSync(input.configPath, "{}");
	return input;
}
const server = (command = "fixture") => ({
	server_id: "example",
	transport: { kind: "stdio" as const, command, args: ["--fixture"] },
});
function clientFactory() {
	const calls: McpCallToolInput[] = [];
	let creates = 0,
		connected = 0,
		maximum = 0,
		disconnects = 0;
	let failConnect = false,
		failDiscovery = false,
		failStop = false;
	let blockCall: ((input: McpCallToolInput) => Promise<void>) | undefined;
	const factory: McpClientFactory = {
		createClient(config) {
			creates++;
			let open = false;
			return {
				serverId: config.server_id,
				transportKind: config.transport.kind,
				async connect() {
					if (failConnect) throw new Error("private-connect-secret");
					if (!open) {
						open = true;
						connected++;
						maximum = Math.max(maximum, connected);
					}
					return {};
				},
				async disconnect() {
					disconnects++;
					if (failStop)
						return {
							kind: "mcp_disconnect",
							transport_kind: config.transport.kind,
							status: "kill_failed",
						};
					if (open) {
						open = false;
						connected--;
					}
					return {
						kind: "mcp_disconnect",
						transport_kind: config.transport.kind,
						status: "closed",
					};
				},
				async listTools() {
					if (failDiscovery) throw new Error("fixture discovery failed");
					return {
						tools: [
							{ name: "echo", inputSchema: { type: "object", properties: {} } },
						],
					};
				},
				async callTool(input) {
					calls.push(input);
					await blockCall?.(input);
					return input.cancellation?.aborted
						? { ok: false, code: "cancelled", message: "Cancelled" }
						: { ok: true, summary: "fixture call" };
				},
				async listResources() {
					return { resources: [] };
				},
				async listResourceTemplates() {
					return { resourceTemplates: [] };
				},
				async readResource() {
					return { ok: false, code: "not_found", message: "Not found" };
				},
			} satisfies McpProtocolClient;
		},
	};
	return {
		factory,
		calls,
		get creates() {
			return creates;
		},
		get connected() {
			return connected;
		},
		get maximum() {
			return maximum;
		},
		get disconnects() {
			return disconnects;
		},
		set failDiscovery(value: boolean) {
			failDiscovery = value;
		},
		set failConnect(value: boolean) {
			failConnect = value;
		},
		set failStop(value: boolean) {
			failStop = value;
		},
		set blockCall(value: typeof blockCall) {
			blockCall = value;
		},
	};
}
async function save(
	service: SettingsService,
	scope: "global" | "project",
	value: unknown,
) {
	const current = await service.read();
	return service.save(scope, {
		revision: current.scopes[scope].revision,
		changes: [{ key: "mcp.servers", value: JSON.stringify(value) }],
	});
}
function apply(
	service: SettingsService,
	saved: Awaited<ReturnType<SettingsService["read"]>>,
) {
	return service.apply({
		revisions: {
			global: saved.scopes.global.revision,
			project: saved.scopes.project.revision,
		},
	});
}

describe("MCP product configuration and shared lifecycle", () => {
	it("validates both transports, inherits Global, replaces/reset Project, and resolves stdio cwd", async () => {
		const f = fixture();
		const settings = await createSettingsService(f);
		await save(settings, "global", [
			server(),
			{
				server_id: "remote",
				transport: {
					kind: "streamable_http",
					url: "https://example.invalid/mcp",
					headers: { Authorization: "test-secret" },
				},
			},
		]);
		let loaded = await loadProjectConfig(f);
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.mcpServers).toHaveLength(2);
		expect(loaded.config.mcpServers[0]?.transport).toMatchObject({
			cwd: f.projectRoot,
		});
		await save(settings, "project", []);
		expect((await loadProjectConfig(f)).config.mcpServers).toEqual([]);
		const current = await settings.read();
		await settings.save("project", {
			revision: current.scopes.project.revision,
			changes: [{ key: "mcp.servers", reset: true }],
		});
		loaded = await loadProjectConfig(f);
		expect(loaded.config.mcpServers).toHaveLength(2);
		expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({});
	});
	it("redacts env/headers, preserves same-scope markers and rejects copied credentials", async () => {
		const f = fixture();
		const settings = await createSettingsService(f);
		await save(settings, "global", [
			{
				...server(),
				transport: {
					...server().transport,
					env: { TOKEN: "hidden-secret", GODOT_PORT: "6550" },
				},
			},
		]);
		const read = await settings.read();
		expect(JSON.stringify(read)).not.toContain("hidden-secret");
		expect(JSON.stringify(read)).not.toContain("6550");
		const field = read.fields.find((item) => item.key === "mcp.servers");
		const redacted = JSON.parse(field?.global_value as string);
		redacted[0].display_name = "Updated name";
		await save(settings, "global", redacted);
		expect(readFileSync(f.globalConfigPath, "utf8")).not.toContain("hidden-secret");
		const credentialsFile = join(dirname(f.globalConfigPath), "credentials.json");
		expect(readFileSync(credentialsFile, "utf8")).toContain("hidden-secret");
		expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);
		await expect(save(settings, "project", redacted)).rejects.toThrow(
			"Re-enter MCP credentials",
		);
	});
	it.each(
		[
			[server(), server()],
			[{ ...server(), server_id: "bad.id" }],
			[{ ...server(), unknown: true }],
			[{ server_id: "bad", transport: { kind: "unsupported" } }],
			[
				{
					server_id: "bad",
					transport: {
						kind: "streamable_http",
						url: "https://private:secret@example.invalid/mcp",
					},
				},
			],
			[
				{
					server_id: "bad",
					transport: {
						kind: "streamable_http",
						url: "https://example.invalid/mcp?key=secret",
					},
				},
			],
		].map((value) => [value] as const),
	)("rejects malformed configuration before mutation (%#)", async (value) => {
		const f = fixture();
		const settings = await createSettingsService(f);
		await expect(save(settings, "project", value)).rejects.toThrow();
		expect(readFileSync(f.configPath, "utf8")).toBe("{}");
	});
	it("uses the ordinary startup/Apply/close path with one transport across two Sessions and restart", async () => {
		const f = fixture(),
			clients = clientFactory();
		writeFileSync(
			f.configPath,
			JSON.stringify({ mcp: { servers: [server()] } }),
		);
		const options = {
			workspaceRoot: f.projectRoot,
			configPath: f.configPath,
			globalConfigPath: f.globalConfigPath,
			skillUserHome: f.userHome,
			mcpClientFactory: clients.factory,
			liveProviderCalls: false,
		};
		const host = await startNimblingsServer(options);
		closers.push(() => host.close());
		const settings = listener.settings;
		if (!settings || !host.context.sessionCreationService)
			throw new Error("Missing product services.");
		expect(clients.connected).toBe(1);
		expect(host.context.toolRuntimeManifest?.tool_ids).toContain(
			"mcp:example.echo",
		);
		await host.context.sessionCreationService.createSession({
			targetSessionId: "second",
			commandId: "create_second",
		} as Parameters<
			NonNullable<typeof host.context.sessionCreationService>["createSession"]
		>[0]);
		expect(clients.creates).toBe(1);
		expect((await settings.read()).mcp_runtime?.servers).toEqual([
			{
				server_id: "example",
				state: "ready",
				transport_kind: "stdio",
				tool_count: 1,
			},
		]);
		const saved = await save(settings, "project", [server("replacement")]);
		expect(clients.creates).toBe(1);
		await apply(settings, saved);
		expect(clients.creates).toBe(2);
		expect(clients.maximum).toBe(1);
		expect(host.context.toolRuntimeManifest?.tool_ids).toContain(
			"mcp:example.echo",
		);
		const reconnect = {
			server_id: "example",
			revisions: {
				global: saved.scopes.global.revision,
				project: saved.scopes.project.revision,
			},
		};
		const request = (origin: string, body: unknown) =>
			Object.assign(Readable.from([JSON.stringify(body)]), {
				method: "POST",
				headers: {
					host: "localhost:1234",
					origin,
					"content-type": "application/json",
				},
			});
		const rejected = await handleSettingsRoute(
			settings,
			request("https://other.invalid", reconnect),
			["settings", "mcp", "reconnect"],
		);
		expect(rejected.statusCode).toBe(400);
		expect(clients.creates).toBe(2);
		const retried = await handleSettingsRoute(
			settings,
			request("http://localhost:1234", reconnect),
			["settings", "mcp", "reconnect"],
		);
		expect(retried.statusCode).toBe(200);
		expect(clients.creates).toBe(3);
		expect(clients.maximum).toBe(1);
		await expect(
			settings.reconnectMcp?.({
				...reconnect,
				revisions: { ...reconnect.revisions, project: "stale" },
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		await host.close();
		expect(clients.connected).toBe(0);
		const restarted = await startNimblingsServer(options);
		closers.push(() => restarted.close());
		expect(clients.connected).toBe(1);
		expect(restarted.config.config.mcpServers[0]?.transport).toMatchObject({
			command: "replacement",
		});
	});
	it("cancels an exact Session call without closing another Session's connection", async () => {
		const f = fixture(),
			clients = clientFactory(),
			owner = createWorkspaceMcpRuntime({ clientFactory: clients.factory });
		await owner.configure([server()]);
		const contexts: ConfiguredMcpAppServerContext[] = [];
		for (const sessionId of ["one", "two"]) {
			const { db } = await openSessionDb({
				project_root: f.projectRoot,
				session_id: sessionId,
			});
			closers.push(() => closeSessionDb(db));
			const context = owner.attach(
				{
					db,
					sessionId,
					model: { provider_id: "fake", model_id: "fixture" },
					adapter: new FakeProviderAdapter(),
				},
				createAppServerContextWithoutCaptain,
			) as ConfiguredMcpAppServerContext;
			contexts.push(context);
			closers.push(async () => {
				detachWorkspaceMcpContext(context);
				await context.agentRuntime?.stop();
				await context.shellProcessExitObserver?.close();
			});
		}
		closers.push(() => owner.close());
		let entered!: () => void;
		const started = new Promise<void>((done) => {
			entered = done;
		});
		clients.blockCall = (input) =>
			new Promise((done) => {
				entered();
				input.cancellation?.onAbort?.(() => done());
			});
		const cancel = createToolCancellationController();
		const execution = {
			provenance: { session_id: "incorrect", turn_id: "turn_one" },
		} as ToolExecutionContext;
		const active = contexts[0].executeMcpTool(
			{
				server_id: "example",
				tool_name: "echo",
				arguments_json: {},
				cancellation: cancel,
			},
			execution,
		);
		await started;
		const queued = contexts[1].executeMcpTool(
			{ server_id: "example", tool_name: "echo", arguments_json: {} },
			execution,
		);
		await contexts[1].mcpRuntimeCleanupService.cleanupMcpRuntime({
			reason: "turn_interrupted",
			turnId: "turn_one",
			exactTurnOnly: true,
		});
		expect(await queued).toMatchObject({ ok: false, code: "tool_interrupted" });
		expect(clients.calls).toHaveLength(1);
		await contexts[0].mcpRuntimeCleanupService.cleanupMcpRuntime({
			reason: "turn_interrupted",
			turnId: "turn_one",
			exactTurnOnly: true,
		});
		expect((await active).ok).toBe(false);
		expect(clients.connected).toBe(1);
		expect(clients.disconnects).toBe(0);
		clients.blockCall = undefined;
		await contexts[1].executeMcpTool(
			{ server_id: "example", tool_name: "echo", arguments_json: {} },
			execution,
		);
		expect(clients.calls.map((call) => call.provenance?.session_id)).toEqual([
			"one",
			"two",
		]);
	});
	it("retains a client after discovery and disconnect both fail, before replacement and final close", async () => {
		const clients = clientFactory();
		const owner = createWorkspaceMcpRuntime({ clientFactory: clients.factory });
		closers.push(async () => {
			clients.failStop = false;
			await owner.close();
		});
		clients.failDiscovery = true;
		clients.failStop = true;
		await owner.configure([server("discovery-failure")]);
		expect(owner.read().servers[0]?.state).toBe("failed");
		expect(clients.connected).toBe(1);
		await expect(owner.configure([server("blocked")])).rejects.toThrow(
			"could not be closed",
		);
		expect(clients.creates).toBe(1);
		clients.failDiscovery = false;
		clients.failStop = false;
		await owner.configure([server("replacement")]);
		expect(clients.creates).toBe(2);
		expect(clients.maximum).toBe(1);
		await owner.close();
		expect(clients.connected).toBe(0);
	});
	it("shows connection failure without credentials and refuses replacement after a failed disconnect", async () => {
		const clients = clientFactory(),
			owner = createWorkspaceMcpRuntime({ clientFactory: clients.factory });
		closers.push(async () => {
			clients.failStop = false;
			await owner.close();
		});
		clients.failConnect = true;
		await owner.configure([server()]);
		expect(owner.read().servers[0]?.state).toBe("failed");
		expect(JSON.stringify(owner.read())).not.toContain("private");
		clients.failConnect = false;
		await owner.configure([server("ready")]);
		clients.failStop = true;
		await expect(owner.configure([server("refused")])).rejects.toThrow(
			"could not be closed",
		);
		expect(clients.creates).toBe(2);
		expect(clients.connected).toBe(1);
		clients.failStop = false;
		await owner.configure([server("retry")]);
		expect(clients.maximum).toBe(1);
	});

	it("executes streamable_http MCP tool calls concurrently while serializing lifecycle configure", async () => {
		let inFlight = 0;
		let peakInFlight = 0;
		const releases: Array<() => void> = [];
		const factory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: config.transport.kind,
					async connect() {
						return {};
					},
					async disconnect() {
						return {
							kind: "mcp_disconnect",
							transport_kind: config.transport.kind,
							status: "closed",
						};
					},
					async listTools() {
						return {
							tools: [
								{
									name: "lookup",
									inputSchema: { type: "object", properties: {} },
								},
							],
						};
					},
					async callTool(input) {
						inFlight += 1;
						peakInFlight = Math.max(peakInFlight, inFlight);
						await new Promise<void>((resolve) => {
							releases.push(resolve);
						});
						inFlight -= 1;
						return { ok: true, summary: `${config.server_id}:${input.name}` };
					},
					async listResources() {
						return { resources: [] };
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
					async readResource() {
						return { ok: false, code: "not_found", message: "Not found" };
					},
				};
			},
		};
		const owner = createWorkspaceMcpRuntime({ clientFactory: factory });
		closers.push(() => owner.close());
		await owner.configure([
			{
				server_id: "deepwiki",
				transport: {
					kind: "streamable_http",
					url: "https://mcp.deepwiki.com/mcp",
				},
			},
			{
				server_id: "gitmcp",
				transport: {
					kind: "streamable_http",
					url: "https://gitmcp.io/docs",
				},
			},
		]);
		const f = fixture();
		const { db } = await openSessionDb({
			project_root: f.projectRoot,
			session_id: "concurrent",
		});
		closers.push(() => closeSessionDb(db));
		const context = owner.attach(
			{
				db,
				sessionId: "concurrent",
				model: { provider_id: "fake", model_id: "fixture" },
				adapter: new FakeProviderAdapter(),
			},
			createAppServerContextWithoutCaptain,
		) as ConfiguredMcpAppServerContext;
		closers.push(async () => {
			detachWorkspaceMcpContext(context);
			await context.agentRuntime?.stop();
			await context.shellProcessExitObserver?.close();
		});

		const execution = {
			provenance: { session_id: "concurrent", turn_id: "turn_parallel" },
		} as ToolExecutionContext;
		const callA = context.executeMcpTool(
			{ server_id: "deepwiki", tool_name: "lookup", arguments_json: {} },
			execution,
		);
		const callB = context.executeMcpTool(
			{ server_id: "deepwiki", tool_name: "lookup", arguments_json: {} },
			execution,
		);
		const callC = context.executeMcpTool(
			{ server_id: "gitmcp", tool_name: "lookup", arguments_json: {} },
			execution,
		);
		await vi.waitFor(() => expect(releases).toHaveLength(3));
		expect(peakInFlight).toBe(3);

		let reconfigured = false;
		const reconfigPromise = owner.configure([]).then(() => {
			reconfigured = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(reconfigured).toBe(false);

		for (const release of releases.splice(0)) release();
		const results = await Promise.all([callA, callB, callC]);
		expect(results.every((r) => r.ok)).toBe(true);
		await reconfigPromise;
		expect(reconfigured).toBe(true);
	});

	it("auto-loads project-root .mcp.json during server startup and classifies connection errors without leaking secrets", async () => {
		const f = fixture();
		writeFileSync(
			join(f.projectRoot, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					deepwiki: {
						type: "http",
						url: "https://mcp.deepwiki.com/mcp",
					},
					auth_broken: {
						type: "http",
						url: "https://auth.example.invalid/mcp",
					},
				},
			}),
		);
		const factory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: config.transport.kind,
					async connect() {
						if (config.server_id === "auth_broken") {
							throw new Error(
								"HTTP 401 Unauthorized for private-secret-token",
							);
						}
						return {};
					},
					async disconnect() {
						return {
							kind: "mcp_disconnect",
							transport_kind: config.transport.kind,
							status: "closed",
						};
					},
					async listTools() {
						return {
							tools: [
								{
									name: "read_wiki_structure",
									inputSchema: { type: "object", properties: {} },
								},
							],
						};
					},
					async callTool() {
						return { ok: true, summary: "ok" };
					},
					async listResources() {
						return { resources: [] };
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
					async readResource() {
						return { ok: false, code: "not_found", message: "Not found" };
					},
				};
			},
		};
		const host = await startNimblingsServer({
			workspaceRoot: f.projectRoot,
			configPath: f.configPath,
			globalConfigPath: f.globalConfigPath,
			skillUserHome: f.userHome,
			mcpClientFactory: factory,
			liveProviderCalls: false,
		});
		closers.push(() => host.close());

		expect(host.context.toolRuntimeManifest?.tool_ids).toContain(
			"mcp:deepwiki.read_wiki_structure",
		);
		const read = await listener.settings?.read();
		expect(read?.mcp_runtime?.servers).toEqual([
			{
				server_id: "auth_broken",
				state: "failed",
				transport_kind: "streamable_http",
				tool_count: 0,
				error_code: "auth_failed",
			},
			{
				server_id: "deepwiki",
				state: "ready",
				transport_kind: "streamable_http",
				tool_count: 1,
			},
		]);
		expect(JSON.stringify(read?.mcp_runtime)).not.toContain(
			"private-secret-token",
		);
	});
});
