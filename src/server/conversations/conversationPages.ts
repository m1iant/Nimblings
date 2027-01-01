import { readQueueCapabilities } from "./queueCapabilityPages";
import type { ConversationItemBodyReadScope } from "../../storage";
import { readConversationRecoveryFactsSync, readConversationReopenStateSync } from "../../storage";
import { shellProcessByToolOperationSync, readAgentSpawnDeliveriesByItemSync,
	readFlowRunTerminalNoticeByItemSync, readRuntimeNoticeByItemSync, readCaptainReminderForToolSync, readSpawnedAgentDelegationSync } from "../../storage";
import { readConversationTranscriptPageMetadataSync, readConversationTurnTranscriptMetadataSync } from "../../storage";
import { readConversationAgentSummaries } from "./conversationAgentSummary";
import { isGraphAINodeActorConversationInTx } from "../../storage";
import { materializeToolResult, readNormalizedToolResultItemSync } from "../../storage";
import { interruptSummaryDTO } from "./interruptPages";
import { readTurnModelRetryStateSync } from "../../storage";
import { readConversationLocalStopSync, sessionStopSummaryItemText } from "../../storage";
import { reopenReportSectionItemText } from "../../storage";
import { readModelRequestProgressSync } from "../../storage";
import { isRuntimeNoticeCommand, readCommandQueueStateSync, readCommandByIdSync, readQueueEditSourceSync, readConversationItemOrdinals } from "../../storage";
import { inputRequestQuestion, isEmptySearchResult, questionnaireAnswerText, questionnaireFromArguments, type QuestionnaireQuestion } from "../../core";
import { readConversationModelSelection } from "../settings/modelSelection";
import { readCaptainTurnFailure } from "./conversationFailureDtos";
import { readFlowRunOperationSummaries } from "../graphs/flowRunOperationSummary";
import {
	ConversationReadInputError,
	isAINodeVisitFrame,
	isConversationContextItem,
	isAINodeInputMarker,
	type ConversationItemRow,
	type ConversationOwnerRow,
	type ConversationTranscriptTurnRow,
	type FlowRunAttemptLink,
	type NodeResultRow,
	type NodeRunRow,
	readConversationSync,
	type ConversationTranscriptPageRow,
	listNodeResultsSync,
	listNodeRunsSync,
	readOperationsByIdsSync,
	listToolInvocationOperationSummariesSync,
	readFlowRunAttemptLinksSync,
	readFlowRunSync,
	readGraphVersionSync,
	readGuardCheckSync,
	readTurnHostedSearchesSync,
} from "../../storage";
import { asJsonObject, assertJsonSafe, normalizeHostedSearchActivity, safeStringPrefix, type JsonValue, wellFormedJson, wellFormedText } from "../../core";
import { DEFAULT_RUNTIME_LIMITS, reminderLateness } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import {
	conversationPageHint,
	conversationRuntimeRef,
	conversationTurnHint,
	conversationTurnRuntimeRef,
} from "../readModel/readRuntimeRefs";
import { operationRuntimeRef } from "../readModel/detailDtos";
import type {
	ConversationAgentSummaryDTO,
	ConversationAnsweredQuestionnaireDTO,
	ConversationIdentityDTO,
	ConversationItemBodyDTO,
	ConversationItemDTO,
	ConversationPageReadDTO,
	ConversationPageReadOptions,
	ConversationPendingInputRequestDTO,
	ConversationPageRouteParams,
	ConversationPageRouteResponse,
	ConversationTurnDependencyDTO,
	ConversationTurnFailureDTO,
	ConversationTurnRepairContextDTO,
	ConversationTurnSummaryDTO,
	FlowRunAttentionEventDTO,
} from "./conversationContracts";
import { textPreviewDTO } from "../readModel/textPreview";
import { publicInputRequestAnswerLabelDTO } from "./inputRequestDtos";
import {
	materializeUserVisibleToolJson,
	materializeUserVisibleToolText,
} from "../operations/toolDetailMaterialization";
import {
	type NodeFailureKind,
	contextFailureRecoveryHint,
	normalizeNodeFailure,
	visibleFailureText,
} from "../flowRuns/nodeFailure";
import { blockedAINodesForFlowRun, conversationRoomDTO, flowRunInputPresentations, presentedInputRequests } from "../flowRuns/flowRunPresentation";
import { nodeResultContentSource, readableFlowRunOutputContent } from "../flowRuns/flowOutputContent";
import type { BlockedAINodeDTO, InputRequestAskerDTO } from "../flowRuns/flowRunPresentationContracts";
import { listActiveFlowRunsSync, stableJson } from "../../storage";

import { operationCompactTarget, operationRowToDTO } from "../readModel/detailDtos";
import type { OperationDTO } from "../operations/operationRouteContracts";
import { readCaptainCompactionFacts, type CaptainCompactionFacts } from "../captain/captainToolHistory";
import { CONTEXT_CHECKPOINT_KIND, MOVABLE_TOOL_IDS, parseReasoningItemBody, readContextCompactionFacts, readToolMoveStateSync } from "../../storage";
import { estimateTextTokens } from "../../modelContext";
import { readAcceptedInputContentSync } from "../../storage";
import { conversationInputDisplayParts } from "./conversationInputDtos";

export const CONVERSATION_ITEM_PREVIEW_CHARS = 16_384;

export async function readConversationPage(
	context: AppServerContext,
	conversationId: string,
	options: ConversationPageReadOptions = {},
): Promise<ConversationPageReadDTO | null> {
	try {
		const flowRunWaits = await captainActiveFlowRunWaits(context, conversationId);
		const flowRunPendingInputs = flowRunWaits.inputs;
		const result = context.db.transaction((tx): Extract<ConversationPageReadDTO, { status: "ok" }> | null => {
			const transcript = options.transcriptScope?.kind === "turn"
				? readSingleTurnTranscript(context, conversationId, options.transcriptScope.turnId, {
					item_limit: options.itemLimit,
					before_item_ordinal: options.beforeItemOrdinal,
					from_item_ordinal: options.fromItemOrdinal,
				})
				: readConversationTranscriptPageMetadataSync(tx, conversationId, {
					paging_mode: options.turnPagingMode,
					turn_limit: options.turnLimit,
					queue_limit: options.queueLimit,
					before_turn_ordinal: options.beforeTurnOrdinal,
					from_turn_ordinal: options.fromTurnOrdinal,
					item_limit: options.itemLimit,
					before_item_ordinal: options.beforeItemOrdinal,
					from_item_ordinal: options.fromItemOrdinal,
					node_run_id:
						options.transcriptScope?.kind === "node_run"
							? options.transcriptScope.nodeRunId
							: undefined,
				});
			if (!transcript) return null;
			const { page, bodies } = transcript;
			const admittedItems = page.turns.flatMap((row) => [
				...(row.input_item ? [row.input_item] : []), ...row.produced_items,
			]);
			// System/failure/media/unlinked bodies determine their actual visible projection.
			const inputIds = new Set(page.turns.flatMap((row) => row.input_item ? [row.input_item.item_id] : []));
			bodies.materializeSync(tx, admittedItems.filter((item) => inputIds.has(item.item_id) || !item.tool ||
				(item.item_kind === "tool_call" && item.tool.tool_id === "tool:agent.spawn")));
			const nodeTurnFacts = createNodeRunFactsCache(context);
			const compactions = readCaptainCompactionFacts(context.db, page.turns
				.filter((row) => row.turn.actor.kind === "actor" && row.turn.actor.actor_kind === "captain")
				.map((row) => row.turn.turn_id));
			const displays = page.turns.map((row) => ({ row,
				display: readTurnDisplayFacts(context, row, compactions.get(row.turn.turn_id)),
			}));
			const operations = conversationToolOperations(context, conversationId, displays.map(({ row, display }) => ({
				turnId: row.turn.turn_id, items: display.visibleItems,
			})));
			const visibleItems = displays.flatMap(({ display }) => display.visibleItems);
			// Operations keep their detail on the operation route; a user question and its answer are
			// read here so the transcript can show the exchange after the answer box is gone.
			// A Teammate tool's call names the Teammate while it runs or after it fails (`parseToolTarget`).
			bodies.materializeSync(tx, displays.flatMap(({ row, display }) => display.visibleItems.filter((item) =>
				item.tool && (item.tool.tool_id === "tool:user.input_request" || !operations.get(row.turn.turn_id)?.has(item.tool.tool_invocation_id)
					|| item.item_kind === "tool_call" && item.tool.tool_id.startsWith("tool:teammate.")))));
			bodies.readToolResultSummariesSync(tx, visibleItems.filter((item) => item.item_kind === "tool_result" &&
				item.tool && (["tool:search.grep", "tool:search.glob", "tool:shell.exec", "tool:graph.run", "tool:file.read"].includes(item.tool.tool_id) || TARGET_TOOL.test(item.tool.tool_id))));
			const agentSummaries = readConversationAgentSummaries(context, conversationId, displays.map(({ row, display }) => ({ turnId: row.turn.turn_id, items: display.visibleItems })), operations);
			const recentTurns = displays.map(({ row, display }) =>
				buildConversationTurnDTO(context, row, nodeTurnFacts, display, operations.get(row.turn.turn_id) ?? new Map(), agentSummaries, bodies),
			);
			const pendingInputRequests = mergePendingInputRequests(pendingConversationInputRequests(context, page.turns, nodeTurnFacts), flowRunPendingInputs);
			const room = conversationRoomDTO(context, conversationId);
			const targetRef = conversationRuntimeRef(context.sessionId, conversationId);
			const unifiedNimblingQueue = page.conversation.owner.kind === "actor" && page.conversation.owner.actor_kind === "nimbling";
			const queue = readCommandQueueStateSync(tx, `conversation:${conversationId}`);
			// Nimblings use only command facts. Retain the existing legacy Item path for other owners.
			const pendingChatItems = unifiedNimblingQueue ? [] : tx.sqlite.prepare(`
				SELECT item.item_id, substr(item.text_body, 1, 500) AS text, item.created_at, item.item_ordinal
				FROM conversation_items item
				JOIN conversations conversation ON conversation.conversation_id=item.conversation_id
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE item.conversation_id=? AND actor.actor_kind<>'captain'
				  AND item.item_kind='user_input' AND item.item_id GLOB 'item_agent_direct_*'
				  AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id)
				ORDER BY item.item_ordinal LIMIT 20
			`).all(conversationId) as Array<{ item_id: string; text: string; created_at: string; item_ordinal: number }>;
			const queuedCommands = room || page.conversation.owner.kind !== "actor" || page.conversation.owner.actor_kind === "captain" ? []
				: queue.ordered_command_ids.map(commandId => readCommandByIdSync(tx, commandId))
					.filter((command): command is NonNullable<typeof command> & { input_item_id: string } => Boolean(command?.status === "queued" && command.input_item_id
						&& (command.command_type === "ainode.send_message" || command.command_type === "steer.retarget_as_queue")
						&& !isRuntimeNoticeCommand(tx, command))).slice(0, 20);
			const ordinals = readConversationItemOrdinals(tx, conversationId, queuedCommands.map(command => command.input_item_id));
			const queuedMessages = queuedCommands.map(command => ({ item_id: command.input_item_id,
				text: (readQueueEditSourceSync(tx, command.command_id)?.parts ?? []).flatMap(part => part.type === "text" ? [part.text] : []).join("\n").slice(0, 500),
				created_at: command.created_at, item_ordinal: ordinals.get(command.input_item_id)!, queued_command: true }));
			// An older chat Item runs before the first queued command accepted after it (the queue lets it go first), so it is listed there.
			const merged: Array<(typeof queuedMessages)[number]> = [...queuedMessages];
			for (const chat of pendingChatItems) {
				const at = merged.findIndex((message) => message.queued_command && message.item_ordinal > chat.item_ordinal);
				merged.splice(at < 0 ? merged.length : at, 0, { ...chat, queued_command: false });
			}
			const pendingAgentMessages = merged.slice(0, 20).map(({ item_ordinal: ignoredOrdinal, ...message }) => message);
			// What waits for the user's Resume: queued commands (messages, notices) and typed messages not yet made into Turns.
			// The preview above is cut at 20; the count is the whole number, from the same condition.
			const pendingAgentMessageTotal = unifiedNimblingQueue ? 0 : (tx.sqlite.prepare(`
				SELECT COUNT(*) AS n
				FROM conversation_items item
				JOIN conversations conversation ON conversation.conversation_id=item.conversation_id
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE item.conversation_id=? AND actor.actor_kind<>'captain'
				  AND item.item_kind='user_input' AND item.item_id GLOB 'item_agent_direct_*'
				  AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id)
			`).get(conversationId) as { n: number }).n;
			const queuedBehindResume = queue.pending_count + pendingAgentMessageTotal;
			const relatedRefs = recentTurns.map((turn) => turn.target_ref);
			const conversation = buildConversationDTO(context, page.conversation);
			return {
				status: "ok",
				kind: "conversation",
				session_id: context.sessionId,
				conversation_id: conversationId,
				title: page.conversation.title,
				conversation_status: page.conversation.closed_at ? "closed" : "open",
				target_ref: targetRef,
				read_model_hints: [
					conversationPageHint(context.sessionId, conversationId),
					...recentTurns.map((turn) =>
						conversationTurnHint(context.sessionId, conversationId, turn.turn_id),
					),
				],
				related_refs: relatedRefs,
				conversation,
				recent_turns: recentTurns,
				...readConversationRecoveryFactsSync(tx, conversationId),
				input_capabilities: readQueueCapabilities(context, conversationId, queue.snapshot_event_seq).actions,
				reopen_state: readConversationReopenStateSync(tx, conversationId),
				pending_agent_messages: pendingAgentMessages,
				queued_inputs: page.queued_inputs.map((queued) => ({
					command_id: queued.command_id,
					command_type: queued.command_type,
					queue_scope: queued.queue_scope,
					queue_seq: queued.queue_seq,
					queue_position: queued.queue_position,
					status: queued.status,
					item: buildConversationItemDTO(context, queued.item),
					created_at: queued.created_at,
					updated_at: queued.updated_at,
				})),
				...(page.retryable_interrupted_turn_id
					? {
							retryable_interrupted_turn_id:
								page.retryable_interrupted_turn_id,
							...(queuedBehindResume > 0 ? { queued_behind_resume_count: queuedBehindResume } : {}),
						}
					: {}),
				turn_interrupt: readConversationLocalStopSync(tx, conversationId),
				pending_input_requests: pendingInputRequests,
				...(flowRunWaits.blocked.length > 0 ? { blocked_ai_nodes: flowRunWaits.blocked } : {}),
				...(room ? { room } : {}),
				has_older_turns: page.has_older_turns,
				...(page.next_before_turn_ordinal
					? { next_before_turn_ordinal: page.next_before_turn_ordinal }
					: {}),
				has_more_queued_inputs: page.has_more_queued_inputs,
				limits: {
					turns: page.turn_limit,
					queued_inputs: page.queue_limit,
					item_preview_chars: CONVERSATION_ITEM_PREVIEW_CHARS,
				},
			};
		});
		if (result) result.conversation.model_selection = await readConversationModelSelection(context, conversationId);
		return result;
	} catch (error) {
		if (error instanceof ConversationReadInputError) {
			return {
				status: "invalid_request",
				code: error.code,
				message: error.message,
			};
		}
		throw error;
	}
}

function readSingleTurnTranscript(
	context: AppServerContext,
	conversationId: string,
	turnId: string,
	items: { item_limit?: number; before_item_ordinal?: number; from_item_ordinal?: number },
): { page: ConversationTranscriptPageRow; bodies: ConversationItemBodyReadScope } | null {
	const transcript = readConversationTurnTranscriptMetadataSync(context.db, conversationId, turnId, items);
	if (!transcript) return null;
	const conversation = readConversationSync(context.db, conversationId);
	if (!conversation) return null;
	return {
		bodies: transcript.bodies,
		page: { conversation, turns: [transcript.turn], queued_inputs: [],
			turn_limit: 1, queue_limit: 1,
			has_older_turns: false, has_more_queued_inputs: false },
	};
}

export async function getConversationPageRoute(
	context: AppServerContext,
	params: ConversationPageRouteParams,
): Promise<ConversationPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				conversation_id: params.conversationId,
			},
		};
	}
	const body = await readConversationPage(
		context,
		params.conversationId,
		params.options,
	);
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				conversation_id: params.conversationId,
			},
		};
	}
	return { http_status: readRouteHttpStatus(body.status), body };
}

function buildConversationDTO(
	context: AppServerContext,
	row: {
		conversation_id: string;
		title: string;
		created_at: string;
		closed_at?: string;
		owner: ConversationOwnerRow;
	},
): ConversationIdentityDTO {
	const graphAINodeTarget = row.owner.kind === "actor" && row.owner.actor_kind === "ordinary"
		&& context.db.transaction(tx => isGraphAINodeActorConversationInTx(tx, row.conversation_id))
		? context.db.sqlite.prepare(`SELECT snapshot.graph_id, flow.graph_snapshot_id AS graph_version_id,
			node.graph_node_id, flow.flow_run_id, node.node_run_id FROM turns turn_row
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE turn_row.conversation_id=? ORDER BY turn_row.turn_ordinal DESC LIMIT 1`)
			.get(row.conversation_id) as ConversationIdentityDTO["graph_ai_node_target"]
		: undefined;
	return {
		conversation_id: row.conversation_id,
		owner: row.owner,
		...(graphAINodeTarget ? { graph_ai_node_target: graphAINodeTarget } : {}),
		title: row.title,
		status: row.closed_at ? "closed" : "open",
		...conversationMessageAcceptance(context, row, Boolean(graphAINodeTarget)),
		created_at: row.created_at,
		...(row.closed_at ? { closed_at: row.closed_at } : {}),
		target_ref: conversationRuntimeRef(context.sessionId, row.conversation_id),
	};
}

type TurnDisplayFacts = {
	captainFailure: ReturnType<typeof readCaptainTurnFailure>;
	compactionCalls: ReadonlySet<string>;
	visibleItems: ConversationItemRow[];
};

function readTurnDisplayFacts(
	context: AppServerContext,
	row: ConversationTranscriptTurnRow,
	compaction?: CaptainCompactionFacts,
): TurnDisplayFacts {
	const turn = row.turn;
	const isCaptain = turn.actor.kind === "actor" && turn.actor.actor_kind === "captain";
	const facts = compaction ?? (isCaptain
		? readCaptainCompactionFacts(context.db, [turn.turn_id]).get(turn.turn_id)
		: readContextCompactionFacts(context.db, turn.conversation_id, turn.turn_id));
	const compactionCalls = facts?.modelCallIds ?? new Set<string>();
	const internalItems = facts?.itemIds ?? new Set<string>();
	const captainFailure = readCaptainTurnFailure(context, row);
	const visibleItems = row.produced_items.filter((item) => {
		if (internalItems.has(item.item_id)) return false;
		if (item.item_kind !== "system") return true;
		if (isConversationContextItem(item.json_body)) return false;
		if (item.producer_turn_id && (isAINodeInputMarker(item.json_body) || isAINodeVisitFrame(item.json_body))) return false;
		const reasoning = parseReasoningItemBody(item.json_body);
		// Reasoning items show only their readable summary; an empty summary has nothing to show.
		if (reasoning) return reasoning.summary.some((part) => part.trim().length > 0);
		// A checkpoint stays, as one "compacted" row in place (see buildConversationItemDTO).
		return true;
	});
	return { captainFailure, compactionCalls, visibleItems };
}

export function buildConversationTurnDTO(
	context: AppServerContext,
	row: ConversationTranscriptTurnRow,
	nodeTurnFacts: NodeRunFactsCache = createNodeRunFactsCache(context),
	displayFacts: TurnDisplayFacts = readTurnDisplayFacts(context, row),
	operations: Map<string, OperationDTO> = conversationToolOperations(context, row.turn.conversation_id,
		[{ turnId: row.turn.turn_id, items: displayFacts.visibleItems }] ).get(row.turn.turn_id) ?? new Map(),
	agentSummaries: Map<string, ConversationAgentSummaryDTO> = readConversationAgentSummaries(context, row.turn.conversation_id, [{ turnId: row.turn.turn_id, items: displayFacts.visibleItems }], new Map([[row.turn.turn_id, operations]])),
	bodies?: ConversationItemBodyReadScope,
): ConversationTurnSummaryDTO {
	const turn = row.turn;
	const isCaptain = turn.actor.kind === "actor" && turn.actor.actor_kind === "captain";
	const { captainFailure, compactionCalls, visibleItems } = displayFacts;
	const nodeFacts = turn.node_run_id
		? nodeTurnFacts.forNodeRun(turn.node_run_id)
		: undefined;
	// Captain keeps its ModelCall-based projection; node-owned Turns read the
	// recorded NodeRun failure instead of a fixed placeholder sentence.
	const failure =
		captainFailure?.failure ??
		(!isCaptain && turn.status === "failed" && nodeFacts
			? toNodeTurnFailureDTO(context, nodeFacts.run.error_json)
			: undefined);
	const finalResult =
		turn.status === "completed" && nodeFacts &&
		nodeFacts.flow.resultOwnerTurnByRun.get(nodeFacts.run.node_run_id) === turn.turn_id
			? nodeFacts.flow.resultByRun.get(nodeFacts.run.node_run_id)
			: undefined;
	const finalResultPreview = toFinalResultPreview(finalResult);
	const repairContext = nodeFacts ? buildRepairContextDTO(context, nodeFacts) : undefined;
	const retry = ["completed", "failed", "cancelled", "interrupted"].includes(turn.status)
		? undefined : readTurnModelRetryStateSync(context.db,turn.turn_id);
	const modelRetry = retry && retry.phase !== "closed" && !["completed","failed","cancelled","interrupted"].includes(turn.status)
		? {episode_id:retry.episode_id, attempts_started:retry.attempts_started, first_failed_at:retry.first_failed_at, phase:retry.phase, ...(retry.retry_at ? {retry_at:retry.retry_at} : {}), ...(retry.not_before ? {not_before:retry.not_before} : {})} : undefined;
	const currentModelCallId = row.active_model_call_id
		&& !["completed", "failed", "cancelled", "interrupted"].includes(turn.status)
		? row.active_model_call_id : undefined;
	const contextCompaction = currentModelCallId && compactionCalls.has(currentModelCallId)
		? { model_call_id: currentModelCallId } : undefined;
	// Compaction exposes content-free activity, never the live reply stream.
	const activeModelCallId = contextCompaction ? undefined : currentModelCallId;
	const modelProgress = currentModelCallId
		? readModelRequestProgressSync(context.db, currentModelCallId) : undefined;
	const nodeRef = nodeFacts ? turnNodeRef(nodeFacts) : undefined;
	const hostedSearches = readTurnHostedSearchesSync(context.db, [turn.turn_id]).flatMap((search) => {
		if (compactionCalls.has(search.model_call_id)) return [];
		const activity = normalizeHostedSearchActivity(search.activity);
		return activity ? [{ ...search, activity }] : [];
	});
	return {
		turn_id: turn.turn_id,
		conversation_id: turn.conversation_id,
		turn_ordinal: turn.turn_ordinal,
		status: turn.status,
		...(modelRetry ? {model_retry:modelRetry} : {}),
		...(contextCompaction ? { context_compaction: contextCompaction } : {}),
		...(modelProgress ? { model_progress: modelProgress } : {}),
		...(failure ? { failure } : {}),
		...(finalResultPreview && finalResult ? {
			final_result_preview: finalResultPreview,
			final_result_ref: { flow_run_id: finalResult.flow_run_id, node_result_id: finalResult.node_result_id },
		} : {}),
		...(repairContext ? { repair_context: repairContext } : {}),
		actor: turn.actor,
		input_item_id: turn.input_item_id,
		...(row.input_item ? { input_item: buildConversationItemDTO(context, row.input_item) } : {}),
 ...(row.applied_inputs?.length ? {applied_inputs:row.applied_inputs.map((item)=>buildAppliedInputDTO(context,item))} : {}),
		retry_captain_turn_id: row.retry_captain_turn_id,
		...(turn.retry_of_turn_id
			? { retry_of_turn_id: turn.retry_of_turn_id }
			: {}),
		retry_ordinal: row.retry_ordinal,
		...(turn.parent_turn_id ? { parent_turn_id: turn.parent_turn_id } : {}),
		...(turn.node_run_id ? { node_run_id: turn.node_run_id } : {}),
		...(row.earlier_items ? { earlier_items: row.earlier_items } : {}),
		...(nodeRef ? { node_ref: nodeRef } : {}),
		...(turn.execution_teammate_id
			? { execution_teammate_id: turn.execution_teammate_id }
			: {}),
		...(!turn.node_run_id ? (() => { const delegation = readTurnDelegation(context, turn.turn_id, nodeTurnFacts); return delegation ? { delegation } : {}; })() : {}),
		ready_event_seq: turn.ready_event_seq,
		items: visibleItems.map((item) => buildConversationItemDTO(context, item,
			item.tool ? operations.get(item.tool.tool_invocation_id) : undefined,
			item.tool ? agentSummaries.get(item.tool.tool_invocation_id) : undefined, bodies)),
		...(hostedSearches.length ? { hosted_searches: hostedSearches } : {}),
		dependencies: row.dependencies.map(toTurnDependencyDTO),
		...(activeModelCallId
			? { active_model_call_id: activeModelCallId }
			: {}),
		target_ref: conversationTurnRuntimeRef(context.sessionId, turn.conversation_id, turn.turn_id),
		created_at: turn.created_at,
		...(turn.started_at ? { started_at: turn.started_at } : {}),
		...(turn.terminal_at ? { terminal_at: turn.terminal_at } : {}),
	};
}

/**
 * Flow facts behind node-owned Turns (AINode attempts), loaded once per Flow
 * run for one page read. These are the same storage readers the FlowRun page
 * uses; nothing here is inferred from Turn text or item order.
 */
type NodeRunFactsCache = {
	forNodeRun(nodeRunId: string): NodeRunFacts | undefined;
};

type FlowRunFacts = {
	flowRunId: string;
	graphName?: string;
	graphId: string;
	graphVersionId: string;
	/** graph_node_id → authored label, or the node kind when unlabeled. */
	nodeLabels: Map<string, string>;
	/** graph_node_id → authored label; unlabeled nodes are absent. */
	authoredNodeLabels: Map<string, string>;
	runById: Map<string, NodeRunRow>;
	linkByRun: Map<string, FlowRunAttemptLink>;
	resultByRun: Map<string, NodeResultRow>;
	/** node_run_id → the completed Turn that owns its published NodeResult.
	 * Queued guidance can complete an earlier Turn without publishing. */
	resultOwnerTurnByRun: Map<string, string>;
};

type NodeRunFacts = { run: NodeRunRow; flow: FlowRunFacts };

function createNodeRunFactsCache(context: AppServerContext): NodeRunFactsCache {
	const flowRuns = new Map<string, FlowRunFacts | undefined>();
	return {
		forNodeRun(nodeRunId) {
			const owner = context.db.sqlite
				.prepare("SELECT flow_run_id FROM node_runs WHERE node_run_id=?")
				.get(nodeRunId) as { flow_run_id: string } | undefined;
			if (!owner) return undefined;
			if (!flowRuns.has(owner.flow_run_id))
				flowRuns.set(owner.flow_run_id, loadFlowRunTurnFacts(context, owner.flow_run_id));
			const flowRun = flowRuns.get(owner.flow_run_id);
			const run = flowRun?.runById.get(nodeRunId);
			return flowRun && run ? { run, flow: flowRun } : undefined;
		},
	};
}

function loadFlowRunTurnFacts(
	context: AppServerContext,
	flowRunId: string,
): FlowRunFacts | undefined {
	const db = context.db;
	const flowRun = readFlowRunSync(db, flowRunId);
	if (!flowRun) return undefined;
	const snapshot = readGraphVersionSync(db, flowRun.graph_version_id);
	const nodeLabels = new Map<string, string>();
	const authoredNodeLabels = new Map<string, string>();
	for (const node of snapshot?.graph_payload_json.nodes ?? []) {
		nodeLabels.set(node.graph_node_id, node.label ?? node.kind);
		if (node.label != null) authoredNodeLabels.set(node.graph_node_id, node.label);
	}
	const resultOwners = db.sqlite
		.prepare(`
			SELECT turn.node_run_id, turn.turn_id, MAX(turn.ready_event_seq) AS ready_event_seq
			FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
			WHERE node.flow_run_id=? AND turn.status='completed'
			GROUP BY turn.node_run_id
		`)
		.all(flowRunId) as Array<{ node_run_id: string; turn_id: string }>;
	return {
		flowRunId: flowRunId,
		graphId: flowRun.graph_id,
		graphName: snapshot?.name,
		graphVersionId: flowRun.graph_version_id,
		nodeLabels,
		authoredNodeLabels,
		runById: new Map(listNodeRunsSync(db, flowRunId).map((run) => [run.node_run_id, run])),
		linkByRun: new Map(
			readFlowRunAttemptLinksSync(db, flowRunId).map((link) => [link.node_run_id, link]),
		),
		resultByRun: new Map(
			listNodeResultsSync(db, flowRunId).map((result) => [result.node_run_id, result]),
		),
		resultOwnerTurnByRun: new Map(
			resultOwners.map((owner) => [owner.node_run_id, owner.turn_id]),
		),
	};
}

const NODE_FAILURE_RECOVERY_HINTS: Partial<Record<NodeFailureKind, string>> = {
	model_error: "Resume to try again.",
	model_gave_up: "Send guidance, then resume.",
	output_guard: "Adjust the guard or send guidance.",
};
const DEFAULT_NODE_FAILURE_RECOVERY_HINT =
	"Open the Flow run to review the recorded reason.";
const REPAIR_REASON_MAX_CHARS = 1200;
const REPAIR_VALUE_MAX_CHARS = 400;
const NODE_LABEL_MAX_CHARS = 200;

/** Node-owned Turn failure: the recorded `node_runs.error_json`, normalized. */
function toNodeTurnFailureDTO(
	context: AppServerContext,
	errorJson: JsonValue | undefined,
): ConversationTurnFailureDTO | undefined {
	const failure = normalizeNodeFailure(errorJson);
	if (!failure) return undefined;
	return {
		category: failure.kind,
		message: failure.message,
		recovery_hint:
			contextFailureRecoveryHint(failure.code) ?? NODE_FAILURE_RECOVERY_HINTS[failure.kind] ?? DEFAULT_NODE_FAILURE_RECOVERY_HINT,
	};
}

function toFinalResultPreview(
	result: NodeResultRow | undefined,
): ConversationTurnSummaryDTO["final_result_preview"] {
	if (!result) return undefined;
	// The complete readable result (text, then data); only this preview bounds it.
	const text = readableFlowRunOutputContent(nodeResultContentSource(result), result.value_kind);
	return text.trim().length > 0
		? textPreviewDTO(text, CONVERSATION_ITEM_PREVIEW_CHARS)
		: undefined;
}

/** The Guard rejection that caused this repair or re-check attempt. */
function buildRepairContextDTO(
	context: AppServerContext,
	facts: NodeRunFacts,
): ConversationTurnRepairContextDTO | undefined {
	const link = facts.flow.linkByRun.get(facts.run.node_run_id);
	if (link?.kind !== "guard_repair" && link?.kind !== "guard_recheck") return undefined;
	// The attempt link names the Guard check that caused it; no link id, no card.
	const check = link.guard_check_id
		? (readGuardCheckSync(context.db, link.guard_check_id) ?? undefined)
		: undefined;
	if (!check) return undefined;
	const result = asJsonObject(check.result_json);
	const repair = asJsonObject(result?.repair);
	const producerRun = link.producer_node_run_id
		? facts.flow.runById.get(link.producer_node_run_id)
		: undefined;
	const targetNodeId = stringValue(repair?.target_graph_node_id) ?? check.graph_node_id;
	const sourceNodeId =
		stringValue(repair?.source_graph_node_id) ??
		(link.kind === "guard_recheck" ? producerRun?.graph_node_id : undefined) ??
		facts.run.graph_node_id;
	const label = (graphNodeId: string) =>
		visibleFailureText(facts.flow.nodeLabels.get(graphNodeId) ?? graphNodeId,
			NODE_LABEL_MAX_CHARS,
		);
	const reason = stringValue(result?.reason);
	const expected = guardValueText(result?.expected);
	const actual = guardValueText(result?.actual);
	const repairAttempt = repair?.repair_attempt;
	return {
		guard_id: check.guard_id,
		target_label: label(targetNodeId),
		source_label: label(sourceNodeId),
		...(reason ? { reason: visibleFailureText(reason, REPAIR_REASON_MAX_CHARS) } : {}),
		...(expected !== undefined ? { expected } : {}),
		...(actual !== undefined ? { actual } : {}),
		...(typeof repairAttempt === "number" && Number.isInteger(repairAttempt)
			? {
					repair_attempt: repairAttempt,
					max_repair_attempts: DEFAULT_RUNTIME_LIMITS.maxRepairAttemptsPerNode,
				}
			: {}),
	};
}

/** Guard expectations may be structured; render them as bounded text. */
function guardValueText(
	value: JsonValue | undefined,
): string | undefined {
	if (value === undefined) return undefined;
	const serialized = typeof value === "string" ? value : JSON.stringify(value);
	return serialized === undefined
		? undefined
		: visibleFailureText(serialized, REPAIR_VALUE_MAX_CHARS);
}

function stringValue(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Resolve only invocation IDs already admitted by this bounded transcript read.
 * A FlowRun's recent-operation window can omit old or Captain-owned tool calls. */
function conversationToolOperations(
	context: AppServerContext,
	conversationId: string,
	turns: readonly { turnId: string; items: readonly ConversationItemRow[] }[],
): Map<string, Map<string, OperationDTO>> {
	const admittedTurns = new Map<string, Set<string>>();
	for (const { turnId, items } of turns) {
		for (const item of items) {
			if (!item.tool) continue;
			const id = item.tool.tool_invocation_id;
			let owners = admittedTurns.get(id);
			if (!owners) { owners = new Set<string>(); admittedTurns.set(id, owners); }
			owners.add(turnId);
		}
	}
	const ids = [...admittedTurns.keys()];
	if (ids.length === 0) return new Map();
	return context.db.transaction((tx) => {
		const flowRuns = readFlowRunOperationSummaries(tx, [...new Set(turns.flatMap(({ items }) =>
			items.filter(item => item.tool?.tool_id === "tool:graph.run").map(item => item.tool!.tool_invocation_id)))]);
		const inspectedGraphNames = new Map<string, string>();
		const inspectedGraphErrors = new Map<string, string>();
		for (const { items } of turns) for (const item of items) {
			if (item.item_kind !== "tool_result" || !item.tool || !["tool:graph.inspect", "tool:introspection.graph"].includes(item.tool.tool_id)) continue;
			const result = materializeToolResult(tx, readNormalizedToolResultItemSync(tx, item.item_id));
			const structured = asJsonObject(result.structured);
			const selected = asJsonObject(structured?.selected_preview) ?? asJsonObject(structured?.selected_version);
			const name = asJsonObject(structured?.data)?.name ?? structured?.name ?? selected?.name ?? (structured?.view === "list" ? "Graphs" : undefined);
			if (typeof name === "string" && name.trim()) inspectedGraphNames.set(item.tool.tool_invocation_id, name.trim());
			const error = asJsonObject(structured?.error);
			const errorMessage = result.error?.message ?? (typeof error?.message === "string" ? error.message : undefined);
			if (!result.ok && errorMessage?.trim())
				inspectedGraphErrors.set(item.tool.tool_invocation_id, errorMessage.trim());
		}
		const operations = new Map<string, Map<string, OperationDTO>>();
		// Bound SQL parameter counts, not the number of transcript Operations.
		for (let offset = 0; offset < ids.length; offset += 500) {
			const summaries = listToolInvocationOperationSummariesSync(tx, {
				conversation_id: conversationId, operation_ids: ids.slice(offset, offset + 500),
			});
			const rows = new Map(readOperationsByIdsSync(tx, summaries.map((summary) => summary.operation_id), {
				conversation_id: conversationId,
			}).map((operation) => [operation.operation_id, operation]));
			for (const summary of summaries) {
				const operation = rows.get(summary.operation_id);
				if (!operation?.turn_id || !admittedTurns.get(summary.tool_invocation_id)?.has(operation.turn_id)) continue;
				let turnOperations = operations.get(operation.turn_id);
				if (!turnOperations) { turnOperations = new Map(); operations.set(operation.turn_id, turnOperations); }
				const dto = operationRowToDTO(context, operation, {
					toolId: summary.tool_id, compactTarget: inspectedGraphNames.get(summary.tool_invocation_id) ?? operationCompactTarget(context, summary),
				});
				const inspectError = inspectedGraphErrors.get(summary.tool_invocation_id);
				const flowRun = flowRuns.get(summary.tool_invocation_id);
				if (flowRun) dto.graph_run = flowRun;
				turnOperations.set(summary.tool_invocation_id, inspectError
					? { ...dto, summary: inspectError } : dto);
			}
		}
		return operations;
	});
}

function toTurnDependencyDTO(
	row: ConversationTranscriptTurnRow["dependencies"][number],
): ConversationTurnDependencyDTO {
	if (row.kind === "input_request") {
		return {
			kind: row.kind,
			input_request_id: row.input_request_id,
			tool_invocation_id: row.tool_invocation_id,
			status: row.status,
		};
	}
	if (row.kind === "agent_spawn") {
		return {
			kind: row.kind,
			agent_spawn_id: row.agent_spawn_id,
			child_turn_id: row.child_turn_id,
			child_turn_status: row.child_turn_status,
			operation_status: row.operation_status,
		};
	}
	return {
		kind: row.kind,
		tool_invocation_id: row.tool_invocation_id,
		tool_id: row.tool_id,
		operation_status: row.operation_status,
		...(row.outcome ? { outcome: row.outcome } : {}),
	};
}

function toUntruncatedTextPreview(text: string): ReturnType<typeof textPreviewDTO> {
	return textPreviewDTO(text, Math.max(text.length, 1));
}

function pendingConversationInputRequests(
	context: AppServerContext,
	turns: readonly ConversationTranscriptTurnRow[],
	nodeTurnFacts: NodeRunFactsCache,
): ConversationPendingInputRequestDTO[] {
	const byId = new Map<string, ConversationPendingInputRequestDTO>();
	for (const row of turns) {
		const askedBy = toTurnAskerDTO(row.turn, nodeTurnFacts);
		for (const dependency of row.dependencies) {
			if (dependency.kind !== "input_request" || dependency.status !== "pending") {
				continue;
			}
			byId.set(dependency.input_request_id, {
				input_request_id: dependency.input_request_id,
				source_kind: "conversation",
				...(askedBy ? { asked_by: askedBy } : {}),
				status: "pending",
				has_prompt: dependency.prompt !== undefined,
				...(dependency.questions ? { questions: sanitizeQuestionnaire(dependency.questions) } : {}),
				...(row.turn.actor.kind === "actor" && row.turn.actor.actor_kind === "captain" ? { message_answers: true as const } : {}),
				// The person needs the complete question before deciding.
				...(dependency.prompt !== undefined
					? { prompt_preview: toUntruncatedTextPreview(wellFormedText(dependency.prompt)) }
					: {}),
				...publicInputRequestAnswerLabelDTO(dependency.answer_label === undefined ? undefined : wellFormedText(dependency.answer_label)),
				has_answer: false,
				created_at: dependency.created_at,
			});
		}
	}
	return [...byId.values()].sort(
		(left, right) =>
			left.created_at.localeCompare(right.created_at) ||
			left.input_request_id.localeCompare(right.input_request_id),
	);
}

/**
 * A node-owned Turn asked with `tool:user.input_request`: name its node so the card can say
 * who reads the reply, and carry its Conversation so the node's own page skips "Open conversation".
 */
function toTurnAskerDTO(
	turn: { conversation_id: string; node_run_id?: string | null },
	nodeTurnFacts: NodeRunFactsCache,
): InputRequestAskerDTO | undefined {
	if (!turn.node_run_id) return undefined;
	const node = nodeTurnFacts.forNodeRun(turn.node_run_id);
	if (!node) return undefined;
	return {
		kind: "ai_node",
		graph_node_id: node.run.graph_node_id,
		node_label: node.flow.nodeLabels.get(node.run.graph_node_id) ?? node.run.graph_node_id,
		node_run_id: node.run.node_run_id,
		flow_run_id: node.flow.flowRunId,
		graph_id: node.flow.graphId,
		graph_version_id: node.flow.graphVersionId,
		conversation_id: turn.conversation_id,
	};
}

/**
 * What the Session's active FlowRuns wait for, surfaced in the Captain conversation even
 * when no Captain Turn started that run (a Restart creates a FlowRun without a FlowRun
 * card): InputNode questions, answered here and travelling complete, and the AINodes
 * that wait for the user, answered in their own Conversation.
 */
async function captainActiveFlowRunWaits(
	context: AppServerContext,
	conversationId: string,
): Promise<{ inputs: ConversationPendingInputRequestDTO[]; blocked: BlockedAINodeDTO[] }> {
	const owner = context.db.sqlite
		.prepare("SELECT owner_actor_id FROM conversations WHERE conversation_id=?")
		.get(conversationId) as { owner_actor_id: string | null } | undefined;
	if (owner?.owner_actor_id !== "actor_captain") return { inputs: [], blocked: [] };
	const inputs: ConversationPendingInputRequestDTO[] = [];
	const blocked: BlockedAINodeDTO[] = [];
	for (const run of listActiveFlowRunsSync(context.db)) {
		const requests = await flowRunInputPresentations(context, run.flow_run_id);
		blocked.push(...await blockedAINodesForFlowRun(context, run.flow_run_id, requests));
		for (const input of presentedInputRequests(requests)) {
			if (input.status !== "pending") continue;
			inputs.push({
				input_request_id: input.input_request_id,
				source_kind: "flow_run",
				asked_by: input.asked_by,
				status: "pending",
				has_prompt: true,
				prompt_preview: toUntruncatedTextPreview(input.question),
				...publicInputRequestAnswerLabelDTO(input.answer_label),
				has_answer: false,
				created_at: input.created_at,
			});
		}
	}
	return { inputs, blocked };
}

function mergePendingInputRequests(
	...groups: readonly (readonly ConversationPendingInputRequestDTO[])[]
): ConversationPendingInputRequestDTO[] {
	const byId = new Map<string, ConversationPendingInputRequestDTO>();
	for (const group of groups) {
		for (const input of group) {
			const existing = byId.get(input.input_request_id);
			if (!existing) {
				byId.set(input.input_request_id, input);
				continue;
			}
			// The same question can arrive from the Turn dependency and from the FlowRun listing.
			byId.set(input.input_request_id, {
				...existing,
				...(!existing.asked_by && input.asked_by ? { asked_by: input.asked_by } : {}),
				...(existing.prompt_preview?.truncated && input.prompt_preview && !input.prompt_preview.truncated
					? { prompt_preview: input.prompt_preview }
					: {}),
			});
		}
	}
	return [...byId.values()].sort(
		(left, right) =>
			left.created_at.localeCompare(right.created_at) ||
			left.input_request_id.localeCompare(right.input_request_id),
	);
}

function buildAppliedInputDTO(context: AppServerContext, item: ConversationItemRow): ConversationItemDTO {
	const dto = buildConversationItemDTO(context, item);
	const steer = item.steer;
	if (steer?.status !== "applied" || !steer.application) return dto;
	// Queue admission can precede an earlier reply. Place this user message at
	// its actual ModelRequest boundary, using immutable publication events.
	const boundary = context.db.sqlite.prepare(`
		SELECT COALESCE(MAX(item.item_ordinal), 0) AS ordinal
		FROM conversation_items item
		JOIN events published ON published.subject_kind='conversation_item'
		 AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
		WHERE item.conversation_id=? AND item.producer_turn_id=? AND published.event_seq<?
	`).get(item.conversation_id, steer.target_turn_id, steer.application.event_seq) as { ordinal: number };
	return { ...dto, applied_after_item_ordinal: boundary.ordinal };
}

/** The public face of a context checkpoint Item: its sizes, never its text. */
function readCheckpointSizes(context: AppServerContext, body: unknown): ConversationItemDTO["compaction"] {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const checkpoint = body as { checkpoint_kind?: unknown; model_call_id?: unknown; text?: unknown; source_tokens?: unknown };
	if (checkpoint.checkpoint_kind !== CONTEXT_CHECKPOINT_KIND || typeof checkpoint.model_call_id !== "string" || typeof checkpoint.text !== "string") return undefined;
	const row = context.db.sqlite.prepare("SELECT usage_json FROM model_calls WHERE model_call_id=?").get(checkpoint.model_call_id) as
		| { usage_json: string | null } | undefined;
	const usage = row?.usage_json ? parseJsonObjectOrUndefined(row.usage_json) : undefined;
	const inputTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined;
	return {
		model_call_id: checkpoint.model_call_id,
		...(typeof checkpoint.source_tokens === "number" ? { source_tokens: checkpoint.source_tokens } : {}),
		checkpoint_tokens: estimateTextTokens(checkpoint.text),
		...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
	};
}

export function buildConversationItemDTO(
	context: AppServerContext,
	item: ConversationItemRow,
	operation?: OperationDTO,
	agent?: ConversationAgentSummaryDTO,
	bodies?: ConversationItemBodyReadScope,
): ConversationItemDTO {
	// A background spawn's result, handed to this Conversation as a system Item or as a Captain notice Turn's input.
	const spawnNotices = item.item_kind === "system" || item.item_kind === "user_input"
		? readAgentSpawnDeliveriesByItemSync(context.db, item.item_id) : [];
	const agentSources = spawnNotices.map(notice => {
		const task = context.db.sqlite.prepare(`
			SELECT json_extract(input.json_body, '$.text') AS task_text
			FROM turns child JOIN conversation_items input ON input.item_id=child.input_item_id
			WHERE child.turn_id=?
		`).get(notice.child_turn_id) as { task_text: string | null } | undefined;
		const taskText = task?.task_text?.replace(/\s+/g, " ").trim();
		return {
		agent_spawn_id: notice.agent_spawn_id, child_actor_id: notice.child_actor_id,
		child_conversation_id: notice.child_conversation_id, child_turn_id: notice.child_turn_id,
		child_status: notice.child_status, ...(notice.child_teammate_id ? { child_teammate_id: notice.child_teammate_id } : {}),
		...(taskText ? { task_text: safeStringPrefix(taskText, 160) } : {}),
		};
	});
	// The end of background Shell commands Captain asked to be told about, handed to Captain as a system Item or as a notice Turn's input.
	const runtimeNotices = item.item_kind === "system" || item.item_kind === "user_input"
		? readRuntimeNoticeByItemSync(context.db, item.item_id) : [];
	const shellExitNotices = runtimeNotices.flatMap((notice) => {
		if (notice.source_kind !== "shell_exit") return [];
		const process = shellProcessByToolOperationSync(context.db, notice.launching_operation_id);
		return [{ notice_id: notice.notice_id, process_ref: notice.process_ref, launching_operation_id: notice.launching_operation_id,
			...(process ? { command: process.command, outcome: process.operation.outcome } : {}),
		}];
	});
	const reminderNotices = runtimeNotices.flatMap((notice) => {
		if (notice.source_kind !== "reminder") return [];
		const lateness = reminderLateness(notice, notice.delivered_at);
		return [{
			notice_id: notice.notice_id, reminder_id: notice.reminder_id, note: notice.note, created_at: notice.created_at, due_at: notice.due_at,
			fired_at: notice.fired_at, delivered_at: notice.delivered_at,
			...(lateness.late ? { late: true as const } : {}),
			...(lateness.reason ? { late_reason: lateness.reason } : {}),
		}];
	});
	// The end of a Flow handed to Captain as a system Item of its Turn or as a notice Turn's input.
	const flowRunEnd = item.item_kind === "system" || item.item_kind === "user_input"
		? readFlowRunTerminalNoticeByItemSync(context.db, item.item_id) : undefined;
	const toolRequest = toToolRequestDTO(item);
	const resultBody = item.json_body ?? bodies?.toolResultSummaries.get(item.item_id);
	const flowRun = parseFlowRunToolResult(item, resultBody);
	const fileRead = parseFileReadResult(item, resultBody);
	const search = parseSearchResult(item, resultBody);
	const target = parseToolTarget(item, resultBody);
	const inputRequest = parseInputRequestExchange(item);
	const reminder = item.tool?.tool_id === "tool:captain.reminder_set" ? readCaptainReminderForToolSync(context.db, item.tool.tool_invocation_id) : undefined;
	const moveState = item.tool && MOVABLE_TOOL_IDS.includes(item.tool.tool_id) ? readToolMoveStateSync(context.db, item.tool.tool_invocation_id) : undefined;
	const background = moveState && (moveState.can_move || moveState.moved_at !== undefined) ? moveState : undefined;
	const shellResult = item.item_kind === "tool_result" && item.tool?.tool_id === "tool:shell.exec"
		? asJsonObject(asJsonObject(resultBody)?.structured) ?? asJsonObject(asJsonObject(asJsonObject(resultBody)?.payload)?.structured) : undefined;
	// The successful result supplies the exact durable process, never an inferred ID
	// or a foreground call's parameters. Moved/handback calls keep their own marker.
	const backgroundProcess = item.tool?.outcome === "success" && !background?.moved_at && shellResult?.mode === "background"
		&& typeof shellResult.process_ref === "string" && shellResult.process_ref.length > 0
		? { process_ref: shellResult.process_ref, operation_id: item.tool.tool_invocation_id } : undefined;
	const presence = bodies?.presence.get(item.item_id);
	const reasoning = item.item_kind === "system" ? parseReasoningItemBody(item.json_body) : undefined;
	const compaction = item.item_kind === "system" ? readCheckpointSizes(context, item.json_body) : undefined;
	const refusal = item.item_kind === "assistant_output" && item.refusal === true;
	// The report a Session Stop or Kill left for this Conversation: a card of its own, its body the text the model read.
	const stopSummary = item.item_kind === "system" ? sessionStopSummaryNotice(item.json_body) : undefined;
	const reopenSection = item.item_kind === "system" ? reopenReportSectionItemText(item.json_body) : undefined;
	return {
		item_id: item.item_id,
		conversation_id: item.conversation_id,
		item_ordinal: item.item_ordinal,
		item_kind: item.item_kind,
		...(item.message_phase ? { message_phase: item.message_phase } : {}),
		...(refusal ? { refusal: true as const } : {}),
		...(reasoning ? { reasoning: { summary: reasoning.summary.filter((part) => part.trim().length > 0) } } : {}),
		...(item.accepted_command_id
			? { accepted_command_id: item.accepted_command_id }
			: {}),
		...(item.accepted_client_command_id
			? { accepted_client_command_id: item.accepted_client_command_id }
			: {}),
		...(item.steer ? {steer:item.steer} : {}),
		...(item.interrupt ? { interrupt: interruptSummaryDTO(item.interrupt) } : {}),
		...(item.producer_turn_id
			? { producer_turn_id: item.producer_turn_id }
			: {}),
		...(agentSources.length === 1 && runtimeNotices.length === 0 ? { runtime_notice: {
			kind: "agent_spawn_result" as const, ...agentSources[0]!,
		} } : {}),
		...(flowRunEnd ? { runtime_notice: { kind: "flow_terminal" as const, flow_run_id: flowRunEnd.flow_run_id, graph_id: flowRunEnd.graph_id, status: flowRunEnd.status } } : {}),
		...(runtimeNotices.length > 0 || agentSources.length > 1 ? { runtime_notice: {
			kind: "runtime_notice" as const, commands: shellExitNotices, reminders: reminderNotices,
			...(agentSources.length ? { agents: agentSources } : {}),
		} } : {}),
		...(stopSummary ? { runtime_notice: stopSummary.notice } : {}),
		...(compaction ? { compaction } : {}),
		body: stopSummary ? {
			kind: "text", text: stopSummary.text, truncated: false, omitted_chars: 0, max_chars: stopSummary.text.length,
		} : reopenSection !== undefined ? { kind: "text", text: reopenSection, truncated: false, omitted_chars: 0, max_chars: reopenSection.length }
		 : item.tool || reasoning || compaction ? { kind: "none" } : buildItemBodyDTO(context, item),
		artifact_refs: item.artifact_refs,
		...(toolRequest ? { tool_request: toolRequest } : {}),
		...(item.tool
			? {
					tool: {
						...item.tool,
						...(flowRun ? { graph_run: flowRun } : {}),
						...(fileRead ? { file_read: fileRead } : {}),
						...(search ? { search } : {}),
						...(target ? { target } : {}),
						...(inputRequest ? { input_request: inputRequest } : {}),
						...(item.item_kind === "tool_result" && isEmptySearchResult(item.tool.tool_id, item.tool.outcome, resultBody) ? { empty_result: true as const } : {}),
						...(operation ? { operation } : {}),
						...(agent ? { agent } : {}),
						...(reminder ? { reminder: reminder } : {}),
						...(background ? { background } : {}),
						...(backgroundProcess ? { background_process: backgroundProcess } : {}),
						detail_availability: presence ? (presence.json || presence.text ? "available" as const : "none" as const) : item.json_body !== undefined || item.text_body !== undefined ? "available" as const : "none" as const,
						...(!operation ? { detail: toToolDetailDTO(item) } : {}),
						operation_ref: operationRuntimeRef(context, item.tool.tool_invocation_id,
						),
					},
				}
			: {}),
		created_at: item.created_at,
	};
}

/**
 * Whether the direct-message composer applies. Teammates, nimblings and AINode
 * conversations always take messages; a spawned ordinary Agent only until its
 * delegated Turn has ended and its result went back to the spawning Agent. A
 * message queued during the task may still be answered afterwards; that answer
 * does not reopen the Conversation.
 */
function conversationMessageAcceptance(
	context: AppServerContext,
	row: { conversation_id: string; closed_at?: string; owner: ConversationOwnerRow },
	graphAINode: boolean,
): Pick<ConversationIdentityDTO, "accepts_messages" | "message_refusal"> {
	if (row.closed_at) return { accepts_messages: false, message_refusal: "closed" };
	if (row.owner.kind !== "actor" || row.owner.actor_kind !== "ordinary" || graphAINode) return {};
	// Same fact as the storage refusal: the spawned (delegated) Turn ended, not merely the latest Turn.
	if (readSpawnedAgentDelegationSync(context.db, row.conversation_id).finished) return { accepts_messages: false, message_refusal: "task_finished" };
	return {};
}

/**
 * The spawn that created this Turn, so the transcript can say who assigned the task and
 * whether the result went back. Resolved from agent_spawns → the spawn Tool call's producer
 * Turn, never from `parent_turn_id` alone: a direct-chat Turn of a spawned Agent also keeps
 * its origin as parent but was not delegated, so it gets no delegation.
 */
function readTurnDelegation(context: AppServerContext, turnId: string, nodeTurnFacts?: NodeRunFactsCache): ConversationTurnSummaryDTO["delegation"] {
	const spawn = context.db.sqlite.prepare(`SELECT spawn.agent_spawn_id, parent_turn.turn_id AS parent_turn_id, parent_turn.conversation_id,
			parent_turn.node_run_id, actor.actor_kind, actor.teammate_id, conversation.title,
			spawn.mode, operation.operation_status, operation.terminal_at,
			CASE WHEN child_actor.actor_kind='nimbling' THEN (
				SELECT COUNT(*) FROM agent_spawns task JOIN turns task_turn ON task_turn.turn_id=task.child_turn_id
				WHERE task_turn.conversation_id=child.conversation_id AND task_turn.turn_ordinal<=child.turn_ordinal
			) END AS task_number,
			CASE WHEN child_actor.actor_kind='nimbling' THEN (
				SELECT task.child_turn_id FROM agent_spawns task JOIN turns task_turn ON task_turn.turn_id=task.child_turn_id
				WHERE task_turn.conversation_id=child.conversation_id AND task_turn.turn_ordinal<child.turn_ordinal
				ORDER BY task_turn.turn_ordinal DESC LIMIT 1
			) END AS previous_task_turn_id,
			(SELECT delivery.created_at FROM agent_spawn_deliveries delivery
			 WHERE delivery.agent_spawn_id=spawn.agent_spawn_id ORDER BY delivery.delivery_id LIMIT 1) AS first_delivered_at
		FROM agent_spawns spawn
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN actors child_actor ON child_actor.actor_id=child.actor_id
		JOIN tool_invocations invocation ON invocation.tool_invocation_id=spawn.agent_spawn_id
		JOIN conversation_items call_item ON call_item.item_id=invocation.source_tool_call_item_id
		JOIN turns parent_turn ON parent_turn.turn_id=call_item.producer_turn_id
		JOIN actors actor ON actor.actor_id=parent_turn.actor_id
		JOIN conversations conversation ON conversation.conversation_id=parent_turn.conversation_id
		JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
		WHERE spawn.child_turn_id=?`).get(turnId) as {
			agent_spawn_id: string; parent_turn_id: string; conversation_id: string; node_run_id: string | null; actor_kind: string;
			teammate_id: string | null; title: string; mode: string; operation_status: string; terminal_at: string | null;
			first_delivered_at: string | null;
			task_number: number | null; previous_task_turn_id: string | null;
		} | undefined;
	if (!spawn || !["captain", "ordinary", "teammate", "nimbling"].includes(spawn.actor_kind)) return undefined;
	const kind = spawn.actor_kind as "captain" | "ordinary" | "teammate" | "nimbling";
	const node = spawn.node_run_id ? nodeTurnFacts?.forNodeRun(spawn.node_run_id) : undefined;
	const nodeLabel = node ? node.flow.nodeLabels.get(node.run.graph_node_id) : undefined;
	const returned = spawn.mode === "background" ? spawn.first_delivered_at ?? undefined
		: ["finished", "crashed"].includes(spawn.operation_status) && spawn.terminal_at ? spawn.terminal_at : undefined;
	return {
		parent_turn_id: spawn.parent_turn_id,
		parent_conversation_id: spawn.conversation_id,
		parent_actor_kind: kind,
		...(spawn.teammate_id ? { parent_teammate_id: spawn.teammate_id } : {}),
		...(spawn.node_run_id ? { parent_node: { node_run_id: spawn.node_run_id,
			...(node ? { graph_node_id: node.run.graph_node_id } : {}), ...(nodeLabel ? { node_label: nodeLabel } : {}) } } : {}),
		parent_label: nodeLabel ?? (kind === "captain" ? "Captain agent" : kind === "nimbling" ? spawn.title || "Nimbling"
			: kind === "teammate" ? spawn.title || spawn.teammate_id || "Teammate" : spawn.title || "Agent"),
		spawn_operation_id: spawn.agent_spawn_id,
		mode: spawn.mode === "background" ? "background" : "foreground",
		...(spawn.task_number !== null ? { task_number: spawn.task_number,
			...(spawn.previous_task_turn_id ? { previous_task_turn_id: spawn.previous_task_turn_id } : {}) } : {}),
		...(returned ? { result_returned_at: returned } : {}),
	};
}

/**
 * The whole question of a tool:user.input_request call, or the person's answer from its result,
 * as written and without the detail display budget: the person reads these whole.
 * A JSON answer is shown as normalized JSON text.
 */
function parseInputRequestExchange(item: ConversationItemRow): NonNullable<ConversationItemDTO["tool"]>["input_request"] {
	if (item.tool?.tool_id !== "tool:user.input_request" || item.json_body === undefined) return undefined;
	const body = asJsonObject(item.json_body);
	if (item.item_kind === "tool_call") {
		const rawArguments = body?.arguments_json;
		const parsed = typeof rawArguments === "string" ? parseJsonObjectOrUndefined(rawArguments) : asJsonObject(rawArguments);
		if (!parsed) return undefined;
		const asked = inputRequestQuestion(parsed);
		return {
			...(asked.prompt !== undefined ? { prompt: wellFormedText(asked.prompt) } : {}),
			...(typeof parsed.answer_label === "string" ? { answer_label: wellFormedText(parsed.answer_label) } : {}),
		};
	}
	if (item.item_kind === "tool_result") {
		const payload = asJsonObject(body?.payload);
		const structured = asJsonObject(payload?.structured);
		if (typeof structured?.answer_text !== "string") return undefined;
		const answer = typeof payload?.answer_json === "string" ? parseJsonValueOrUndefined(payload.answer_json) : undefined;
		// A questionnaire answer reads as one "header: choice" line per question, matched by
		// the raw question ids.
		const questions = Array.isArray(structured.questions) ? questionnaireFromArguments({ questions: structured.questions }) : undefined;
		const answers = asJsonObject(asJsonObject(answer)?.answers);
		if (questions && answers) {
			const shown = questions.map((question) => ({ ...question, header: wellFormedText(question.header) }));
			const redacted = Object.fromEntries(Object.entries(answers).map(([id, entry]) => {
				const chosen = asJsonObject(entry)?.answers;
				return [id, { answers: Array.isArray(chosen) ? chosen.filter((value): value is string => typeof value === "string")
					.map((value) => wellFormedText(value)) : [] }];
			}));
			return {
				answer: questionnaireAnswerText(shown, { answers: redacted }),
				questionnaire: toAnsweredQuestionnaireDTO(questions, "choices", redacted),
			};
		}
		// A reply typed for the whole questionnaire answers no single question: nothing is marked.
		const questionnaire = questions ? toAnsweredQuestionnaireDTO(questions, "text", {}) : undefined;
		if (answer !== undefined && typeof answer !== "string") {
			return { answer: stableJson(wellFormedJson(answer)), ...(questionnaire ? { questionnaire } : {}) };
		}
		return { answer: wellFormedText(structured.answer_text), ...(questionnaire ? { questionnaire } : {}) };
	}
	return undefined;
}

/**
 * Each question with its options marked by the person's answers, matched on the exact option
 * label. An answer that equals no label is Other text; one that equals a label shared by
 * several options cannot name the option, so none of them is marked. Text typed under Other
 * that equals a label is the same answer as picking that option and marks it.
 */
function toAnsweredQuestionnaireDTO(
	questions: readonly QuestionnaireQuestion[],
	answerForm: "choices" | "text",
	answers: Record<string, { answers: string[] }>,
): ConversationAnsweredQuestionnaireDTO {
	return {
		answer_form: answerForm,
		questions: questions.map((question) => {
			const options = question.options.map((option) => ({ label: wellFormedText(option.label), description: wellFormedText(option.description) }));
			const given = answers[question.id]?.answers ?? [];
			const matches = (value: string) => options.filter((option) => option.label === value).length;
			return {
				id: question.id,
				header: wellFormedText(question.header),
				question: wellFormedText(question.question),
				options: options.map((option) => ({ ...option, chosen: matches(option.label) === 1 && given.includes(option.label) })),
				other_answers: given.filter((value) => matches(value) === 0),
				ambiguous_answers: given.filter((value) => matches(value) > 1),
			};
		}),
	};
}

function parseJsonValueOrUndefined(text: string): JsonValue | undefined {
	try { return JSON.parse(text) as JsonValue; } catch { return undefined; }
}

function parseJsonObjectOrUndefined(text: string): Record<string, JsonValue> | undefined {
	const parsed = parseJsonValueOrUndefined(text);
	return parsed === undefined ? undefined : asJsonObject(parsed);
}

function parseFlowRunToolResult(item: ConversationItemRow, jsonBody = item.json_body): NonNullable<ConversationItemDTO["tool"]>["graph_run"] {
	if (item.item_kind !== "tool_result" || item.tool?.tool_id !== "tool:graph.run") return undefined;
	const envelope = asJsonObject(jsonBody);
	const payload = asJsonObject(envelope?.payload);
	const result = asJsonObject(payload?.structured);
	if (typeof result?.graph_id !== "string" || typeof result.status !== "string") return undefined;
	const attention = Array.isArray(result.attention) ? result.attention.flatMap((value): FlowRunAttentionEventDTO[] => {
		const event = asJsonObject(value);
		return event && typeof event.event_seq === "number" && typeof event.graph_node_id === "string" &&
			typeof event.node_run_id === "string" && typeof event.detail === "string" &&
			(event.kind === "node_failed" || event.kind === "user_question")
			? [{
				event_seq: event.event_seq, kind: event.kind as FlowRunAttentionEventDTO["kind"], graph_node_id: event.graph_node_id,
				node_label: typeof event.node_label === "string" ? event.node_label : event.graph_node_id,
				node_run_id: event.node_run_id, detail: event.detail,
				...(event.question_style === "questionnaire" || event.question_style === "text" ? { question_style: event.question_style as "questionnaire" | "text" } : {}),
			}] : [];
	}) : [];
	return {
		graph_id: result.graph_id, status: result.status,
		...(typeof result.flow_run_id === "string" ? { flow_run_id: result.flow_run_id } : {}),
		...(typeof result.execution_phase === "string" ? { execution_phase: result.execution_phase } : {}),
		// The version only matters for opening an event's node on the canvas.
		...(attention.length > 0 ? { attention, ...(typeof result.graph_version_id === "string" ? { graph_version_id: result.graph_version_id } : {}) } : {}),
	};
}

/** The returned line span of a file.read, read from the stored result; the UI shows it as L<start>-<end>. */
function parseFileReadResult(item: Pick<ConversationItemRow, "item_kind" | "tool" | "json_body">, jsonBody = item.json_body): NonNullable<ConversationItemDTO["tool"]>["file_read"] {
	if (item.item_kind !== "tool_result" || item.tool?.tool_id !== "tool:file.read") return undefined;
	const envelope = asJsonObject(jsonBody);
	const payload = asJsonObject(envelope?.payload);
	const result = asJsonObject(payload?.structured);
	const range = asJsonObject(result?.range);
	if (typeof range?.start_line !== "number" || typeof range.line_count !== "number") return undefined;
	const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	return {
		start_line: range.start_line, line_count: range.line_count,
		end_line: range.line_count > 0 ? range.start_line + range.line_count - 1 : range.start_line,
		...(number(result?.line_count) !== undefined ? { total_lines: number(result?.line_count) } : {}),
		...(number(range.start_byte) !== undefined ? { start_byte: number(range.start_byte) } : {}),
		...(number(range.end_byte) !== undefined ? { end_byte: number(range.end_byte) } : {}),
		...(number(result?.size_bytes) !== undefined ? { size_bytes: number(result?.size_bytes) } : {}),
		truncated: result?.truncated === true,
	};
}

/** Tools whose compact row names the Teammate or Graph they acted on (`parseToolTarget`). */
const TARGET_TOOL = /^tool:(teammate\.|graph\.(create|update|restore|inspect)$|introspection\.graph$)/;

/** The Teammate or Graph a family tool acted on, from its stored result (or, before the
 * result, the Teammate named in the call). Graph names and revisions come only from the
 * result, so a row never shows a version the call did not produce or read. */
export function parseToolTarget(item: Pick<ConversationItemRow, "item_kind" | "tool" | "json_body">, jsonBody = item.json_body): NonNullable<ConversationItemDTO["tool"]>["target"] {
	const toolId = item.tool?.tool_id;
	if (!toolId) return undefined;
	const envelope = asJsonObject(jsonBody);
	const text = (value: JsonValue | undefined) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	const count = (value: JsonValue | undefined) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
	if (toolId.startsWith("tool:teammate.")) {
		if (item.item_kind === "tool_call") {
			const args = asJsonObject(envelope?.arguments_json);
			const id = text(args?.id) ?? text(args?.teammate_id);
			return id ? { teammate_id: id } : undefined;
		}
		if (item.item_kind !== "tool_result") return undefined;
		const result = asJsonObject(asJsonObject(envelope?.payload)?.structured);
		if (toolId === "tool:teammate.list" && result?.kind === "teammate.icons") return { avatar_catalog: true };
		const id = text(result?.teammate_id);
		if (id) return { teammate_id: id };
		const total = count(result?.total_count);
		return total !== undefined ? { count: total } : undefined;
	}
	if (item.item_kind !== "tool_result") return undefined;
	if (toolId === "tool:graph.create" || toolId === "tool:graph.update" || toolId === "tool:graph.restore") {
		const result = asJsonObject(asJsonObject(envelope?.payload)?.structured);
		const name = text(result?.name);
		const revision = count(result?.revision_ordinal);
		return name || revision !== undefined ? { ...(name ? { graph_name: name } : {}), ...(revision !== undefined ? { graph_revision: revision } : {}) } : undefined;
	}
	if (toolId === "tool:graph.inspect" || toolId === "tool:introspection.graph") {
		// Only the top-level revision is read: the page reads scalar result fields, never the Graph.
		const revision = count(asJsonObject(asJsonObject(envelope?.payload)?.structured)?.revision);
		return revision !== undefined ? { graph_revision: revision } : undefined;
	}
	return undefined;
}

/** Match and file counts of a search result for the compact row. */
function parseSearchResult(item: Pick<ConversationItemRow, "item_kind" | "tool" | "json_body">, jsonBody = item.json_body): NonNullable<ConversationItemDTO["tool"]>["search"] {
	if (item.item_kind !== "tool_result") return undefined;
	const kind = item.tool?.tool_id === "tool:search.grep" ? "grep" : item.tool?.tool_id === "tool:search.glob" ? "glob" : undefined;
	if (!kind) return undefined;
	const envelope = asJsonObject(jsonBody);
	const payload = asJsonObject(envelope?.payload);
	const result = asJsonObject(payload?.structured);
	if (!result || typeof result.match_count !== "number") return undefined;
	return {
		search_kind: kind, match_count: result.match_count,
		...(typeof result.file_count === "number" ? { file_count: result.file_count } : {}),
		...(typeof result.truncated === "boolean" ? { truncated: result.truncated } : {}),
	};
}

function toToolRequestDTO(
	item: ConversationItemRow,
): ConversationItemDTO["tool_request"] {
	if (item.item_kind !== "tool_call" || item.tool) return undefined;
	const body = asJsonObject(item.json_body);
	const toolId = stringValue(body?.tool_id);
	if (!toolId) return undefined;
	let input = body?.arguments_json;
	if (typeof input === "string") {
		try {
			input = assertJsonSafe(JSON.parse(input), "Tool request arguments");
		} catch {
			input = undefined;
		}
	}
	// Decode the full stored envelope before the protocol body preview is cut.
	const materialized = materializeUserVisibleToolJson(input);
	return {
		tool_id: toolId,
		...(materialized.value !== undefined ? { input: materialized.value } : {}),
		omitted: materialized.omitted,
		omitted_chars: materialized.omittedChars,
		omitted_records: materialized.omittedRecords,
	};
}

function toToolDetailDTO(
	item: ConversationItemRow,
): NonNullable<ConversationItemDTO["tool"]>["detail"] {
	if (item.json_body !== undefined) {
		const materialized = materializeUserVisibleToolJson(item.json_body);
		if (materialized.value === undefined) {
			return {
				kind: "none",
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			};
		}
		return {
			kind: "json",
			value: materialized.value,
			omitted: materialized.omitted,
			omitted_chars: materialized.omittedChars,
			omitted_records: materialized.omittedRecords,
		};
	}
	if (item.text_body !== undefined) {
		const materialized = materializeUserVisibleToolText(item.text_body);
		return {
			kind: "text",
			text: materialized.text,
			omitted: materialized.omitted,
			omitted_chars: materialized.omittedChars,
			omitted_records: 0,
		};
	}
	return {
		kind: "none",
		omitted: false,
		omitted_chars: 0,
		omitted_records: 0,
	};
}

function sessionStopSummaryNotice(jsonBody: unknown): { text: string; notice: Extract<NonNullable<ConversationItemDTO["runtime_notice"]>, { kind: "session_stop_summary" }> } | undefined {
	const text = sessionStopSummaryItemText(jsonBody);
	if (text === undefined) return undefined;
	const body = jsonBody as { stop_action_ids?: unknown; actions?: unknown; reminder?: unknown };
	const actions: Array<{ stop_action_id: string; kind: "stop" | "kill" }> = [];
	if (Array.isArray(body.actions))
		for (const action of body.actions as Array<{ stop_action_id?: unknown; kind?: unknown }>)
			if (typeof action.stop_action_id === "string" && (action.kind === "stop" || action.kind === "kill")) actions.push({ stop_action_id: action.stop_action_id, kind: action.kind });
	const kill = actions.some((action) => action.kind === "kill");
	const reminder = body.reminder === true;
	return {
		text,
		notice: {
			kind: "session_stop_summary",
			title: reminder ? (kill ? "Kill reminder" : "Stop reminder") : kill ? "Killed by you" : "Stopped by you",
			...(reminder ? { reminder: true as const } : {}),
			stop_action_ids: actions.map((action) => action.stop_action_id),
			actions,
		},
	};
}

function buildItemBodyDTO(context: AppServerContext, item: ConversationItemRow): ConversationItemBodyDTO {
	const content = item.item_kind === "user_input" && item.json_body !== undefined ? readAcceptedInputContentSync(context.db, item.item_id) : null;
	if (content) return { kind: "text", text: content.text, parts: conversationInputDisplayParts(context.sessionId, context.db, content.stored_parts ?? content.parts), truncated: false, omitted_chars: 0, max_chars: content.text.length };
	if (item.text_body !== undefined) {
		if (
			item.item_kind === "user_input" ||
			item.item_kind === "assistant_output"
		) {
			return {
				kind: "text",
				text: item.text_body,
				truncated: false,
				omitted_chars: 0,
				max_chars: item.text_body.length,
			};
		}
		return boundedBody("text", item.text_body);
	}
	if (item.json_body !== undefined) {
		const taskText = spawnedTaskInputText(context, item);
		if (taskText !== undefined) return boundedBody("text", taskText);
		return boundedBody("json", JSON.stringify(item.json_body));
	}
	return { kind: "none" };
}

/** Only unwrap the runtime-owned task input; user-authored JSON remains content. */
function spawnedTaskInputText(
	context: AppServerContext,
	item: ConversationItemRow,
): string | undefined {
	const value = item.json_body;
	if (
		item.item_kind !== "user_input" ||
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.kind !== "agent.spawn_input" ||
		typeof value.text !== "string" ||
		Object.keys(value).some((key) => key !== "kind" && key !== "text")
	)
		return undefined;
	const spawn = context.db.sqlite
		.prepare(`
			SELECT 1 FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			WHERE child.input_item_id=? AND child.conversation_id=?
			LIMIT 1
		`)
		.get(item.item_id, item.conversation_id);
	return spawn ? value.text : undefined;
}

function boundedBody(
	kind: "text" | "json",
	value: string,
): Extract<ConversationItemBodyDTO, { kind: typeof kind }> {
	const text = value.slice(0, CONVERSATION_ITEM_PREVIEW_CHARS);
	const common = {
		truncated: text.length < value.length,
		omitted_chars: value.length - text.length,
		max_chars: CONVERSATION_ITEM_PREVIEW_CHARS,
	};
	return (kind === "text"
		? { kind, text, ...common }
		: { kind, preview: text, ...common }) as Extract<
		ConversationItemBodyDTO,
		{ kind: typeof kind }
	>;
}

/** The Graph node a node Turn belongs to, with its authored label (the node ID when unlabeled). */
function turnNodeRef(
	nodeFacts: NodeRunFacts,
): NonNullable<ConversationTurnSummaryDTO["node_ref"]> {
	const graphNodeId = nodeFacts.run.graph_node_id;
	return {
		flow_run_id: nodeFacts.flow.flowRunId,
		...(nodeFacts.flow.graphName ? { graph_name: wellFormedText(nodeFacts.flow.graphName) } : {}),
		graph_node_id: graphNodeId,
		node_label: wellFormedText(
			nodeFacts.flow.authoredNodeLabels.get(graphNodeId) ?? graphNodeId,
		),
	};
}

/** The questionnaire a card shows, through the same public redaction as the question text. */
function sanitizeQuestionnaire(questions: readonly QuestionnaireQuestion[]): QuestionnaireQuestion[] {
	return questions.map((question) => ({
		id: question.id,
		header: wellFormedText(question.header),
		question: wellFormedText(question.question),
		options: question.options.map((option) => ({
			label: wellFormedText(option.label),
			description: wellFormedText(option.description),
		})),
	}));
}
