import { readArtifactMetadataSync } from "../operations/artifactFactReader";
import { AI_NODE_TASKS_KIND, CONTEXT_BASELINE_KIND, CONTEXT_CHANGE_KIND, HOSTED_SEARCH_KIND } from "../conversations/conversationContextItems";
import { getArtifactTextSync } from "../operations/artifactStore";
import {
	readIntrospectionConversationsExactSync,
	readIntrospectionConversationTurnsExactSync,
	readIntrospectionAgentsExactSync,
} from "./introspectionHistoryListReadPlans";
import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import {
	createStorageIntrospectionReadFacade,
	modelCallRequestEventSeq,
} from "./introspectionReadFacade";
import { readOperationDetailSnapshotSync } from "../operations/operationSnapshotReader";
import {
	asObject,
	IntrospectionReadError,
	json,
	readContent,
} from "../../introspection";
import type { IntrospectionRequest } from "../../introspection";
import type {
	IntrospectionListResult,
	IntrospectionQueryFilter,
} from "../../introspection";
import { timelineSelection } from "./timeline";
import { resolveTimelineAncestry } from "./timelineAncestry";
import type { TimelineSubjectKind } from "./timelineTypes";
import {
	candidateLimit,
	buildIntrospectionList,
	buildIntrospectionPage,
	messageBody,
	messageSummary,
	pick,
} from "./introspectionSummary";
import {
	querySummary,
	toolSummary,
	toolFields,
	retainedToolResult,
	savedIntrospectionResult,
} from "./introspectionQuerySummary";
import { readGraphVersionAtEventSeqSync } from "./graphVersions";
import { grepIntrospectionValue } from "../../introspection";

const CONVERSATION_CONTEXT_KINDS = [AI_NODE_TASKS_KIND, CONTEXT_BASELINE_KIND, CONTEXT_CHANGE_KIND, HOSTED_SEARCH_KIND].map((kind) => `'${kind}'`).join(",");

export const introspectionReadDefaults = {
	limit: 60,
	include_content: "none" as const,
	include_debug_refs: false,
};
export function syncRead<T>(value: T | Promise<T>): T {
	if (value instanceof Promise)
		throw new Error(
			"Behavioral storage reads must remain synchronous inside the snapshot transaction.",
		);
	return value;
}
const SAME_VIEW_NEXT_STEP = "Drop the exact id or narrow filter and query the same view to list candidates, then copy an exact id.";

export function notFound(what: string, nextStep = 'List candidates first (view "list" or the overview) and copy an exact id.'): never {
	throw new IntrospectionReadError(
		"introspection_not_found",
		`${what} was not found in this Session and snapshot, or does not belong to the selected owner. ${nextStep}`,
	);
}
export function readIntrospectionQuery(
	tx: StorageReader,
	snapshot: number,
	request: IntrospectionRequest,
): JsonValue {
	const reader = createStorageIntrospectionReadFacade(tx, {
		snapshotEventSeq: snapshot,
		matchOperationsBeforeLimit: true,
	});
	const filter = request.filter as IntrospectionQueryFilter | undefined;
	const limit = candidateLimit(request);
	const listRequest = { ...introspectionReadDefaults, limit: limit + 1, filter };
	const map = (row: Record<string, JsonValue>) =>
		querySummary(tx, snapshot, request.view, row, request);
	const exactOrList = (rows: unknown[], exact?: JsonValue | undefined) => {
		if (exact)
			return map(
				asObject(
					json(
						rows[0] ?? notFound(`${request.view} with the requested filters`, SAME_VIEW_NEXT_STEP),
					),
				),
			);
		return buildIntrospectionList(
			rows.map((row) => map(asObject(json(row)))),
			request,
		);
	};
	switch (request.view) {
		case "messages":
			return readMessages(tx, snapshot, request);
		case "tools":
			return request.invocation_id
				? readTool(tx, snapshot, request)
				: buildIntrospectionPage(
						syncRead(reader.listToolInvocations!(listRequest)),
						request,
						map,
					);
		case "conversations":
			return exactOrList(
				readIntrospectionConversationsExactSync(tx, {
					limit: limit + 1,
					through_event_seq: snapshot,
					filter: {
						...filter,
						...(request.conversation_id
							? { conversation_id: String(request.conversation_id) }
							: {}),
					},
				}),
				request.conversation_id as JsonValue | undefined,
			);
		case "turns":
			return exactOrList(
				readIntrospectionConversationTurnsExactSync(tx, {
					limit: limit + 1,
					through_event_seq: snapshot,
					filter: {
						...filter,
						...(request.turn_id ? { turn_id: String(request.turn_id) } : {}),
					},
				}),
				request.turn_id as JsonValue | undefined,
			);
		case "agents": {
			const rows = readIntrospectionAgentsExactSync(tx, {
				limit: limit + 1,
				through_event_seq: snapshot,
				filter: {
					...filter,
					...(request.actor_id ? { actor_id: String(request.actor_id) } : {}),
				},
			});
			if (request.actor_id && !rows.length)
				notFound("Agent with the requested filters", SAME_VIEW_NEXT_STEP);
			return buildIntrospectionList(
				rows.map((row) => map(asObject(json(row)))),
				request,
			);
		}
		case "models":
		case "context": {
			const result = buildIntrospectionPage(
				syncRead(
					reader.listModelCalls!({
						...listRequest,
						filter: {
							...filter,
							...(request.model_call_id
								? { model_call_id: String(request.model_call_id) }
								: {}),
						},
					}),
				),
				request,
				(row) => querySummary(tx, snapshot, "models", row, request),
			);
			if (
				request.model_call_id &&
				!(asObject(result).items as JsonValue[]).length
			)
				notFound("ModelCall with the requested filters", SAME_VIEW_NEXT_STEP);
			if (request.view === "models") return result;
			return {
				model_call: (asObject(result).items as JsonValue[])[0]!,
				request_boundary: {
					kind: "event_snapshot",
					event_seq: modelCallRequestEventSeq(
						tx,
						String(request.model_call_id),
					),
				},
				configuration: {
					historical_configuration_available: false,
					note: "Historical prompt, Teammate, Tool, Skill and MCP configuration was not retained. Current configuration is not evidence of this ModelCall's request.",
				},
				unavailable: [
					"Full historical request messages",
					"Historical system prompt",
					"Historical tool schemas and model configuration",
				],
			};
		}
		case "spawns": {
			const result = buildIntrospectionPage(
				syncRead(
					reader.listAgentSpawns!({
						...listRequest,
						filter: {
							...filter,
							...(request.spawn_id
								? { agent_spawn_id: String(request.spawn_id) }
								: {}),
						},
					}),
				),
				request,
				map,
			);
			if (request.spawn_id && !(asObject(result).items as JsonValue[]).length)
				notFound("Agent spawn with the requested filters", SAME_VIEW_NEXT_STEP);
			return result;
		}
		case "operations": {
			const result = buildIntrospectionPage(
				syncRead(
					reader.listOperations!({
						...listRequest,
						filter: {
							...filter,
							...(request.operation_id
								? { operation_id: String(request.operation_id) }
								: {}),
						},
					}),
				),
				request,
				map,
			);
			if (!request.operation_id) return result;
			return {
				operation:
					(asObject(result).items as JsonValue[])[0] ??
					notFound("Operation with the requested filters", SAME_VIEW_NEXT_STEP),
			};
		}
		case "events":
			return readIntrospectionEvents(tx, snapshot, request.filter ?? {}, request);
		default:
			throw new IntrospectionReadError(
				"introspection_view_invalid",
				`Unsupported general query view ${JSON.stringify(request.view)}. Supported views: tools, conversations, turns, agents, models, context, spawns, operations, events.`,
			);
	}
}

function readTool(
	tx: StorageReader,
	snapshot: number,
	request: IntrospectionRequest,
): JsonValue {
	const reader = createStorageIntrospectionReadFacade(tx, {
		snapshotEventSeq: snapshot,
		matchOperationsBeforeLimit: true,
	});
	const membership = syncRead(
		reader.listToolInvocations!({
			...introspectionReadDefaults,
			include_content: "refs",
			filter: {
				...request.filter,
				tool_invocation_id: String(request.invocation_id),
			},
		}),
	);
	const members = Array.isArray(membership)
		? membership
		: (membership as { items: readonly JsonValue[] }).items;
	if (!members.length) notFound("Tool invocation with the requested filters", SAME_VIEW_NEXT_STEP);
	const member = asObject(members[0]);
	const base = toolSummary(tx, snapshot, member, request);
	if (!request.field)
		return {
			...base,
			artifacts: asObject(member.result).operation_artifact_ids ?? [],
		};
	const fields = toolFields(String(member.tool_id));
	if (!fields.includes(request.field))
		return {
			...base,
			field: request.field,
			content: {
				available: false,
				reason: "This field is not applicable to this tool.",
				availability: "not_applicable",
				supported_fields: fields,
			},
		};
	const facts = readOperationDetailSnapshotSync(
		tx,
		String(request.invocation_id),
		snapshot,
	);
	const tool = facts?.toolInvocation ?? notFound("Tool invocation");
	const retainedResult = retainedToolResult(tool);
	const savedIntrospection = savedIntrospectionResult(tx, tool);
	const input = asObject(tool.input_json),
		result = asObject(retainedResult);
	let value: JsonValue | undefined;
	switch (request.field) {
		case "artifact": {
			const artifactId = String(request.artifact_id);
			const link = tx.sqlite
				.prepare(
					"SELECT 1 FROM artifact_links WHERE artifact_id=? AND (operation_id=? OR conversation_item_id=?) LIMIT 1",
				)
				.get(artifactId, tool.tool_invocation_id, tool.result_item_id ?? "");
			if (!link) notFound("Artifact owned by the selected invocation");
			const metadata =
				readArtifactMetadataSync(tx, artifactId, {
					kind: "event_snapshot",
					event_seq: snapshot,
				}) ?? notFound("Artifact");
			if (
				!metadata.mime.startsWith("text/") &&
				!/(?:json|xml|javascript)/.test(metadata.mime)
			)
				return {
					...base,
					artifact: {
						artifact_id: metadata.artifact_id,
						mime: metadata.mime,
						size_bytes: metadata.size_bytes,
					},
					content: {
						available: false,
						reason: "Binary artifact; use its artifact identity to open it.",
					},
				};
			const text =
				getArtifactTextSync(tx, artifactId) ?? notFound("Artifact content");
			if (metadata.mime.includes("json")) {
				try {
					value = JSON.parse(text) as JsonValue;
				} catch {
					value = text;
				}
			} else value = text;
			break;
		}
		case "input":
			value = tool.input_json;
			break;
		case "result":
			value =
				savedIntrospection?.modelText !== undefined
					? savedIntrospection.modelText
					: retainedResult !== undefined
						? retainedResult
						: tool.result?.modelText;
			break;
		case "error":
			value =
				tool.error_json ??
				(tool.result?.error ? json(tool.result.error) : undefined);
			break;
		case "command":
			value = tool.tool_id === "tool:shell.exec" ? input.command : undefined;
			break;
		case "stdout":
		case "stderr": {
			if (tool.tool_id !== "tool:shell.exec") break;
			const stream = request.field;
			const saved = facts?.shellProcess?.[stream];
			if (saved?.truncated || result[`${stream}_truncated`] === true)
				return {
					...base,
					[stream]: {
						available: false,
						reason:
							"The historical stream was truncated when recorded; complete original output is unavailable.",
						saved_preview: readContent(
							saved?.tail ?? result[`${stream}_preview`],
							request.read,
						),
					},
				};
			value = saved?.tail ?? result[stream] ?? result[`${stream}_preview`];
			break;
		}
		case "content": {
			if (tool.tool_id !== "tool:file.read") break;
			if (result.truncated === true || result.preview_truncated === true)
				return {
					...base,
					content: {
						available: false,
						reason:
							"The file read only saved a preview. The original full historical file was not retained.",
						saved_preview: readContent(result.preview, request.read),
					},
				};
			value = result.content ?? result.preview;
			break;
		}
		case "matches":
			value = result.returned_matches ?? result.returned_paths;
			break;
	}
	return {
		...base,
		field: request.field,
		content:
			value === undefined &&
			["result", "error", "stdout", "stderr", "content", "matches"].includes(
				request.field,
			) &&
			!tool.terminal_at
				? {
						available: false,
						availability: "pending",
						reason:
							"This invocation is still pending; its final result has not been recorded.",
					}
				: request.field === "error" && value === undefined && tool.terminal_at
					? { available: true, value: null, availability: "no_error" }
					: readContent(value, request.read),
		...(request.field === "matches"
			? {
					source_complete: result.truncated !== true,
					scope: "matches retained by this invocation",
				}
			: {}),
	};
}

function readMessages(
	tx: StorageReader,
	snapshot: number,
	request: IntrospectionRequest,
): JsonValue {
	const clauses = ["published.event_seq<=@snapshot"];
	const params: Record<string, string | number> = { snapshot };
	for (const [key, column] of [
		["conversation_id", "item.conversation_id"],
		["message_id", "item.item_id"],
	] as const)
		if (request[key]) {
			clauses.push(`${column}=@${key}`);
			params[key] = String(request[key]);
		}
	if (request.turn_id) {
		clauses.push(
			"(item.producer_turn_id=@turn_id OR item.item_id=(SELECT input_item_id FROM turns WHERE turn_id=@turn_id))",
		);
		params.turn_id = String(request.turn_id);
	}
	// Context a conversation was given once (node tasks, project-instruction baselines and changes) is not a message.
	clauses.push(`NOT (item.item_kind='system' AND COALESCE(json_extract(item.json_body,'$.context_kind'),'') IN (${CONVERSATION_CONTEXT_KINDS}))`);
	const filter = request.filter ?? {};
	if (filter.kind) {
		clauses.push("item.item_kind=@kind");
		params.kind = String(filter.kind);
	}
	if (filter.role) {
		const kinds =
			filter.role === "user"
				? "'user_input'"
				: filter.role === "assistant"
					? "'assistant_output','result_handoff'"
					: "'tool_call','tool_result'";
		clauses.push(`item.item_kind IN (${kinds})`);
	}
	for (const [key, operator] of [["after_event_seq", ">"], ["before_event_seq", "<"]] as const) {
		if (typeof filter[key] === "number") {
			clauses.push(`published.event_seq ${operator} @${key}`);
			params[key] = filter[key];
		}
	}
	const limit = candidateLimit(request);
	const searchHistory = Boolean(request.grep && !request.field);
	if (searchHistory) {clauses.push("published.event_seq > @scan_after");params.scan_after=0;}
	const statement = tx.sqlite
		.prepare(`SELECT item.item_id, item.conversation_id, item.producer_turn_id AS turn_id,
		item.item_kind, item.item_ordinal, item.text_body, item.json_body, published.occurred_at, published.event_seq
		FROM conversation_items item JOIN events published ON published.subject_kind='conversation_item'
		AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
		WHERE ${clauses.join(" AND ")} ORDER BY published.event_seq LIMIT ${searchHistory ? 100 : limit + 1}`);
	if (request.grep && !request.field) {
		// Stream the selected history before limiting matching objects. Limiting raw
		// candidates first made late records unreachable and encouraged blind retries.
		const matches: JsonValue[] = [];
		let scanned = 0;
		// Internal chunks only bound storage memory; the public request has no cursor.
		while (matches.length <= limit) {
			const chunk=statement.all(params) as Record<string,JsonValue>[];
			if (!chunk.length) break;
			for (const raw of chunk) {
				scanned++;
				const item = messageSummary(tx, raw, request);
				if (Number(asObject(grepIntrospectionValue(item, request.grep)).matched_lines) > 0) matches.push(item);
				params.scan_after=Number(raw.event_seq);
				if (matches.length > limit) break;
			}
		}
		if (request.message_id && !scanned) notFound("Message");
		return buildIntrospectionList(matches, request, matches.length > limit, scanned);
	}
	const rows = statement.all(params) as Record<string, JsonValue>[];
	if (request.message_id && !rows.length) notFound("Message");
	if (request.field) {
		const row = rows[0] ?? notFound("Message");
		const base = messageSummary(tx, row, request);
		if (row.item_kind === "tool_result")
			return {
				...base,
				guidance:
					"Use introspection.query view:tools with invocation_id and field:result for the behavioral tool result.",
			};
		const body = messageBody(row);
		return {
			...base,
			field: request.field,
			content: readContent(
				request.field === "text" ? body.text : body.body,
				request.read,
			),
		};
	}
	return buildIntrospectionList(
		rows.map((row) => messageSummary(tx, row, request)),
		request,
	);
}

/** Scope and kind apply before the bounded scan. Owner filters use normalized ancestry. */
export function readIntrospectionEvents(
	tx: StorageReader,
	snapshot: number,
	filter: Record<string, JsonValue>,
	request: IntrospectionRequest = { view: "events" },
): JsonValue {
	const scope = timelineSelection(
		filter.flow_run_id
			? { kind: "flow_run", flow_run_id: String(filter.flow_run_id) }
			: { kind: "session" },
		snapshot,
		{
			includeInternalFlowEvents: true,
			after:
				filter.after_event_seq === undefined
					? undefined
					: Number(filter.after_event_seq),
			before:
				filter.before_event_seq === undefined
					? undefined
					: Number(filter.before_event_seq),
		},
	);
	const clauses = [scope.whereSql],
		params = [...scope.params];
	if (filter.kind) {
		clauses.push("event.event_type=?");
		params.push(String(filter.kind));
	}
	const rows = tx.sqlite
		.prepare(
			`SELECT event_seq,event_type,subject_kind,subject_id,operation_id,occurred_at FROM events event WHERE ${clauses.join(" AND ")} ORDER BY event_seq DESC LIMIT 501`,
		)
		.all(...params) as {
		event_seq: number;
		event_type: string;
		subject_kind: TimelineSubjectKind | null;
		subject_id: string | null;
		operation_id: string | null;
		occurred_at: string;
	}[];
	const result: JsonValue[] = [];
	for (const row of rows.slice(0, 500)) {
		const ancestry = resolveTimelineAncestry(
			tx,
			row.operation_id
				? { kind: "operation", operation_id: row.operation_id }
				: { kind: row.subject_kind!, subject_id: row.subject_id! },
			snapshot,
		);
		const owners = asObject(json(ancestry));
		if (
			[
				"node_run_id",
				"graph_node_id",
				"actor_id",
				"conversation_id",
				"turn_id",
			].some((key) => filter[key] && filter[key] !== owners[key])
		)
			continue;
		let name: JsonValue | undefined;
		if (owners.graph_snapshot_id && owners.graph_node_id) {
			const version = readGraphVersionAtEventSeqSync(
				tx,
				String(owners.graph_snapshot_id),
				snapshot,
			);
			const nodes = asObject(version?.graph_payload_json).nodes;
			name = Array.isArray(nodes)
				? nodes
						.map(asObject)
						.find((node) => node.graph_node_id === owners.graph_node_id)?.label
				: undefined;
		}
		result.push(
			json({
				...row,
				...pick(owners, [
					"flow_run_id",
					"node_run_id",
					"graph_node_id",
					"attempt",
					"conversation_id",
					"turn_id",
					"actor_id",
					"item_id",
				]),
				name: name ?? row.subject_kind,
				change: row.event_type.replaceAll("_", " ").replace(".", ": "),
			}),
		);
	}
	return buildIntrospectionList(
		result,
		request,
		rows.length > 500,
		Math.min(rows.length, 500),
	);
}
