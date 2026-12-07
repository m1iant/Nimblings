import type { JsonValue } from "../core";
import type { McpEventProvenance } from "./events";

export type McpServerId = string;
export type McpToolName = string;
export type McpToolId = `mcp:${string}.${string}`;

export type McpToolDescriptor = {
	server_id: McpServerId;
	tool_name: McpToolName;
	display_name?: string;
	description?: string;
	input_schema?: JsonValue;
	enabled?: boolean;
	read_only?: boolean;
	spec_hash?: string;
};

export type McpResourceDescriptor = {
	server_id: McpServerId;
	uri: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: JsonValue;
};

export type McpResourceTemplateDescriptor = {
	server_id: McpServerId;
	uri_template: string;
	name?: string;
	description?: string;
	mime?: string;
	metadata?: JsonValue;
};

export type McpCatalogSnapshot = {
	tools: readonly McpToolDescriptor[];
	resources?: readonly McpResourceDescriptor[];
	resourceTemplates?: readonly McpResourceTemplateDescriptor[];
	generated_at: string;
};

export type McpTransportKind =
	| "stdio"
	| "streamable_http";

export type McpTransportConfig =
	| {
			kind: "stdio";
			command: string;
			args?: readonly string[];
			cwd?: string;
			env?: Readonly<Record<string, string>>;
	  }
	| {
			kind: "streamable_http";
			url: string;
			headers?: Readonly<Record<string, string>>;
			timeout_ms?: number;
	  };

export type McpServerConfig = {
	server_id: McpServerId;
	display_name?: string;
	enabled?: boolean;
	transport: McpTransportConfig;
	tool_allow?: readonly McpToolName[];
	tool_deny?: readonly McpToolName[];
	discovery?: {
		auto_start?: boolean;
		reconnect_on_runtime_break?: boolean;
		timeout_ms?: number;
		retry?: {
			max_attempts?: number;
			initial_delay_ms?: number;
			max_delay_ms?: number;
			backoff_multiplier?: number;
		};
	};
};

export type McpClientState =
	| "configured"
	| "connecting"
	| "connected"
	| "discovering"
	| "ready"
	| "disabled"
	| "failed"
	| "stopping"
	| "stopped";

export type McpServerRuntimeState = {
	server_id: McpServerId;
	transport_kind: McpTransportKind;
	state: McpClientState;
	updated_at: string;
	last_error?: {
		code: string;
		message: string;
	};
	ready_at?: string;
	discovered_at?: string;
};

export type McpInitializeResult = {
	protocol_version?: string;
	server_info?: JsonValue;
	capabilities?: JsonValue;
};

export type McpConnectInput = {
	timeout_ms?: number;
};

export type McpDisconnectStatus =
	| "not_connected"
	| "closed"
	| "stopped"
	| "killed"
	| "kill_failed"
	| "failed";

export type McpDisconnectResult = {
	kind: "mcp_disconnect";
	transport_kind: McpTransportKind;
	status: McpDisconnectStatus;
	pid?: number;
	stop_signal?: string;
	escalated?: boolean;
	exit_code?: number | null;
	signal?: string | null;
	duration_ms?: number;
	error?: {
		code: string;
		message: string;
	};
};

export type McpCancellationReason = "cancelled" | "interrupted";

export type McpCancellationSignal = {
	readonly aborted: boolean;
	readonly reason?: McpCancellationReason | "host_closing";
	onAbort?(listener: (reason: McpCancellationReason | "host_closing") => void): void;
};

export type McpListToolsResponse = {
	tools: readonly {
		name: McpToolName;
		title?: string;
		description?: string;
		inputSchema?: JsonValue;
		annotations?: {
			readOnlyHint?: boolean;
		};
	}[];
};

export type McpCallToolInput = {
	name: McpToolName;
	arguments_json: JsonValue;
	provenance?: ExecuteMcpToolInput["provenance"];
	cancellation?: McpCancellationSignal;
};

export type McpListResourcesResponse = {
	resources: readonly Omit<McpResourceDescriptor, "server_id">[];
};

export type McpReadResourceInput = {
	uri: string;
};

export type McpListResourceTemplatesResponse = {
	resourceTemplates: readonly Omit<
		McpResourceTemplateDescriptor,
		"server_id"
	>[];
};

export type McpProtocolClient = {
	serverId: McpServerId;
	transportKind: McpTransportKind;
	connect(input?: McpConnectInput): Promise<McpInitializeResult>;
	// biome-ignore lint/suspicious/noConfusingVoidType: Existing fixture clients may only signal success by resolving.
	disconnect(): Promise<McpDisconnectResult | void>;
	listTools(): Promise<McpListToolsResponse>;
	callTool(input: McpCallToolInput): Promise<ExecuteMcpToolResult>;
	listResources(): Promise<McpListResourcesResponse>;
	readResource(input: McpReadResourceInput): Promise<ReadMcpResourceResult>;
	listResourceTemplates(): Promise<McpListResourceTemplatesResponse>;
};

export type McpClientFactory = {
	createClient(config: McpServerConfig): McpProtocolClient;
};

export type McpLifecycleEvent = {
	kind:
		| "mcp.server.configured"
		| "mcp.server.disabled"
		| "mcp.connection.started"
		| "mcp.connection.ready"
		| "mcp.connection.failed"
		| "mcp.connection.stopped"
		| "mcp.discovery.started"
		| "mcp.discovery.completed"
		| "mcp.discovery.failed"
		| "mcp.resource.read"
		| "mcp.resource.denied";
	server_id: McpServerId;
	at: string;
	message?: string;
	code?: string;
};

export type ExecuteMcpToolInput = {
	server_id: McpServerId;
	tool_name: McpToolName;
	arguments_json: JsonValue;
	cancellation?: McpCancellationSignal;
	provenance?: {
		session_id?: string;
		actor_id?: string;
		conversation_id?: string;
		turn_id?: string;
		flow_run_id?: string;
		node_run_id?: string;
		graph_version_id?: string;
		graph_node_id?: string;
		model_call_id?: string;
	};
};

export type McpResultContent = {
	role: string;
	value: JsonValue;
	mime?: string;
	storage_preference?: "inline" | "file";
	field?: string;
};

export type McpResourceContentWriter = {
	writeResourceContent(input: {
		server_id: McpServerId;
		uri: string;
		resource: McpResourceDescriptor;
		content: McpResultContent;
		summary: string;
	}):
		| Promise<{ content_id: string; role: string }>
		| {
				content_id: string;
				role: string;
		  };
};

export type ExecuteMcpToolResult =
	| {
			ok: true;
			summary: string;
			structured?: JsonValue;
			modelText?: string;
			uiText?: string;
			content?: readonly McpResultContent[];
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured?: JsonValue;
			content?: readonly McpResultContent[];
	  };

export type ReadMcpResourceResult =
	| {
			ok: true;
			resource: McpResourceDescriptor;
			content: McpResultContent;
			summary: string;
			content_ref?: string;
			content_role?: string;
	  }
	| { ok: false; code: string; message: string; structured?: JsonValue };

export type McpReconnectFailedInput = {
	server_id?: McpServerId;
	event_provenance?: McpEventProvenance;
};

export type McpReconnectFailedResult = {
	states: readonly McpServerRuntimeState[];
	catalog: McpCatalogSnapshot;
	attempted_server_ids: readonly McpServerId[];
	reconnected_server_ids: readonly McpServerId[];
	failed_server_ids: readonly McpServerId[];
	skipped_server_ids: readonly McpServerId[];
};

export type McpResourcePolicyDecision =
	| { allowed: true }
	| {
			allowed: false;
			reason_code: string;
			message: string;
			evidence?: JsonValue;
	  };

export type McpResourcePolicyCheck = {
	checkResource(input: {
		server_id: McpServerId;
		uri: string;
		resource_ref: string;
		event_provenance?: McpEventProvenance;
	}): McpResourcePolicyDecision | Promise<McpResourcePolicyDecision>;
};

export type McpManager = {
	getCatalogSnapshot(): McpCatalogSnapshot;
	executeTool(input: ExecuteMcpToolInput): Promise<ExecuteMcpToolResult>;
	listResources(input?: {
		server_id?: McpServerId;
	}): Promise<readonly McpResourceDescriptor[]>;
	readResource(input: {
		server_id: McpServerId;
		uri: string;
		event_provenance?: McpEventProvenance;
		policy?: McpResourcePolicyCheck;
	}): Promise<ReadMcpResourceResult>;
	listResourceTemplates(input?: {
		server_id?: McpServerId;
	}): Promise<readonly McpResourceTemplateDescriptor[]>;
};

export type McpLifecycleManager = McpManager & {
	start(input?: {
		server_id?: McpServerId;
		event_provenance?: McpEventProvenance;
	}): Promise<{
		states: readonly McpServerRuntimeState[];
		catalog: McpCatalogSnapshot;
	}>;
	refreshDiscovery(input?: {
		server_id?: McpServerId;
		event_provenance?: McpEventProvenance;
	}): Promise<{
		states: readonly McpServerRuntimeState[];
		catalog: McpCatalogSnapshot;
	}>;
	reconnectFailed(
		input?: McpReconnectFailedInput,
	): Promise<McpReconnectFailedResult>;
	stop(input?: McpLifecycleStopInput): Promise<{
		states: readonly McpServerRuntimeState[];
	}>;
	getServerStates(): readonly McpServerRuntimeState[];
	getLifecycleEvents(): readonly McpLifecycleEvent[];
};

export type McpLifecycleStopInput = {
	server_id?: McpServerId;
	event_provenance?: McpEventProvenance;
	failure_mode?: "retryable_flow_cleanup";
};
