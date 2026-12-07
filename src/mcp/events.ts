import { z } from "zod";

import type { JsonValue } from "../core";

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
	z.union([
		z.string(),
		z.number().finite(),
		z.boolean(),
		z.null(),
		z.array(jsonValueSchema),
		z.record(z.string(), jsonValueSchema),
	]),
);

const mcpServerIdSchema = z.string().min(1);
const mcpToolNameSchema = z.string().min(1);
const mcpIsoTimeSchema = z.string().min(1);

const mcpTransportKindSchema = z.enum([
	"stdio",
	"streamable_http",
]);

const mcpClientStateSchema = z.enum([
	"configured",
	"connecting",
	"connected",
	"discovering",
	"ready",
	"disabled",
	"failed",
	"stopping",
	"stopped",
]);

const mcpErrorSchema = z
	.object({
		code: z.string().min(1),
		message: z.string().min(1),
	})
	.strict();

const mcpEventContentRefSchema = z
	.object({
		content_id: z.string().min(1),
		role: z.string().min(1),
	})
	.strict();

const mcpDiscoveryConfigSchema = z
	.object({
		auto_start: z.boolean().optional(),
		reconnect_on_runtime_break: z.boolean().optional(),
		timeout_ms: z.number().int().positive().optional(),
		retry: z
			.object({
				max_attempts: z.number().int().positive().optional(),
				initial_delay_ms: z.number().int().nonnegative().optional(),
				max_delay_ms: z.number().int().nonnegative().optional(),
				backoff_multiplier: z.number().positive().optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

const mcpServerPolicySchema = z
	.object({
		tool_allow: z.array(mcpToolNameSchema).optional(),
		tool_deny: z.array(mcpToolNameSchema).optional(),
	})
	.strict();

const mcpToolFactSchema = z
	.object({
		server_id: mcpServerIdSchema,
		tool_name: mcpToolNameSchema,
		tool_id: z.string().min(1),
		display_name: z.string().optional(),
		description: z.string().optional(),
		input_schema: jsonValueSchema.optional(),
		enabled: z.boolean(),
		read_only: z.boolean(),
		spec_hash: z.string().optional(),
	})
	.strict();

const mcpResourceFactSchema = z
	.object({
		server_id: mcpServerIdSchema,
		uri: z.string().min(1),
		name: z.string().optional(),
		description: z.string().optional(),
		mime: z.string().optional(),
		metadata: jsonValueSchema.optional(),
	})
	.strict();

const mcpResourceTemplateFactSchema = z
	.object({
		server_id: mcpServerIdSchema,
		uri_template: z.string().min(1),
		name: z.string().optional(),
		description: z.string().optional(),
		mime: z.string().optional(),
		metadata: jsonValueSchema.optional(),
	})
	.strict();

const mcpDiscoveryCountsSchema = z
	.object({
		tool_count: z.number().int().nonnegative(),
		enabled_tool_count: z.number().int().nonnegative(),
		disabled_tool_count: z.number().int().nonnegative(),
		resource_count: z.number().int().nonnegative(),
		resource_template_count: z.number().int().nonnegative(),
	})
	.strict();

const mcpServerRuntimeStateFactSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		state: mcpClientStateSchema,
		updated_at: mcpIsoTimeSchema,
		ready_at: mcpIsoTimeSchema.optional(),
		discovered_at: mcpIsoTimeSchema.optional(),
		last_error: mcpErrorSchema.optional(),
	})
	.strict();

const mcpCatalogFactSchema = z
	.object({
		generated_at: mcpIsoTimeSchema,
		tools: z.array(mcpToolFactSchema),
		resources: z.array(mcpResourceFactSchema),
		resource_templates: z.array(mcpResourceTemplateFactSchema),
		counts: mcpDiscoveryCountsSchema,
	})
	.strict();

export const mcpServerConfiguredPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		display_name: z.string().optional(),
		enabled: z.boolean(),
		transport_kind: mcpTransportKindSchema,
		discovery: mcpDiscoveryConfigSchema.optional(),
		policy: mcpServerPolicySchema.optional(),
	})
	.strict();

export const mcpServerDisabledPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		reason: z.enum(["config_disabled", "runtime_disabled"]),
	})
	.strict();

export const mcpConnectionStartedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		timeout_ms: z.number().int().positive().optional(),
	})
	.strict();

export const mcpConnectionReadyPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		protocol_version: z.string().optional(),
		server_info: jsonValueSchema.optional(),
		capabilities: jsonValueSchema.optional(),
	})
	.strict();

export const mcpConnectionFailedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		phase: z.enum(["connect", "discover", "stop", "runtime"]),
		error: mcpErrorSchema,
	})
	.strict();

export const mcpConnectionStoppedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		from_state: mcpClientStateSchema,
		stop_result: z
			.object({
				kind: z.literal("mcp_disconnect"),
				transport_kind: mcpTransportKindSchema,
				status: z.enum([
					"not_connected",
					"closed",
					"stopped",
					"killed",
					"kill_failed",
					"failed",
				]),
				pid: z.number().int().positive().optional(),
				stop_signal: z.string().optional(),
				escalated: z.boolean().optional(),
				exit_code: z.number().int().nullable().optional(),
				signal: z.string().nullable().optional(),
				duration_ms: z.number().nonnegative().optional(),
				error: mcpErrorSchema.optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

export const mcpDiscoveryStartedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		reason: z.enum(["start", "refresh", "runtime_reconnect"]),
	})
	.strict();

export const mcpDiscoveryCompletedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		discovered_at: mcpIsoTimeSchema,
		tools: z.array(mcpToolFactSchema),
		resources: z.array(mcpResourceFactSchema),
		resource_templates: z.array(mcpResourceTemplateFactSchema),
		counts: mcpDiscoveryCountsSchema,
	})
	.strict();

export const mcpDiscoveryFailedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		transport_kind: mcpTransportKindSchema,
		reason: z.enum(["start", "refresh", "runtime_reconnect"]),
		error: mcpErrorSchema,
	})
	.strict();

export const mcpCatalogRefreshedPayloadSchema = z
	.object({
		reason: z.enum(["start", "refresh", "stop", "runtime_reconnect"]),
		target_server_id: mcpServerIdSchema.optional(),
		generated_at: mcpIsoTimeSchema,
		server_states: z.array(mcpServerRuntimeStateFactSchema),
		catalog: mcpCatalogFactSchema,
	})
	.strict();

export const mcpResourceReadPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		uri: z.string().min(1),
		mime: z.string().optional(),
		summary: z.string().min(1),
		content_ref: z.string().min(1).optional(),
		content_role: z.string().min(1).optional(),
	})
	.strict();

export const mcpResourceDeniedPayloadSchema = z
	.object({
		server_id: mcpServerIdSchema,
		uri: z.string().min(1),
		reason: z.enum([
			"server_unavailable",
			"resource_not_found",
			"policy_denied",
			"protocol_error",
			"content_write_failed",
		]),
		error: mcpErrorSchema,
		structured: jsonValueSchema.optional(),
	})
	.strict();

export type McpServerConfiguredPayload = z.infer<
	typeof mcpServerConfiguredPayloadSchema
>;
export type McpServerDisabledPayload = z.infer<
	typeof mcpServerDisabledPayloadSchema
>;
export type McpConnectionStartedPayload = z.infer<
	typeof mcpConnectionStartedPayloadSchema
>;
export type McpConnectionReadyPayload = z.infer<
	typeof mcpConnectionReadyPayloadSchema
>;
export type McpConnectionFailedPayload = z.infer<
	typeof mcpConnectionFailedPayloadSchema
>;
export type McpConnectionStoppedPayload = z.infer<
	typeof mcpConnectionStoppedPayloadSchema
>;
export type McpDiscoveryStartedPayload = z.infer<
	typeof mcpDiscoveryStartedPayloadSchema
>;
export type McpDiscoveryCompletedPayload = z.infer<
	typeof mcpDiscoveryCompletedPayloadSchema
>;
export type McpDiscoveryFailedPayload = z.infer<
	typeof mcpDiscoveryFailedPayloadSchema
>;
export type McpCatalogRefreshedPayload = z.infer<
	typeof mcpCatalogRefreshedPayloadSchema
>;
export type McpResourceReadPayload = z.infer<
	typeof mcpResourceReadPayloadSchema
>;
export type McpResourceDeniedPayload = z.infer<
	typeof mcpResourceDeniedPayloadSchema
>;

export type McpEventContentRef = z.infer<typeof mcpEventContentRefSchema>;

export type McpEventPayloadByType = {
	"mcp.server.configured": McpServerConfiguredPayload;
	"mcp.server.disabled": McpServerDisabledPayload;
	"mcp.connection.started": McpConnectionStartedPayload;
	"mcp.connection.ready": McpConnectionReadyPayload;
	"mcp.connection.failed": McpConnectionFailedPayload;
	"mcp.connection.stopped": McpConnectionStoppedPayload;
	"mcp.discovery.started": McpDiscoveryStartedPayload;
	"mcp.discovery.completed": McpDiscoveryCompletedPayload;
	"mcp.discovery.failed": McpDiscoveryFailedPayload;
	"mcp.catalog.refreshed": McpCatalogRefreshedPayload;
	"mcp.resource.read": McpResourceReadPayload;
	"mcp.resource.denied": McpResourceDeniedPayload;
};

export type McpEventType = keyof McpEventPayloadByType;

type ComponentEventSchema<TPayload = unknown> = {
	event_type: string;
	payload_schema_version: number;
	payload_schema: z.ZodType<TPayload>;
	summary?: string;
};

type ComponentEventModule<TComponent extends string = string> = {
	component: TComponent;
	events: readonly ComponentEventSchema[];
};

type RuntimeEventDraft<TPayload = unknown> = {
	event_id?: string;
	event_type: string;
	component?: string;
	payload_schema_version: number;
	occurred_at?: string;
	parent_event_id?: string | undefined;
	caused_by_event_id?: string | undefined;
	actor_id?: string | undefined;
	conversation_id?: string | undefined;
	turn_id?: string | undefined;
	flow_run_id?: string | undefined;
	node_run_id?: string | undefined;
	operation_id?: string | undefined;
	graph_version_id?: string | undefined;
	graph_node_id?: string | undefined;
	payload: TPayload;
};

export type McpEventProvenance = Pick<
	RuntimeEventDraft,
	| "parent_event_id"
	| "caused_by_event_id"
	| "actor_id"
	| "conversation_id"
	| "turn_id"
	| "flow_run_id"
	| "node_run_id"
	| "operation_id"
	| "graph_version_id"
	| "graph_node_id"
>;

export type McpEventDraft = {
	[TEventType in McpEventType]: RuntimeEventDraft<
		McpEventPayloadByType[TEventType]
	> & {
		component: "mcp";
		event_type: TEventType;
		payload_schema_version: 1;
		occurred_at: string;
		content_refs?: McpEventContentRef[];
		payload: McpEventPayloadByType[TEventType];
	};
}[McpEventType];

export type McpEventSink = {
	emit(event: McpEventDraft): Promise<void> | void;
};

export const mcpEventModule: ComponentEventModule<"mcp"> = {
	component: "mcp",
	events: [
		{
			event_type: "mcp.server.configured",
			payload_schema_version: 1,
			payload_schema: mcpServerConfiguredPayloadSchema,
			summary: "MCP server configuration became visible to lifecycle.",
		},
		{
			event_type: "mcp.server.disabled",
			payload_schema_version: 1,
			payload_schema: mcpServerDisabledPayloadSchema,
			summary: "MCP server is disabled by configuration or runtime state.",
		},
		{
			event_type: "mcp.connection.started",
			payload_schema_version: 1,
			payload_schema: mcpConnectionStartedPayloadSchema,
			summary: "MCP client connection attempt started.",
		},
		{
			event_type: "mcp.connection.ready",
			payload_schema_version: 1,
			payload_schema: mcpConnectionReadyPayloadSchema,
			summary: "MCP client connected and returned initialize metadata.",
		},
		{
			event_type: "mcp.connection.failed",
			payload_schema_version: 1,
			payload_schema: mcpConnectionFailedPayloadSchema,
			summary: "MCP client connection or discovery failed.",
		},
		{
			event_type: "mcp.connection.stopped",
			payload_schema_version: 1,
			payload_schema: mcpConnectionStoppedPayloadSchema,
			summary: "MCP client connection stopped.",
		},
		{
			event_type: "mcp.discovery.started",
			payload_schema_version: 1,
			payload_schema: mcpDiscoveryStartedPayloadSchema,
			summary: "MCP tool/resource/template discovery started.",
		},
		{
			event_type: "mcp.discovery.completed",
			payload_schema_version: 1,
			payload_schema: mcpDiscoveryCompletedPayloadSchema,
			summary: "MCP discovery completed with deterministic catalog facts.",
		},
		{
			event_type: "mcp.discovery.failed",
			payload_schema_version: 1,
			payload_schema: mcpDiscoveryFailedPayloadSchema,
			summary: "MCP discovery failed with normalized diagnostics.",
		},
		{
			event_type: "mcp.catalog.refreshed",
			payload_schema_version: 1,
			payload_schema: mcpCatalogRefreshedPayloadSchema,
			summary: "MCP aggregate catalog snapshot refreshed.",
		},
		{
			event_type: "mcp.resource.read",
			payload_schema_version: 1,
			payload_schema: mcpResourceReadPayloadSchema,
			summary: "MCP resource content was read through an internal boundary.",
		},
		{
			event_type: "mcp.resource.denied",
			payload_schema_version: 1,
			payload_schema: mcpResourceDeniedPayloadSchema,
			summary: "MCP resource read was denied or failed before content use.",
		},
	],
};
