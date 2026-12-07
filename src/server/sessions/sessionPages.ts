import { readTeammateNames } from "../settings/teammateNames";
import { type GraphExecutionProfile, type GraphDefinition } from "../../graph";
import {
	type FlowRunRow,
	listActiveFlowRunsSync,
	listConversations,
	readConversationAvatarIdsSync,
	listFlowRuns,
	listFlowRunVariables,
	listGraphVersions,
	listGraphs,
	readGraphVersion,
	readLatestFailedFlowRunsSync,
	readSessionHeldQueuesSync,
	countNoticesAwaitingNextMessageSync,
	readSessionExecutionStateSync,
	readBackgroundFlowRunFactsSync,
	readBackgroundNoticeFactsSync,
	readSessionRemindersForPageSync,
	countOpenReopenReportItemsSync,
} from "../../storage";
import {
	inlineReadableValue,
	readableValueMarker,
	stringifiedJsonValue,
	type JsonValue,
} from "../../core";
import { textPreviewDTO } from "../readModel/textPreview";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { latestTimestamp } from "../readModel/readTimestamps";
import { readSessionStopAttention } from "./sessionStopAttention";
import { readSessionPageStopActions } from "./sessionStopCommands";
import {
	type SessionActiveFlowRunDTO,
	type SessionGraphSummaryDTO,
	type SessionListItemDTO,
	type SessionListReadDTO,
	type SessionListRouteResponse,
	type SessionPageDTO,
	type SessionPageRouteResponse,
	type SessionRecoverySummaryDTO,
} from "./sessionRouteContracts";
import { type SessionBackgroundWorkDTO } from "./sessionBackgroundContracts";


/** Synchronous page facts only: no delivery, scheduling, admission or clock writes. */
export function readSessionBackgroundWork(context: Pick<AppServerContext, "db">, names: ReadonlyMap<string, string> = new Map()): SessionBackgroundWorkDTO {
	return { reminders: readSessionRemindersForPageSync(context.db).map(reminder => ({ ...reminder, can_cancel: reminder.state === "pending",
		...(reminder.cancelled_by?.kind === "teammate" ? { cancelled_by: { ...reminder.cancelled_by, name: names.get(reminder.cancelled_by.teammate_id) } } : {}) })), flows: readBackgroundFlowRunFactsSync(context.db), notices: readBackgroundNoticeFactsSync(context.db) };
}


const VARIABLE_WATCH_PREVIEW_CHARS = 120;

type WatchValue = NonNullable<SessionGraphSummaryDTO["variables"][number]["watch_value"]>;

function initialWatchValue(initial: unknown): WatchValue {
	return initial === undefined ? { state: "unset" } : readableWatchValue("initial", initial as JsonValue);
}

/** Strings without quotes, keys without quotes; empty string and null as markers apart from text. */
function readableWatchValue(state: "current" | "initial", value: JsonValue): WatchValue {
	const marker = readableValueMarker(value);
	if (marker === "empty" || marker === "null") return { state, marker };
	const inner = typeof value === "string" ? stringifiedJsonValue(value) : undefined;
	return {
		state,
		preview: textPreviewDTO(inlineReadableValue(inner ?? value), VARIABLE_WATCH_PREVIEW_CHARS),
		...(inner !== undefined ? { json_in_text: true as const } : {}),
	};
}

export async function readSessionList(
	context: AppServerContext,
): Promise<SessionListReadDTO> {
	return {
		status: "ok",
		sessions: [await sessionListItemDTO(context)],
	};
}

export async function readSessionPage(
	context: AppServerContext,
): Promise<SessionPageDTO> {
	const activeFlowRuns = await listActiveFlowRunsSync(context.db);
	const allFlowRuns = await listFlowRuns(context.db);
	const graphs = await sessionGraphSummaries(context);
	for (const graph of graphs) {
		const latest = allFlowRuns
			.filter((run) => run.graph_id === graph.graph_id)
			.at(-1);
		if (latest) graph.latest_flow_run = toSessionFlowRunSummaryDTO(latest);
		if (graph.variables.length && latest?.graph_version_id === graph.selected_graph_version_id) {
			const values = new Map((await listFlowRunVariables(context.db, latest.flow_run_id))
				.map((value) => [value.variable_name, value] as const));
			for (const variable of graph.variables) {
				const current = values.get(variable.name);
				if (!current) continue;
				variable.watch_value = current.is_set
					? readableWatchValue("current", current.value_json as JsonValue)
					: { state: "unset" };
			}
		}
	}
	const activeFlowRunDTOs = activeFlowRuns.map(toSessionFlowRunSummaryDTO);
	const recovery = sessionRecoverySummary(allFlowRuns);
	const teammateNames = await readTeammateNames(context);
	const stopActions = readSessionPageStopActions(context);
	const stopAttention = readSessionStopAttention(context);
	const awaiting = countNoticesAwaitingNextMessageSync(context.db);
	const backgroundWork = readSessionBackgroundWork(context, teammateNames);
	const avatarIds = readConversationAvatarIdsSync(context.db);
	return {
		status: "ok",
		kind: "session",
		background_work: backgroundWork,
		held_queues: context.db.transaction(tx => readSessionHeldQueuesSync(tx)),
		execution_control: readSessionExecutionStateSync(context.db),
		...(stopActions.length > 0 ? { stop_actions: stopActions } : {}),
		...(stopAttention.kills.length > 0 || stopAttention.held_queue_scopes.length > 0 || stopAttention.exhausted_summaries.length > 0 ? { stop_attention: stopAttention } : {}),
		...(awaiting.total > 0 ? { notices_awaiting_next_message: awaiting } : {}),
		...(Object.keys(avatarIds).length ? { conversation_avatar_ids: avatarIds } : {}),
		session_id: context.sessionId,
		session_status: "open",
		graphs,
		preview_graphs: await sessionPreviewGraphs(context),
		active_flow_run_ids: activeFlowRunDTOs.map((row) => row.flow_run_id),
		active_flow_runs: activeFlowRunDTOs,
		recent_flow_runs: [...allFlowRuns]
			.reverse()
			.slice(0, 5)
			.map(toSessionFlowRunSummaryDTO),
		recovery,
	};
}

export async function getSessionListRoute(
	context: AppServerContext,
): Promise<SessionListRouteResponse> {
	return {
		http_status: 200,
		body: await readSessionList(context),
	};
}

export async function getSessionPageRoute(
	context: AppServerContext,
	params: { sessionId: string },
): Promise<SessionPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}
	const body = await readSessionPage(context);
	return { http_status: 200, body };
}

async function sessionListItemDTO(
	context: AppServerContext,
): Promise<SessionListItemDTO> {
	const [conversations, flowRuns] = await Promise.all([
		listConversations(context.db),
		listFlowRuns(context.db),
	]);
	const captainConversation = selectCaptainConversation(conversations);
	const activeFlowRunCount = flowRuns.filter((row) => row.active).length;
	const interruptedFlowRunCount = flowRuns.filter(
		(row) => row.status === "interrupted",
	).length;
	const title = captainConversation?.title ?? `Session ${context.sessionId}`;
	return {
		session_id: context.sessionId,
		title,
		session_status: "open",
		captain_conversation_id: captainConversation?.conversation_id,
		captain_conversation_title: captainConversation?.title,
		updated_at: latestTimestamp([
			...conversations.map((row) => row.closed_at ?? row.created_at),
			...flowRuns.map((row) => row.updated_at),
		]),
		conversation_count: conversations.length,
		flow_run_count: flowRuns.length,
		active_flow_run_count: activeFlowRunCount,
		interrupted_flow_run_count: interruptedFlowRunCount,
		reopen_report_open_item_count: countOpenReopenReportItemsSync(context.db),
	};
}

function selectCaptainConversation(
	conversations: Awaited<ReturnType<typeof listConversations>>,
) {
	const candidates = conversations
		.filter(
			(row) => row.owner.kind === "actor" && row.owner.actor_kind === "captain",
		)
		.sort(
			(left, right) =>
				left.created_at.localeCompare(right.created_at) ||
				left.conversation_id.localeCompare(right.conversation_id),
		);
	return candidates.at(-1);
}

function toSessionFlowRunSummaryDTO(row: FlowRunRow): SessionActiveFlowRunDTO {
	return {
		flow_run_id: row.flow_run_id,
		graph_id: row.graph_id,
		graph_version_id: row.graph_version_id,
		status: row.status,
		created_at: row.created_at,
		started_at: row.started_at,
	};
}

async function sessionPreviewGraphs(
	context: AppServerContext,
): Promise<NonNullable<SessionPageDTO["preview_graphs"]>> {
	const previews =
		(await context.graphPreviewStore?.listBySession(context.sessionId)) ?? [];
	const latest = new Map<string, (typeof previews)[number]>();
	for (const preview of [...previews].sort(
		(left, right) =>
			left.revision_ordinal - right.revision_ordinal ||
			left.graph_preview_id.localeCompare(right.graph_preview_id),
	)) {
		if (preview.session_id === context.sessionId) {
			latest.set(preview.graph_id, preview);
		}
	}
	return [...latest.values()]
		.filter((preview) => !preview.confirmed_graph_version_id)
		.map((preview) => ({
			graph_id: preview.graph_id,
			graph_preview_id: preview.graph_preview_id,
			name: preview.name,
			revision_ordinal: preview.revision_ordinal,
			eligible_for_confirmation: preview.eligible_for_confirmation,
			variables: preview.graph_payload.contract.variables.map((variable) => ({
				name: variable.name,
				type: variable.type,
				watch_value: initialWatchValue(variable.initial),
			})),
			created_at: preview.created_at,
		}));
}

async function sessionGraphSummaries(
	context: AppServerContext,
): Promise<SessionGraphSummaryDTO[]> {
	const failures = readLatestFailedFlowRunsSync(context.db);
	const previews = (await context.graphPreviewStore?.listBySession(context.sessionId)) ?? [];
	const unconfirmed = new Set(
		previews.filter((preview) => !preview.confirmed_graph_version_id)
			.map((preview) => preview.graph_snapshot_id),
	);
	// A first draft already owns its durable Snapshot, but remains on the
	// existing Preview surface until the user's explicit confirmation/Run.
	const graphs = (await listGraphs(context.db)).filter(
		(graph) => !unconfirmed.has(graph.selected_snapshot_id),
	);
	return await Promise.all(
		graphs.map(async (graph) => {
			const [selected, snapshots] = await Promise.all([
				readGraphVersion(context.db, graph.selected_snapshot_id),
				listGraphVersions(context.db, { graph_id: graph.graph_id }),
			]);
			if (!selected || selected.graph_id !== graph.graph_id) {
				throw new Error(
					`Graph ${graph.graph_id} lacks its exact selected GraphSnapshot authority.`,
				);
			}
			const payload = selected.graph_payload_json as unknown as GraphDefinition;
			return {
				graph_id: graph.graph_id,
				...(failures.has(graph.graph_id) ? {latest_failed_queued_run:failures.get(graph.graph_id)!} : {}),
				selected_graph_version_id: selected.graph_version_id,
				revision_ordinal: selected.revision_ordinal,
				snapshot_count: snapshots.filter((snapshot) => !unconfirmed.has(snapshot.graph_version_id)).length,
				name: selected.name,
				execution_profile:
					selected.execution_profile_json as unknown as GraphExecutionProfile,
				variables: payload.contract.variables.map((variable) => ({
					name: variable.name,
					type: variable.type,
					watch_value: initialWatchValue(variable.initial),
				})),
				created_at: graph.created_at,
				updated_at: graph.updated_at,
			};
		}),
	);
}

function sessionRecoverySummary(
	flowRuns: readonly FlowRunRow[],
): SessionRecoverySummaryDTO {
	return {
		recovery_flow_run_ids: [],
		interrupted_flow_run_ids: flowRuns.filter(row => row.status === "interrupted").map(row => row.flow_run_id),
	};
}
