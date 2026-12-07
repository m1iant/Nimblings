import { mcpCancellationToolResult } from "../../mcp";
import {
	createLifecycleMcpManager,
	createSdkMcpClientFactory,
	type McpClientFactory,
	type McpLifecycleManager,
	type McpServerConfig,
} from "../../mcp";
import { createMcpToolHandlers } from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { CreateAppServerContextWithoutCaptainInput } from "../bootstrap/createAppServerContext";
import {
	configuredMcpCapability,
	createFlowRunScopedMcpRuntimeCleanup,
	syncConfiguredMcpRuntimeManifest,
} from "./mcpRuntime";
import type { SettingsReadDTO } from "../settings/settingsContracts";

const detachments = new WeakMap<AppServerContext, () => void>();
export function detachWorkspaceMcpContext(context: AppServerContext): void {
	detachments.get(context)?.();
	detachments.delete(context);
}

/** One connection owner per product host workspace, with Session-local cancellation. */
export function createWorkspaceMcpRuntime(input: {
	clientFactory?: McpClientFactory;
	now?: () => string;
}) {
	let servers: readonly McpServerConfig[] = [];
	let manager = makeManager(servers);
	const contexts = new Map<
		AppServerContext,
		ReturnType<typeof createFlowRunScopedMcpRuntimeCleanup>
	>();
	let queue: Promise<unknown> = Promise.resolve();
	function makeManager(config: readonly McpServerConfig[]) {
		return createLifecycleMcpManager({
			servers: config,
			clientFactory: input.clientFactory ?? createSdkMcpClientFactory(),
			now: input.now,
		});
	}
	function serial<T>(work: () => Promise<T>): Promise<T> {
		const task = queue.then(work);
		queue = task.catch(() => undefined);
		return task;
	}
	function refreshContext(
		context: AppServerContext,
		scoped: ReturnType<typeof createFlowRunScopedMcpRuntimeCleanup>,
	) {
		const catalog = manager.getCatalogSnapshot();
		const update = context.toolInvocationService?.replaceHandlersBySource({
			source_component: "mcp",
			handlers: createMcpToolHandlers({
				catalog,
				executeTool: scoped.executeTool,
			}),
			runtime_capability_id: "runtime.mcp.configured",
		}) ?? {
			source_component: "mcp" as const,
			removed_tool_ids: [],
			registered_tool_ids: [],
		};
		syncConfiguredMcpRuntimeManifest(context, {
			catalog,
			executeTool: scoped.executeTool,
		});
		return update;
	}
	function redactError(message: string): string {
		for (const server of servers) {
			const values =
				server.transport.kind === "stdio"
					? server.transport.env
					: server.transport.kind === "streamable_http"
						? server.transport.headers
						: undefined;
			for (const secret of Object.values(values ?? {}))
				if (secret) message = message.replaceAll(secret, "[redacted]");
		}
		return message;
	}
	function refreshAll() {
		for (const [context, scoped] of contexts) refreshContext(context, scoped);
	}
	function assertNoActiveWork() {
		for (const context of contexts.keys()) {
			const active = context.db.sqlite
				.prepare(`SELECT 1 WHERE
			 EXISTS (SELECT 1 FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')) OR
			 EXISTS (SELECT 1 FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')) OR
			 EXISTS (SELECT 1 FROM operations WHERE operation_status NOT IN ('finished','crashed'))`)
				.get();
			if (active)
				throw new Error(
					"MCP connection changes require every Session to be idle.",
				);
		}
	}
	const mutate = <T>(work: () => Promise<T>) =>
		serial(async () => {
			assertNoActiveWork();
			try {
				return await work();
			} finally {
				refreshAll();
			}
		});
	const shared: McpLifecycleManager = {
		start: (value) => mutate(() => manager.start(value)),
		refreshDiscovery: (value) => mutate(() => manager.refreshDiscovery(value)),
		reconnectFailed: (value) => mutate(() => manager.reconnectFailed(value)),
		stop: (value) =>
			mutate(() =>
				manager.stop({ ...value, failure_mode: "retryable_flow_cleanup" }),
			),
		getCatalogSnapshot: () => manager.getCatalogSnapshot(),
		getServerStates: () => manager.getServerStates(),
		getLifecycleEvents: () => manager.getLifecycleEvents(),
		executeTool: (value) => {
			let started = false;
			const task = serial(async () => {
				if (value.cancellation?.aborted)
					return mcpCancellationToolResult(
						value.cancellation.reason ?? "cancelled",
						value,
					);
				started = true;
				try {
					const result = await manager.executeTool(value);
					return !result.ok &&
						["mcp_protocol_error", "mcp_tool_call_failed"].includes(result.code)
						? { ...result, message: redactError(result.message) }
						: result;
				} finally {
					refreshAll();
				}
			});
			// An unrelated Session may hold the queue. A cancelled queued call owns
			// no transport work, so release its local cleanup immediately.
			return new Promise((resolve, reject) => {
				const cancelQueued = () => {
					if (!started)
						resolve(
							mcpCancellationToolResult(
								value.cancellation?.reason ?? "cancelled",
								value,
							),
						);
				};
				if (value.cancellation?.aborted) cancelQueued();
				else value.cancellation?.onAbort?.(cancelQueued);
				task.then(resolve, reject);
			});
		},
		listResources: (value) => serial(() => manager.listResources(value)),
		readResource: (value) => serial(() => manager.readResource(value)),
		listResourceTemplates: (value) =>
			serial(() => manager.listResourceTemplates(value)),
	};
	return {
		async configure(next: readonly McpServerConfig[]): Promise<void> {
			if (JSON.stringify(next) === JSON.stringify(servers)) return;
			await serial(async () => {
				try {
					const stopped = await manager.stop({
						failure_mode: "retryable_flow_cleanup",
					});
					if (
						stopped.states.some(
							(state) =>
								state.state !== "stopped" && state.state !== "disabled",
						)
					)
						throw new Error(
							"The previous MCP connections could not be closed.",
						);
					const candidate = makeManager(next);
					try {
						await candidate.start();
					} catch {
						await candidate.stop({ failure_mode: "retryable_flow_cleanup" });
						await manager.start();
						throw new Error("MCP connections could not be configured.");
					}
					manager = candidate;
					servers = structuredClone(next);
				} finally {
					refreshAll();
				}
			});
		},
		attach(
			contextInput: CreateAppServerContextWithoutCaptainInput,
			create: (value: CreateAppServerContextWithoutCaptainInput) => AppServerContext,
		): AppServerContext {
			let context: AppServerContext | undefined;
			const scoped = createFlowRunScopedMcpRuntimeCleanup({
				manager: shared,
				preserveSharedConnection: true,
				replaceHandlers: () =>
					context
						? refreshContext(context, scoped)
						: {
								source_component: "mcp",
								removed_tool_ids: [],
								registered_tool_ids: [],
							},
			});
			const execute = scoped.executeTool;
			scoped.executeTool = (tool, execution) =>
				execute(
					{
						...tool,
						provenance: {
							...(tool.provenance ?? execution.provenance),
							session_id: contextInput.sessionId,
						},
					},
					execution,
				);
			context = create({
				...contextInput,
				mcpRuntimeCleanupService: scoped.cleanupService,
				extraCapabilities: [
					...(contextInput.extraCapabilities ?? []),
					configuredMcpCapability({
						catalog: manager.getCatalogSnapshot(),
						executeTool: scoped.executeTool,
					}),
				],
			});
			Object.assign(context, {
				mcpManager: scoped.manager,
				mcpStartup: {
					states: manager.getServerStates(),
					catalog: manager.getCatalogSnapshot(),
				},
				executeMcpTool: scoped.executeTool,
				mcpRuntimeCleanupService: scoped.cleanupService,
			});
			contexts.set(context, scoped);
			const attached = context;
			detachments.set(context, () => {
				contexts.delete(attached);
			});
			return context;
		},
		read(): NonNullable<SettingsReadDTO["mcp_runtime"]> {
			const catalog = manager.getCatalogSnapshot();
			return {
				servers: manager.getServerStates().map((state) => ({
					server_id: state.server_id,
					state: state.state,
					transport_kind: state.transport_kind,
					tool_count: catalog.tools.filter(
						(tool) =>
							tool.server_id === state.server_id && tool.enabled !== false,
					).length,
					...(state.last_error ? { error_code: "connection_failed" } : {}),
				})),
			};
		},
		async reconnect(serverId: string): Promise<void> {
			await mutate(async () => {
				const stopped = await manager.stop({
					server_id: serverId,
					failure_mode: "retryable_flow_cleanup",
				});
				if (
					stopped.states.some(
						(state) =>
							state.server_id === serverId &&
							state.state !== "stopped" &&
							state.state !== "disabled",
					)
				)
					throw new Error(
						"The MCP connection could not be closed before reconnecting.",
					);
				await manager.refreshDiscovery({ server_id: serverId });
			});
		},
		async close(): Promise<void> {
			await serial(async () => {
				const result = await manager.stop({
					failure_mode: "retryable_flow_cleanup",
				});
				if (
					result.states.some(
						(state) => state.state !== "stopped" && state.state !== "disabled",
					)
				)
					throw new Error("MCP shutdown did not release every connection.");
			});
		},
	};
}
