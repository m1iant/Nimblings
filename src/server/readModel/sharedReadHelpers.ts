import { createHash } from "node:crypto";
import { type ErrorSummary, type JsonValue } from "../../core";
import { type GraphDiagnostic, parseGraphSource } from "../../graph";
import type {
	AppServerContext,
	GraphPreviewRecord,
	GraphPreviewStore,
	CaptainUserMessageServiceResult,
	ServerPushReadModelHint,
	ServerPushRuntimeRef,
} from "../bootstrap/contextTypes";
import { createDurableGraphPreviewStore } from "../graphs/graphPreviewStore";
import { buildAppServerGraphCanvasDTO } from "../graphs/graphVisualizerDtos";
import {
	buildGraphCanvasGraphNodePageRefs,
	graphPreviewElementId,
} from "../graphs/graphVisualizerPageRefs";
import { isRouteRecord } from "../http/routeBodyPrimitives";
import type { GraphPreviewDTO } from "../graphs/graphPreviewRouteContracts";

export function getGraphPreviewStore(
	context: AppServerContext,
): GraphPreviewStore {
	context.graphPreviewStore ??= createDurableGraphPreviewStore(context.db);
	return context.graphPreviewStore;
}

/** Template-made node IDs by revision and source: a saved revision never changes, so its source is parsed once. */
const templateNodesByHash = new Map<string, string[]>();

function templateNodes(record: GraphPreviewRecord): { template_node_ids?: string[] } {
	if (record.source_text === undefined) return {};
	// The revision hash does not cover the source: a template and its written-out form save the same revision.
	const key = `${record.preview_hash}:${createHash("sha256").update(record.source_text).digest("hex")}`;
	let ids = templateNodesByHash.get(key);
	if (!ids) {
		const parsed = parseGraphSource(record.source_text, { retainedNodeIds: new Set(record.draft_graph.nodes.map((node) => node.graph_node_id)) });
		ids = parsed.ok ? [...parsed.sourceMap.nodes].filter(([, where]) => where.template).map(([id]) => id) : [];
		if (templateNodesByHash.size > 500) templateNodesByHash.clear();
		templateNodesByHash.set(key, ids);
	}
	return ids.length ? { template_node_ids: ids } : {};
}

export async function graphPreviewDTO(
	context: AppServerContext,
	record: GraphPreviewRecord,
): Promise<GraphPreviewDTO> {
	const store = getGraphPreviewStore(context);
	const [latestPreview, restoredFromPreview] = await Promise.all([
		store.readLatestByGraph(record.graph_id),
		record.restored_from_preview_id
			? store.read(record.restored_from_preview_id)
			: undefined,
	]);
	const graphPayload = record.graph_payload;
	const graph = graphPayload
		? await buildAppServerGraphCanvasDTO(context, {
				session_id: context.sessionId,
				graph: graphPayload,
				graph_hash: record.preview_hash,
				view: "draft_graph_preview",
				preview_ref: graphPreviewRuntimeRef(
					context,
					record.graph_id,
					record.graph_preview_id,
				),
				preview_hash: record.preview_hash,
				page_refs: buildGraphCanvasGraphNodePageRefs({
					sessionId: context.sessionId,
					graph: graphPayload,
					ownerPage: {
						page_kind: "graph_preview",
						element_id: graphPreviewElementId(record.graph_preview_id),
						graph_preview_id: record.graph_preview_id,
					},
				}),
				include_focus_index: true,
			})
		: undefined;
	return {
		status: record.eligible_for_confirmation ? "ok" : "invalid",
		session_id: context.sessionId,
		graph_id: record.graph_id,
		graph_preview_id: record.graph_preview_id,
		preview_hash: record.preview_hash,
		revision_ordinal: record.revision_ordinal,
		graph_hash: record.graph_hash,
		name: record.name,
		execution_profile: record.execution_profile,
		parent_preview_id: record.parent_preview_id,
		parent_preview_hash: record.parent_preview_hash,
		restored_from_preview_id: record.restored_from_preview_id,
		restored_from_preview_hash: record.restored_from_preview_hash,
		restored_from_revision_ordinal: restoredFromPreview?.revision_ordinal,
		is_latest_revision:
			latestPreview?.graph_preview_id === record.graph_preview_id,
		latest_preview_id:
			latestPreview?.graph_preview_id ?? record.graph_preview_id,
		latest_preview_hash: latestPreview?.preview_hash ?? record.preview_hash,
		ai_node_context_origins: record.ai_node_context_origins,
		provenance: record.provenance,
		requester: record.requester,
		draft_graph: record.draft_graph,
		...templateNodes(record),
		graph,
		diagnostics: record.diagnostics.map(graphDiagnosticSummary),
		validation_summary: {
			eligible_for_confirmation: record.eligible_for_confirmation,
		},
		actions:
			record.eligible_for_confirmation &&
			latestPreview?.graph_preview_id === record.graph_preview_id
				? [
						{
							action_id: "graph_preview.confirm",
							label: "Confirm",
							kind: "command",
						},
					]
				: record.eligible_for_confirmation
					? [
							{
								action_id: "graph_preview.restore",
								label: "Restore this revision",
								kind: "command",
							},
						]
					: [],
		created_at: record.created_at,
		created_by_actor_id: record.created_by_actor_id,
		created_by_conversation_id: record.created_by_conversation_id,
		created_by_turn_id: record.created_by_turn_id,
		created_by_model_call_id: record.created_by_model_call_id,
		confirmed_graph_version_id: record.confirmed_graph_version_id,
	};
}

export function graphPreviewRuntimeRef(
	context: AppServerContext,
	graphIdValue: string,
	graphPreviewIdValue: string,
): ServerPushRuntimeRef {
	return {
		kind: "graph_preview",
		session_id: context.sessionId,
		graph_id: graphIdValue,
		graph_preview_id: graphPreviewIdValue,
	};
}

export function graphPreviewReadModelHint(
	context: AppServerContext,
	graphPreviewIdValue: string,
): ServerPushReadModelHint {
	return {
		kind: "graph_preview_page",
		session_id: context.sessionId,
		graph_preview_id: graphPreviewIdValue,
	};
}

export function captainConversationRuntimeRef(
	context: AppServerContext,
	conversationId?: string,
): ServerPushRuntimeRef {
	if (!conversationId) {
		return { kind: "session", session_id: context.sessionId };
	}
	return {
		kind: "conversation",
		session_id: context.sessionId,
		conversation_id: conversationId,
	};
}

function messageRuntimeRef(
	context: AppServerContext,
	messageId: string,
	conversationId?: string,
): ServerPushRuntimeRef {
	return {
		kind: "message",
		session_id: context.sessionId,
		message_id: messageId,
		...(conversationId ? { conversation_id: conversationId } : {}),
	};
}

export function captainUserMessageResultRef(
	context: AppServerContext,
	result: CaptainUserMessageServiceResult,
): ServerPushRuntimeRef {
	if (result.resultRef) return result.resultRef;
	if (result.graphPreviewId) {
		if (!result.graphId) {
			throw new Error("Captain Graph preview result is missing its owning Graph.");
		}
		return graphPreviewRuntimeRef(
			context,
			result.graphId,
			result.graphPreviewId,
		);
	}
	if (result.assistantMessageId) {
		return messageRuntimeRef(
			context,
			result.assistantMessageId,
			result.conversationId,
		);
	}
	if (result.userMessageId) {
		return messageRuntimeRef(
			context,
			result.userMessageId,
			result.conversationId,
		);
	}
	return captainConversationRuntimeRef(context, result.conversationId);
}

export function captainUserMessageReadModelHint(
	context: AppServerContext,
	result: CaptainUserMessageServiceResult,
): ServerPushReadModelHint {
	if (result.readModelHint) return result.readModelHint;
	if (result.graphPreviewId) {
		return graphPreviewReadModelHint(context, result.graphPreviewId);
	}
	return { kind: "session_timeline", session_id: context.sessionId };
}

export function captainUserMessageResultRefFromJson(
	context: AppServerContext,
	resultJson?: Record<string, JsonValue>,
): ServerPushRuntimeRef {
	const resultRef = resultJson?.result_ref;
	if (isRouteRecord(resultRef)) return resultRef as ServerPushRuntimeRef;
	if (typeof resultJson?.graph_preview_id === "string") {
		if (typeof resultJson.graph_id !== "string") {
			throw new Error("Stored Captain Graph preview result is missing graph_id.");
		}
		return graphPreviewRuntimeRef(
			context,
			resultJson.graph_id,
			resultJson.graph_preview_id,
		);
	}
	if (typeof resultJson?.assistant_message_id === "string") {
		return messageRuntimeRef(
			context,
			resultJson.assistant_message_id,
			typeof resultJson.conversation_id === "string"
				? resultJson.conversation_id
				: undefined,
		);
	}
	if (typeof resultJson?.user_message_id === "string") {
		return messageRuntimeRef(
			context,
			resultJson.user_message_id,
			typeof resultJson.conversation_id === "string"
				? resultJson.conversation_id
				: undefined,
		);
	}
	return captainConversationRuntimeRef(
		context,
		typeof resultJson?.conversation_id === "string"
			? resultJson.conversation_id
			: undefined,
	);
}

export function captainUserMessageReadModelHintFromJson(
	context: AppServerContext,
	resultJson?: Record<string, JsonValue>,
): ServerPushReadModelHint {
	const hint = resultJson?.read_model_hint;
	if (isRouteRecord(hint)) return hint as ServerPushReadModelHint;
	if (typeof resultJson?.graph_preview_id === "string") {
		return graphPreviewReadModelHint(context, resultJson.graph_preview_id);
	}
	return { kind: "session_timeline", session_id: context.sessionId };
}

export function graphPreviewConfirmationFailure(
	preview: GraphPreviewRecord,
	previewHash: string,
): ErrorSummary | null {
	if (preview.preview_hash !== previewHash) {
		return {
			code: "graph_preview_hash_mismatch",
			message: "Graph preview confirmation hash does not match the preview.",
			details: {
				preview_id: preview.graph_preview_id,
				expected_preview_hash: preview.preview_hash,
				received_preview_hash: previewHash,
			},
		};
	}
	if (!preview.eligible_for_confirmation || !preview.draft_graph) {
		return {
			code: "graph_preview_not_confirmable",
			message: "Graph preview is not eligible for confirmation.",
			details: {
				preview_id: preview.graph_preview_id,
			},
		};
	}
	return null;
}

const GRAPH_DIAGNOSTIC_DETAIL_KEY_LIMIT = 8;

function graphDiagnosticSummary(
	diagnostic: GraphDiagnostic,
): ErrorSummary {
	const detailsShape = graphDiagnosticDetailsShape(diagnostic.details);
	return {
		code: diagnostic.code,
		message: diagnostic.message,
		...(detailsShape ? { details: { details_shape: detailsShape } } : {}),
	};
}

function graphDiagnosticDetailsShape(
	details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!details) return undefined;
	const keys = Object.keys(details).sort();
	const values = Object.values(details);
	return {
		value_kind: "object",
		key_count: keys.length,
		keys: keys.slice(0, GRAPH_DIAGNOSTIC_DETAIL_KEY_LIMIT),
		truncated_keys: keys.length > GRAPH_DIAGNOSTIC_DETAIL_KEY_LIMIT,
		primitive_value_count: values.filter(isPrimitiveDiagnosticDetailValue)
			.length,
		nested_value_count: values.filter(isNestedDiagnosticDetailValue).length,
		has_string_values: values.some((value) => typeof value === "string"),
		has_number_values: values.some((value) => typeof value === "number"),
		has_boolean_values: values.some((value) => typeof value === "boolean"),
		has_null_values: values.some((value) => value === null),
		has_array_values: values.some((value) => Array.isArray(value)),
		has_object_values: values.some(isDiagnosticDetailObjectValue),
	};
}

function isPrimitiveDiagnosticDetailValue(value: unknown): boolean {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	);
}

function isNestedDiagnosticDetailValue(value: unknown): boolean {
	return value !== null && typeof value === "object";
}

function isDiagnosticDetailObjectValue(
	value: unknown,
): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function currentIso(): string {
	return new Date().toISOString();
}

export function jsonRecord(
	value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return value;
}

export function jsonArray(value: JsonValue | undefined): JsonValue[] {
	return Array.isArray(value) ? value : [];
}

export function numberField(
	record: Record<string, JsonValue> | undefined,
	key: string,
): number | undefined {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function uniqueStrings(values: readonly string[]): string[] {
	return [...new Set(values)];
}
