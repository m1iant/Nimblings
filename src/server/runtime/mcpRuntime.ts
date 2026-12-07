import {
	jsonValueKind,
	type CommandResultDTO,
	type EffectiveAbilityPolicy,
	type JsonValue,
	commandResultDTOSchema,
	parseId,
} from "../../core";
import type { FlowRunMcpRuntimeCleanupService } from "../../execution";
import {
	checkMcpResourceAllowed,
	type PolicyCheckContext,
	type PolicyDecision,
} from "../../abilityPolicy";
import {
	type McpCatalogSnapshot,
	type McpClientFactory,
	type McpEventProvenance,
	type McpLifecycleManager,
	type McpManager,
	type McpReconnectFailedResult,
	type McpResourcePolicyCheck,
	type McpServerConfig,
	type McpServerRuntimeState,
	type ReadMcpResourceResult,
	createLifecycleMcpManager,
	createSdkMcpClientFactory,
	toMcpToolId,
} from "../../mcp";
import { listActiveFlowRunsSync } from "../../storage";
import type { FlowRunRow } from "../../storage";
import {
	type McpToolExecutionCapability,
	type ToolRegistryUpdateResult,
	type ToolRuntimeCapabilityInput,
	type ToolRuntimeCapabilityRecord,
	type ToolRuntimeManifest,
	createMcpToolHandlers,
	createToolRuntimeManifest,
} from "../../tools";
import {
	type CreateAppServerContextWithoutCaptainInput,
	createAppServerContextWithoutCaptain,
} from "../bootstrap/createAppServerContext";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	optionalStableId,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";
import { createFlowRunScopedMcpRuntimeCleanup } from "./mcpFlowCleanup";

export { createFlowRunScopedMcpRuntimeCleanup } from "./mcpFlowCleanup";

const CONFIGURED_MCP_RUNTIME_CAPABILITY_ID = "runtime.mcp.configured";

export type CreateConfiguredMcpAppServerContextInput =
	CreateAppServerContextWithoutCaptainInput & {
		mcpServers: readonly McpServerConfig[];
		mcpClientFactory?: McpClientFactory;
		mcpStartProvenance?: McpEventProvenance;
	};

export type ConfiguredMcpAppServerContext = AppServerContext & {
	mcpManager: McpLifecycleManager;
	mcpStartup: Awaited<ReturnType<McpLifecycleManager["start"]>>;
	executeMcpTool: McpToolExecutionCapability;
	mcpRuntimeCleanupService: FlowRunMcpRuntimeCleanupService;
};

export type McpRuntimeCatalogExecutableToolDTO = {
	tool_id: string;
	display_name?: string;
	description: string;
	spec_hash?: string;
	input_schema?: McpRuntimeJsonSummaryDTO;
};

export type McpRuntimeServerDTO = {
	server_id: string;
	enabled: boolean;
	transport_kind: string;
	state: string;
	last_error?: McpRuntimeJsonSummaryDTO;
	updated_at: string;
	ready_at?: string;
	discovered_at?: string;
	stopped_at?: string;
};

export type McpRuntimeToolDTO = {
	tool_id: string;
	server_id: string;
	tool_name: string;
	display_name?: string;
	description?: string;
	input_schema?: McpRuntimeJsonSummaryDTO;
	enabled: boolean;
	read_only: boolean;
	spec_hash?: string;
	discovered_at: string;
};

export type McpRuntimeResourceDTO = {
	server_id: string;
	uri: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: McpRuntimeJsonSummaryDTO;
	discovered_at: string;
};

export type McpRuntimeResourceTemplateDTO = {
	server_id: string;
	uri_template: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: McpRuntimeJsonSummaryDTO;
	discovered_at: string;
};

export type McpRuntimeJsonSummaryDTO = {
	value_kind: "object" | "array" | "string" | "number" | "boolean" | "null";
	key_count?: number;
	keys?: string[];
	keys_truncated?: boolean;
	key_limit?: number;
	item_count?: number;
	has_string_values?: boolean;
	has_number_values?: boolean;
	has_boolean_values?: boolean;
	has_null_values?: boolean;
	has_array_values?: boolean;
	has_object_values?: boolean;
};

export type McpRuntimeCatalogReadDTO = {
	kind: "mcp_runtime_catalog";
	session_id: string;
	servers: readonly McpRuntimeServerDTO[];
	tools: readonly McpRuntimeToolDTO[];
	resources: readonly McpRuntimeResourceDTO[];
	resource_templates: readonly McpRuntimeResourceTemplateDTO[];
	executable_tools: readonly McpRuntimeCatalogExecutableToolDTO[];
};

export type McpRuntimeCatalogRouteParams = {
	sessionId: string;
};

export type McpRuntimeRefreshRouteParams = {
	sessionId: string;
};

export type McpRuntimeReconnectRouteParams = {
	sessionId: string;
};

export type McpRuntimeStopRouteParams = {
	sessionId: string;
};

export type McpRuntimeRouteUnavailableDTO = {
	status: "unavailable";
	session_id: string;
	code: "mcp_runtime_not_configured";
	message: string;
};

export type McpRuntimeRouteNotFoundDTO = {
	status: "not_found";
	session_id: string;
};

export type McpRuntimeRefreshInvalidRequestDTO = {
	status: "invalid_request";
	session_id: string;
	code: string;
	message: string;
};

export type McpRuntimeReconnectInvalidRequestDTO = {
	status: "invalid_request";
	session_id: string;
	code: string;
	message: string;
};

export type McpRuntimeStopInvalidRequestDTO = {
	status: "invalid_request";
	session_id: string;
	code: string;
	message: string;
};

export type McpRuntimeCatalogRouteReadDTO =
	| McpRuntimeCatalogReadDTO
	| McpRuntimeRouteNotFoundDTO
	| McpRuntimeRouteUnavailableDTO;

export type McpRuntimeRefreshRouteReadDTO =
	| CommandResultDTO
	| McpRuntimeRouteNotFoundDTO
	| McpRuntimeRouteUnavailableDTO
	| McpRuntimeRefreshInvalidRequestDTO;

export type McpRuntimeReconnectRouteReadDTO =
	| CommandResultDTO
	| McpRuntimeRouteNotFoundDTO
	| McpRuntimeRouteUnavailableDTO
	| McpRuntimeReconnectInvalidRequestDTO;

export type McpRuntimeStopRouteReadDTO =
	| CommandResultDTO
	| McpRuntimeRouteNotFoundDTO
	| McpRuntimeRouteUnavailableDTO
	| McpRuntimeStopInvalidRequestDTO;

export type McpRuntimeCatalogRouteResponse = {
	http_status: number;
	body: McpRuntimeCatalogRouteReadDTO;
};

export type McpRuntimeRefreshRouteResponse = {
	http_status: number;
	body: McpRuntimeRefreshRouteReadDTO;
};

export type McpRuntimeReconnectRouteResponse = {
	http_status: number;
	body: McpRuntimeReconnectRouteReadDTO;
};

export type McpRuntimeStopRouteResponse = {
	http_status: number;
	body: McpRuntimeStopRouteReadDTO;
};

export type RefreshMcpRuntimeCatalogInput = {
	serverId?: string;
	eventProvenance?: McpEventProvenance;
	allowWhileActiveFlowRuns?: boolean;
};

export type RefreshMcpRuntimeCatalogResult =
	| {
			status: "refreshed";
			states: readonly McpServerRuntimeState[];
			catalog: McpCatalogSnapshot;
			registry_update: ToolRegistryUpdateResult;
	  }
	| {
			status: "blocked_active_flow_runs";
			active_flow_runs: readonly FlowRunRow[];
	  };

export type RefreshMcpRuntimeCatalogCommandInput =
	RefreshMcpRuntimeCatalogInput & {
		clientCommandId: string;
	};

export type ReconnectMcpRuntimeInput = {
	serverId?: string;
	eventProvenance?: McpEventProvenance;
	allowWhileActiveFlowRuns?: boolean;
};

export type ReconnectMcpRuntimeCommandInput = ReconnectMcpRuntimeInput & {
	clientCommandId: string;
};

export type ReconnectMcpRuntimeResult =
	| ({
			status: "reconnected";
			registry_update: ToolRegistryUpdateResult;
	  } & McpReconnectFailedResult)
	| {
			status: "blocked_active_flow_runs";
			active_flow_runs: readonly FlowRunRow[];
	  };

export type StopMcpRuntimeInput = {
	serverId?: string;
	eventProvenance?: McpEventProvenance;
	removeHandlers?: boolean;
};

export type StopMcpRuntimeCommandInput = {
	clientCommandId: string;
	eventProvenance?: McpEventProvenance;
};

export type StopMcpRuntimeResult = {
	status: "stopped";
	states: readonly McpServerRuntimeState[];
	registry_update: ToolRegistryUpdateResult;
};

export type SessionMcpRuntimeCleanupDTO =
	| {
			status: "completed";
			session_id: string;
			reason: "session_close";
			stopped_server_ids: readonly string[];
			registry_update: ToolRegistryUpdateResult;
	  }
	| {
			status: "unavailable";
			session_id: string;
			reason: "session_close";
			error: {
				code: "mcp_runtime_not_configured";
				message: string;
			};
	  };

export async function createConfiguredMcpAppServerContext(
	input: CreateConfiguredMcpAppServerContextInput,
): Promise<ConfiguredMcpAppServerContext> {
	const mcpManager = createLifecycleMcpManager({
		servers: input.mcpServers,
		clientFactory: input.mcpClientFactory ?? createSdkMcpClientFactory(),
		now: input.now,
	});
	const mcpStartup = await mcpManager.start({
		event_provenance: input.mcpStartProvenance,
	});
	const configuredContextRef: { current?: ConfiguredMcpAppServerContext } = {};
	const scopedMcpRuntime = createFlowRunScopedMcpRuntimeCleanup({
		manager: mcpManager,
		replaceHandlers(executeTool) {
			const context = configuredContextRef.current;
			if (!context?.toolInvocationService) return emptyMcpRegistryUpdate();
			const catalog = mcpManager.getCatalogSnapshot();
			const registryUpdate =
				context.toolInvocationService.replaceHandlersBySource({
					source_component: "mcp",
					handlers: createMcpToolHandlers({
						catalog,
						executeTool,
					}),
					runtime_capability_id: CONFIGURED_MCP_RUNTIME_CAPABILITY_ID,
				});
			syncConfiguredMcpRuntimeManifest(context, {
				catalog,
				executeTool,
			});
			return registryUpdate;
		},
	});
	const baseContext = createAppServerContextWithoutCaptain({
		...input,
		mcpRuntimeCleanupService: scopedMcpRuntime.cleanupService,
		extraCapabilities: [
			configuredMcpCapability({
				catalog: mcpStartup.catalog,
				executeTool: scopedMcpRuntime.executeTool,
			}),
			...(input.extraCapabilities ?? []),
		],
	});
	configuredContextRef.current = Object.assign(baseContext, {
		mcpManager: scopedMcpRuntime.manager,
		mcpStartup,
		executeMcpTool: scopedMcpRuntime.executeTool,
		mcpRuntimeCleanupService: scopedMcpRuntime.cleanupService,
	});
	return configuredContextRef.current;
}

export async function refreshMcpRuntimeCatalog(
	context: ConfiguredMcpAppServerContext,
	input: RefreshMcpRuntimeCatalogInput = {},
): Promise<RefreshMcpRuntimeCatalogResult> {
	const toolInvocationService = requireToolInvocationService(context);
	const activeFlowRuns = await listActiveFlowRunsSync(context.db);
	if (!input.allowWhileActiveFlowRuns && activeFlowRuns.length > 0) {
		return {
			status: "blocked_active_flow_runs",
			active_flow_runs: activeFlowRuns,
		};
	}

	const refreshed = await context.mcpManager.refreshDiscovery({
		server_id: input.serverId,
		event_provenance: input.eventProvenance,
	});
	const handlers = createMcpToolHandlers({
		catalog: refreshed.catalog,
		executeTool: context.executeMcpTool,
	});
	const registryUpdate = toolInvocationService.replaceHandlersBySource({
		source_component: "mcp",
		handlers,
		runtime_capability_id: CONFIGURED_MCP_RUNTIME_CAPABILITY_ID,
	});
	syncConfiguredMcpRuntimeManifest(context, {
		catalog: refreshed.catalog,
		executeTool: context.executeMcpTool,
	});
	return {
		status: "refreshed",
		states: refreshed.states,
		catalog: refreshed.catalog,
		registry_update: registryUpdate,
	};
}

export function syncConfiguredMcpRuntimeManifest(
	context: AppServerContext,
	input: Parameters<typeof createMcpToolHandlers>[0],
): void {
	const manifest = context.toolRuntimeManifest;
	if (!manifest) return;
	const generatedAt = runtimeManifestGeneratedAt(
		manifest,
		input.catalog.generated_at,
	);
	const capability = createToolRuntimeManifest({
		capabilities: [configuredMcpCapability(input)],
		now: () => generatedAt,
	}).manifest.capabilities[0];
	if (!capability) return;
	context.toolRuntimeManifest = replaceRuntimeCapabilityRecord(
		manifest,
		capability,
		generatedAt,
	);
}

function runtimeManifestGeneratedAt(
	manifest: ToolRuntimeManifest,
	candidate: string,
): string {
	const epoch = new Date(0).toISOString();
	if (candidate && candidate !== epoch) return candidate;
	return manifest.generated_at;
}

function replaceRuntimeCapabilityRecord(
	manifest: ToolRuntimeManifest,
	replacement: ToolRuntimeCapabilityRecord,
	generatedAt: string,
): ToolRuntimeManifest {
	let replaced = false;
	const capabilities = manifest.capabilities.map((capability) => {
		if (capability.capability_id !== replacement.capability_id) {
			return capability;
		}
		replaced = true;
		return replacement;
	});
	if (!replaced) capabilities.push(replacement);
	const enabledCapabilities = capabilities.filter(
		(capability) => capability.status === "enabled",
	);
	const runtimeCapabilityIdByToolId = Object.fromEntries(
		enabledCapabilities.flatMap((capability) =>
			capability.tool_ids.map(
				(toolId) => [toolId, capability.capability_id] as const,
			),
		),
	);
	return {
		...manifest,
		generated_at: generatedAt,
		capabilities,
		tool_ids: enabledCapabilities.flatMap((capability) => capability.tool_ids),
		runtime_capability_id_by_tool_id: runtimeCapabilityIdByToolId,
		handler_count: enabledCapabilities.reduce(
			(sum, capability) => sum + capability.handler_count,
			0,
		),
	};
}

export async function reconnectMcpRuntime(
	context: ConfiguredMcpAppServerContext,
	input: ReconnectMcpRuntimeInput = {},
): Promise<ReconnectMcpRuntimeResult> {
	const toolInvocationService = requireToolInvocationService(context);
	const activeFlowRuns = await listActiveFlowRunsSync(context.db);
	if (!input.allowWhileActiveFlowRuns && activeFlowRuns.length > 0) {
		return {
			status: "blocked_active_flow_runs",
			active_flow_runs: activeFlowRuns,
		};
	}

	const reconnected = await context.mcpManager.reconnectFailed({
		server_id: input.serverId,
		event_provenance: input.eventProvenance,
	});
	const registryUpdate = toolInvocationService.replaceHandlersBySource({
		source_component: "mcp",
		handlers: createMcpToolHandlers({
			catalog: reconnected.catalog,
			executeTool: context.executeMcpTool,
		}),
		runtime_capability_id: CONFIGURED_MCP_RUNTIME_CAPABILITY_ID,
	});
	syncConfiguredMcpRuntimeManifest(context, {
		catalog: reconnected.catalog,
		executeTool: context.executeMcpTool,
	});
	return {
		status: "reconnected",
		...reconnected,
		registry_update: registryUpdate,
	};
}

export async function stopConfiguredMcpRuntime(
	context: ConfiguredMcpAppServerContext,
	input: StopMcpRuntimeInput = {},
): Promise<StopMcpRuntimeResult> {
	const stopped = await context.mcpManager.stop({
		server_id: input.serverId,
		event_provenance: input.eventProvenance,
	});
	const registryUpdate: ToolRegistryUpdateResult =
		input.removeHandlers === false
			? {
					source_component: "mcp",
					removed_tool_ids: [],
					registered_tool_ids: [],
				}
			: requireToolInvocationService(context).replaceHandlersBySource({
					source_component: "mcp",
					handlers: [],
					runtime_capability_id: CONFIGURED_MCP_RUNTIME_CAPABILITY_ID,
				});
	if (input.removeHandlers !== false) {
		syncConfiguredMcpRuntimeManifest(context, {
			catalog: context.mcpManager.getCatalogSnapshot(),
			executeTool: context.executeMcpTool,
		});
	}
	return {
		status: "stopped",
		states: stopped.states,
		registry_update: registryUpdate,
	};
}

export async function cleanupSessionMcpRuntime(
	context: AppServerContext,
): Promise<SessionMcpRuntimeCleanupDTO> {
	if (!isConfiguredMcpRuntimeContext(context)) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "session_close",
			error: {
				code: "mcp_runtime_not_configured",
				message: "Configured MCP runtime is not available for this session.",
			},
		};
	}
	const stopped = await stopConfiguredMcpRuntime(context);
	return {
		status: "completed",
		session_id: context.sessionId,
		reason: "session_close",
		stopped_server_ids: stopped.states
			.filter((state) => state.state === "stopped")
			.map((state) => state.server_id),
		registry_update: stopped.registry_update,
	};
}

function emptyMcpRegistryUpdate(): ToolRegistryUpdateResult {
	return {
		source_component: "mcp",
		removed_tool_ids: [],
		registered_tool_ids: [],
	};
}

export async function refreshMcpRuntimeCatalogCommand(
	context: ConfiguredMcpAppServerContext,
	input: RefreshMcpRuntimeCatalogCommandInput,
): Promise<CommandResultDTO> {
	const result = await refreshMcpRuntimeCatalog(context, input);
	if (result.status === "blocked_active_flow_runs") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "mcp.runtime.refresh",
			error: {
				code: "mcp_refresh_blocked_by_active_flow_runs",
				message: "MCP runtime refresh is blocked while FlowRuns are active.",
				details: {
					active_flow_run_ids: result.active_flow_runs.map(
						(row) => row.flow_run_id,
					),
				},
			},
			read_model_hint: {
				kind: "session_timeline",
				session_id: context.sessionId,
			},
		});
	}
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "mcp.runtime.refresh",
		read_model_hint: {
			kind: "session_timeline",
			session_id: context.sessionId,
		},
	});
}

export async function reconnectMcpRuntimeCommand(
	context: ConfiguredMcpAppServerContext,
	input: ReconnectMcpRuntimeCommandInput,
): Promise<CommandResultDTO> {
	const result = await reconnectMcpRuntime(context, input);
	if (result.status === "blocked_active_flow_runs") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "mcp.runtime.reconnect",
			error: {
				code: "mcp_reconnect_blocked_by_active_flow_runs",
				message: "MCP runtime reconnect is blocked while FlowRuns are active.",
				details: {
					active_flow_run_ids: result.active_flow_runs.map(
						(row) => row.flow_run_id,
					),
				},
			},
			read_model_hint: {
				kind: "session_timeline",
				session_id: context.sessionId,
			},
		});
	}
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "mcp.runtime.reconnect",
		read_model_hint: {
			kind: "session_timeline",
			session_id: context.sessionId,
		},
	});
}

export async function stopMcpRuntimeCommand(
	context: ConfiguredMcpAppServerContext,
	input: StopMcpRuntimeCommandInput,
): Promise<CommandResultDTO> {
	await stopConfiguredMcpRuntime(context, {
		eventProvenance: input.eventProvenance,
	});
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "mcp.runtime.stop",
		read_model_hint: {
			kind: "session_timeline",
			session_id: context.sessionId,
		},
	});
}

export async function readMcpRuntimeCatalog(
	context: AppServerContext,
): Promise<McpRuntimeCatalogReadDTO> {
	if (!isConfiguredMcpRuntimeContext(context)) {
		throw new Error("Configured MCP runtime is not available for this session.");
	}
	const executableTools = requireToolInvocationService(context)
		.listSpecs()
		.filter((spec) => spec.source?.component === "mcp")
		.map((spec) => ({
			tool_id: spec.tool_id,
			display_name: spec.display_name,
			description: spec.description,
			spec_hash: spec.spec_hash,
			input_schema: mcpRuntimeJsonSummaryDTO(spec.input_schema as JsonValue),
		}));
	const catalog = context.mcpManager.getCatalogSnapshot();
	const servers = context.mcpManager.getServerStates();
	const resources = catalog.resources ?? [];
	const resourceTemplates = catalog.resourceTemplates ?? [];
	return {
		kind: "mcp_runtime_catalog",
		session_id: context.sessionId,
		servers: servers.map(mcpRuntimeServerDTO),
		tools: catalog.tools.map((tool) =>
			mcpRuntimeToolDTO(tool, catalog.generated_at),
		),
		resources: resources.map((resource) =>
			mcpRuntimeResourceDTO(resource, catalog.generated_at),
		),
		resource_templates: resourceTemplates.map((template) =>
			mcpRuntimeResourceTemplateDTO(template, catalog.generated_at),
		),
		executable_tools: executableTools.sort((left, right) =>
			left.tool_id.localeCompare(right.tool_id),
		),
	};
}

function mcpRuntimeServerDTO(row: McpServerRuntimeState): McpRuntimeServerDTO {
	return {
		server_id: row.server_id,
		enabled: row.state !== "disabled",
		transport_kind: row.transport_kind,
		state: row.state,
		last_error: mcpRuntimeJsonSummaryDTO(row.last_error as JsonValue | undefined),
		updated_at: row.updated_at,
		ready_at: row.ready_at,
		discovered_at: row.discovered_at,
		stopped_at: row.state === "stopped" ? row.updated_at : undefined,
	};
}

function mcpRuntimeToolDTO(
	row: McpCatalogSnapshot["tools"][number],
	discoveredAt: string,
): McpRuntimeToolDTO {
	return {
		tool_id: toMcpToolId(row),
		server_id: row.server_id,
		tool_name: row.tool_name,
		display_name: row.display_name,
		description: row.description,
		input_schema: mcpRuntimeJsonSummaryDTO(row.input_schema),
		enabled: row.enabled !== false,
		read_only: row.read_only !== false,
		spec_hash: row.spec_hash,
		discovered_at: discoveredAt,
	};
}

function mcpRuntimeResourceDTO(
	row: NonNullable<McpCatalogSnapshot["resources"]>[number],
	discoveredAt: string,
): McpRuntimeResourceDTO {
	return {
		server_id: row.server_id,
		uri: row.uri,
		name: row.name,
		description: row.description,
		mime: row.mime,
		metadata: mcpRuntimeJsonSummaryDTO(row.metadata),
		discovered_at: discoveredAt,
	};
}

function mcpRuntimeResourceTemplateDTO(
	row: NonNullable<McpCatalogSnapshot["resourceTemplates"]>[number],
	discoveredAt: string,
): McpRuntimeResourceTemplateDTO {
	return {
		server_id: row.server_id,
		uri_template: row.uri_template,
		name: row.name,
		description: row.description,
		mime: row.mime,
		metadata: mcpRuntimeJsonSummaryDTO(row.metadata),
		discovered_at: discoveredAt,
	};
}

const MCP_RUNTIME_JSON_SUMMARY_KEY_LIMIT = 8;

function mcpRuntimeJsonSummaryDTO(
	value: JsonValue | undefined,
): McpRuntimeJsonSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const valueKind = jsonValueKind(value);
	if (Array.isArray(value)) {
		return {
			value_kind: "array",
			item_count: value.length,
			...mcpRuntimeJsonPresenceFlags(value),
		};
	}
	if (!isJsonObjectValue(value)) return { value_kind: valueKind };
	const keys = Object.keys(value).sort((left, right) =>
		left.localeCompare(right),
	);
	const visibleKeys = keys.slice(0, MCP_RUNTIME_JSON_SUMMARY_KEY_LIMIT);
	return {
		value_kind: "object",
		key_count: keys.length,
		keys: visibleKeys,
		keys_truncated: keys.length > visibleKeys.length ? true : undefined,
		key_limit: MCP_RUNTIME_JSON_SUMMARY_KEY_LIMIT,
		...mcpRuntimeJsonPresenceFlags(Object.values(value)),
	};
}

function mcpRuntimeJsonPresenceFlags(
	values: readonly JsonValue[],
): Partial<McpRuntimeJsonSummaryDTO> {
	return {
		has_string_values: values.some((value) => typeof value === "string")
			? true
			: undefined,
		has_number_values: values.some((value) => typeof value === "number")
			? true
			: undefined,
		has_boolean_values: values.some((value) => typeof value === "boolean")
			? true
			: undefined,
		has_null_values: values.some((value) => value === null) ? true : undefined,
		has_array_values: values.some((value) => Array.isArray(value))
			? true
			: undefined,
		has_object_values: values.some((value) => isJsonObjectValue(value))
			? true
			: undefined,
	};
}

function isJsonObjectValue(
	value: JsonValue,
): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function getMcpRuntimeCatalogRoute(
	context: AppServerContext,
	params: McpRuntimeCatalogRouteParams,
): Promise<McpRuntimeCatalogRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	if (!isConfiguredMcpRuntimeContext(context)) {
		return {
			http_status: 503,
			body: mcpRuntimeUnavailable(context),
		};
	}
	return {
		http_status: 200,
		body: await readMcpRuntimeCatalog(context),
	};
}

export async function postMcpRuntimeRefreshRoute(
	context: AppServerContext,
	params: McpRuntimeRefreshRouteParams,
	body: unknown,
): Promise<McpRuntimeRefreshRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	if (!isConfiguredMcpRuntimeContext(context)) {
		return {
			http_status: 503,
			body: mcpRuntimeUnavailable(context),
		};
	}
	const parsed = parseMcpRuntimeRefreshRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	return {
		http_status: 200,
		body: await refreshMcpRuntimeCatalogCommand(context, {
			clientCommandId: parsed.clientCommandId,
			serverId: parsed.serverId,
			eventProvenance: parsed.eventProvenance,
			allowWhileActiveFlowRuns: parsed.allowWhileActiveFlowRuns,
		}),
	};
}

export async function postMcpRuntimeReconnectRoute(
	context: AppServerContext,
	params: McpRuntimeReconnectRouteParams,
	body: unknown,
): Promise<McpRuntimeReconnectRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	if (!isConfiguredMcpRuntimeContext(context)) {
		return {
			http_status: 503,
			body: mcpRuntimeUnavailable(context),
		};
	}
	const parsed = parseMcpRuntimeReconnectRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	return {
		http_status: 200,
		body: await reconnectMcpRuntimeCommand(context, {
			clientCommandId: parsed.clientCommandId,
			serverId: parsed.serverId,
			eventProvenance: parsed.eventProvenance,
			allowWhileActiveFlowRuns: parsed.allowWhileActiveFlowRuns,
		}),
	};
}

export async function postMcpRuntimeStopRoute(
	context: AppServerContext,
	params: McpRuntimeStopRouteParams,
	body: unknown,
): Promise<McpRuntimeStopRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	if (!isConfiguredMcpRuntimeContext(context)) {
		return {
			http_status: 503,
			body: mcpRuntimeUnavailable(context),
		};
	}
	const parsed = parseMcpRuntimeStopRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	return {
		http_status: 200,
		body: await stopMcpRuntimeCommand(context, {
			clientCommandId: parsed.clientCommandId,
			eventProvenance: parsed.eventProvenance,
		}),
	};
}

export function configuredMcpCapability(
	input: Parameters<typeof createMcpToolHandlers>[0],
): ToolRuntimeCapabilityInput {
	return {
		capability_id: CONFIGURED_MCP_RUNTIME_CAPABILITY_ID,
		display_name: "Configured MCP tools",
		phase: "phase2",
		handlers: createMcpToolHandlers(input),
	};
}

function requireToolInvocationService(context: AppServerContext) {
	if (!context.toolInvocationService) {
		throw new Error(
			"MCP runtime refresh requires an AppServerContext with ToolInvocationService.",
		);
	}
	return context.toolInvocationService;
}

function isConfiguredMcpRuntimeContext(
	context: AppServerContext,
): context is ConfiguredMcpAppServerContext {
	return "mcpManager" in context && Boolean(context.mcpManager);
}

function mcpRuntimeUnavailable(
	context: AppServerContext,
): McpRuntimeRouteUnavailableDTO {
	return {
		status: "unavailable",
		session_id: context.sessionId,
		code: "mcp_runtime_not_configured",
		message: "Configured MCP runtime is not available for this session.",
	};
}

function parseMcpRuntimeRefreshRouteBody(
	context: AppServerContext,
	ignoredParams: McpRuntimeRefreshRouteParams,
	body: unknown,
):
	| {
			status: "ok";
			clientCommandId: string;
			serverId?: string;
			eventProvenance?: McpEventProvenance;
			allowWhileActiveFlowRuns?: boolean;
	  }
	| McpRuntimeRefreshInvalidRequestDTO {
	const envelope = parseCommandRouteEnvelope(body, "MCP runtime refresh");
	if (envelope.status === "invalid_request") {
		return invalidMcpRuntimeRefreshRouteRequest(context, envelope);
	}

	const serverId = optionalStableId(envelope.payload.server_id);
	if (serverId.status === "invalid_request") {
		return invalidMcpRuntimeRefreshRouteRequest(context, {
			code: "invalid_server_id",
			message: "MCP runtime refresh route payload.server_id must be stable.",
		});
	}

	const allow = envelope.payload.allow_while_active_flow_runs;
	if (allow !== undefined && typeof allow !== "boolean") {
		return invalidMcpRuntimeRefreshRouteRequest(context, {
			code: "invalid_allow_while_active_flow_runs",
			message:
				"MCP runtime refresh route payload.allow_while_active_flow_runs must be boolean when present.",
		});
	}

	let eventProvenance: McpEventProvenance | undefined;
	if (envelope.payload.requested_by !== undefined) {
		const requestedBy = parseCommandRouteRequestedBy(
			envelope.payload.requested_by,
			"MCP runtime refresh",
		);
		if (requestedBy.status === "invalid_request") {
			return invalidMcpRuntimeRefreshRouteRequest(context, requestedBy);
		}
		eventProvenance = {
			actor_id: requestedBy.requestedBy.actorId,
			conversation_id: requestedBy.requestedBy.conversationId,
			turn_id: requestedBy.requestedBy.turnId,
		};
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		serverId: serverId.value,
		eventProvenance,
		allowWhileActiveFlowRuns: allow,
	};
}

function parseMcpRuntimeReconnectRouteBody(
	context: AppServerContext,
	body: unknown,
):
	| {
			status: "ok";
			clientCommandId: string;
			serverId?: string;
			eventProvenance?: McpEventProvenance;
			allowWhileActiveFlowRuns?: boolean;
	  }
	| McpRuntimeReconnectInvalidRequestDTO {
	const envelope = parseCommandRouteEnvelope(body, "MCP runtime reconnect");
	if (envelope.status === "invalid_request") {
		return invalidMcpRuntimeReconnectRouteRequest(context, envelope);
	}

	const serverId = optionalStableId(envelope.payload.server_id);
	if (serverId.status === "invalid_request") {
		return invalidMcpRuntimeReconnectRouteRequest(context, {
			code: "invalid_server_id",
			message: "MCP runtime reconnect route payload.server_id must be stable.",
		});
	}

	const allow = envelope.payload.allow_while_active_flow_runs;
	if (allow !== undefined && typeof allow !== "boolean") {
		return invalidMcpRuntimeReconnectRouteRequest(context, {
			code: "invalid_allow_while_active_flow_runs",
			message:
				"MCP runtime reconnect route payload.allow_while_active_flow_runs must be boolean when present.",
		});
	}

	let eventProvenance: McpEventProvenance | undefined;
	if (envelope.payload.requested_by !== undefined) {
		const requestedBy = parseCommandRouteRequestedBy(
			envelope.payload.requested_by,
			"MCP runtime reconnect",
		);
		if (requestedBy.status === "invalid_request") {
			return invalidMcpRuntimeReconnectRouteRequest(context, requestedBy);
		}
		eventProvenance = {
			actor_id: requestedBy.requestedBy.actorId,
			conversation_id: requestedBy.requestedBy.conversationId,
			turn_id: requestedBy.requestedBy.turnId,
		};
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		serverId: serverId.value,
		eventProvenance,
		allowWhileActiveFlowRuns: allow,
	};
}

function parseMcpRuntimeStopRouteBody(
	context: AppServerContext,
	body: unknown,
):
	| {
			status: "ok";
			clientCommandId: string;
			eventProvenance?: McpEventProvenance;
	  }
	| McpRuntimeStopInvalidRequestDTO {
	const envelope = parseCommandRouteEnvelope(body, "MCP runtime stop");
	if (envelope.status === "invalid_request") {
		return invalidMcpRuntimeStopRouteRequest(context, envelope);
	}
	if (envelope.payload.server_id !== undefined) {
		return invalidMcpRuntimeStopRouteRequest(context, {
			code: "unsupported_server_id",
			message:
				"MCP runtime stop route stops the configured session runtime; payload.server_id is not supported.",
		});
	}
	if (envelope.payload.remove_handlers !== undefined) {
		return invalidMcpRuntimeStopRouteRequest(context, {
			code: "unsupported_remove_handlers",
			message:
				"MCP runtime stop route always removes configured MCP handlers; payload.remove_handlers is not supported.",
		});
	}

	let eventProvenance: McpEventProvenance | undefined;
	if (envelope.payload.requested_by !== undefined) {
		const requestedBy = parseCommandRouteRequestedBy(
			envelope.payload.requested_by,
			"MCP runtime stop",
		);
		if (requestedBy.status === "invalid_request") {
			return invalidMcpRuntimeStopRouteRequest(context, requestedBy);
		}
		eventProvenance = {
			actor_id: requestedBy.requestedBy.actorId,
			conversation_id: requestedBy.requestedBy.conversationId,
			turn_id: requestedBy.requestedBy.turnId,
		};
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		eventProvenance,
	};
}

function invalidMcpRuntimeRefreshRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): McpRuntimeRefreshInvalidRequestDTO {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

function invalidMcpRuntimeReconnectRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): McpRuntimeReconnectInvalidRequestDTO {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

function invalidMcpRuntimeStopRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): McpRuntimeStopInvalidRequestDTO {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

export type ReadMcpResourceWithPolicyInput = {
	manager: McpManager;
	server_id: string;
	uri: string;
	effectivePolicy: EffectiveAbilityPolicy;
	event_provenance?: McpEventProvenance;
	policyContext?: Partial<Omit<PolicyCheckContext, "effectivePolicy">>;
};

export async function readMcpResourceWithPolicy(
	input: ReadMcpResourceWithPolicyInput,
): Promise<ReadMcpResourceResult> {
	return input.manager.readResource({
		server_id: input.server_id,
		uri: input.uri,
		event_provenance: input.event_provenance,
		policy: createMcpResourcePolicyCheck(input),
	});
}

function createMcpResourcePolicyCheck(
	input: ReadMcpResourceWithPolicyInput,
): McpResourcePolicyCheck {
	return {
		checkResource(request) {
			const decision = checkMcpResourceAllowed(
				request.server_id,
				request.resource_ref,
				policyCheckContext(input, request.event_provenance),
			);
			return mcpResourcePolicyDecision(decision);
		},
	};
}

function policyCheckContext(
	input: ReadMcpResourceWithPolicyInput,
	eventProvenance: McpEventProvenance | undefined,
): PolicyCheckContext {
	const context = input.policyContext;
	return {
		effectivePolicy: input.effectivePolicy,
		surface: context?.surface ?? "mcp_internal",
		flowRunId: context?.flowRunId ?? eventProvenance?.flow_run_id,
		nodeRunId: context?.nodeRunId ?? eventProvenance?.node_run_id,
		graphNodeId: context?.graphNodeId ?? eventProvenance?.graph_node_id,
		actorId: context?.actorId ?? eventProvenance?.actor_id,
		conversationId: context?.conversationId ?? eventProvenance?.conversation_id,
		turnId: context?.turnId ?? eventProvenance?.turn_id,
		modelCallId: context?.modelCallId,
		operationId: context?.operationId ?? eventProvenance?.operation_id,
	};
}

function mcpResourcePolicyDecision(
	decision: PolicyDecision,
): ReturnType<McpResourcePolicyCheck["checkResource"]> {
	if (decision.allowed) return { allowed: true };
	return {
		allowed: false,
		reason_code: decision.reasonCode,
		message: decision.message,
		evidence: decision.evidence,
	};
}
