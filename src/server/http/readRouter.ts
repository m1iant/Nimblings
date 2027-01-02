import { getArchivedItemsRoute } from "../sessions/archivedItems";
import { getConversationSteersRoute, steerRouteError } from "../conversations/steerPages";
import { getSessionReopenReportsRoute } from "../sessions/reopenReportPages";
import { getReopenHandBackPreviewRoute } from "../sessions/reopenHandbackCommands";
import { turnSteersReadParams } from "./steerRoutes";
import { getQueuePageRoute, getQueueEditRoute, queueRouteError } from "../conversations/queuePages";
import { queueReadParams, queueEditReadParams } from "./queueRoutes";
import { getTeammateDetailRoute, getTeammateListRoute } from "../settings/teammateCommands";
import { getArtifactDetailRoute } from "../operations/artifactPages";
import { getSessionAttachmentListRoute } from "../operations/sessionAttachmentPages";
import { getCommandDetailRoute } from "../runtime/commandPages";
import { getInputDeliveryRoute } from "../conversations/inputDelivery";
import { getGraphPreviewRoute } from "../runtime/commandHandlers";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { getConversationModelSelectionRoute } from "../settings/modelSelectionCommands";
import { getConversationPageRoute } from "../conversations/conversationPages";
import { type ConversationPageReadOptions } from "../conversations/conversationContracts";
import { getConversationTurnPageRoute } from "../conversations/conversationTurnPages";
import { getElementPageRoute, getElementTreeRoute } from "../readModel/elements";
import { getMcpRuntimeCatalogRoute } from "../runtime/mcpRuntime";
import { getMessageDetailRoute } from "../conversations/messagePages";
import { getGraphVariableDetailRoute, getTypeScriptSourceDetailRoute } from "../graphs/graphDetails";
import { getOperationDetailRoute, getShellLiveOutputSnapshotRoute } from "../operations/operationShell";
import { getFlowRunSummaryRoute } from "../flowRuns/flowRunSummary";
import { getSessionProcessesRoute } from "../sessions/sessionProcesses";
import { getSessionStopPreviewRoute } from "../sessions/sessionStopCommands";
import { getFlowRunPageRoute, getGraphVersionPageRoute } from "../flowRuns/graphAndRunPages";
import { type TimelineReadOptions } from "../readModel/timelineRouteContracts";
import { getSessionListRoute, getSessionPageRoute } from "../sessions/sessionPages";
import { getSkillCatalogEntryPageRoute, getSkillCatalogPageRoute, getSkillCatalogResourcePageRoute } from "../runtime/skillCatalogPages";
import { getFlowRunTimelineRoute, getSessionTimelineRoute } from "../live/timelinePush";
import { jsonResponseFromRoute } from "./jsonResponse";
import { APP_SERVER_HTTP_READ_ROUTE_CATALOG, isAppServerHttpRouteCatalogPath, matchAppServerHttpRouteCatalog, type AppServerHttpRouteParams } from "./publicRouteCatalog";
import { type ParsedAppHttpRouteRequest, appHttpMethodNotAllowedResponse, appHttpRouteNotFoundResponse, parseAppHttpRouteRequest } from "./routeUtils";
import { type AppHttpJsonResponse, type RouteFacadeResponse } from "./types";

export type AppServerHttpReadRequest = {
	method: string;
	path: string;
	query?:
	| URLSearchParams
	| string
	| Record<string, string | string[] | undefined>;
};

export type AppServerReadRouteResponse = RouteFacadeResponse<unknown>;

export type AppServerReadRouteFacades = {
	[K in keyof typeof defaultReadRouteFacades]: (
		// Context-only routes still receive the empty params object at dispatch.
		...args: Parameters<(typeof defaultReadRouteFacades)[K]> extends [unknown]
			? [...Parameters<(typeof defaultReadRouteFacades)[K]>, params: Record<string, never>]
			: Parameters<(typeof defaultReadRouteFacades)[K]>
	) => AppServerReadRouteResponse | Promise<AppServerReadRouteResponse>;
};

export type AppServerHttpReadRouter = {
	handle(request: AppServerHttpReadRequest): Promise<AppHttpJsonResponse>;
};

const defaultReadRouteFacades = {
	getReopenHandBackPreviewRoute,
	getSessionReopenReportsRoute,
	getConversationModelSelectionRoute,
	getInputDeliveryRoute,
	getConversationSteersRoute,
	getQueuePageRoute, getQueueEditRoute,
	getSessionListRoute,
	getArchivedItemsRoute,
	getSessionPageRoute,
	getElementTreeRoute,
	getElementPageRoute,
	getGraphVersionPageRoute,
	getGraphPreviewRoute,
	getGraphVariableDetailRoute,
	getTypeScriptSourceDetailRoute,
	getFlowRunSummaryRoute: getFlowRunSummaryRoute,
	getFlowRunPageRoute: getFlowRunPageRoute,
	getOperationDetailRoute,
	getArtifactDetailRoute,
	getSessionAttachmentListRoute,
	getCommandDetailRoute,
	getShellLiveOutputSnapshotRoute,
	getSessionTimelineRoute,
	getFlowRunTimelineRoute: getFlowRunTimelineRoute,
	getConversationPageRoute,
	getConversationTurnPageRoute,
	getMessageDetailRoute,
	getMcpRuntimeCatalogRoute,
	getSessionProcessesRoute,
	getSessionStopPreviewRoute,
	getTeammateListRoute: getTeammateListRoute,
	getTeammateDetailRoute: getTeammateDetailRoute,
	getSkillCatalogPageRoute,
	getSkillCatalogEntryPageRoute,
	getSkillCatalogResourcePageRoute,
};

export function createAppServerHttpReadRouter(
	context: AppServerContext,
	input: {
		facades?: Partial<AppServerReadRouteFacades>;
	} = {},
): AppServerHttpReadRouter {
	const facades = { ...defaultReadRouteFacades, ...input.facades };
	return {
		handle: (request) =>
			handleAppServerHttpReadRequest(context, request, { facades }),
	};
}

export function isAppServerHttpReadPath(segments: readonly string[]): boolean {
	return isAppServerHttpRouteCatalogPath(APP_SERVER_HTTP_READ_ROUTE_CATALOG, segments);
}

type ReadRequest = Omit<ParsedAppHttpRouteRequest, "segments"> & { facades: AppServerReadRouteFacades };
type ReadHandler<P> = (context: AppServerContext, params: P, request: ReadRequest) => AppServerReadRouteResponse | Promise<AppServerReadRouteResponse>;
type ReadHandlers = {
	[D in typeof APP_SERVER_HTTP_READ_ROUTE_CATALOG[number] as D["route"]]: ReadHandler<AppServerHttpRouteParams<D>>;
};

export const readHandlers = {
	reopen_handback_preview: (context, params, request) => request.facades.getReopenHandBackPreviewRoute(context, { ...params, query: request.query }),
	session_reopen_reports: (context, params, request) => {
		if (params.sessionId !== context.sessionId) return { http_status: 404, body: { status: "not_found", session_id: params.sessionId } };
		const values = request.query.getAll("include_resolved");
		if ([...request.query.keys()].some(key => key !== "include_resolved") || values.length > 1 || (values.length === 1 && values[0] !== "true" && values[0] !== "false"))
			return { http_status: 400, body: { status: "invalid_request", code: "reopen_reports_query_invalid" } };
		return request.facades.getSessionReopenReportsRoute(context, { ...params, includeResolved: values[0] === "true" });
	},
	conversation_model_selection: (context, params, request) => {
		if (request.query.size) return { http_status: 400, body: { status: "invalid_request", code: "model_selection_invalid", message: "Model selection does not accept query fields." } };
		return request.facades.getConversationModelSelectionRoute(context, params);
	},
	input_delivery_receipt: (context, params, request) => {
		const { sessionId } = params;
		if (sessionId !== context.sessionId) return { http_status: 404, body: { status: "not_found", session_id: sessionId } };
		if (request.query.getAll("conversation_id").length !== 1 || [...request.query.keys()].some(key => key !== "conversation_id")) return { http_status: 400, body: { status: "error", code: "input_delivery_query_invalid" } };
		return request.facades.getInputDeliveryRoute(context, { ...params, conversationId: request.query.get("conversation_id") ?? "" });
	},
	conversation_steers: (context, params, request) => {
		const { sessionId, conversationId } = params;
		if (sessionId !== context.sessionId) return { http_status: 404, body: steerRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context.") };
		const values = turnSteersReadParams(sessionId, conversationId, request.query);
		return values ? request.facades.getConversationSteersRoute(context, values) : { http_status: 400, body: steerRouteError(sessionId, "invalid_request", "steer_query_invalid", "Steer query fields are malformed or duplicated.") };
	},
	queue_page: (context, params, request) => {
		const { sessionId } = params;
		if (sessionId !== context.sessionId) return { http_status: 404, body: queueRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context.") };
		const values = queueReadParams(sessionId, request.query);
		return values ? request.facades.getQueuePageRoute(context, values) : { http_status: 400, body: queueRouteError(sessionId, "invalid_request", "queue_query_invalid", "Queue query fields are malformed or duplicated.") };
	},
	queue_edit: (context, params, request) => {
		const { sessionId, commandId } = params;
		if (sessionId !== context.sessionId) return { http_status: 404, body: queueRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context.") };
		const values = queueEditReadParams(sessionId, commandId, request.query);
		return values ? request.facades.getQueueEditRoute(context, values) : { http_status: 400, body: queueRouteError(sessionId, "invalid_request", "queue_edit_query_invalid", "Exact Queue scope and snapshot are required.") };
	},
	session_list: (context, params, request) => {
		return request.facades.getSessionListRoute(context, params);
	},
	archived_items: (context, params, request) => request.facades.getArchivedItemsRoute(context, params),
	session_page: (context, params, request) => {
		return request.facades.getSessionPageRoute(context, params);
	},
	element_page: (context, params, request) => {
		return request.facades.getElementPageRoute(context, params);
	},
	graph_version_page: (context, params, request) => {
		return request.facades.getGraphVersionPageRoute(context, params);
	},
	graph_preview_page: (context, params, request) => {
		return request.facades.getGraphPreviewRoute(context, params);
	},
	graph_preview_typescript_source: (context, params, request) => {
		return request.facades.getTypeScriptSourceDetailRoute(context, params);
	},
	graph_version_typescript_source: (context, params, request) => {
		return request.facades.getTypeScriptSourceDetailRoute(context, params);
	},
	flow_run_page: (context, params, request) => {
		return request.facades.getFlowRunPageRoute(context, params);
	},
	flow_run_summary: (context, params, request) => {
		return request.facades.getFlowRunSummaryRoute(context, params);
	},
	shell_live_output_snapshot: (context, params, request) => {
		return request.facades.getShellLiveOutputSnapshotRoute(context, params);
	},
	conversation_turn_page: (context, params, request) => {
		return request.facades.getConversationTurnPageRoute(context, params);
	},
	mcp_runtime_catalog: (context, params, request) => {
		return request.facades.getMcpRuntimeCatalogRoute(context, params);
	},
	teammate_list: (context, params, request) => {
		return request.facades.getTeammateListRoute(context, params);
	},
	teammate_detail: (context, params, request) => {
		return request.facades.getTeammateDetailRoute(context, params);
	},
	skill_catalog_page: (context, params, request) => {
		return request.facades.getSkillCatalogPageRoute(context, params);
	},
	skill_catalog_entry_page: (context, params, request) => {
		return request.facades.getSkillCatalogEntryPageRoute(context, params);
	},
	skill_catalog_resource_page: (context, params, request) => {
		return request.facades.getSkillCatalogResourcePageRoute(context, params);
	},
	element_tree: (context, params, request) => {
		return request.facades.getElementTreeRoute(context, request.query.get("view") === "navigation" ? { ...params, options: { navigationOnly: true } } : params);
	},
	graph_variable_detail: (context, params, request) => {
		return request.facades.getGraphVariableDetailRoute(context, { ...params, flowRunId: request.query.get("flow_run_id")?.trim() || undefined });
	},
	flow_run_timeline: (context, params, request) => {
		return request.facades.getFlowRunTimelineRoute(context, { ...params, options: parseTimelineOptions(request.query) });
	},
	session_timeline: (context, params, request) => {
		return request.facades.getSessionTimelineRoute(context, { ...params, options: parseTimelineOptions(request.query) });
	},
	operation_detail: (context, params, request) => {
		return request.facades.getOperationDetailRoute(context, { ...params, snapshotEventSeq: strictOptionalIntegerQuery(request.query, "snapshot_event_seq"), currentFileOffset: strictOptionalIntegerQuery(request.query, "current_file_offset") });
	},
	artifact_detail: (context, params, request) => {
		return request.facades.getArtifactDetailRoute(context, { ...params, snapshotEventSeq: strictOptionalIntegerQuery(request.query, "snapshot_event_seq") });
	},
	session_attachments: (context, params, request) => {
		const cursor = request.query.get("cursor") ?? undefined;
		const attachmentId = request.query.get("attachment_id") ?? undefined;
		return request.facades.getSessionAttachmentListRoute(context, {
			...params,
			limit: strictOptionalIntegerQuery(request.query, "limit"),
			...(cursor !== undefined ? { cursor } : {}),
			...(attachmentId !== undefined ? { attachmentId } : {}),
		});
	},
	command_detail: (context, params, request) => {
		return request.facades.getCommandDetailRoute(context, { ...params, snapshotEventSeq: strictOptionalIntegerQuery(request.query, "snapshot_event_seq") });
	},
	message_detail: (context, params, request) => {
		return request.facades.getMessageDetailRoute(context, { ...params, snapshotEventSeq: strictOptionalIntegerQuery(request.query, "snapshot_event_seq") });
	},
	conversation_page: (context, params, request) => {
		return request.facades.getConversationPageRoute(context, { ...params, options: parseConversationPageOptions(request.query) });
	},
	session_stop_preview: (context, params, request) => {
		return request.facades.getSessionStopPreviewRoute(context, { ...params, kind: request.query.get("kind") ?? undefined });
	},
	session_processes: (context, params, request) => {
		return request.facades.getSessionProcessesRoute(context, { ...params, limit: strictOptionalIntegerQuery(request.query, "limit"), before: request.query.get("before") ?? undefined });
	},
} satisfies ReadHandlers;

export async function handleAppServerHttpReadRequest(
	context: AppServerContext,
	request: AppServerHttpReadRequest,
	input: { facades?: Partial<AppServerReadRouteFacades> } = {},
): Promise<AppHttpJsonResponse> {
	const parsed = parseAppHttpRouteRequest(request);
	// The read entry rejects every non-GET before it looks up a path.
	if (parsed.method !== "GET") return appHttpMethodNotAllowedResponse({ scope: "read", method: parsed.method, path: parsed.path, allowedMethods: ["GET"] });
	const [match] = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_READ_ROUTE_CATALOG, parsed.segments);
	if (!match) return appHttpRouteNotFoundResponse({ scope: "read", method: parsed.method, path: parsed.path });
	const facades = { ...defaultReadRouteFacades, ...input.facades };
	// Descriptor and parameter keys are correlated by the matcher; the table
	// checks each handler against that same pattern before this dynamic access.
	const handler = readHandlers[match.descriptor.route] as ReadHandler<AppServerHttpRouteParams<typeof match.descriptor>>;
	return jsonResponseFromRoute(await handler(context, match.params, { ...parsed, facades }));
}

function parseTimelineOptions(query: URLSearchParams): TimelineReadOptions {
	return {
		afterEventSeq: strictOptionalIntegerQuery(query, "after_event_seq"),
		beforeEventSeq: strictOptionalIntegerQuery(query, "before_event_seq"),
		snapshotEventSeq: strictOptionalIntegerQuery(query, "snapshot_event_seq"),
		limit: strictOptionalIntegerQuery(query, "limit"),
	};
}

function parseConversationPageOptions(
	query: URLSearchParams,
): ConversationPageReadOptions | undefined {
	const turnLimit = strictOptionalIntegerQuery(query, "turn_limit");
	const queueLimit = strictOptionalIntegerQuery(query, "queue_limit");
	const beforeTurnOrdinal = strictOptionalIntegerQuery(
		query,
		"before_turn_ordinal",
	);
	const fromTurnOrdinal = strictOptionalIntegerQuery(query, "from_turn_ordinal");
	const itemLimit = strictOptionalIntegerQuery(query, "item_limit");
	const beforeItemOrdinal = strictOptionalIntegerQuery(query, "before_item_ordinal");
	const fromItemOrdinal = strictOptionalIntegerQuery(query, "from_item_ordinal");
	const limits = {
		...(query.get("paging") === "actual" ? { turnPagingMode: "actual" as const } : {}),
		...(turnLimit !== undefined ? { turnLimit } : {}),
		...(queueLimit !== undefined ? { queueLimit } : {}),
		...(beforeTurnOrdinal !== undefined ? { beforeTurnOrdinal } : {}),
		...(fromTurnOrdinal !== undefined ? { fromTurnOrdinal } : {}),
		...(itemLimit !== undefined ? { itemLimit } : {}),
		...(beforeItemOrdinal !== undefined ? { beforeItemOrdinal } : {}),
		...(fromItemOrdinal !== undefined ? { fromItemOrdinal } : {}),
	};
	// Keep an explicit but missing/invalid Turn scoped; never fall back to latest.
	if (query.has("turn_id")) {
		return { ...limits, transcriptScope: { kind: "turn", turnId: query.get("turn_id")?.trim() ?? "" } };
	}
	// scope=root still outranks node_run_id: it asks for the whole Conversation, which the reader gives without a scope.
	if (query.get("scope") === "root") {
		return Object.keys(limits).length > 0 ? limits : undefined;
	}
	const nodeRunId = query.get("node_run_id")?.trim();
	if (!nodeRunId) {
		return Object.keys(limits).length > 0 ? limits : undefined;
	}
	return {
		...limits,
		transcriptScope: {
			kind: "node_run",
			nodeRunId,
		},
	};
}

export function strictOptionalIntegerQuery(
	query: URLSearchParams,
	key: string,
): number | undefined {
	const value = query.get(key);
	if (value === null || value.trim() === "") return undefined;
	if (!/^-?\d+$/.test(value.trim())) return Number.NaN;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}
