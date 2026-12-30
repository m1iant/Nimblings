import { mcpCancellationToolResult } from "../../mcp";
import {
	createLifecycleMcpManager,
	createSdkMcpClientFactory,
	type McpCancellationSignal,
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
	let activeReads = 0;
	let writing = false;
	const waitingReads: Array<() => void> = [];
	const waitingWrites: Array<() => void> = [];
	const stdioQueues = new Map<string, Promise<unknown>>();
	function makeManager(config: readonly McpServerConfig[]) {
		return createLifecycleMcpManager({
			servers: config,
			clientFactory: input.clientFactory ?? createSdkMcpClientFactory(),
			now: input.now,
		});
	}
	function pumpLock(): void {
		if (writing) return;
		if (waitingWrites.length > 0) {
			if (activeReads === 0) {
				writing = true;
				waitingWrites.shift()?.();
			}
			return;
		}
		while (waitingReads.length > 0) {
			activeReads += 1;
			waitingReads.shift()?.();
		}
	}
	async function withWriteLock<T>(work: () => Promise<T>): Promise<T> {
		if (writing || activeReads > 0 || waitingWrites.length > 0) {
			await new Promise<void>((resolve) => {
				waitingWrites.push(resolve);
			});
		} else {
			writing = true;
		}
		try {
			return await work();
		} finally {
			writing = false;
			pumpLock();
		}
	}
	async function withReadLock<T>(
		work: () => Promise<T>,
		cancellation?: McpCancellationSignal,
	): Promise<{ cancelled: true } | { cancelled: false; value: T }> {
		if (cancellation?.aborted) return { cancelled: true };
		if (writing || waitingWrites.length > 0) {
			const acquired = await new Promise<boolean>((resolve) => {
				let settled = false;
				const entry = () => {
					if (settled) return;
					settled = true;
					resolve(true);
				};
				const onAbort = () => {
					if (settled) return;
					settled = true;
					const idx = waitingReads.indexOf(entry);
					if (idx >= 0) waitingReads.splice(idx, 1);
					resolve(false);
				};
				cancellation?.onAbort?.(onAbort);
				waitingReads.push(entry);
			});
			if (!acquired) return { cancelled: true };
		} else {
			activeReads += 1;
		}
		try {
			if (cancellation?.aborted) return { cancelled: true };
			return { cancelled: false, value: await work() };
		} finally {
			activeReads -= 1;
			pumpLock();
		}
	}
	function queueStdioServer<T>(
		serverId: string,
		work: () => Promise<T>,
		cancellation?: McpCancellationSignal,
		onCancelled?: () => T,
	): Promise<T> {
		let started = false;
		const previous = stdioQueues.get(serverId) ?? Promise.resolve();
		const task = previous.then(async () => {
			if (cancellation?.aborted && onCancelled) return onCancelled();
			started = true;
			return work();
		});
		const tail = task.catch(() => undefined);
		stdioQueues.set(serverId, tail);
		void tail.finally(() => {
			if (stdioQueues.get(serverId) === tail) stdioQueues.delete(serverId);
		});
		if (!cancellation || !onCancelled) return task;
		// An unrelated Session may hold this stdio pipe. A cancelled queued call
		// owns no transport work, so release its local cleanup immediately.
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			const finish = (value: T) => {
				if (settled) return;
				settled = true;
				resolve(value);
			};
			const cancelQueued = () => {
				if (!started) finish(onCancelled());
			};
			if (cancellation.aborted) cancelQueued();
			else cancellation.onAbort?.(cancelQueued);
			task.then(finish, (error) => {
				if (settled) return;
				settled = true;
				reject(error);
			});
		});
	}
	function isStdioServer(serverId: string): boolean {
		return (
			servers.find((server) => server.server_id === serverId)?.transport.kind ===
			"stdio"
		);
	}
	function serverStateSignature(): string {
		return manager
			.getServerStates()
			.map((state) => `${state.server_id}:${state.state}:${state.discovered_at ?? ""}`)
			.join("|");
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
			if (server.transport.kind === "streamable_http") {
				try {
					const parsedUrl = new URL(server.transport.url);
					for (const [, paramValue] of parsedUrl.searchParams.entries()) {
						if (paramValue) {
							message = message.replaceAll(paramValue, "[redacted]");
							message = message.replaceAll(
								encodeURIComponent(paramValue),
								"[redacted]",
							);
						}
					}
				} catch {
					// Ignore malformed URLs during best-effort error redaction.
				}
			}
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
		withWriteLock(async () => {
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
		executeTool: async (value) => {
			const cancelledResult = () =>
				mcpCancellationToolResult(
					value.cancellation?.reason ?? "cancelled",
					value,
				);
			const read = await withReadLock(async () => {
				const runCall = async () => {
					if (value.cancellation?.aborted) return cancelledResult();
					const before = serverStateSignature();
					try {
						const result = await manager.executeTool(value);
						return !result.ok &&
							["mcp_protocol_error", "mcp_tool_call_failed"].includes(
								result.code,
							)
							? { ...result, message: redactError(result.message) }
							: result;
					} finally {
						if (serverStateSignature() !== before) refreshAll();
					}
				};
				return isStdioServer(value.server_id)
					? queueStdioServer(
							value.server_id,
							runCall,
							value.cancellation,
							cancelledResult,
						)
					: runCall();
			}, value.cancellation);
			return read.cancelled ? cancelledResult() : read.value;
		},
		listResources: async (value) => {
			const read = await withReadLock(() => manager.listResources(value));
			return read.cancelled ? [] : read.value;
		},
		readResource: async (value) => {
			const read = await withReadLock(() =>
				isStdioServer(value.server_id)
					? queueStdioServer(value.server_id, () =>
							manager.readResource(value),
						)
					: manager.readResource(value),
			);
			return read.cancelled
				? {
						ok: false,
						code: "cancelled",
						message: "MCP resource read was cancelled.",
					}
				: read.value;
		},
		listResourceTemplates: async (value) => {
			const read = await withReadLock(() =>
				manager.listResourceTemplates(value),
			);
			return read.cancelled ? [] : read.value;
		},
	};
	return {
		async configure(next: readonly McpServerConfig[]): Promise<void> {
			if (JSON.stringify(next) === JSON.stringify(servers)) return;
			await withWriteLock(async () => {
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
					...(state.last_error
						? { error_code: classifyMcpErrorCode(state.last_error) }
						: {}),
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
			await withWriteLock(async () => {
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

function classifyMcpErrorCode(error: {
	code?: string;
	message?: string;
}): string {
	const text = `${error.code ?? ""} ${error.message ?? ""}`.toLowerCase();
	if (/timed? ?out|abort|etimedout/.test(text)) return "timeout";
	if (/\b401\b|\b403\b|unauthorized|forbidden|auth/.test(text))
		return "auth_failed";
	if (/\b4\d\d\b|\b5\d\d\b|http \d{3}/.test(text)) return "http_error";
	if (
		/econnrefused|enotfound|econnreset|ehostunreach|fetch failed|unable to connect|network|enoent/.test(
			text,
		)
	)
		return "unreachable";
	return "connection_failed";
}
