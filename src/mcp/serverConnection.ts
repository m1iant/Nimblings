import { discoverCatalog } from "./catalogDiscovery";
import type {
	McpCatalogRefreshedPayload,
	McpDiscoveryCompletedPayload,
	McpEventContentRef,
	McpEventPayloadByType,
	McpEventProvenance,
	McpEventType,
} from "./events";
import type {
	McpCatalogSnapshot,
	McpClientFactory,
	McpClientState,
	McpDisconnectResult,
	McpInitializeResult,
	McpLifecycleEvent,
	McpLifecycleStopInput,
	McpProtocolClient,
	McpServerConfig,
	McpServerId,
	McpServerRuntimeState,
} from "./types";

type McpDiscoveryReason = "start" | "refresh" | "runtime_reconnect";

type McpRetryPolicy = {
	maxAttempts: number;
	initialDelayMs: number;
	maxDelayMs: number;
	backoffMultiplier: number;
};

type McpDiscoveryRetryConfig = NonNullable<
	NonNullable<McpServerConfig["discovery"]>["retry"]
>;

type McpConnectDiscoverFailure = {
	phase: "connect" | "discover";
	error: { code: string; message: string };
};

const RETRYABLE_FLOW_CLEANUP_STOP_ERROR = {
	code: "mcp_flow_cleanup_stop_failed",
	message: "MCP runtime cleanup failed and requires retry.",
} as const;

const MCP_CLIENT_CLEANUP_PENDING = {
	code: "mcp_client_cleanup_pending",
	message: "MCP client cleanup must finish before reconnecting.",
} as const;

function mcpDisconnectRequiresRetry(result: McpDisconnectResult): boolean {
	return result.status === "failed" || result.status === "kill_failed";
}

function resolveRetryPolicy(
	retry: McpDiscoveryRetryConfig | undefined,
): McpRetryPolicy {
	const maxAttempts = Math.max(1, Math.floor(retry?.max_attempts ?? 1));
	const initialDelayMs = Math.max(0, Math.floor(retry?.initial_delay_ms ?? 0));
	const fallbackMaxDelayMs = initialDelayMs;
	const maxDelayMs = Math.max(
		0,
		Math.floor(retry?.max_delay_ms ?? fallbackMaxDelayMs),
	);
	const backoffMultiplier = Math.max(1, retry?.backoff_multiplier ?? 2);
	return {
		maxAttempts,
		initialDelayMs,
		maxDelayMs: maxDelayMs || initialDelayMs,
		backoffMultiplier,
	};
}

function retryDelayMs(
	policy: McpRetryPolicy,
	completedAttempt: number,
): number {
	if (policy.initialDelayMs <= 0) return 0;
	const delay =
		policy.initialDelayMs *
		policy.backoffMultiplier ** Math.max(0, completedAttempt - 1);
	return Math.min(policy.maxDelayMs, Math.round(delay));
}

export type McpServerConnectionDependencies = {
	createClient: McpClientFactory["createClient"];
	now(): string;
	sleep(delayMs: number): Promise<void>;
	normalizeError(error: unknown): { code: string; message: string };
	record(
		kind: McpLifecycleEvent["kind"],
		serverId: McpServerId,
		error?: { code: string; message: string },
	): void;
	emitEvent<T extends McpEventType>(
		eventType: T,
		payload: McpEventPayloadByType[T],
		provenance?: McpEventProvenance,
		options?: { content_refs?: McpEventContentRef[] },
	): Promise<void>;
	discoveryCompletedPayload(entry: McpServerConnection): McpDiscoveryCompletedPayload;
	emitCatalogRefreshed(
		reason: McpCatalogRefreshedPayload["reason"],
		serverId: McpServerId | undefined,
		provenance?: McpEventProvenance,
	): Promise<void>;
};

export class McpServerConnection {
	status: McpServerRuntimeState;
	client?: McpProtocolClient;
	cleanupPending?: boolean;
	snapshot?: McpCatalogSnapshot;

	constructor(
		readonly config: McpServerConfig,
		private readonly deps: McpServerConnectionDependencies,
	) {
		this.status = {
			server_id: config.server_id,
			transport_kind: config.transport.kind,
			state: config.enabled === false ? "disabled" : "configured",
			updated_at: deps.now(),
		};
	}

	async connectAndDiscover(
		reason: McpDiscoveryReason,
		eventProvenance?: McpEventProvenance
	): Promise<void> {
		if (
			this.cleanupPending &&
			!(await this.closeClientAfterFailedAttempt())
		) {
			await this.markConnectFailed(reason,
				{ phase: "connect", error: MCP_CLIENT_CLEANUP_PENDING },
				eventProvenance,
			);
			return;
		}
		const retryPolicy = resolveRetryPolicy(this.config.discovery?.retry);
		let failure: McpConnectDiscoverFailure | undefined;

		for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt++) {
			failure = await this.tryConnectAndDiscover(reason,
				eventProvenance,
			);
			if (!failure) return;

			if (!(await this.closeClientAfterFailedAttempt())) break;
			if (attempt < retryPolicy.maxAttempts) {
				await this.deps.sleep(retryDelayMs(retryPolicy, attempt));
			}
		}

		if (failure) {
			await this.markConnectFailed(reason,
				failure,
				eventProvenance,
			);
		}
	}

	private async tryConnectAndDiscover(
		reason: McpDiscoveryReason,
		eventProvenance?: McpEventProvenance
	): Promise<McpConnectDiscoverFailure | undefined> {
		this.mark("connecting");
		this.deps.record("mcp.connection.started", this.config.server_id);
		await this.deps.emitEvent(
			"mcp.connection.started",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				timeout_ms: this.config.discovery?.timeout_ms,
			},
			eventProvenance,
		);

		let initializeResult: McpInitializeResult;
		try {
			if (!this.client) {
				this.client = this.deps.createClient(this.config);
			}
			initializeResult = await this.client.connect({
				timeout_ms: this.config.discovery?.timeout_ms,
			});
		} catch (error) {
			return { phase: "connect", error: this.deps.normalizeError(error) };
		}

		this.mark("connected");
		await this.deps.emitEvent(
			"mcp.connection.ready",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				protocol_version: initializeResult.protocol_version,
				server_info: initializeResult.server_info,
				capabilities: initializeResult.capabilities,
			},
			eventProvenance,
		);

		this.mark("discovering");
		this.deps.record("mcp.discovery.started", this.config.server_id);
		await this.deps.emitEvent(
			"mcp.discovery.started",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				reason,
			},
			eventProvenance,
		);

		try {
			this.snapshot = await discoverCatalog(this, this.deps.now);
		} catch (error) {
			return { phase: "discover", error: this.deps.normalizeError(error) };
		}

		this.mark("ready", {
			ready_at: this.snapshot.generated_at,
			discovered_at: this.snapshot.generated_at,
		});
		this.deps.record("mcp.discovery.completed", this.config.server_id);
		this.deps.record("mcp.connection.ready", this.config.server_id);
		await this.deps.emitEvent(
			"mcp.discovery.completed",
			this.deps.discoveryCompletedPayload(this),
			eventProvenance,
		);
		return undefined;
	}

	private async closeClientAfterFailedAttempt(

	): Promise<boolean> {
		this.snapshot = undefined;
		const client = this.client;
		if (!client) {
			this.cleanupPending = false;
			return true;
		}
		try {
			const result = await client.disconnect();
			if (result && mcpDisconnectRequiresRetry(result)) {
				this.cleanupPending = true;
				return false;
			}
		} catch {
			this.cleanupPending = true;
			return false;
		}
		this.client = undefined;
		this.cleanupPending = false;
		return true;
	}

	private async markConnectFailed(
		reason: McpDiscoveryReason,
		failure: McpConnectDiscoverFailure,
		eventProvenance?: McpEventProvenance
	): Promise<void> {
		this.snapshot = undefined;
		this.mark("failed", { last_error: failure.error });
		if (failure.phase === "discover") {
			this.deps.record(
				"mcp.discovery.failed",
				this.config.server_id,
				failure.error,
			);
			this.deps.record(
				"mcp.connection.failed",
				this.config.server_id,
				failure.error,
			);
			await this.deps.emitEvent(
				"mcp.discovery.failed",
				{
					server_id: this.config.server_id,
					transport_kind: this.config.transport.kind,
					reason,
					error: failure.error,
				},
				eventProvenance,
			);
			await this.deps.emitEvent(
				"mcp.connection.failed",
				{
					server_id: this.config.server_id,
					transport_kind: this.config.transport.kind,
					phase: "discover",
					error: failure.error,
				},
				eventProvenance,
			);
			return;
		}

		this.deps.record("mcp.connection.failed", this.config.server_id, failure.error);
		await this.deps.emitEvent(
			"mcp.connection.failed",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				phase: "connect",
				error: failure.error,
			},
			eventProvenance,
		);
	}

	async markRuntimeProtocolBreak(
		error: unknown,
		eventProvenance?: McpEventProvenance
	): Promise<{ code: string; message: string }> {
		const normalized = this.deps.normalizeError(error);
		this.snapshot = undefined;
		this.mark("failed", { last_error: normalized });
		this.deps.record("mcp.connection.failed", this.config.server_id, normalized);
		const closed = await this.closeClientAfterFailedAttempt();
		await this.deps.emitEvent(
			"mcp.connection.failed",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				phase: "runtime",
				error: normalized,
			},
			eventProvenance,
		);
		if (closed && this.config.discovery?.reconnect_on_runtime_break === true) {
			await this.connectAndDiscover("runtime_reconnect",
				eventProvenance,
			);
			await this.deps.emitCatalogRefreshed(
				"runtime_reconnect",
				this.config.server_id,
				eventProvenance,
			);
		}
		return normalized;
	}

	mark(
		state: McpClientState,
		extra: Partial<McpServerRuntimeState> = {}
	): void {
		this.status = {
			server_id: this.config.server_id,
			transport_kind: this.config.transport.kind,
			state,
			updated_at: this.deps.now(),
			...extra,
		};
	}

	async stop(input: McpLifecycleStopInput, retryableFlowRunCleanup: boolean): Promise<void> {
		const fromState = this.status.state;
		let stopResult: McpDisconnectResult | undefined;
		if (this.client) {
			this.mark("stopping");
			try {
				stopResult = (await this.client.disconnect()) ?? undefined;
				if (stopResult && mcpDisconnectRequiresRetry(stopResult)) {
					await this.markStopFailed(
						() => retryableFlowRunCleanup
							? RETRYABLE_FLOW_CLEANUP_STOP_ERROR
							: MCP_CLIENT_CLEANUP_PENDING,
						input.event_provenance,
					);
					return;
				}
				this.client = undefined;
				this.cleanupPending = false;
			} catch (error) {
				await this.markStopFailed(
					() => retryableFlowRunCleanup
						? RETRYABLE_FLOW_CLEANUP_STOP_ERROR
						: this.deps.normalizeError(error),
					input.event_provenance,
				);
				return;
			}
		}
		this.snapshot = undefined;
		this.mark("stopped");
		this.deps.record("mcp.connection.stopped", this.config.server_id);
		await this.deps.emitEvent(
			"mcp.connection.stopped",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				from_state: fromState,
				stop_result: stopResult,
			},
			input.event_provenance,
		);
	}

	private async markStopFailed(
		failure: () => { code: string; message: string },
		eventProvenance?: McpEventProvenance,
	): Promise<void> {
		this.snapshot = undefined;
		this.cleanupPending = true;
		const error = failure();
		this.mark("failed", { last_error: error });
		this.deps.record("mcp.connection.failed", this.config.server_id, error);
		await this.deps.emitEvent(
			"mcp.connection.failed",
			{
				server_id: this.config.server_id,
				transport_kind: this.config.transport.kind,
				phase: "stop",
				error,
			},
			eventProvenance,
		);
	}
}
