import { CONVERSATION_INPUT_LIMITS } from "../../core";

export type AppServerHttpRouteSurface = "read" | "mutation" | "binary" | "sse";

export type AppServerHttpRoutePatternSegment =
	| string
	| { readonly param: string; readonly except?: readonly string[] };

export type AppServerHttpMutationDomain = "agent" | "modelSelection" | "inputDelivery" | "modelRetry" | "interrupt" | "steer" | "queue" | "session" | "captainGraph" | "flow" | "aiNode" | "teammateShell" | "mcpRuntime" | "skillCatalog";
export type AppServerHttpMethodError =
	| { readonly kind: "scoped"; readonly scope: string }
	| { readonly kind: "post_only" }
	| { readonly kind: "allow"; readonly allow: string };

export type AppServerHttpRouteDescriptor = {
	readonly surface: AppServerHttpRouteSurface;
	readonly route: string;
	readonly methods: readonly string[];
	readonly pattern: readonly AppServerHttpRoutePatternSegment[];
	readonly samplePath: string;
	readonly domain?: AppServerHttpMutationDomain;
	readonly methodError?: AppServerHttpMethodError;
	readonly maxBodyBytes?: number;
};

export const APP_SERVER_HTTP_READ_ROUTE_CATALOG = [
	readRoute("reopen_handback_preview", ["sessions", param("sessionId"), "reopen-reports", "hand-back-preview"], `${sampleSession()}/reopen-reports/hand-back-preview`),
	readRoute("session_reopen_reports", ["sessions", param("sessionId"), "reopen-reports"], `${sampleSession()}/reopen-reports?include_resolved=true`),
	readRoute("conversation_model_selection", ["sessions", param("sessionId"), "conversations", param("conversationId"), "model-selection"], `${sampleSession()}/conversations/conversation_captain/model-selection`),
	readRoute("input_delivery_receipt", ["sessions", param("sessionId"), "commands", "by-client", param("clientCommandId")], `${sampleSession()}/commands/by-client/client_1?conversation_id=conversation_captain`),
	readRoute("conversation_steers", ["sessions", param("sessionId"), "conversations", param("conversationId"), "steers"], `${sampleSession()}/conversations/conversation_captain/steers`),
	readRoute("queue_page", ["sessions", param("sessionId"), "queue"], `${sampleSession()}/queue?queue_scope=conversation:conversation_captain`),
	readRoute("queue_edit", ["sessions", param("sessionId"), "queue", "items", param("commandId"), "edit"], `${sampleSession()}/queue/items/command_1/edit?queue_scope=conversation:conversation_captain&expected_snapshot_event_seq=4`),
	readRoute("session_list", ["sessions"], "/sessions"),
	readRoute("archived_items", ["sessions", param("sessionId"), "archived-items"], `${sampleSession()}/archived-items`),
	readRoute("session_page", ["sessions", param("sessionId")], sampleSession()),
	readRoute(
		"element_tree",
		["sessions", param("sessionId"), "elements", "tree"],
		`${sampleSession()}/elements/tree`,
	),
	readRoute(
		"element_page",
		["sessions", param("sessionId"), "elements", param("elementId")],
		`${sampleSession()}/elements/message:message_1`,
	),
	readRoute(
		"graph_version_page",
		["sessions", param("sessionId"), "graph-versions", param("graphVersionId")],
		`${sampleSession()}/graph-versions/graph_version_1`,
	),
	readRoute(
		"graph_preview_page",
		[
			"sessions",
			param("sessionId"),
			"graph-previews",
			param("graphPreviewId", { except: ["confirm"] }),
		],
		`${sampleSession()}/graph-previews/preview_1`,
	),
	readRoute(
		"graph_variable_detail",
		[
			"sessions",
			param("sessionId"),
			"graphs",
			param("graphId"),
			"variables",
			param("variableName"),
		],
		`${sampleSession()}/graphs/graph_1/variables/count?flow_run_id=flow_run_1`,
	),
	readRoute(
		"graph_preview_typescript_source",
		[
			"sessions",
			param("sessionId"),
			"graph-previews",
			param("graphPreviewId"),
			"nodes",
			param("graphNodeId"),
			"source",
		],
		`${sampleSession()}/graph-previews/preview_1/nodes/ts_node/source`,
	),
	readRoute(
		"graph_version_typescript_source",
		[
			"sessions",
			param("sessionId"),
			"graph-versions",
			param("graphVersionId"),
			"nodes",
			param("graphNodeId"),
			"source",
		],
		`${sampleSession()}/graph-versions/graph_version_1/nodes/ts_node/source`,
	),
	readRoute(
		"flow_run_page",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId")],
		`${sampleSession()}/flow-runs/flow_run_1`,
	),
	readRoute(
		"flow_run_summary",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "summary"],
		`${sampleSession()}/flow-runs/flow_run_1/summary`,
	),
	readRoute(
		"flow_run_timeline",
		[
			"sessions",
			param("sessionId"),
			"flow-runs",
			param("flowRunId"),
			"timeline",
		],
		`${sampleSession()}/flow-runs/flow_run_1/timeline?limit=10`,
	),
	readRoute(
		"operation_detail",
		["sessions", param("sessionId"), "operations", param("operationId")],
		`${sampleSession()}/operations/operation_1`,
	),
	readRoute(
		"artifact_detail",
		["sessions", param("sessionId"), "artifacts", param("artifactId")],
		`${sampleSession()}/artifacts/artifact_1`,
	),
	readRoute(
		"session_attachments",
		["sessions", param("sessionId"), "attachments"],
		`${sampleSession()}/attachments`,
	),
	readRoute(
		"command_detail",
		["sessions", param("sessionId"), "commands", param("commandId")],
		`${sampleSession()}/commands/command_1?snapshot_event_seq=19`,
	),
	readRoute(
		"shell_live_output_snapshot",
		[
			"sessions",
			param("sessionId"),
			"operations",
			param("operationId"),
			"shell-output",
		],
		`${sampleSession()}/operations/operation_1/shell-output`,
	),
	readRoute(
		"conversation_page",
		["sessions", param("sessionId"), "conversations", param("conversationId")],
		`${sampleSession()}/conversations/conversation_1`,
	),
	readRoute(
		"conversation_turn_page",
		[
			"sessions",
			param("sessionId"),
			"conversations",
			param("conversationId"),
			"turns",
			param("turnId"),
		],
		`${sampleSession()}/conversations/conversation_1/turns/turn_1`,
	),
	readRoute(
		"message_detail",
		["sessions", param("sessionId"), "messages", param("messageId")],
		`${sampleSession()}/messages/message_1`,
	),
	readRoute(
		"mcp_runtime_catalog",
		["sessions", param("sessionId"), "mcp-runtime"],
		`${sampleSession()}/mcp-runtime`,
	),
	readRoute(
		"session_processes",
		["sessions", param("sessionId"), "processes"],
		`${sampleSession()}/processes`,
	),
	readRoute(
		"session_stop_preview",
		["sessions", param("sessionId"), "stop-preview"],
		`${sampleSession()}/stop-preview?kind=stop`,
	),
	readRoute(
		"teammate_list",
		["sessions", param("sessionId"), "teammates"],
		`${sampleSession()}/teammates`,
	),
	readRoute(
		"teammate_detail",
		["sessions", param("sessionId"), "teammates", param("teammateId")],
		`${sampleSession()}/teammates/teammate_1`,
	),
	readRoute(
		"skill_catalog_page",
		["sessions", param("sessionId"), "skill-catalog"],
		`${sampleSession()}/skill-catalog`,
	),
	readRoute(
		"skill_catalog_entry_page",
		[
			"sessions",
			param("sessionId"),
			"skill-catalog",
			param("catalogId"),
			"entries",
			param("skillId"),
		],
		`${sampleSession()}/skill-catalog/catalog_1/entries/skill_1`,
	),
	readRoute(
		"skill_catalog_resource_page",
		[
			"sessions",
			param("sessionId"),
			"skill-catalog",
			param("catalogId"),
			"entries",
			param("skillId"),
			"resources",
			param("relativePath"),
		],
		`${sampleSession()}/skill-catalog/catalog_1/entries/skill_1/resources/references%2Fchecklist.md`,
	),
	readRoute(
		"session_timeline",
		["sessions", param("sessionId"), "timeline"],
		`${sampleSession()}/timeline?limit=10`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[];

export const APP_SERVER_HTTP_BINARY_ROUTE_CATALOG = [
	binaryRoute(
		"flow_node_result_content",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "node-results", param("nodeResultId"), "content"],
		`${sampleSession()}/flow-runs/flow_run_1/node-results/result_1/content`,
	),
	binaryRoute(
		"flow_variable_content",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "variables", param("variableName"), "content"],
		`${sampleSession()}/flow-runs/flow_run_1/variables/J/content`,
	),
	binaryRoute(
		"flow_output_content",
		[
			"sessions",
			param("sessionId"),
			"flow-runs",
			param("flowRunId"),
			"outputs",
			param("outputEmissionId"),
			"content",
		],
		`${sampleSession()}/flow-runs/flow_run_1/outputs/output_1/content`,
	),
	{
		surface: "binary",
		route: "input_image_upload",
		methods: ["POST"],
		methodError: { kind: "scoped", scope: "mutation" },
		// Upload staging owns header/capacity/stream checks against this same limit.
		maxBodyBytes: CONVERSATION_INPUT_LIMITS.maxImageBytes,
		pattern: ["sessions", param("sessionId"), "input-images"],
		samplePath: `${sampleSession()}/input-images`,
	} as const,
	{
		surface: "binary", route: "input_image_discard", methods: ["DELETE"],
		methodError: { kind: "scoped", scope: "mutation" }, maxBodyBytes: 0,
		pattern: ["sessions", param("sessionId"), "input-images", param("uploadToken")],
		samplePath: sampleSession() + "/input-images/upload_1",
	} as const,
	{
		surface: "binary", route: "input_upload_init", methods: ["POST"],
		methodError: { kind: "scoped", scope: "mutation" }, maxBodyBytes: 4096,
		pattern: ["sessions", param("sessionId"), "input-uploads"],
		samplePath: sampleSession() + "/input-uploads",
	} as const,
	{
		surface: "binary", route: "input_upload_part", methods: ["HEAD", "GET", "PATCH", "DELETE"],
		methodError: { kind: "scoped", scope: "mutation" }, maxBodyBytes: 4194304,
		pattern: ["sessions", param("sessionId"), "input-uploads", param("uploadId")],
		samplePath: sampleSession() + "/input-uploads/upload_1",
	} as const,
	{
		surface: "binary", route: "input_upload_complete", methods: ["POST"],
		methodError: { kind: "scoped", scope: "mutation" }, maxBodyBytes: 0,
		pattern: ["sessions", param("sessionId"), "input-uploads", param("uploadId"), "complete"],
		samplePath: sampleSession() + "/input-uploads/upload_1/complete",
	} as const,
	binaryRoute("attachment_archive", ["sessions", param("sessionId"), "messages", param("itemId"), "attachments.zip"],
		`${sampleSession()}/messages/item_1/attachments.zip`),
	{ ...binaryRoute(
		"artifact_content",
		[
			"sessions",
			param("sessionId"),
			"artifacts",
			param("artifactId"),
			"content",
		],
		`${sampleSession()}/artifacts/artifact_1/content`,
	), methods: ["GET", "HEAD"] } as const,
] satisfies readonly AppServerHttpRouteDescriptor[];

export const APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG = mutationDomain("agent", [
	mutationRoute("nimbling_create", "POST", ["sessions", param("sessionId"), "nimblings"], `${sampleSession()}/nimblings`),
	mutationRoute("conversation_avatar", "PATCH", ["sessions", param("sessionId"), "conversations", param("conversationId"), "avatar"], `${sampleSession()}/conversations/conversation_captain/avatar`),
	mutationRoute("teammate_conversation", "POST", ["sessions", param("sessionId"), "teammates", param("teammateId"), "conversation"], `${sampleSession()}/teammates/teammate_1/conversation`),
	mutationRoute("reminder_cancel", "POST", ["sessions", param("sessionId"), "reminders", param("reminderId"), "cancel"], `${sampleSession()}/reminders/reminder_1/cancel`),
	mutationRoute("conversation_turn_abandon", "POST", ["sessions", param("sessionId"), "conversations", param("conversationId"), "turns", param("turnId"), "abandon"], `${sampleSession()}/conversations/conversation_captain/turns/turn_1/abandon`),
	mutationRoute(
		"agent_message", "POST",
		["sessions", param("sessionId"), "conversations", param("conversationId"), "agent-messages"],
		`${sampleSession()}/conversations/conversation_agent/agent-messages`,
	),
	mutationRoute(
		"agent_turn_resume", "POST",
		["sessions", param("sessionId"), "agent-turns", param("turnId"), "resume"],
		`${sampleSession()}/agent-turns/turn_1/resume`,
	),
] as const satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_CAPTAIN_GRAPH_MUTATION_ROUTE_CATALOG = mutationDomain("captainGraph", [
	mutationRoute(
		"captain_user_message",
		"POST",
		["sessions", param("sessionId"), "captain-turns"],
		`${sampleSession()}/captain-turns`,
	),
	...(["pause", "continue", "resume"] as const).map((action) =>
		mutationRoute(
			`captain_turn_${action}`,
			"POST",
			["sessions", param("sessionId"), "captain-turns", param("turnId"), action],
			`${sampleSession()}/captain-turns/turn_1/${action}`,
		),
	),
	mutationRoute(
		"graph_preview_confirm",
		"POST",
		["sessions", param("sessionId"), "graph-previews", "confirm"],
		`${sampleSession()}/graph-previews/confirm`,
	),
	mutationRoute(
		"graph_preview_restore",
		"POST",
		["sessions", param("sessionId"), "graph-previews", "restore"],
		`${sampleSession()}/graph-previews/restore`,
	),
	mutationRoute(
		"graph_ai_node_update",
		"POST",
		["sessions", param("sessionId"), "graph-previews", "ai-node"],
		`${sampleSession()}/graph-previews/ai-node`,
	),
	mutationRoute(
		"graph_run",
		"POST",
		["sessions", param("sessionId"), "graph", "runs"],
		`${sampleSession()}/graph/runs`,
	),
	mutationRoute(
		"graph_version_run",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"graph-versions",
			param("graphVersionId"),
			"runs",
		],
		`${sampleSession()}/graph-versions/graph%3Av1/runs`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_SESSION_MUTATION_ROUTE_CATALOG = mutationDomain("session", [
	mutationRoute("reopen_handback", "POST", ["sessions", param("sessionId"), "reopen-reports", "hand-back"], `${sampleSession()}/reopen-reports/hand-back`),
	mutationRoute("reopen_handback_retry", "POST", ["sessions", param("sessionId"), "reopen-reports", "hand-back", param("actionId"), "retry"], `${sampleSession()}/reopen-reports/hand-back/action_1/retry`),
	mutationRoute("session_create", "POST", ["sessions"], "/sessions"),
	mutationRoute("set_archived_item", "POST", ["sessions", param("sessionId"), "archived-items"], `${sampleSession()}/archived-items`),
	mutationRoute("session_pause", "POST", ["sessions", param("sessionId"), "pause"], `${sampleSession()}/pause`),
	mutationRoute("session_continue", "POST", ["sessions", param("sessionId"), "continue"], `${sampleSession()}/continue`),
	mutationRoute("session_stop", "POST", ["sessions", param("sessionId"), "stop"], `${sampleSession()}/stop`),
	mutationRoute("session_kill", "POST", ["sessions", param("sessionId"), "kill"], `${sampleSession()}/kill`),
	mutationRoute("session_kill_retry", "POST", ["sessions", param("sessionId"), "kill", param("stopActionId"), "retry"], `${sampleSession()}/kill/stop_action_1/retry`),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_FLOW_MUTATION_ROUTE_CATALOG = mutationDomain("flow", [
	mutationRoute(
		"flow_pause",
		"POST",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "pause"],
		`${sampleSession()}/flow-runs/flow_run_1/pause`,
	),
	mutationRoute(
		"flow_resume",
		"POST",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "resume"],
		`${sampleSession()}/flow-runs/flow_run_1/resume`,
	),
	mutationRoute(
		"flow_cancel",
		"POST",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "cancel"],
		`${sampleSession()}/flow-runs/flow_run_1/cancel`,
	),
	mutationRoute(
		"flow_restart",
		"POST",
		["sessions", param("sessionId"), "flow-runs", param("flowRunId"), "restart"],
		`${sampleSession()}/flow-runs/flow_run_1/restart`,
	),
	mutationRoute(
		"conversation_pause",
		"POST",
		["sessions", param("sessionId"), "conversations", param("conversationId"), "pause"],
		`${sampleSession()}/conversations/conversation_1/pause`,
	),
	mutationRoute(
		"input_request_answer",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"input-requests",
			param("inputRequestId"),
			"answer",
		],
		`${sampleSession()}/input-requests/input%3A1/answer`,
	),
	mutationRoute(
		"recovery_restart",
		"POST",
		["sessions", param("sessionId"), "recoveries", "restart"],
		`${sampleSession()}/recoveries/restart`,
	),
	mutationRoute(
		"recovery_cancel",
		"POST",
		["sessions", param("sessionId"), "recoveries", "cancel"],
		`${sampleSession()}/recoveries/cancel`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG = mutationDomain("aiNode", [
	mutationRoute(
		"ai_node_message",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"ai-nodes",
			param("nodeRunId"),
			"messages",
		],
		`${sampleSession()}/ai-nodes/node%3Arun/messages`,
	),
	mutationRoute(
		"ai_node_continue",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"ai-nodes",
			param("nodeRunId"),
			"continue",
		],
		`${sampleSession()}/ai-nodes/node%3Arun/continue`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG = mutationDomain("teammateShell", [
	mutationRoute(
		"teammate_create",
		"POST",
		["sessions", param("sessionId"), "teammates"],
		`${sampleSession()}/teammates`,
	),
	mutationRoute(
		"teammate_update",
		"PATCH",
		[
			"sessions",
			param("sessionId"),
			"teammates",
			param("teammateId", { except: ["refresh"] }),
		],
		`${sampleSession()}/teammates/teammate%3Aone`,
	),
	mutationRoute(
		"teammate_delete",
		"DELETE",
		[
			"sessions",
			param("sessionId"),
			"teammates",
			param("teammateId", { except: ["refresh"] }),
		],
		`${sampleSession()}/teammates/teammate%3Aone`,
	),
	mutationRoute(
		"teammates_refresh",
		"POST",
		["sessions", param("sessionId"), "teammates", "refresh"],
		`${sampleSession()}/teammates/refresh`,
	),
	mutationRoute(
		"shell_process_stop",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"operations",
			param("operationId"),
			"shell-process",
			"stop",
		],
		`${sampleSession()}/operations/operation%3A1/shell-process/stop`,
	),
	mutationRoute(
		"shell_process_confirm_ended",
		"POST",
		[
			"sessions",
			param("sessionId"),
			"operations",
			param("operationId"),
			"shell-process",
			"confirm-ended",
		],
		`${sampleSession()}/operations/operation%3A1/shell-process/confirm-ended`,
	),
	mutationRoute(
		"tool_call_move_to_background",
		"POST",
		["sessions", param("sessionId"), "operations", param("operationId"), "move-to-background"],
		`${sampleSession()}/operations/operation%3A1/move-to-background`,
	),
	mutationRoute(
		"agent_spawn_stop",
		"POST",
		["sessions", param("sessionId"), "agent-spawns", param("agentSpawnId"), "stop"],
		`${sampleSession()}/agent-spawns/spawn%3A1/stop`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_MCP_RUNTIME_MUTATION_ROUTE_CATALOG = mutationDomain("mcpRuntime", [
	mutationRoute(
		"mcp_runtime_refresh",
		"POST",
		["sessions", param("sessionId"), "mcp-runtime", "refresh"],
		`${sampleSession()}/mcp-runtime/refresh`,
	),
	mutationRoute(
		"mcp_runtime_reconnect",
		"POST",
		["sessions", param("sessionId"), "mcp-runtime", "reconnect"],
		`${sampleSession()}/mcp-runtime/reconnect`,
	),
	mutationRoute(
		"mcp_runtime_stop",
		"POST",
		["sessions", param("sessionId"), "mcp-runtime", "stop"],
		`${sampleSession()}/mcp-runtime/stop`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_SKILL_CATALOG_MUTATION_ROUTE_CATALOG = mutationDomain("skillCatalog", [
	mutationRoute(
		"skill_catalog_refresh",
		"POST",
		["sessions", param("sessionId"), "skill-catalog", "refresh"],
		`${sampleSession()}/skill-catalog/refresh`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_QUEUE_MUTATION_ROUTE_CATALOG = mutationDomain("queue", [
	mutationRoute("queue_guide", "POST", ["sessions", param("sessionId"), "queue", "guide"], `${sampleSession()}/queue/guide`),
	...(["cancel", "clear", "edit", "move", "hold", "release"] as const).map((action) => mutationRoute(
		`queue_${action}`, "POST", ["sessions", param("sessionId"), "queue", action], `${sampleSession()}/queue/${action}`,
	)),
] satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_STEER_MUTATION_ROUTE_CATALOG = mutationDomain("steer", [
	mutationRoute("turn_steer", "POST", ["sessions", param("sessionId"), "conversations", param("conversationId"), "steer"], `${sampleSession()}/conversations/conversation_captain/steer`),
	...(["cancel", "retarget"] as const).map((action) => mutationRoute(`steer_${action}`, "POST", ["sessions", param("sessionId"), "conversations", param("conversationId"), "steers", param("commandId"), action], `${sampleSession()}/conversations/conversation_captain/steers/command_1/${action}`)),
] as const);

export const APP_SERVER_HTTP_INTERRUPT_MUTATION_ROUTE_CATALOG = mutationDomain("interrupt", [
	mutationRoute("interrupt_cleanup_retry", "POST", ["sessions", param("sessionId"), "commands", param("commandId"), "cleanup-retry"], `${sampleSession()}/commands/command_1/cleanup-retry`),
	mutationRoute("turn_interrupt", "POST", ["sessions", param("sessionId"), "conversations", param("conversationId"), "interrupt"], `${sampleSession()}/conversations/conversation_captain/interrupt`),
	mutationRoute("queue_run_now", "POST", ["sessions", param("sessionId"), "queue", "run-now"], `${sampleSession()}/queue/run-now`),
] as const);

export const APP_SERVER_HTTP_INPUT_DELIVERY_MUTATION_ROUTE_CATALOG = mutationDomain("inputDelivery", [
	mutationRoute("input_delivery_cancel", "POST", ["sessions", param("sessionId"), "commands", "by-client", param("clientCommandId"), "cancel"], `${sampleSession()}/commands/by-client/client_1/cancel`),
] as const satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_MODEL_RETRY_MUTATION_ROUTE_CATALOG = mutationDomain("modelRetry", [
	mutationRoute("model_retry_wake", "POST", ["sessions", param("sessionId"), "conversations", param("conversationId"), "turns", param("turnId"), "retry-connection"], `${sampleSession()}/conversations/conversation_captain/turns/turn_1/retry-connection`),
] as const satisfies readonly AppServerHttpRouteDescriptor[]);

export const APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG = [
	...mutationDomain("modelSelection", [mutationRoute("conversation_model_selection", "PATCH", ["sessions", param("sessionId"), "conversations", param("conversationId"), "model-selection"], `${sampleSession()}/conversations/conversation_captain/model-selection`)]),
	...APP_SERVER_HTTP_INPUT_DELIVERY_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_MODEL_RETRY_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_INTERRUPT_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_STEER_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_QUEUE_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_SESSION_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_CAPTAIN_GRAPH_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_FLOW_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_MCP_RUNTIME_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_SKILL_CATALOG_MUTATION_ROUTE_CATALOG,
] satisfies readonly AppServerHttpRouteDescriptor[];

export const APP_SERVER_HTTP_SSE_ROUTE_CATALOG = [
	sseRoute(
		"session_live",
		["sessions", param("sessionId"), "live"],
		`${sampleSession()}/live`,
	),
	sseRoute(
		"shell_live_output",
		[
			"sessions",
			param("sessionId"),
			"operations",
			param("operationId"),
			"shell-output",
			"live",
		],
		`${sampleSession()}/operations/operation_shell_http_sse_matrix/shell-output/live`,
	),
] satisfies readonly AppServerHttpRouteDescriptor[];

/** Handled by the workspace host before any Session context is resolved. */
export const APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG: readonly AppServerHttpRouteDescriptor[] = [
	readRoute("workspace_bootstrap", ["workspace"], "/workspace"),
	readRoute("workspace_dictation_status", ["workspace", "dictation", "status"], "/workspace/dictation/status"),
	{
		surface: "binary",
		route: "workspace_dictation_transcribe",
		methods: ["POST"],
		pattern: ["workspace", "dictation", "transcribe"],
		samplePath: "/workspace/dictation/transcribe",
	},
	readRoute("workspace_teammate_list", ["workspace", "teammates"], "/workspace/teammates"),
	readRoute("workspace_teammate_detail", ["workspace", "teammates", param("teammateId", { except: ["refresh"] })], "/workspace/teammates/teammate_1"),
	mutationRoute("workspace_teammate_create", "POST", ["workspace", "teammates"], "/workspace/teammates"),
	mutationRoute("workspace_teammate_update", "PATCH", ["workspace", "teammates", param("teammateId", { except: ["refresh"] })], "/workspace/teammates/teammate_1"),
	mutationRoute("workspace_teammate_delete", "DELETE", ["workspace", "teammates", param("teammateId", { except: ["refresh"] })], "/workspace/teammates/teammate_1"),
	mutationRoute("workspace_teammates_refresh", "POST", ["workspace", "teammates", "refresh"], "/workspace/teammates/refresh"),
	readRoute("workspace_storage", ["workspace", "storage"], "/workspace/storage"),
	mutationRoute("workspace_storage_delete", "POST", ["workspace", "storage", "delete"], "/workspace/storage/delete"),
	mutationRoute("artifact_delete", "DELETE", ["sessions", param("sessionId"), "artifacts", param("artifactId")], `${sampleSession()}/artifacts/artifact_1`),
	mutationRoute("session_delete", "DELETE", ["sessions", param("sessionId")], sampleSession()),
	mutationRoute("session_rename", "POST", ["sessions", param("sessionId"), "rename"], `${sampleSession()}/rename`),
] satisfies readonly AppServerHttpRouteDescriptor[];

export const APP_SERVER_HTTP_PUBLIC_ROUTE_CATALOG = [
	...APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
	...APP_SERVER_HTTP_READ_ROUTE_CATALOG,
	...APP_SERVER_HTTP_BINARY_ROUTE_CATALOG,
	...APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG,
	...APP_SERVER_HTTP_SSE_ROUTE_CATALOG,
] satisfies readonly AppServerHttpRouteDescriptor[];

export type AppServerHttpRouteParams<D extends AppServerHttpRouteDescriptor> = {
	[K in Extract<D["pattern"][number], { readonly param: string }>["param"]]: string;
};
export type AppServerHttpRouteMatch<D extends AppServerHttpRouteDescriptor = AppServerHttpRouteDescriptor> = {
	descriptor: D;
	params: AppServerHttpRouteParams<D>;
};

export function matchAppServerHttpRouteCatalog<D extends AppServerHttpRouteDescriptor>(
	descriptors: readonly D[],
	segments: readonly string[],
): AppServerHttpRouteMatch<D>[] {
	return descriptors.flatMap((descriptor) => {
		const params = matchAppServerHttpRoutePattern(descriptor.pattern, segments);
		// The pattern supplies all and only the named keys. Keep this assertion at
		// the matcher boundary, rather than casting parameters in individual handlers.
		return params ? [{ descriptor, params: params as AppServerHttpRouteParams<D> }] : [];
	});
}

/** Prefix matching is reserved for host-level settings/workspace/session routing. */
export function matchAppServerHttpRoutePattern(
	pattern: readonly AppServerHttpRoutePatternSegment[],
	segments: readonly string[],
	prefix = false,
): Record<string, string> | null {
	if (prefix ? segments.length < pattern.length : segments.length !== pattern.length) return null;
	const params: Record<string, string> = {};
	for (const [index, part] of pattern.entries()) {
		const value = segments[index];
		if (value === undefined) return null;
		if (typeof part === "string") {
			if (part !== value) return null;
		} else {
			if (!value.length || part.except?.includes(value)) return null;
			params[part.param] = value;
		}
	}
	return params;
}

export function isAppServerHttpRouteCatalogPath(
	descriptors: readonly AppServerHttpRouteDescriptor[], segments: readonly string[],
): boolean {
	return matchAppServerHttpRouteCatalog(descriptors, segments).length > 0;
}

export function getAppServerHttpRouteCatalogAllowedMethods(
	descriptors: readonly AppServerHttpRouteDescriptor[], segments: readonly string[],
): readonly string[] | null {
	const methods = [...new Set(matchAppServerHttpRouteCatalog(descriptors, segments)
		.flatMap(({ descriptor }) => descriptor.methods))];
	return methods.length ? methods : null;
}

function readRoute<const N extends string, const P extends readonly AppServerHttpRoutePatternSegment[]>(
	route: N, pattern: P, samplePath: string,
) {
	return { surface: "read", route, methods: ["GET"], pattern, samplePath } as const;
}

function mutationRoute<const N extends string, const P extends readonly AppServerHttpRoutePatternSegment[]>(
	route: N, method: "POST" | "PATCH" | "DELETE", pattern: P, samplePath: string,
) {
	return {
		surface: "mutation", route, methods: [method], pattern, samplePath,
		maxBodyBytes: ["queue_edit", "turn_steer", "turn_interrupt"].includes(route) ? 2 * 1024 * 1024 : 1024 * 1024
	} as const;
}

function binaryRoute<const N extends string, const P extends readonly AppServerHttpRoutePatternSegment[]>(
	route: N, pattern: P, samplePath: string,
) {
	return {
		surface: "binary", route, methods: ["GET"], pattern, samplePath,
		methodError: { kind: "scoped", scope: "read" }
	} as const;
}

function sseRoute<const N extends string, const P extends readonly AppServerHttpRoutePatternSegment[]>(
	route: N, pattern: P, samplePath: string,
) {
	return {
		surface: "sse", route, methods: ["GET"], pattern, samplePath,
		methodError: { kind: "scoped", scope: "live" }
	} as const;
}

function param<const N extends string>(name: N, input: { except?: readonly string[] } = {}) {
	return { param: name, ...input } as const;
}

function sampleSession(): string { return "/sessions/session_app_server"; }

function mutationDomain<const D extends AppServerHttpMutationDomain, const R extends readonly AppServerHttpRouteDescriptor[]>(domain: D, routes: R) {
	const scopes = {
		agent: "", modelSelection: "", inputDelivery: "", modelRetry: "",
		interrupt: "interrupt mutation", steer: "steer mutation", queue: "queue mutation",
		session: "session mutation", captainGraph: "captain/graph mutation", flow: "flow mutation",
		aiNode: "AINode mutation", teammateShell: "teammate/shell mutation",
		mcpRuntime: "mcp-runtime mutation", skillCatalog: "skill-catalog mutation",
	} satisfies Record<AppServerHttpMutationDomain, string>;
	const methodError: AppServerHttpMethodError = domain === "agent" ? { kind: "post_only" }
		: ["modelSelection", "inputDelivery", "modelRetry"].includes(domain)
			? { kind: "allow", allow: domain === "modelSelection" ? "GET, PATCH" : "POST" }
			: { kind: "scoped", scope: scopes[domain] };
	return routes.map((route: R[number]) => ({ ...route, domain, methodError }));
}
