import { McpServerConnection } from "./serverConnection";
import { readMcpResource, type ReadMcpResourceInput } from "./resourceRead";
import { mergeCatalogs } from "./catalogDiscovery";
import type { JsonValue } from "../core";
import { mcpCancellationReason, mcpCancellationToolResult } from "./cancellation";
import type {
	McpCatalogRefreshedPayload,
	McpDiscoveryCompletedPayload,
	McpEventContentRef,
	McpEventDraft,
	McpEventPayloadByType,
	McpEventProvenance,
	McpEventSink,
	McpEventType,
} from "./events";
import { assertMcpServerId, assertMcpToolName, toMcpToolId } from "./toolId";
import type {
	ExecuteMcpToolInput,
	ExecuteMcpToolResult,
	McpCatalogSnapshot,
	McpClientFactory,
	McpLifecycleEvent,
	McpLifecycleManager,
	McpLifecycleStopInput,
	McpReconnectFailedInput,
	McpReconnectFailedResult,
	McpResourceContentWriter,
	McpResourceDescriptor,
	McpResourceTemplateDescriptor,
	McpServerConfig,
	McpServerId,
	McpServerRuntimeState,
	McpToolDescriptor,
	ReadMcpResourceResult,
} from "./types";

export type CreateLifecycleMcpManagerInput = {
	servers: readonly McpServerConfig[];
	clientFactory: McpClientFactory;
	eventSink?: McpEventSink;
	resourceContentWriter?: McpResourceContentWriter;
	now?: () => string;
	sleep?: (delayMs: number) => Promise<void> | void;
};

type McpLifecycleActionInput = {
	server_id?: McpServerId;
	event_provenance?: McpEventProvenance;
};

export function createLifecycleMcpManager(
	input: CreateLifecycleMcpManagerInput,
): McpLifecycleManager {
	return new DefaultMcpLifecycleManager(input);
}

class DefaultMcpLifecycleManager implements McpLifecycleManager {
	private readonly entries = new Map<McpServerId, McpServerConnection>();
	private readonly events: McpLifecycleEvent[] = [];
	private readonly emittedConfiguredEvents = new Set<McpServerId>();
	private readonly emittedDisabledEvents = new Set<McpServerId>();
	private readonly now: () => string;
	private readonly sleep: (delayMs: number) => Promise<void>;

	constructor(private readonly input: CreateLifecycleMcpManagerInput) {
		this.now = input.now ?? (() => new Date().toISOString());
		this.sleep = async (delayMs) => {
			if (delayMs <= 0) return;
			if (input.sleep) {
				await input.sleep(delayMs);
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		};
		validateServerConfigs(input.servers);
		for (const config of input.servers) {
			const entry = new McpServerConnection(config, {
				createClient: (config) => this.input.clientFactory.createClient(config),
				now: this.now,
				sleep: this.sleep,
				normalizeError,
				record: this.record.bind(this),
				emitEvent: this.emitEvent.bind(this),
				discoveryCompletedPayload: buildDiscoveryCompletedPayload,
				emitCatalogRefreshed: this.emitCatalogRefreshed.bind(this),
			});
			this.entries.set(config.server_id, entry);
			this.record(
				config.enabled === false
					? "mcp.server.disabled"
					: "mcp.server.configured",
				config.server_id,
			);
		}
	}

	start(input: McpLifecycleActionInput = {}) {
		return this.connectSelected("start", input);
	}

	refreshDiscovery(input: McpLifecycleActionInput = {}) {
		return this.connectSelected("refresh", input);
	}

	private async connectSelected(
		reason: "start" | "refresh",
		input: McpLifecycleActionInput,
	) {
		for (const entry of this.selectEntries(input.server_id)) {
			await this.emitServerConfiguredOnce(entry, input.event_provenance);
			if (entry.config.enabled === false) {
				entry.mark("disabled");
				this.record("mcp.server.disabled", entry.config.server_id);
				await this.emitServerDisabledOnce(entry, input.event_provenance);
				continue;
			}
			if (reason === "start" && entry.config.discovery?.auto_start === false) {
				entry.mark("configured");
				continue;
			}
			await entry.connectAndDiscover(reason, input.event_provenance);
		}
		await this.emitCatalogRefreshed(
			reason,
			input.server_id,
			input.event_provenance,
		);
		return {
			states: this.getServerStates(),
			catalog: this.getCatalogSnapshot(),
		};
	}

	async reconnectFailed(
		input: McpReconnectFailedInput = {},
	): Promise<McpReconnectFailedResult> {
		const attemptedServerIds: McpServerId[] = [];
		const reconnectedServerIds: McpServerId[] = [];
		const failedServerIds: McpServerId[] = [];
		const skippedServerIds: McpServerId[] = [];

		for (const entry of this.selectEntries(input.server_id)) {
			await this.emitServerConfiguredOnce(entry, input.event_provenance);
			if (!this.shouldReconnectFailedEntry(entry)) {
				skippedServerIds.push(entry.config.server_id);
				continue;
			}

			attemptedServerIds.push(entry.config.server_id);
			await entry.connectAndDiscover("runtime_reconnect",
				input.event_provenance,
			);
			if (entry.status.state === "ready") {
				reconnectedServerIds.push(entry.config.server_id);
			} else {
				failedServerIds.push(entry.config.server_id);
			}
		}

		if (attemptedServerIds.length > 0) {
			await this.emitCatalogRefreshed(
				"runtime_reconnect",
				input.server_id,
				input.event_provenance,
			);
		}

		return {
			states: this.getServerStates(),
			catalog: this.getCatalogSnapshot(),
			attempted_server_ids: attemptedServerIds.sort(),
			reconnected_server_ids: reconnectedServerIds.sort(),
			failed_server_ids: failedServerIds.sort(),
			skipped_server_ids: skippedServerIds.sort(),
		};
	}

	async stop(input: McpLifecycleStopInput = {}) {
		const retryableFlowRunCleanup =
			input.failure_mode === "retryable_flow_cleanup";
		for (const entry of this.selectEntries(input.server_id)) {
			await this.emitServerConfiguredOnce(entry, input.event_provenance);
			await entry.stop(input, retryableFlowRunCleanup);
		}
		await this.emitCatalogRefreshed(
			"stop",
			input.server_id,
			input.event_provenance,
		);
		return { states: this.getServerStates() };
	}

	getServerStates(): readonly McpServerRuntimeState[] {
		return [...this.entries.values()]
			.map((entry) => ({ ...entry.status }))
			.sort((left, right) => left.server_id.localeCompare(right.server_id));
	}

	getLifecycleEvents(): readonly McpLifecycleEvent[] {
		return this.events.map((event) => ({ ...event }));
	}

	getCatalogSnapshot(): McpCatalogSnapshot {
		return mergeCatalogs(this.entries.values());
	}

	async executeTool(input: ExecuteMcpToolInput): Promise<ExecuteMcpToolResult> {
		const entry = this.entries.get(input.server_id);
		const unavailable = this.unavailableFailure(entry, input.server_id);
		if (unavailable) return unavailable;

		if (!entry?.client) {
			return failure(
				"mcp_server_unavailable",
				`MCP server ${input.server_id} is unavailable.`,
				{ server_id: input.server_id },
			);
		}

		const tool = entry.snapshot?.tools.find(
			(candidate) => candidate.tool_name === input.tool_name,
		);
		if (!tool) {
			return failure(
				"mcp_tool_not_found",
				`MCP tool ${input.server_id}.${input.tool_name} is not available.`,
				{ server_id: input.server_id, tool_name: input.tool_name },
			);
		}
		if (tool.enabled === false) {
			return failure(
				"mcp_tool_disabled",
				`MCP tool ${input.server_id}.${input.tool_name} is disabled.`,
				{ server_id: input.server_id, tool_name: input.tool_name },
			);
		}

		try {
			const cancellationReason = mcpCancellationReason(input.cancellation);
			if (cancellationReason) {
				return mcpCancellationToolResult(cancellationReason, input);
			}
			return await entry.client.callTool({
				name: input.tool_name,
				arguments_json: input.arguments_json,
				cancellation: input.cancellation,
				provenance: input.provenance,
			});
		} catch (error) {
			const cancellationReason = mcpCancellationReason(input.cancellation);
			if (cancellationReason) {
				return mcpCancellationToolResult(cancellationReason, input);
			}
			const normalized = await entry.markRuntimeProtocolBreak(error);
			return this.protocolFailure(input.server_id, normalized);
		}
	}

	async listResources(
		input: { server_id?: McpServerId } = {},
	): Promise<readonly McpResourceDescriptor[]> {
		const resources = this.getCatalogSnapshot().resources ?? [];
		return resources.filter((resource) =>
			input.server_id ? resource.server_id === input.server_id : true,
		);
	}

	readResource(input: ReadMcpResourceInput): Promise<ReadMcpResourceResult> {
		return readMcpResource(input, {
			lookupEntry: (serverId) => this.entries.get(serverId),
			unavailableFailure: this.unavailableFailure.bind(this),
			protocolFailure: this.protocolFailure.bind(this),
			normalizeError,
			markRuntimeProtocolBreak: (entry, error, provenance) => entry.markRuntimeProtocolBreak(error, provenance),
			writeResourceContent: (input) => this.input.resourceContentWriter?.writeResourceContent(input),
			record: this.record.bind(this),
			emitEvent: this.emitEvent.bind(this),
			emitResourceDenied: this.emitResourceDenied.bind(this),
		});
	}

	async listResourceTemplates(
		input: { server_id?: McpServerId } = {},
	): Promise<readonly McpResourceTemplateDescriptor[]> {
		const templates = this.getCatalogSnapshot().resourceTemplates ?? [];
		return templates.filter((template) =>
			input.server_id ? template.server_id === input.server_id : true,
		);
	}

	private selectEntries(serverId?: McpServerId): readonly McpServerConnection[] {
		if (!serverId) return [...this.entries.values()];
		const entry = this.entries.get(serverId);
		if (!entry) {
			throw new Error(`MCP server ${serverId} is not configured.`);
		}
		return [entry];
	}

	private shouldReconnectFailedEntry(entry: McpServerConnection): boolean {
		return (
			entry.config.enabled !== false &&
			entry.config.discovery?.reconnect_on_runtime_break === true &&
			entry.status.state === "failed"
		);
	}

	private unavailableFailure(
		entry: McpServerConnection | undefined,
		serverId: McpServerId,
	): Extract<ExecuteMcpToolResult, { ok: false }> | undefined {
		if (!entry) {
			return failure(
				"mcp_server_not_found",
				`MCP server ${serverId} is not configured.`,
				{ server_id: serverId },
			);
		}
		if (entry.status.state !== "ready" || !entry.client) {
			return failure(
				entry.status.state === "disabled"
					? "mcp_server_disabled"
					: "mcp_server_unavailable",
				`MCP server ${serverId} is ${entry.status.state}.`,
				{ server_id: serverId, state: entry.status.state },
			);
		}
		return undefined;
	}

	private protocolFailure(
		serverId: McpServerId,
		error: unknown,
	): Extract<ExecuteMcpToolResult, { ok: false }> {
		const normalized = isNormalizedError(error) ? error : normalizeError(error);
		return failure("mcp_protocol_error", normalized.message, {
			server_id: serverId,
			code: normalized.code,
		});
	}

	private record(
		kind: McpLifecycleEvent["kind"],
		serverId: McpServerId,
		error?: { code: string; message: string },
	): void {
		const event: McpLifecycleEvent = {
			kind,
			server_id: serverId,
			at: this.now(),
		};
		if (error) {
			event.code = error.code;
			event.message = error.message;
		}
		this.events.push(event);
	}

	private async emitServerConfiguredOnce(
		entry: McpServerConnection,
		eventProvenance?: McpEventProvenance,
	): Promise<void> {
		if (this.emittedConfiguredEvents.has(entry.config.server_id)) return;
		await this.emitEvent(
			"mcp.server.configured",
			buildServerConfiguredPayload(entry.config),
			eventProvenance,
		);
		this.emittedConfiguredEvents.add(entry.config.server_id);
	}

	private async emitServerDisabledOnce(
		entry: McpServerConnection,
		eventProvenance?: McpEventProvenance,
	): Promise<void> {
		if (this.emittedDisabledEvents.has(entry.config.server_id)) return;
		await this.emitEvent(
			"mcp.server.disabled",
			{
				server_id: entry.config.server_id,
				transport_kind: entry.config.transport.kind,
				reason: "config_disabled",
			},
			eventProvenance,
		);
		this.emittedDisabledEvents.add(entry.config.server_id);
	}

	private async emitCatalogRefreshed(
		reason: McpCatalogRefreshedPayload["reason"],
		targetServerId: McpServerId | undefined,
		eventProvenance?: McpEventProvenance,
	): Promise<void> {
		const catalog = this.getCatalogSnapshot();
		await this.emitEvent(
			"mcp.catalog.refreshed",
			{
				reason,
				target_server_id: targetServerId,
				generated_at: catalog.generated_at,
				server_states: this.getServerStates().map(buildServerStateFact),
				catalog: buildCatalogFact(catalog),
			},
			eventProvenance,
		);
	}

	private async emitEvent<TEventType extends McpEventType>(
		eventType: TEventType,
		payload: McpEventPayloadByType[TEventType],
		eventProvenance?: McpEventProvenance,
		options: { content_refs?: McpEventContentRef[] } = {},
	): Promise<void> {
		if (!this.input.eventSink) return;
		const event = pruneUndefined({
			component: "mcp",
			event_type: eventType,
			payload_schema_version: 1,
			occurred_at: this.now(),
			...(eventProvenance ?? {}),
			...options,
			payload,
		}) as McpEventDraft;
		await this.input.eventSink.emit(event);
	}

	private async emitResourceDenied(
		input: {
			server_id: McpServerId;
			uri: string;
			event_provenance?: McpEventProvenance;
		},
		denied: {
			reason: McpEventPayloadByType["mcp.resource.denied"]["reason"];
			error: McpEventPayloadByType["mcp.resource.denied"]["error"];
			structured?: McpEventPayloadByType["mcp.resource.denied"]["structured"];
		},
	): Promise<void> {
		this.record("mcp.resource.denied", input.server_id, denied.error);
		await this.emitEvent(
			"mcp.resource.denied",
			{
				server_id: input.server_id,
				uri: input.uri,
				reason: denied.reason,
				error: denied.error,
				structured: denied.structured,
			},
			input.event_provenance,
		);
	}
}

function buildServerConfiguredPayload(
	config: McpServerConfig,
): McpEventPayloadByType["mcp.server.configured"] {
	const discovery = config.discovery
		? {
				auto_start: config.discovery.auto_start,
				reconnect_on_runtime_break: config.discovery.reconnect_on_runtime_break,
				timeout_ms: config.discovery.timeout_ms,
				retry: config.discovery.retry
					? {
							max_attempts: config.discovery.retry.max_attempts,
							initial_delay_ms: config.discovery.retry.initial_delay_ms,
							max_delay_ms: config.discovery.retry.max_delay_ms,
							backoff_multiplier: config.discovery.retry.backoff_multiplier,
						}
					: undefined,
			}
		: undefined;
	const policy =
		config.tool_allow || config.tool_deny
			? {
					tool_allow: config.tool_allow ? [...config.tool_allow] : undefined,
					tool_deny: config.tool_deny ? [...config.tool_deny] : undefined,
				}
			: undefined;

	return {
		server_id: config.server_id,
		display_name: config.display_name,
		enabled: config.enabled !== false,
		transport_kind: config.transport.kind,
		discovery,
		policy,
	};
}

function buildDiscoveryCompletedPayload(
	entry: McpServerConnection,
): McpDiscoveryCompletedPayload {
	const snapshot = entry.snapshot;
	if (!snapshot) {
		throw new Error(
			`Cannot emit discovery completion for ${entry.config.server_id} without a snapshot.`,
		);
	}
	const catalog = buildCatalogFact(snapshot);
	return {
		server_id: entry.config.server_id,
		transport_kind: entry.config.transport.kind,
		discovered_at: snapshot.generated_at,
		tools: catalog.tools,
		resources: catalog.resources,
		resource_templates: catalog.resource_templates,
		counts: catalog.counts,
	};
}

function buildCatalogFact(
	catalog: McpCatalogSnapshot,
): McpCatalogRefreshedPayload["catalog"] {
	const tools = catalog.tools.map(buildToolFact).sort(compareMcpToolFacts);
	const resources = (catalog.resources ?? [])
		.map(buildResourceFact)
		.sort(compareResourceFacts);
	const resourceTemplates = (catalog.resourceTemplates ?? [])
		.map(buildResourceTemplateFact)
		.sort(compareResourceTemplateFacts);

	return {
		generated_at: catalog.generated_at,
		tools,
		resources,
		resource_templates: resourceTemplates,
		counts: {
			tool_count: tools.length,
			enabled_tool_count: tools.filter((tool) => tool.enabled).length,
			disabled_tool_count: tools.filter((tool) => !tool.enabled).length,
			resource_count: resources.length,
			resource_template_count: resourceTemplates.length,
		},
	};
}

function buildToolFact(
	tool: McpToolDescriptor,
): McpDiscoveryCompletedPayload["tools"][number] {
	return {
		server_id: tool.server_id,
		tool_name: tool.tool_name,
		tool_id: toMcpToolId({
			server_id: tool.server_id,
			tool_name: tool.tool_name,
		}),
		display_name: tool.display_name,
		description: tool.description,
		input_schema: tool.input_schema,
		enabled: tool.enabled !== false,
		read_only: tool.read_only ?? true,
		spec_hash: tool.spec_hash,
	};
}

function buildResourceFact(
	resource: McpResourceDescriptor,
): McpDiscoveryCompletedPayload["resources"][number] {
	return {
		server_id: resource.server_id,
		uri: resource.uri,
		name: resource.name,
		description: resource.description,
		mime: resource.mime,
		metadata: resource.metadata,
	};
}

function buildResourceTemplateFact(
	template: McpResourceTemplateDescriptor,
): McpDiscoveryCompletedPayload["resource_templates"][number] {
	return {
		server_id: template.server_id,
		uri_template: template.uri_template,
		name: template.name,
		description: template.description,
		mime: template.mime,
		metadata: template.metadata,
	};
}

function buildServerStateFact(
	state: McpServerRuntimeState,
): McpCatalogRefreshedPayload["server_states"][number] {
	return {
		server_id: state.server_id,
		transport_kind: state.transport_kind,
		state: state.state,
		updated_at: state.updated_at,
		ready_at: state.ready_at,
		discovered_at: state.discovered_at,
		last_error: state.last_error,
	};
}

function compareMcpToolFacts(
	left: McpDiscoveryCompletedPayload["tools"][number],
	right: McpDiscoveryCompletedPayload["tools"][number],
) {
	return `${left.server_id}.${left.tool_name}`.localeCompare(
		`${right.server_id}.${right.tool_name}`,
	);
}

function compareResourceFacts(
	left: McpDiscoveryCompletedPayload["resources"][number],
	right: McpDiscoveryCompletedPayload["resources"][number],
) {
	return `${left.server_id}.${left.uri}`.localeCompare(
		`${right.server_id}.${right.uri}`,
	);
}

function compareResourceTemplateFacts(
	left: McpDiscoveryCompletedPayload["resource_templates"][number],
	right: McpDiscoveryCompletedPayload["resource_templates"][number],
) {
	return `${left.server_id}.${left.uri_template}`.localeCompare(
		`${right.server_id}.${right.uri_template}`,
	);
}

function pruneUndefined(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => pruneUndefined(item));
	}
	if (!value || typeof value !== "object") {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, entryValue]) => entryValue !== undefined)
			.map(([key, entryValue]) => [key, pruneUndefined(entryValue)]),
	);
}

function validateServerConfigs(servers: readonly McpServerConfig[]): void {
	const seen = new Set<string>();
	for (const server of servers) {
		assertMcpServerId(server.server_id);
		if (seen.has(server.server_id)) {
			throw new Error(`Duplicate MCP server_id ${server.server_id}.`);
		}
		seen.add(server.server_id);
		for (const tool of [
			...(server.tool_allow ?? []),
			...(server.tool_deny ?? []),
		]) {
			assertMcpToolName(tool);
		}
	}
}

function failure(
	code: string,
	message: string,
	structured: Record<string, JsonValue>,
): Extract<ExecuteMcpToolResult, { ok: false }> {
	return { ok: false, code, message, structured };
}

function normalizeError(error: unknown): { code: string; message: string } {
	if (error instanceof Error) {
		return { code: error.name || "error", message: error.message };
	}
	return { code: "unknown_error", message: String(error) };
}

function isNormalizedError(
	error: unknown,
): error is { code: string; message: string } {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		"message" in error &&
		typeof error.code === "string" &&
		typeof error.message === "string"
	);
}
