import type {
	AppServerHttpMutationRouteFacades,
	AppServerReadRouteFacades,
} from "../../../../server";

export type HttpReadRouteVariant = {
	readonly path: string;
	readonly allowedMethods: readonly string[];
	readonly expectedRoute: string;
	readonly expectedParams: unknown;
};

export type HttpMutationRouteVariant = {
	readonly method: "POST" | "PATCH" | "DELETE";
	readonly path: string;
	readonly allowedMethods: readonly string[];
	readonly expectedRoute: string;
	readonly expectedParams: unknown;
	readonly payload: Record<string, unknown>;
};

export type HttpSseRouteVariant = {
	readonly path: string;
	readonly allowedMethods: readonly string[];
	readonly expectedRoute: string;
	readonly expectedParams: unknown;
};

export type HttpBinaryRouteVariant = {
	readonly method: "GET" | "POST" | "PATCH" | "HEAD" | "DELETE";
	readonly path: string;
	readonly allowedMethods: readonly string[];
	readonly expectedRoute: string;
};

export type HttpMutationCommandBehavior =
	| "archive_membership"
	| "configuration_cas"
	| "command_idempotent_with_conflict"
	| "command_idempotent"
	| "input_delivery_fence"
	| "retry_wake_hint"
	| "existing_command_cleanup_retry";

export type PublicHttpRouteInventoryEntry = {
	readonly surface: "read" | "mutation" | "binary" | "sse";
	readonly method: string;
	readonly path: string;
	readonly route: string;
	readonly allowedMethods: readonly string[];
};

export type HttpReadRouteCall = {
	readonly route: string;
	readonly params: unknown;
};

export type HttpMutationRouteCall = {
	readonly route: string;
	readonly params: unknown;
	readonly body: unknown;
};

export const CURRENT_HTTP_READ_ROUTE_VARIANTS = [
	{ path: "/sessions/session_app_server/reopen-reports/hand-back-preview", allowedMethods: ["GET"], expectedRoute: "reopen_handback_preview", expectedParams: {sessionId: "session_app_server", query: new URLSearchParams()} },
	{ path: "/sessions/session_app_server/archived-items", allowedMethods: ["GET", "POST"], expectedRoute: "archived_items", expectedParams: { sessionId: "session_app_server" } },
	{path:"/sessions/session_app_server/conversations/conversation_captain/model-selection",allowedMethods:["GET", "PATCH"],expectedRoute:"conversation_model_selection",expectedParams:{sessionId:"session_app_server",conversationId:"conversation_captain"}},
	{path:"/sessions/session_app_server/commands/by-client/client_1?conversation_id=conversation_captain",allowedMethods:["GET"],expectedRoute:"input_delivery_receipt",expectedParams:{sessionId:"session_app_server",clientCommandId:"client_1",conversationId:"conversation_captain"}},
	{
		path: "/sessions/session_app_server/conversations/conversation_captain/steers",
		allowedMethods: ["GET"],
		expectedRoute: "conversation_steers",
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_captain",
		},
	},
	{
		path: "/sessions/session_app_server/queue?queue_scope=conversation:conversation_captain",
		allowedMethods: ["GET"],
		expectedRoute: "queue_page",
		expectedParams: {
			sessionId: "session_app_server",
			queueScope: "conversation:conversation_captain",
		},
	},
	{
		path: "/sessions/session_app_server/queue/items/command_1/edit?queue_scope=conversation:conversation_captain&expected_snapshot_event_seq=4",
		allowedMethods: ["GET"],
		expectedRoute: "queue_edit",
		expectedParams: {
			sessionId: "session_app_server",
			queueScope: "conversation:conversation_captain",
			commandId: "command_1",
			expectedSnapshotEventSeq: 4,
		},
	},
	{
		path: "/sessions/session_app_server/reopen-reports?include_resolved=true",
		allowedMethods: ["GET"],
		expectedRoute: "session_reopen_reports",
		expectedParams: {sessionId:"session_app_server",includeResolved:true},
	},
	{
		path: "/sessions",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "session_list",
		expectedParams: {},
	},
	{
		path: "/sessions/session_app_server",
		allowedMethods: ["GET"],
		expectedRoute: "session_page",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/elements/tree",
		allowedMethods: ["GET"],
		expectedRoute: "element_tree",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/elements/message:message_1",
		allowedMethods: ["GET"],
		expectedRoute: "element_page",
		expectedParams: {
			sessionId: "session_app_server",
			elementId: "message:message_1",
		},
	},
	{
		path: "/sessions/session_app_server/graph-versions/graph_version_1",
		allowedMethods: ["GET"],
		expectedRoute: "graph_version_page",
		expectedParams: {
			sessionId: "session_app_server",
			graphVersionId: "graph_version_1",
		},
	},
	{
		path: "/sessions/session_app_server/graph-previews/preview_1",
		allowedMethods: ["GET"],
		expectedRoute: "graph_preview_page",
		expectedParams: {
			sessionId: "session_app_server",
			graphPreviewId: "preview_1",
		},
	},
	{
		path: "/sessions/session_app_server/graphs/graph_1/variables/count?flow_run_id=flow_run_1",
		allowedMethods: ["GET"],
		expectedRoute: "graph_variable_detail",
		expectedParams: {
			sessionId: "session_app_server",
			graphId: "graph_1",
			variableName: "count",
			flowRunId: "flow_run_1",
		},
	},
	{
		path: "/sessions/session_app_server/graph-previews/preview_1/nodes/ts_node/source",
		allowedMethods: ["GET"],
		expectedRoute: "graph_preview_typescript_source",
		expectedParams: {
			sessionId: "session_app_server",
			graphPreviewId: "preview_1",
			graphNodeId: "ts_node",
		},
	},
	{
		path: "/sessions/session_app_server/graph-versions/graph_version_1/nodes/ts_node/source",
		allowedMethods: ["GET"],
		expectedRoute: "graph_version_typescript_source",
		expectedParams: {
			sessionId: "session_app_server",
			graphVersionId: "graph_version_1",
			graphNodeId: "ts_node",
		},
	},
	{
		path: "/sessions/session_app_server/flow-runs/flow_run_1",
		allowedMethods: ["GET"],
		expectedRoute: "flow_run_page",
		expectedParams: {
			sessionId: "session_app_server",
			flowRunId: "flow_run_1",
		},
	},
	{
		path: "/sessions/session_app_server/flow-runs/flow_run_1/summary",
		allowedMethods: ["GET"], expectedRoute: "flow_run_summary",
		expectedParams: { sessionId: "session_app_server", flowRunId: "flow_run_1" },
	},
	{
		path: "/sessions/session_app_server/flow-runs/flow_run_1/timeline?limit=10",
		allowedMethods: ["GET"],
		expectedRoute: "flow_run_timeline",
		expectedParams: {
			sessionId: "session_app_server",
			flowRunId: "flow_run_1",
			options: { limit: 10 },
		},
	},
	{
		path: "/sessions/session_app_server/operations/operation_1",
		allowedMethods: ["GET"],
		expectedRoute: "operation_detail",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation_1",
		},
	},
	{
		path: "/sessions/session_app_server/commands/command_1?snapshot_event_seq=19",
		allowedMethods: ["GET"],
		expectedRoute: "command_detail",
		expectedParams: {
			sessionId: "session_app_server",
			commandId: "command_1",
			snapshotEventSeq: 19,
		},
	},
	{
		path: "/sessions/session_app_server/artifacts/artifact_1",
		allowedMethods: ["GET"],
		expectedRoute: "artifact_detail",
		expectedParams: {
			sessionId: "session_app_server",
			artifactId: "artifact_1",
		},
	},
	{
		path: "/sessions/session_app_server/attachments",
		allowedMethods: ["GET"],
		expectedRoute: "session_attachments",
		expectedParams: {
			sessionId: "session_app_server",
		},
	},
	{
		path: "/sessions/session_app_server/operations/operation_1/shell-output",
		allowedMethods: ["GET"],
		expectedRoute: "shell_live_output_snapshot",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation_1",
		},
	},
	{
		path: "/sessions/session_app_server/conversations/conversation_1",
		allowedMethods: ["GET"],
		expectedRoute: "conversation_page",
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_1",
		},
	},
	{
		path: "/sessions/session_app_server/conversations/conversation_1/turns/turn_1",
		allowedMethods: ["GET"],
		expectedRoute: "conversation_turn_page",
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_1",
			turnId: "turn_1",
		},
	},
	{
		path: "/sessions/session_app_server/messages/message_1",
		allowedMethods: ["GET"],
		expectedRoute: "message_detail",
		expectedParams: {
			sessionId: "session_app_server",
			messageId: "message_1",
		},
	},
	{
		path: "/sessions/session_app_server/mcp-runtime",
		allowedMethods: ["GET"],
		expectedRoute: "mcp_runtime_catalog",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/processes",
		allowedMethods: ["GET"],
		expectedRoute: "session_processes",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/stop-preview?kind=stop",
		allowedMethods: ["GET"],
		expectedRoute: "session_stop_preview",
		expectedParams: { sessionId: "session_app_server", kind: "stop" },
	},
	{
		path: "/sessions/session_app_server/teammates",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "teammate_list",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/teammates/teammate_1",
		allowedMethods: ["GET", "PATCH", "DELETE"],
		expectedRoute: "teammate_detail",
		expectedParams: {
			sessionId: "session_app_server",
			teammateId: "teammate_1",
		},
	},
	{
		path: "/sessions/session_app_server/skill-catalog",
		allowedMethods: ["GET"],
		expectedRoute: "skill_catalog_page",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/skill-catalog/catalog_1/entries/skill_1",
		allowedMethods: ["GET"],
		expectedRoute: "skill_catalog_entry_page",
		expectedParams: {
			sessionId: "session_app_server",
			catalogId: "catalog_1",
			skillId: "skill_1",
		},
	},
	{
		path: "/sessions/session_app_server/skill-catalog/catalog_1/entries/skill_1/resources/references%2Fchecklist.md",
		allowedMethods: ["GET"],
		expectedRoute: "skill_catalog_resource_page",
		expectedParams: {
			sessionId: "session_app_server",
			catalogId: "catalog_1",
			skillId: "skill_1",
			relativePath: "references/checklist.md",
		},
	},
	{
		path: "/sessions/session_app_server/timeline?limit=10",
		allowedMethods: ["GET"],
		expectedRoute: "session_timeline",
		expectedParams: {
			sessionId: "session_app_server",
			options: { limit: 10 },
		},
	},
] satisfies readonly HttpReadRouteVariant[];

export const CURRENT_HTTP_BINARY_ROUTE_VARIANTS = [
	{
		method: "GET",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/node-results/result_1/content",
		allowedMethods: ["GET"],
		expectedRoute: "flow_node_result_content",
	},
	{
		method: "GET",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/variables/J/content",
		allowedMethods: ["GET"],
		expectedRoute: "flow_variable_content",
	},
	{
		method: "GET",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/outputs/output_1/content",
		allowedMethods: ["GET"],
		expectedRoute: "flow_output_content",
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/input-images",
		allowedMethods: ["POST"],
		expectedRoute: "input_image_upload",
	},
	{ method: "DELETE", path: "/sessions/session_app_server/input-images/upload_1", allowedMethods: ["DELETE"], expectedRoute: "input_image_discard" },
	{ method: "POST", path: "/sessions/session_app_server/input-uploads", allowedMethods: ["POST"], expectedRoute: "input_upload_init" },
	...(["HEAD", "GET", "PATCH", "DELETE"] as const).map(method => ({
		method, path: "/sessions/session_app_server/input-uploads/upload_1", allowedMethods: ["HEAD", "GET", "PATCH", "DELETE"], expectedRoute: "input_upload_part",
	})),
	{ method: "POST", path: "/sessions/session_app_server/input-uploads/upload_1/complete", allowedMethods: ["POST"], expectedRoute: "input_upload_complete" },
	{ method: "GET", path: "/sessions/session_app_server/messages/item_1/attachments.zip", allowedMethods: ["GET"], expectedRoute: "attachment_archive" },
	...(["GET", "HEAD"] as const).map(method => ({
		method, path: "/sessions/session_app_server/artifacts/artifact_1/content", allowedMethods: ["GET", "HEAD"], expectedRoute: "artifact_content",
	})),
] satisfies readonly HttpBinaryRouteVariant[];

const CURRENT_PROJECTION_GATED_HTTP_READ_ROUTE_NAMES = new Set([
	"session_page",
	"element_tree",
	"element_page",
	"graph_version_page",
	"graph_variable_detail",
	"graph_preview_typescript_source",
	"graph_version_typescript_source",
	"flow_run_page",
	"flow_run_summary",
	"flow_run_timeline",
	"operation_detail",
	"shell_live_output_snapshot",
	"conversation_page",
	"conversation_turn_page",
	"message_detail",
	"skill_catalog_page",
	"skill_catalog_entry_page",
	"skill_catalog_resource_page",
	"session_timeline",
]);

export const CURRENT_PROJECTION_GATED_HTTP_READ_ROUTE_VARIANTS =
	CURRENT_HTTP_READ_ROUTE_VARIANTS.filter((route) =>
		CURRENT_PROJECTION_GATED_HTTP_READ_ROUTE_NAMES.has(route.expectedRoute),
	);

const CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_NAMES = new Set([
	"conversation_model_selection",
	"session_page",
	"element_page",
	"graph_version_page",
	"graph_preview_page",
	"graph_variable_detail",
	"graph_preview_typescript_source",
	"graph_version_typescript_source",
	"flow_run_page",
	"flow_run_summary",
	"flow_run_timeline",
	"operation_detail",
	"shell_live_output_snapshot",
	"conversation_page",
	"conversation_turn_page",
	"message_detail",
	"teammate_detail",
	"skill_catalog_entry_page",
	"skill_catalog_resource_page",
]);

export const CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_VARIANTS =
	CURRENT_HTTP_READ_ROUTE_VARIANTS.filter((route) =>
		CURRENT_RESOURCE_SCOPED_HTTP_READ_ROUTE_NAMES.has(route.expectedRoute),
	);

export const CURRENT_HTTP_MUTATION_ROUTE_VARIANTS = [
	{method: "POST" as const, path: "/sessions/session_app_server/reopen-reports/hand-back", allowedMethods: ["POST"], expectedRoute: "reopen_handback", expectedParams: {sessionId:"session_app_server"}, payload:{requested_by:{actor_id:"actor_captain"}}},
	{method: "POST" as const, path: "/sessions/session_app_server/reopen-reports/hand-back/action_1/retry", allowedMethods: ["POST"], expectedRoute: "reopen_handback_retry", expectedParams: {sessionId:"session_app_server",actionId:"action_1"}, payload:{requested_by:{actor_id:"actor_captain"}}},
	{ method: "POST", path: "/sessions/session_app_server/flow-runs/flow_run_1/restart", allowedMethods: ["POST"], expectedRoute: "flow_restart", expectedParams: { sessionId: "session_app_server", flowRunId: "flow_run_1" }, payload: { initial_variables: { seed: "fresh" }, requested_by: { actor_id: "actor_1" } } },
	{ method: "POST", path: "/sessions/session_app_server/conversations/conversation_1/pause", allowedMethods: ["POST"], expectedRoute: "conversation_pause", expectedParams: { sessionId: "session_app_server", conversationId: "conversation_1" }, payload: { expected_turn_id: "turn_1", requested_by: { actor_id: "actor_1" } } },
	{ method: "POST", path: "/sessions/session_app_server/archived-items", allowedMethods: ["GET", "POST"], expectedRoute: "set_archived_item", expectedParams: { sessionId: "session_app_server" }, payload: { kind: "graph", id: "graph_1", archived: true } },
	{method:"PATCH",path:"/sessions/session_app_server/conversations/conversation_captain/model-selection",allowedMethods:["GET", "PATCH"],expectedRoute:"conversation_model_selection",expectedParams:{sessionId:"session_app_server",conversationId:"conversation_captain"},payload:{expected_revision:0,model_id:null,reasoning_effort:null}},
	{method:"POST",path:"/sessions/session_app_server/commands/by-client/client_1/cancel",allowedMethods:["POST"],expectedRoute:"input_delivery_cancel",expectedParams:{sessionId:"session_app_server",clientCommandId:"client_1",conversationId:"conversation_captain"},payload:{conversation_id:"conversation_captain"}},
	{method:"POST",path:"/sessions/session_app_server/conversations/conversation_captain/turns/turn_1/retry-connection",allowedMethods:["POST"],expectedRoute:"model_retry_wake",expectedParams:{sessionId:"session_app_server",conversationId:"conversation_captain",turnId:"turn_1"},payload:{reason:"manual"}},
	{
		method: "POST",
		path: "/sessions/session_app_server/queue/guide",
		allowedMethods: ["POST"],
		expectedRoute: "queue_guide",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			queue_scope: "conversation:conversation_captain",
			target_command_id: "command_1",
			expected_input_item_id: "input_1",
			expected_snapshot_event_seq: 4,
			expected_turn_id: "turn_1",
			requested_by: { actor_id: "actor_captain" },
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/commands/command_1/cleanup-retry",
		allowedMethods: ["POST"],
		expectedRoute: "interrupt_cleanup_retry",
		expectedParams: { sessionId: "session_app_server", commandId: "command_1" },
		payload: { requested_by: { actor_id: "actor_captain" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/conversations/conversation_captain/interrupt",
		allowedMethods: ["POST"],
		expectedRoute: "turn_interrupt",
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_captain",
		},
		payload: {
			expected_turn_id: "turn_1",
			message_text: "Replace the task",
			requested_by: { actor_id: "actor_captain" },
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/queue/run-now",
		allowedMethods: ["POST"],
		expectedRoute: "queue_run_now",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			queue_scope: "conversation:conversation_captain",
			target_command_id: "command_1",
			expected_snapshot_event_seq: 4,
			expected_turn_id: null,
			requested_by: { actor_id: "actor_captain" },
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/conversations/conversation_captain/steer",
		allowedMethods: ["POST"],
		expectedRoute: "turn_steer",
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_captain",
		},
		payload: {
			expected_turn_id: "turn_1",
			message_text: "Adjust the task",
			requested_by: { actor_id: "actor_captain" },
		},
	},
	...(["cancel", "retarget"] as const).map((action) => ({
		method: "POST" as const,
		path: `/sessions/session_app_server/conversations/conversation_captain/steers/command_1/${action}`,
		allowedMethods: ["POST"],
		expectedRoute: `steer_${action}` as const,
		expectedParams: {
			sessionId: "session_app_server",
			conversationId: "conversation_captain",
			commandId: "command_1",
			action,
		},
		payload: { requested_by: { actor_id: "actor_captain" } },
	})),
	...(["pause", "continue"] as const).map((action) => ({
		method: "POST" as const,
		path: `/sessions/session_app_server/${action}`,
		allowedMethods: ["POST"],
		expectedRoute: `session_${action}` as const,
		expectedParams: { sessionId: "session_app_server", action },
		payload: {
			expected_control_sequence: 0,
			requested_by: { actor_id: "actor_captain" },
		},
	})),
	...(["stop", "kill"] as const).map((action) => ({
		method: "POST" as const,
		path: `/sessions/session_app_server/${action}`,
		allowedMethods: ["POST"],
		expectedRoute: `session_${action}` as const,
		expectedParams: { sessionId: "session_app_server", action },
		payload: { requested_by: { actor_id: "actor_captain" } },
	})),
	{
		method: "POST" as const,
		path: "/sessions/session_app_server/kill/stop_action_1/retry",
		allowedMethods: ["POST"],
		expectedRoute: "session_kill_retry" as const,
		expectedParams: { sessionId: "session_app_server", stopActionId: "stop_action_1" },
		payload: { requested_by: { actor_id: "actor_captain" } },
	},
	...(["cancel", "clear", "edit", "move", "hold", "release"] as const).map(
		(action) => ({
			method: "POST" as const,
			path: `/sessions/session_app_server/queue/${action}`,
			allowedMethods: ["POST"],
			expectedRoute: `queue_${action}` as const,
			expectedParams: { sessionId: "session_app_server", action },
			payload: {
				queue_scope: "conversation:conversation_captain",
				expected_snapshot_event_seq: 4,
				requested_by: { actor_id: "actor_captain" },
				...(["cancel", "edit", "move"].includes(action)
					? { target_command_id: "command_1" }
					: {}),
				...(action === "edit"
					? {
							input_content: {
								parts: [{ type: "text", text: "Edited input" }],
							},
						}
					: {}),
				...(action === "move" ? { before_command_id: "command_2" } : {}),
			},
		}),
	),
	{
		method: "POST",
		path: "/sessions",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "session_create",
		expectedParams: {},
		payload: {
			requested_by: { actor_id: "actor_captain" },
			title: "New investigation",
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/captain-turns",
		allowedMethods: ["POST"],
		expectedRoute: "captain_user_message",
		expectedParams: { sessionId: "session_app_server" },
		payload: { message_text: "Draft a graph." },
	},
	...(["pause", "continue", "resume"] as const).map((action) => ({
		method: "POST" as const,
		path: `/sessions/session_app_server/captain-turns/turn_1/${action}`,
		allowedMethods: ["POST"],
		expectedRoute: `captain_turn_${action}`,
		expectedParams: {
			sessionId: "session_app_server",
			turnId: "turn_1",
		},
		payload: { requested_by: { actor_id: "actor_captain" } },
	})),
	{
		method: "POST",
		path: "/sessions/session_app_server/graph-previews/confirm",
		allowedMethods: ["POST"],
		expectedRoute: "graph_preview_confirm",
		expectedParams: { sessionId: "session_app_server" },
		payload: { graph_preview_id: "preview_1" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/graph-previews/restore",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "graph_preview_restore",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			preview_id: "preview_1",
			preview_hash: "preview_hash_1",
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/graph-previews/ai-node",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "graph_ai_node_update",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			graph_id: "graph_1",
			base_snapshot_id: "snapshot_preview_1",
			graph_node_id: "write_1",
			initial_prompt: "Write the draft.",
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/graph-versions/graph%3Av1/runs",
		allowedMethods: ["POST"],
		expectedRoute: "graph_version_run",
		expectedParams: {
			sessionId: "session_app_server",
			graphVersionId: "graph:v1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/graph/runs",
		allowedMethods: ["POST"],
		expectedRoute: "graph_run",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			conversation_id: "conversation_captain",
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
			},
		},
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/pause",
		allowedMethods: ["POST"],
		expectedRoute: "flow_pause",
		expectedParams: {
			sessionId: "session_app_server",
			flowRunId: "flow_run_1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/resume",
		allowedMethods: ["POST"],
		expectedRoute: "flow_resume",
		expectedParams: {
			sessionId: "session_app_server",
			flowRunId: "flow_run_1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/flow-runs/flow_run_1/cancel",
		allowedMethods: ["POST"],
		expectedRoute: "flow_cancel",
		expectedParams: {
			sessionId: "session_app_server",
			flowRunId: "flow_run_1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/input-requests/input%3A1/answer",
		allowedMethods: ["POST"],
		expectedRoute: "input_request_answer",
		expectedParams: {
			sessionId: "session_app_server",
			inputRequestId: "input:1",
		},
		payload: { answer: { approved: true } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/recoveries/restart",
		allowedMethods: ["POST"],
		expectedRoute: "recovery_restart",
		expectedParams: { sessionId: "session_app_server" },
		payload: { recovery_id: "recovery_1" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/recoveries/cancel",
		allowedMethods: ["POST"],
		expectedRoute: "recovery_cancel",
		expectedParams: { sessionId: "session_app_server" },
		payload: { recovery_id: "recovery_1" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/ai-nodes/node%3Arun/messages",
		allowedMethods: ["POST"],
		expectedRoute: "ai_node_message",
		expectedParams: {
			sessionId: "session_app_server",
			nodeRunId: "node:run",
		},
		payload: { message_text: "continue" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/ai-nodes/node%3Arun/continue",
		allowedMethods: ["POST"],
		expectedRoute: "ai_node_continue",
		expectedParams: {
			sessionId: "session_app_server",
			nodeRunId: "node:run",
		},
		payload: { text: "retry" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/teammates",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "teammate_create",
		expectedParams: { sessionId: "session_app_server" },
		payload: {
			requested_by: { actor_id: "actor_1" },
			id: "builder",
		},
	},
	{
		method: "PATCH",
		path: "/sessions/session_app_server/teammates/teammate%3Aone",
		allowedMethods: ["GET", "PATCH", "DELETE"],
		expectedRoute: "teammate_update",
		expectedParams: {
			sessionId: "session_app_server",
			teammateId: "teammate:one",
		},
		payload: {
			requested_by: { actor_id: "actor_1" },
			name: "Builder",
		},
	},
	{
		method: "DELETE",
		path: "/sessions/session_app_server/teammates/teammate%3Aone",
		allowedMethods: ["GET", "PATCH", "DELETE"],
		expectedRoute: "teammate_delete",
		expectedParams: {
			sessionId: "session_app_server",
			teammateId: "teammate:one",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/teammates/refresh",
		allowedMethods: ["GET", "POST"],
		expectedRoute: "teammates_refresh",
		expectedParams: { sessionId: "session_app_server" },
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/operations/operation%3A1/shell-process/stop",
		allowedMethods: ["POST"],
		expectedRoute: "shell_process_stop",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation:1",
		},
		payload: { signal: "SIGTERM" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/operations/operation%3A1/shell-process/confirm-ended",
		allowedMethods: ["POST"],
		expectedRoute: "shell_process_confirm_ended",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation:1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/agent-spawns/spawn%3A1/stop",
		allowedMethods: ["POST"],
		expectedRoute: "agent_spawn_stop",
		expectedParams: {
			sessionId: "session_app_server",
			agentSpawnId: "spawn:1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/operations/operation%3A1/move-to-background",
		allowedMethods: ["POST"],
		expectedRoute: "tool_call_move_to_background",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation:1",
		},
		payload: { requested_by: { actor_id: "actor_1" } },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/mcp-runtime/refresh",
		allowedMethods: ["POST"],
		expectedRoute: "mcp_runtime_refresh",
		expectedParams: { sessionId: "session_app_server" },
		payload: { server_id: "docs" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/mcp-runtime/reconnect",
		allowedMethods: ["POST"],
		expectedRoute: "mcp_runtime_reconnect",
		expectedParams: { sessionId: "session_app_server" },
		payload: { server_id: "docs" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/mcp-runtime/stop",
		allowedMethods: ["POST"],
		expectedRoute: "mcp_runtime_stop",
		expectedParams: { sessionId: "session_app_server" },
		payload: { server_id: "docs" },
	},
	{
		method: "POST",
		path: "/sessions/session_app_server/skill-catalog/refresh",
		allowedMethods: ["POST"],
		expectedRoute: "skill_catalog_refresh",
		expectedParams: { sessionId: "session_app_server" },
		payload: { reason: "config_reload" },
	},
] satisfies readonly HttpMutationRouteVariant[];

export const CURRENT_HTTP_SSE_ROUTE_VARIANTS = [
	{
		path: "/sessions/session_app_server/live",
		allowedMethods: ["GET"],
		expectedRoute: "session_live",
		expectedParams: { sessionId: "session_app_server" },
	},
	{
		path: "/sessions/session_app_server/operations/operation_shell_http_sse_matrix/shell-output/live",
		allowedMethods: ["GET"],
		expectedRoute: "shell_live_output",
		expectedParams: {
			sessionId: "session_app_server",
			operationId: "operation_shell_http_sse_matrix",
		},
	},
] satisfies readonly HttpSseRouteVariant[];

export const CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR = {
	set_archived_item: "archive_membership",
	conversation_model_selection: "configuration_cas",
	input_delivery_cancel: "input_delivery_fence",
	model_retry_wake: "retry_wake_hint",
	interrupt_cleanup_retry: "existing_command_cleanup_retry",
	turn_interrupt: "command_idempotent_with_conflict",
	queue_run_now: "command_idempotent_with_conflict",
	queue_guide: "command_idempotent_with_conflict",
	turn_steer: "command_idempotent_with_conflict",
	steer_cancel: "command_idempotent_with_conflict",
	steer_retarget: "command_idempotent_with_conflict",
	queue_cancel: "command_idempotent_with_conflict",
	queue_clear: "command_idempotent_with_conflict",
	queue_edit: "command_idempotent_with_conflict",
	queue_move: "command_idempotent_with_conflict",
	queue_hold: "command_idempotent_with_conflict",
	queue_release: "command_idempotent_with_conflict",
	session_pause: "command_idempotent_with_conflict",
	session_continue: "command_idempotent_with_conflict",
	reopen_handback: "command_idempotent_with_conflict",
	reopen_handback_retry: "command_idempotent",
	session_stop: "command_idempotent_with_conflict",
	session_kill: "command_idempotent_with_conflict",
	session_kill_retry: "command_idempotent",
	session_create: "command_idempotent_with_conflict",
	captain_user_message: "command_idempotent_with_conflict",
	captain_turn_pause: "command_idempotent_with_conflict",
	captain_turn_continue: "command_idempotent_with_conflict",
	captain_turn_resume: "command_idempotent_with_conflict",
	graph_preview_confirm: "command_idempotent_with_conflict",
	graph_preview_restore: "command_idempotent_with_conflict",
	graph_ai_node_update: "command_idempotent",
	graph_version_run: "command_idempotent",
	graph_run: "command_idempotent_with_conflict",
	flow_pause: "command_idempotent",
	flow_restart: "command_idempotent",
	conversation_pause: "command_idempotent",
	flow_resume: "command_idempotent",
	flow_cancel: "command_idempotent",
	input_request_answer: "command_idempotent_with_conflict",
	recovery_restart: "command_idempotent_with_conflict",
	recovery_cancel: "command_idempotent_with_conflict",
	ai_node_message: "command_idempotent_with_conflict",
	ai_node_continue: "command_idempotent_with_conflict",
	teammate_create: "command_idempotent_with_conflict",
	teammate_update: "command_idempotent_with_conflict",
	teammate_delete: "command_idempotent_with_conflict",
	teammates_refresh: "command_idempotent_with_conflict",
	shell_process_stop: "command_idempotent_with_conflict",
	shell_process_confirm_ended: "command_idempotent_with_conflict",
	agent_spawn_stop: "command_idempotent_with_conflict",
	tool_call_move_to_background: "command_idempotent_with_conflict",
	mcp_runtime_refresh: "command_idempotent_with_conflict",
	mcp_runtime_reconnect: "command_idempotent_with_conflict",
	mcp_runtime_stop: "command_idempotent_with_conflict",
	skill_catalog_refresh: "command_idempotent_with_conflict",
} as const satisfies Record<
	(typeof CURRENT_HTTP_MUTATION_ROUTE_VARIANTS)[number]["expectedRoute"],
	HttpMutationCommandBehavior
>;

// Workspace-host routes do not dispatch through Session-context facade matrices.
export const CURRENT_HTTP_WORKSPACE_ROUTE_VARIANTS = [
	{ surface: "read", method: "GET", path: "/workspace", route: "workspace_bootstrap", allowedMethods: ["GET"] },
	{ surface: "read", method: "GET", path: "/workspace/dictation/status", route: "workspace_dictation_status", allowedMethods: ["GET"] },
	{ surface: "binary", method: "POST", path: "/workspace/dictation/transcribe", route: "workspace_dictation_transcribe", allowedMethods: ["POST"] },
	{ surface: "read", method: "GET", path: "/workspace/teammates", route: "workspace_teammate_list", allowedMethods: ["GET", "POST"] },
	{ surface: "read", method: "GET", path: "/workspace/teammates/teammate_1", route: "workspace_teammate_detail", allowedMethods: ["GET", "PATCH", "DELETE"] },
	{ surface: "mutation", method: "POST", path: "/workspace/teammates", route: "workspace_teammate_create", allowedMethods: ["GET", "POST"] },
	{ surface: "mutation", method: "PATCH", path: "/workspace/teammates/teammate_1", route: "workspace_teammate_update", allowedMethods: ["GET", "PATCH", "DELETE"] },
	{ surface: "mutation", method: "DELETE", path: "/workspace/teammates/teammate_1", route: "workspace_teammate_delete", allowedMethods: ["GET", "PATCH", "DELETE"] },
	{ surface: "mutation", method: "POST", path: "/workspace/teammates/refresh", route: "workspace_teammates_refresh", allowedMethods: ["POST"] },
	{ surface: "read", method: "GET", path: "/workspace/storage", route: "workspace_storage", allowedMethods: ["GET"] },
	{ surface: "mutation", method: "POST", path: "/workspace/storage/delete", route: "workspace_storage_delete", allowedMethods: ["POST"] },
	{ surface: "mutation", method: "DELETE", path: "/sessions/session_app_server/artifacts/artifact_1", route: "artifact_delete", allowedMethods: ["GET", "DELETE"] },
	{ surface: "mutation", method: "DELETE", path: "/sessions/session_app_server", route: "session_delete", allowedMethods: ["GET", "DELETE"] },
	{ surface: "mutation", method: "POST", path: "/sessions/session_app_server/rename", route: "session_rename", allowedMethods: ["POST"] },
] as const satisfies readonly PublicHttpRouteInventoryEntry[];

/** Direct Agent messaging is covered by the actual runtime route tests, not the injectable command facade matrix. */
export const DIRECT_RUNTIME_HTTP_ROUTE_INVENTORY = [
	{ surface: "mutation", method: "PATCH", path: "/sessions/session_app_server/conversations/conversation_captain/avatar", route: "conversation_avatar", allowedMethods: ["PATCH"] },
	{ surface: "mutation", method: "POST", path: "/sessions/session_app_server/nimblings", route: "nimbling_create", allowedMethods: ["POST"] },
	{ surface: "mutation", method: "POST", path: "/sessions/session_app_server/teammates/teammate_1/conversation", route: "teammate_conversation", allowedMethods: ["POST"] },{
 surface: "mutation", method: "POST", path: "/sessions/session_app_server/reminders/reminder_1/cancel",
 route: "reminder_cancel", allowedMethods: ["POST"],
}, {
 surface: "mutation", method: "POST", path: "/sessions/session_app_server/conversations/conversation_captain/turns/turn_1/abandon",
 route: "conversation_turn_abandon", allowedMethods: ["POST"],
}, {
 surface: "mutation", method: "POST", path: "/sessions/session_app_server/conversations/conversation_agent/agent-messages",
 route: "agent_message", allowedMethods: ["POST"],
}, {
 surface: "mutation", method: "POST", path: "/sessions/session_app_server/agent-turns/turn_1/resume",
 route: "agent_turn_resume", allowedMethods: ["POST"],
}] as const satisfies readonly PublicHttpRouteInventoryEntry[];

export const CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY = [
 ...DIRECT_RUNTIME_HTTP_ROUTE_INVENTORY,
	...CURRENT_HTTP_WORKSPACE_ROUTE_VARIANTS,
	...CURRENT_HTTP_READ_ROUTE_VARIANTS.map((route) => ({
		surface: "read" as const,
		method: "GET",
		path: route.path,
		route: route.expectedRoute,
		allowedMethods: route.allowedMethods,
	})),
	...CURRENT_HTTP_BINARY_ROUTE_VARIANTS.map((route) => ({
		surface: "binary" as const,
		method: route.method,
		path: route.path,
		route: route.expectedRoute,
		allowedMethods: route.allowedMethods,
	})),
	...CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map((route) => ({
		surface: "mutation" as const,
		method: route.method,
		path: route.path,
		route: route.expectedRoute,
		allowedMethods: route.allowedMethods,
	})),
	...CURRENT_HTTP_SSE_ROUTE_VARIANTS.map((route) => ({
		surface: "sse" as const,
		method: "GET",
		path: route.path,
		route: route.expectedRoute,
		allowedMethods: route.allowedMethods,
	})),
] satisfies readonly PublicHttpRouteInventoryEntry[];

export function routePathSegments(routePath: string): string[] {
	const pathname = routePath.split("?")[0] ?? routePath;
	return pathname
		.split("/")
		.filter(Boolean)
		.map((segment) => decodeURIComponent(segment));
}

export function createRecordingReadFacades(
	calls: HttpReadRouteCall[],
): AppServerReadRouteFacades {
	return {
		getConversationModelSelectionRoute: recordReadRoute(calls, "conversation_model_selection"),
		getReopenHandBackPreviewRoute: recordReadRoute(calls, "reopen_handback_preview"),
		getConversationSteersRoute: recordReadRoute(calls, "conversation_steers"),
		getInputDeliveryRoute: recordReadRoute(calls, "input_delivery_receipt"),
		getQueuePageRoute: recordReadRoute(calls, "queue_page"),
		getQueueEditRoute: recordReadRoute(calls, "queue_edit"),
		getSessionReopenReportsRoute: recordReadRoute(calls, "session_reopen_reports"),
		getSessionListRoute: recordReadRoute(calls, "session_list"),
		getArchivedItemsRoute: recordReadRoute(calls, "archived_items"),
		getSessionPageRoute: recordReadRoute(calls, "session_page"),
		getElementTreeRoute: recordReadRoute(calls, "element_tree"),
		getElementPageRoute: recordReadRoute(calls, "element_page"),
		getGraphVersionPageRoute: recordReadRoute(calls, "graph_version_page"),
		getGraphPreviewRoute: recordReadRoute(calls, "graph_preview_page"),
		getGraphVariableDetailRoute: recordReadRoute(
			calls,
			"graph_variable_detail",
		),
		getTypeScriptSourceDetailRoute: (context, params) =>
			recordReadRoute(
				calls,
				params.graphPreviewId
					? "graph_preview_typescript_source"
					: "graph_version_typescript_source",
			)(context, params),
		getFlowRunSummaryRoute: recordReadRoute(calls, "flow_run_summary"),
		getFlowRunPageRoute: recordReadRoute(calls, "flow_run_page"),
		getOperationDetailRoute: recordReadRoute(calls, "operation_detail"),
		getArtifactDetailRoute: recordReadRoute(calls, "artifact_detail"),
		getSessionAttachmentListRoute: recordReadRoute(calls, "session_attachments"),
		getCommandDetailRoute: recordReadRoute(calls, "command_detail"),
		getShellLiveOutputSnapshotRoute: recordReadRoute(
			calls,
			"shell_live_output_snapshot",
		),
		getSessionTimelineRoute: recordReadRoute(calls, "session_timeline"),
		getFlowRunTimelineRoute: recordReadRoute(calls, "flow_run_timeline"),
		getConversationPageRoute: recordReadRoute(calls, "conversation_page"),
		getConversationTurnPageRoute: recordReadRoute(
			calls,
			"conversation_turn_page",
		),
		getMessageDetailRoute: recordReadRoute(calls, "message_detail"),
		getMcpRuntimeCatalogRoute: recordReadRoute(calls, "mcp_runtime_catalog"),
		getSessionProcessesRoute: recordReadRoute(calls, "session_processes"),
		getSessionStopPreviewRoute: recordReadRoute(calls, "session_stop_preview"),
		getTeammateListRoute: recordReadRoute(calls, "teammate_list"),
		getTeammateDetailRoute: recordReadRoute(calls, "teammate_detail"),
		getSkillCatalogPageRoute: recordReadRoute(calls, "skill_catalog_page"),
		getSkillCatalogEntryPageRoute: recordReadRoute(
			calls,
			"skill_catalog_entry_page",
		),
		getSkillCatalogResourcePageRoute: recordReadRoute(
			calls,
			"skill_catalog_resource_page",
		),
	};
}

export function createMissingReadFacades(
	calls: HttpReadRouteCall[],
): AppServerReadRouteFacades {
	return {
		getConversationModelSelectionRoute: recordMissingReadRoute(calls, "conversation_model_selection"),
		getReopenHandBackPreviewRoute: recordMissingReadRoute(calls, "reopen_handback_preview"),
		getConversationSteersRoute: recordMissingReadRoute(
			calls,
			"conversation_steers",
		),
		getInputDeliveryRoute: recordMissingReadRoute(calls, "input_delivery_receipt"),
		getQueuePageRoute: recordMissingReadRoute(calls, "queue_page"),
		getQueueEditRoute: recordMissingReadRoute(calls, "queue_edit"),
		getSessionReopenReportsRoute: recordMissingReadRoute(calls, "session_reopen_reports"),
		getSessionListRoute: recordMissingReadRoute(calls, "session_list"),
		getArchivedItemsRoute: recordMissingReadRoute(calls, "archived_items"),
		getSessionPageRoute: recordMissingReadRoute(calls, "session_page"),
		getElementTreeRoute: recordMissingReadRoute(calls, "element_tree"),
		getElementPageRoute: recordMissingReadRoute(calls, "element_page"),
		getGraphVersionPageRoute: recordMissingReadRoute(
			calls,
			"graph_version_page",
		),
		getGraphPreviewRoute: recordMissingReadRoute(calls, "graph_preview_page"),
		getGraphVariableDetailRoute: recordMissingReadRoute(
			calls,
			"graph_variable_detail",
		),
		getTypeScriptSourceDetailRoute: (context, params) =>
			recordMissingReadRoute(
				calls,
				params.graphPreviewId
					? "graph_preview_typescript_source"
					: "graph_version_typescript_source",
			)(context, params),
		getFlowRunSummaryRoute: recordMissingReadRoute(calls, "flow_run_summary"),
		getFlowRunPageRoute: recordMissingReadRoute(calls, "flow_run_page"),
		getOperationDetailRoute: recordMissingReadRoute(calls, "operation_detail"),
		getArtifactDetailRoute: recordMissingReadRoute(calls, "artifact_detail"),
		getSessionAttachmentListRoute: recordMissingReadRoute(calls, "session_attachments"),
		getCommandDetailRoute: recordMissingReadRoute(calls, "command_detail"),
		getShellLiveOutputSnapshotRoute: recordMissingReadRoute(
			calls,
			"shell_live_output_snapshot",
		),
		getSessionTimelineRoute: recordMissingReadRoute(calls, "session_timeline"),
		getFlowRunTimelineRoute: recordMissingReadRoute(calls, "flow_run_timeline"),
		getConversationPageRoute: recordMissingReadRoute(
			calls,
			"conversation_page",
		),
		getConversationTurnPageRoute: recordMissingReadRoute(
			calls,
			"conversation_turn_page",
		),
		getMessageDetailRoute: recordMissingReadRoute(calls, "message_detail"),
		getMcpRuntimeCatalogRoute: recordMissingReadRoute(
			calls,
			"mcp_runtime_catalog",
		),
		getSessionProcessesRoute: recordMissingReadRoute(calls, "session_processes"),
		getSessionStopPreviewRoute: recordMissingReadRoute(calls, "session_stop_preview"),
		getTeammateListRoute: recordMissingReadRoute(calls, "teammate_list"),
		getTeammateDetailRoute: recordMissingReadRoute(calls, "teammate_detail"),
		getSkillCatalogPageRoute: recordMissingReadRoute(
			calls,
			"skill_catalog_page",
		),
		getSkillCatalogEntryPageRoute: recordMissingReadRoute(
			calls,
			"skill_catalog_entry_page",
		),
		getSkillCatalogResourcePageRoute: recordMissingReadRoute(
			calls,
			"skill_catalog_resource_page",
		),
	};
}

export function createRecordingMutationFacades(
	calls: HttpMutationRouteCall[],
): AppServerHttpMutationRouteFacades {
	return createMutationFacades((route) => recordMutationRoute(calls, route));
}

/** All negative transport matrices use the same facade inventory as success. */
function createMutationFacades(
	record: (route: string) => ReturnType<typeof recordMutationRoute>,
): AppServerHttpMutationRouteFacades {
	return {
		modelSelection: record("conversation_model_selection"),
		inputDelivery: record("input_delivery_cancel"),
		modelRetry: record("model_retry_wake"),
		steer: {
			postTurnSteerRoute: record("turn_steer"),
			postTurnSteerActionRoute: (context, params, body) =>
				record(`steer_${params.action}`)(context, params, body),
		},
		interrupt: {
			postInterruptCleanupRetryRoute: record("interrupt_cleanup_retry"),
			postTurnInterruptRoute: record("turn_interrupt"),
			postQueueRunNowRoute: record("queue_run_now"),
		},
		queue: {
			postQueueGuideRoute: record("queue_guide"),
			postQueueManagementRoute: (context, params, body) =>
				record(`queue_${params.action}`)(context, params, body),
		},
		session: {
			postReopenHandBackRoute: record("reopen_handback"),
			postReopenHandBackRetryRoute: record("reopen_handback_retry"),
			postSessionExecutionControlRoute: (context, params, body) =>
				record(`session_${params.action}`)(context, params, body),
			postArchivedItemsRoute: record("set_archived_item"),
			postSessionCreateRoute: record("session_create"),
			postSessionStopRoute: (context, params, body) =>
				record(`session_${params.action}`)(context, params, body),
			postSessionKillRetryRoute: record("session_kill_retry"),
		},
		captainGraph: {
			postCaptainUserMessageRoute: record("captain_user_message"),
			postCaptainTurnControlRoute: (context, params, body, action) =>
				record(`captain_turn_${action}`)(context, params, body),
			postGraphPreviewConfirmRoute: record("graph_preview_confirm"),
			postGraphPreviewRestoreRoute: record("graph_preview_restore"),
			postGraphAINodeUpdateRoute: record("graph_ai_node_update"),
			postGraphVersionRunRoute: record("graph_version_run"),
			postFlowRunRoute: record("graph_run"),
		},
		flow: {
			postFlowRunPauseRoute: record("flow_pause"),
			postFlowRunRestartRoute: record("flow_restart"),
			postConversationPauseRoute: record("conversation_pause"),
			postFlowRunResumeRoute: record("flow_resume"),
			postFlowRunCancelRoute: record("flow_cancel"),
			postInputRequestAnswerRoute: record("input_request_answer"),
			postRecoveryRestartRoute: record("recovery_restart"),
			postRecoveryCancelRoute: record("recovery_cancel"),
		},
		aiNode: {
			postAINodeMessageRoute: record("ai_node_message"),
			postAINodeContinueRoute: record("ai_node_continue"),
		},
		teammateShell: {
			postTeammateCreateRoute: record("teammate_create"),
			patchTeammateUpdateRoute: record("teammate_update"),
			deleteTeammateRoute: record("teammate_delete"),
			postTeammatesRefreshRoute: record("teammates_refresh"),
			postShellProcessStopRoute: record("shell_process_stop"),
			postShellProcessConfirmEndedRoute: record("shell_process_confirm_ended"),
			postAgentSpawnStopRoute: record("agent_spawn_stop"),
			postToolCallMoveToBackgroundRoute: record("tool_call_move_to_background"),
		},
		mcpRuntime: {
			postMcpRuntimeRefreshRoute: record("mcp_runtime_refresh"),
			postMcpRuntimeReconnectRoute: record("mcp_runtime_reconnect"),
			postMcpRuntimeStopRoute: record("mcp_runtime_stop"),
		},
		skillCatalog: {
			postSkillCatalogRefreshRoute: record("skill_catalog_refresh"),
		},
	};
}

export function createMissingMutationFacades(
	calls: HttpMutationRouteCall[],
): AppServerHttpMutationRouteFacades {
	return createMutationFacades((route) =>
		recordMissingMutationRoute(calls, route),
	);
}

export function httpMutationBody(
	route: HttpMutationRouteVariant,
	payload = route.payload,
): string {
	return ["archive_membership","configuration_cas","existing_command_cleanup_retry","input_delivery_fence","retry_wake_hint"].includes(CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR[
		route.expectedRoute as keyof typeof CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR
	])
		? JSON.stringify(payload)
		: httpCommandBody(payload);
}

export function httpCommandBody(payload: Record<string, unknown>): string {
	return JSON.stringify({
		client_command_id: "client_command_http",
		payload,
	});
}

export function createThrowingReadFacades(
	calls: string[],
): Partial<AppServerReadRouteFacades> {
	return {
		getReopenHandBackPreviewRoute: failFacade(calls, "reopen_handback_preview"),
		getSessionReopenReportsRoute: failFacade(calls, "session_reopen_reports"),
		getSessionListRoute: failFacade(calls, "session_list"),
		getArchivedItemsRoute: failFacade(calls, "archived_items"),
		getSessionPageRoute: failFacade(calls, "session_page"),
		getElementTreeRoute: failFacade(calls, "element_tree"),
		getElementPageRoute: failFacade(calls, "element_page"),
		getGraphVersionPageRoute: failFacade(calls, "graph_version"),
		getGraphPreviewRoute: failFacade(calls, "graph_preview"),
		getGraphVariableDetailRoute: failFacade(calls, "graph_variable"),
		getTypeScriptSourceDetailRoute: failFacade(calls, "typescript_source"),
		getFlowRunSummaryRoute: failFacade(calls, "flow_run_summary"),
		getFlowRunPageRoute: failFacade(calls, "flow_run"),
		getOperationDetailRoute: failFacade(calls, "operation_detail"),
		getShellLiveOutputSnapshotRoute: failFacade(calls, "shell_output"),
		getSessionTimelineRoute: failFacade(calls, "session_timeline"),
		getFlowRunTimelineRoute: failFacade(calls, "flow_timeline"),
		getConversationPageRoute: failFacade(calls, "conversation"),
		getConversationTurnPageRoute: failFacade(calls, "conversation_turn"),
		getMessageDetailRoute: failFacade(calls, "message"),
		getMcpRuntimeCatalogRoute: failFacade(calls, "mcp_runtime"),
		getSessionProcessesRoute: failFacade(calls, "session_processes"),
		getSessionStopPreviewRoute: failFacade(calls, "session_stop_preview"),
		getTeammateListRoute: failFacade(calls, "teammate_list"),
		getTeammateDetailRoute: failFacade(calls, "teammate_detail"),
		getSkillCatalogPageRoute: failFacade(calls, "skill_catalog"),
		getSkillCatalogEntryPageRoute: failFacade(calls, "skill_entry"),
		getSkillCatalogResourcePageRoute: failFacade(calls, "skill_resource"),
	};
}

export function createThrowingMutationFacades(
	calls: string[],
): AppServerHttpMutationRouteFacades {
	return createMutationFacades((route) => failFacade(calls, route));
}

function failFacade(
	calls: string[],
	route: string,
): (...ignoredArgs: unknown[]) => never {
	return () => {
		calls.push(route);
		throw new Error(`Unexpected HTTP route dispatch: ${route}`);
	};
}

function recordReadRoute(
	calls: HttpReadRouteCall[],
	route: string,
): (
	ignoredContext: unknown,
	params: unknown,
) => {
	http_status: number;
	body: unknown;
} {
	return (ignoredContext, params) => {
		calls.push({ route, params });
		return {
			http_status: 200,
			body: { status: "ok", route, params },
		};
	};
}

function recordMissingReadRoute(
	calls: HttpReadRouteCall[],
	route: string,
): (
	ignoredContext: unknown,
	params: unknown,
) => {
	http_status: number;
	body: unknown;
} {
	return (ignoredContext, params) => {
		calls.push({ route, params });
		return {
			http_status: 404,
			body: { status: "not_found", route, params },
		};
	};
}

function recordMutationRoute(
	calls: HttpMutationRouteCall[],
	route: string,
): (
	ignoredContext: unknown,
	params: unknown,
	body: unknown,
) => {
	http_status: number;
	body: unknown;
} {
	return (ignoredContext, params, body) => {
		calls.push({ route, params, body });
		return {
			http_status: 200,
			body: { status: "ok", route, params },
		};
	};
}

function recordMissingMutationRoute(
	calls: HttpMutationRouteCall[],
	route: string,
): (
	ignoredContext: unknown,
	params: unknown,
	body: unknown,
) => {
	http_status: number;
	body: unknown;
} {
	return (ignoredContext, params, body) => {
		calls.push({ route, params, body });
		return {
			http_status: 404,
			body: { status: "not_found", route, params },
		};
	};
}
