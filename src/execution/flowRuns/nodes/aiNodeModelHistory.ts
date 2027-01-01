import { readTurnHostResumeReportSync, type StorageReader } from "../../../storage";
import { nodeInterruptedTaskFrameSql } from "../../../storage";
import { estimateContextItemTokens, registerReadProgressScope } from "../../../modelContext";
import { setTurnSteerSelection } from "../../../core";
import { AI_NODE_VISIT_LAYERS, getModelInputRecordingNormalizationAuthority, markCurrentVisitContextItem, markKeptHistoryContextItem, markModelInputItemForRecordingNormalization, markRequiredContextItem, markModelRequestForRecordingNormalization, markResultHandoffContextItem, renderReasoningHistoryItem, renderToolResultFollowups, renderToolReadProgressWarning, type ToolResultFollowupSnapshot, type ModelInputItem, type ModelRequest } from "../../../modelContext";
import type { AINodeVisitFrame, AINodeVisitFrameBlock, SessionDbHandle } from "../../../storage";
import { applyContextCheckpointToModelItems } from "../../context/contextCheckpointHistory";
import { captureAINodeVisitFrame, parseReasoningItemBody, readAINodeVisitFrames, readContextCompactionFacts, readConversationItemOrdinals, readLatestAINodeTasks, readLatestContextCheckpoint, readPendingTurnSteersSync, turnKeepsHistorySql } from "../../../storage";
import { contextChangeHistoryItem, contextChangesByTurn } from "../../context/conversationContext";
import { AI_NODE_COMPLETE_TOOL_ID } from "../../../tools";
import { readToolResultFollowups } from "../../agents/agentRuntime";
import { readUnsettledToolCalls } from "../../agents/unsettledToolCalls";
import { historicalItemContent, historicalItemText, readTurnHistoryItems, readTurnResultHandoff } from "../../agents/teammateHistory";
import { readAppliedTurnInputs } from "../../context/turnInputHistory";
import { isRetainedToolResult, keepsAfterCheckpoint } from "../../context/contextCheckpointCut";
import { readRuntimeNoticeCorrectionItemIdsSync } from "../../../storage";

/**
 * The history of every AINode model request, from the first call of a visit on. One renderer for all calls keeps
 * consecutive requests of a Teammate append-only, so the provider reuses its cached prefix: the stored node tasks
 * stay near the start, and each Turn contributes the change message that opens it (if any), its frame (the visit
 * line and handoff, kept byte for byte from the first time they were sent), its input, outputs and tool results;
 * a context checkpoint replaces what it covers, leaving at most the latest covered result.
 */
// Nimbling keeps its existing execution order after queue Move; Teammate retains accepted input order.
export function prepareAINodeModelRequest(db: SessionDbHandle, turnId: string, request: ModelRequest,
	interruptOpening?: readonly ModelInputItem[], historyOrder: "accepted" | "executed" = "accepted"): ModelRequest {
	const pending = readPendingTurnSteersSync(db, turnId);
	const correctionIds = new Set(readRuntimeNoticeCorrectionItemIdsSync(db, turnId));
	// The same visible Conversation as the first build of this request: every
	// finished Turn (including chat that happened while this node Turn was
	// paused) and this Turn, in the order their inputs were accepted. A Turn
	// that ended before its model answered contributes only a node-local
	// user Interrupt's original input/frame, never its unanswered Guides.
	const turns = db.sqlite.prepare(`
		SELECT t.turn_id, t.input_item_id, t.conversation_id, current.node_run_id AS current_node_run_id, ${turnKeepsHistorySql("t")} AS regular_history FROM turns t JOIN turns current ON current.turn_id=?
		JOIN conversation_items input_item ON input_item.item_id=t.input_item_id
		WHERE t.conversation_id=current.conversation_id
		  AND (t.turn_id=current.turn_id OR (t.status IN ('completed','failed','cancelled','interrupted') AND (${turnKeepsHistorySql("t")} OR ${nodeInterruptedTaskFrameSql("t", "current")})))
		ORDER BY ${historyOrder === "executed" ? "t.turn_ordinal" : "input_item.item_ordinal, t.turn_ordinal"}
	`).all(turnId) as Array<{ turn_id: string; input_item_id: string; conversation_id: string; regular_history: number; current_node_run_id: string | null }>;
	const conversationId = turns[0]?.conversation_id;
	const hostReport = readTurnHostResumeReportSync(db, turnId);
	const currentInput = turns.find(turn => turn.turn_id === turnId)?.input_item_id;
	let hostReportIncluded = false;
	const frames = conversationId ? readAINodeVisitFrames(db, conversationId) : new Map<string, AINodeVisitFrame>();
	if (!frames.has(turnId)) {
		const blocks = request.input.filter((item) => AI_NODE_VISIT_LAYERS.has(item.layer));
		const captured = blocks.length ? captureAINodeVisitFrame(db, { turn_id: turnId, blocks: blocks.map(frameBlock) }) : undefined;
		if (captured) frames.set(turnId, captured);
	}
	const changes = conversationId ? contextChangesByTurn(db, conversationId) : new Map();
	const seen = new Set<string>();
	const history: ModelInputItem[] = [];
	// Items of the Turn being executed (and its pending Guides) follow this visit's frame.
	const currentTurnItems = new Set<ModelInputItem>();
	const currentReads: ToolResultFollowupSnapshot[] = [];
	// This runs before every model call: skip what the checkpoint cut below would drop anyway
	// instead of reading and rendering the whole Conversation each time.
	const cut = conversationId ? readCheckpointCut(db, conversationId, turnId, turns) : undefined;
	for (const turn of turns) {
		const current = turn.turn_id === turnId;
		// A Turn the checkpoint covers keeps only its published result, which has no ordinal to cut.
		const covered = !current && cut?.coveredTurnIds.has(turn.turn_id);
		const followups = new Map<string, ToolResultFollowupSnapshot>(covered ? [] : [...readToolResultFollowups(db, turn.turn_id).map((item) => [item.resultItemId, item.snapshot] as const), ...readUnsettledToolCalls(db, turn.turn_id).map((item) => [item.resultItemId, item.snapshot] as const)]);
		const historyStart = history.length;
		const change = covered ? undefined : changes.get(turn.turn_id);
		if (change) history.push(contextChangeHistoryItem(change));
		const frame = covered ? undefined : frames.get(turn.turn_id);
		for (const block of frame?.blocks ?? []) {
			const rendered = markKeptHistoryContextItem(frameItem(frame as AINodeVisitFrame, block));
			history.push(current ? markCurrentVisitContextItem(rendered) : rendered);
		}
		// This opening's report precedes its input, after frame capture. Its command provenance has no Item ordinal,
		// so a checkpoint may summarize the input without losing the report from this opening's later requests.
		if (current && interruptOpening) history.push(...interruptOpening);
		const turnItems = covered ? readTurnResultHandoff(db, turn.turn_id) : readTurnHistoryItems(db, turn.turn_id, turn.input_item_id);
		const ordinals = cut && !covered ? readConversationItemOrdinals(db, turn.conversation_id, turnItems.map((item) => item.item_id)) : undefined;
		// A Turn the cut trims item by item (it is not skipped whole) may lose its accepted completion; then its
		// published result stands in for it, as for a covered Turn.
		let completionCut = false;
		for (const item of turnItems) {
			if (hostReport && !current && item.item_id === currentInput) continue;
			if (hostReport && current && !hostReportIncluded && item.item_id === currentInput) {
				history.push(markRequiredContextItem({
					kind: "context", role_hint: "user", layer: "owning_actor_history", priority: 7,
					text: hostReport, provenance: { component: "storage", ref: `host-resume:${turnId}` },
				}));
				hostReportIncluded = true;
			}
			if (!current && !turn.regular_history && item.item_id !== turn.input_item_id) continue;
			if (current && item.item_kind === "user_input") currentReads.length = 0;
			// Every input is real conversation content, the first one included.
			if (seen.has(item.item_id)) continue;
			seen.add(item.item_id);
			if (item.item_kind === "tool_result") {
				const followup = followups.get(item.item_id);
				if (followup && current) currentReads.push(followup);
				if (followup && !cut?.drops(item.item_id, ordinals?.get(item.item_id), followup)) history.push(...renderToolResultFollowups([followup]));
				else if (followup?.toolId === AI_NODE_COMPLETE_TOOL_ID && followup.ok) completionCut = true;
				continue;
			}
			const reasoning = item.item_kind === "system" ? parseReasoningItemBody(item.json_body) : undefined;
			if (reasoning) {
				// Kept for every model; the final model selection and the provider adapter drop foreign reasoning.
				history.push(renderReasoningHistoryItem({ turnId: turn.turn_id, role: "assistant", text: "", itemId: item.item_id, reasoning }, reasoning));
				continue;
			}
			const text = historicalItemText(db, item) ?? "";
			const content = historicalItemContent(db, item);
			if (!text && !content?.length) continue;
			const rendered: ModelInputItem = { kind: "history", role_hint: item.item_kind === "assistant_output" || item.item_kind === "result_handoff" ? "assistant" : item.item_kind === "system" ? "developer" : "user",
				...(item.message_phase ? { message_phase: item.message_phase } : {}),
				layer: "owning_actor_history", priority: 7, text, ...(content ? { content } : {}),
				provenance: { component: "messages", ref: item.item_id } };
			if (item.item_kind === "result_handoff") markKeptHistoryContextItem(markResultHandoffContextItem(rendered));
			if (current && item.item_id === turn.input_item_id) markCurrentVisitContextItem(rendered);
			if (correctionIds.has(item.item_id)) markRequiredContextItem(rendered);
			history.push(rendered);
		}
		if (completionCut && !current) for (const result of readTurnResultHandoff(db, turn.turn_id)) {
			history.push(markKeptHistoryContextItem(markResultHandoffContextItem<ModelInputItem>({ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 7,
				text: historicalItemText(db, result) ?? "", provenance: { component: "messages", ref: result.item_id } })));
		}
		if (current) for (const rendered of history.slice(historyStart)) currentTurnItems.add(rendered);
	}
	for (const item of pending) history.push(markRequiredContextItem({ kind: "history", role_hint: "user", layer: "owning_actor_history", priority: 7,
		text: item.text, content: item.parts, provenance: { component: "messages", ref: item.input_item_id } }));
	for (const rendered of history.slice(history.length - pending.length)) currentTurnItems.add(rendered);
	// A persisted context checkpoint cuts the history the same way for every call.
	const cutHistory = conversationId ? applyContextCheckpointToModelItems(db, conversationId, turnId, history) : history;
	history.splice(0, history.length, ...cutHistory);
	// Earlier Turns follow the project context (the cached prefix). With a persisted frame this
	// visit's blocks are part of the history; a request without one keeps them in front of this Turn.
	const currentStart = history.findIndex((item) => currentTurnItems.has(item));
	const pastHistory = currentStart < 0 ? history : history.slice(0, currentStart);
	const currentHistory = currentStart < 0 ? [] : history.slice(currentStart);
	const retain = (item: ModelInputItem) => item.layer !== "owning_actor_history" && item.provenance?.ref !== "runtime-tool-read-progress"
		&& !(frames.has(turnId) && AI_NODE_VISIT_LAYERS.has(item.layer));
	const input = withStoredNodeTasks(request.input.filter(retain), conversationId ? readLatestAINodeTasks(db, conversationId) : undefined);
	const pastIndex = input.findIndex((item) => AI_NODE_VISIT_LAYERS.has(item.layer) || item.layer === "policy_filtered_abilities" || item.layer === "output_contract");
	input.splice(pastIndex < 0 ? input.length : pastIndex, 0, ...pastHistory);
	const currentIndex = input.findIndex((item) => item.layer === "policy_filtered_abilities" || item.layer === "output_contract");
	input.splice(currentIndex < 0 ? input.length : currentIndex, 0, ...currentHistory);
	input.push(...renderToolReadProgressWarning(pending.length ? [] : currentReads));
	const next = markModelRequestForRecordingNormalization({ ...request, input }, { source: "llm_context_builder" });
	registerReadProgressScope(next,pending.length ? [] : currentReads);
	setTurnSteerSelection(next, { turn_id: turnId, command_ids: pending.map((item) => item.command.command_id), input_item_ids: pending.map(item => item.input_item_id) });
	return next;
}

function frameBlock(item: ModelInputItem): AINodeVisitFrameBlock {
	const normalization = getModelInputRecordingNormalizationAuthority(item);
	return {
		kind: item.kind, role_hint: item.role_hint ?? "user", layer: item.layer,
		...(item.title !== undefined ? { title: item.title } : {}), text: item.text,
		...(normalization ? { normalization: { source: normalization.source, text_spans: normalization.text_spans.map((span) => ({ ...span })) } } : {}),
	};
}

/**
 * The node tasks the conversation was given, in place of the ones built for this request: a new block replaces
 * the stored one only at the start of a visit, after what came before was compacted under the old one.
 */
function withStoredNodeTasks(input: ModelInputItem[], stored: { title: string; text: string } | undefined): ModelInputItem[] {
	if (!stored) return input;
	const at = input.findIndex((item) => item.layer === "node_tasks");
	if (at >= 0) return input.map((item, index) => index === at ? { ...item, title: stored.title, text: stored.text } : item);
	const after = input.findLastIndex((item) => item.layer === "session_project_context");
	const block: ModelInputItem = { kind: "context", role_hint: "user", layer: "node_tasks", title: stored.title, text: stored.text, priority: 4, provenance: { component: "storage" } };
	return [...input.slice(0, after + 1), block, ...input.slice(after + 1)];
}

/**
 * Results of the conversation's earlier node Turns, oldest first, with the size each has as a history row:
 * compaction keeps only the latest of them beside the checkpoint.
 */
export function readConversationResultHandoffs(db: StorageReader, currentTurnId: string): Array<{ id: string; tokens: number }> {
	const turns = db.sqlite.prepare(`
		SELECT t.turn_id FROM turns t JOIN turns current ON current.turn_id=?
		JOIN conversation_items input_item ON input_item.item_id=t.input_item_id
		WHERE t.conversation_id=current.conversation_id AND t.turn_id<>current.turn_id AND t.status='completed'
		ORDER BY input_item.item_ordinal
	`).all(currentTurnId) as Array<{ turn_id: string }>;
	return turns.flatMap((turn) => readTurnResultHandoff(db, turn.turn_id).map((item) => ({
		id: item.item_id,
		tokens: estimateContextItemTokens({ kind: "history", role_hint: "assistant", layer: "owning_actor_history", text: historicalItemText(db, item) ?? "", priority: 7 }),
	})));
}

/** A frame block as history: same kind, role, title and text as first sent; its id is the frame Item. */
function frameItem(frame: AINodeVisitFrame, block: AINodeVisitFrameBlock): ModelInputItem {
	const item = {
		kind: block.kind, role_hint: block.role_hint, layer: "owning_actor_history",
		...(block.title !== undefined ? { title: block.title } : {}), text: block.text, priority: 7,
		// Rendered by the context builder (recording normalization checks that); the ref is the frame Item.
		provenance: { component: "llm-context", ref: frame.item_id },
	} as ModelInputItem;
	return block.normalization
		? markModelInputItemForRecordingNormalization(item, block.normalization as Parameters<typeof markModelInputItemForRecordingNormalization>[1])
		: item;
}

type CheckpointCut = {
	/** Earlier Turns whose every Conversation Item lies before the checkpoint and none is retained: the cut keeps only their result. */
	coveredTurnIds: ReadonlySet<string>;
	/** True when `applyContextCheckpointToModelItems` would drop this rendered tool result. */
	drops(itemId: string, ordinal: number | undefined, followup: ToolResultFollowupSnapshot): boolean;
};

/** The same keep/drop rule as `applyContextCheckpointToModelItems`, evaluated before rendering. */
function readCheckpointCut(
	db: StorageReader,
	conversationId: string,
	turnId: string,
	turns: ReadonlyArray<{ turn_id: string; input_item_id: string }>,
): CheckpointCut | undefined {
	const checkpoint = readLatestContextCheckpoint(db, conversationId, turnId);
	const facts = readContextCompactionFacts(db, conversationId);
	if (!checkpoint && facts.itemIds.size === 0) return undefined;
	const kept = new Set(checkpoint?.retained_item_ids ?? []);
	// The shared rule, negated; this cut has no covered-result test (the rendered cut applies that later).
	const drops = (itemId: string, ordinal: number | undefined, followup: ToolResultFollowupSnapshot) => !keepsAfterCheckpoint({
		isCompactionOutput: facts.itemIds.has(itemId),
		checkpoint,
		retained: kept.has(itemId) || isRetainedToolResult(followup, kept),
		ordinal,
	});
	const coveredTurnIds = new Set<string>();
	if (!checkpoint) return { coveredTurnIds, drops };
	// A retained id that maps to no Item or ToolInvocation of this Conversation could be a provider call id;
	// then no Turn is skipped whole, and each tool result still gets the exact per-item rule.
	const keptTurns = new Set<string>();
	let keptResolved = true;
	for (const id of kept) {
		const owner = db.sqlite.prepare(`
			SELECT item.producer_turn_id AS turn_id FROM conversation_items item WHERE item.conversation_id=? AND item.item_id=?
			UNION ALL SELECT turn.turn_id FROM turns turn WHERE turn.conversation_id=? AND turn.input_item_id=?
			UNION ALL SELECT call.turn_id FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  JOIN turns turn ON turn.turn_id=call.turn_id WHERE turn.conversation_id=? AND tool.tool_invocation_id=?
		`).all(conversationId, id, conversationId, id, conversationId, id) as Array<{ turn_id: string | null }>;
		if (!owner.length) keptResolved = false;
		for (const row of owner) if (row.turn_id) keptTurns.add(row.turn_id);
	}
	if (!keptResolved) return { coveredTurnIds, drops };
	const lastOrdinal = db.sqlite.prepare(`
		SELECT max(item_ordinal) AS ordinal FROM conversation_items
		WHERE conversation_id=? AND (producer_turn_id=? OR item_id=?)
	`);
	for (const turn of turns) {
		if (turn.turn_id === turnId || keptTurns.has(turn.turn_id)) continue;
		const ordinal = (lastOrdinal.get(conversationId, turn.turn_id, turn.input_item_id) as { ordinal: number | null } | undefined)?.ordinal;
		if (ordinal === null || ordinal === undefined || ordinal > checkpoint.covered_through_ordinal) continue;
		if (readAppliedTurnInputs(db, turn.turn_id).some((input) => input.itemOrdinal > checkpoint.covered_through_ordinal || kept.has(input.itemId))) continue;
		coveredTurnIds.add(turn.turn_id);
	}
	return { coveredTurnIds, drops };
}
