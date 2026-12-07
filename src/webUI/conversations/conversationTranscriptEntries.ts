import type { ConversationVisitFact } from "./conversationVisitFacts";
import type { ConversationItemDTO, ConversationHostedSearchDTO, ConversationPageDTO, ConversationPendingInputRequestDTO, ConversationTurnSummaryDTO } from "../../server";
import { isTerminalConversationTurn } from "./conversationStatus";
import { showLifecycleBoundary, conversationTurnEndTime } from "./conversationTurnLifecycleRow";


export type ConversationTranscriptFilter = {
	turnId?: string;
};

export type ConversationTranscriptItem =
	| {
			kind: "hosted_search";
			id: string;
			turn: ConversationTurnSummaryDTO;
			search: ConversationHostedSearchDTO;
	  }
	| {
			kind: "item";
			id: string;
			turn: ConversationTurnSummaryDTO;
			item: ConversationItemDTO;
			role: "input" | "output";
	  }
	| {
			kind: "tool_invocation";
			id: string;
			turn: ConversationTurnSummaryDTO;
			sourceItem: ConversationItemDTO;
			resultItem?: ConversationItemDTO;
	  }
	| {
			kind: "turn_lifecycle";
			id: string;
			turn: ConversationTurnSummaryDTO;
	  }
	| {
			kind: "input_request";
			id: string;
			turn: ConversationTurnSummaryDTO;
			input: ConversationPendingInputRequestDTO;
	  }
	| {
			kind: "model_activity";
			id: string;
			turn: ConversationTurnSummaryDTO;
			modelCallId: string;
	  };

export function buildConversationTranscript(
	conversation: ConversationPageDTO,
	filter?: ConversationTranscriptFilter,
): ConversationTranscriptItem[] {
	const transcript: ConversationTranscriptItem[] = [];
	const displayedToolIds = new Set<string>();
	const pendingById = new Map(conversation.pending_input_requests.map(input => [input.input_request_id, input]));
	for (const turn of conversation.recent_turns) {
		if (filter?.turnId && turn.turn_id !== filter.turnId) continue;
		if (turn.input_item) {
			transcript.push({
				kind: "item",
				id: turn.input_item.item_id,
				turn,
				item: turn.input_item,
				role: "input",
			});
		}
		const hostedById = new Map<string, ConversationHostedSearchDTO>();
		for (const search of turn.hosted_searches ?? []) {
			if (search.turn_id !== turn.turn_id) continue;
			const id = `hosted-search:${encodeURIComponent(search.model_call_id)}:${encodeURIComponent(search.activity.provider_tool_call_id)}`;
			const previous = hostedById.get(id);
			if (!previous || search.latest_event_seq > previous.latest_event_seq) hostedById.set(id, search);
		}
		const hosted = [...hostedById].sort((left, right) =>
			left[1].model_call_ordinal - right[1].model_call_ordinal ||
			left[1].first_event_seq - right[1].first_event_seq);
		const appendHostedBefore = (ordinal: number, beforeEventSeq = Infinity) => {
			for (const [id, search] of hosted) {
				const anchor = search.response_first_item_ordinal ?? search.next_response_first_item_ordinal ?? Infinity;
				if (!hostedById.has(id) || anchor > ordinal || search.first_event_seq >= beforeEventSeq) continue;
				transcript.push({ kind: "hosted_search", id, turn, search });
				hostedById.delete(id);
			}
		};
		const applied = (turn.applied_inputs ?? []).flatMap(item => {
			const steer = item.steer;
			return item.conversation_id === conversation.conversation_id &&
				steer?.status === "applied" && steer.target_turn_id === turn.turn_id && steer.application
				? [{ item, application: steer.application }] : [];
		}).sort((left, right) => left.application.event_seq - right.application.event_seq ||
			left.application.model_input_ordinal - right.application.model_input_ordinal);
		const appliedIds = new Set(applied.map(({ item }) => item.item_id));
		const displayedInputs = new Set(turn.input_item ? [turn.input_item.item_id] : []);
		// A report continuation is an applied input of this resumed Turn, not its
		// original input_item and not a Guide. Render the stored attachment before
		// the resumed output; Guide inputs retain their actual delivery boundaries.
		for (const item of turn.applied_inputs ?? []) {
			if (item.conversation_id !== conversation.conversation_id || item.steer ||
				item.body.kind !== "text" || !item.body.parts?.some(part => part.type === "restart_report") ||
				displayedInputs.has(item.item_id)) continue;
			transcript.push({ kind: "item", id: item.item_id, turn, item, role: "input" });
			displayedInputs.add(item.item_id);
		}
		const appendAppliedBefore = (ordinal: number) => {
			for (const { item, application } of applied) {
				if (displayedInputs.has(item.item_id) || ((item.applied_after_item_ordinal ?? Infinity) >= ordinal && ordinal !== Infinity)) continue;
				appendHostedBefore(ordinal, application.event_seq);
				transcript.push({ kind: "item", id: item.item_id, turn, item, role: "input" });
				displayedInputs.add(item.item_id);
			}
		};
		const toolItems = new Map<string, { call?: ConversationItemDTO; result?: ConversationItemDTO }>();
		for (const item of turn.items) {
			if (!item.tool) continue;
			const id = item.tool.tool_invocation_id;
			const pair = toolItems.get(id) ?? {};
			if (item.item_kind === "tool_call") pair.call ??= item;
			if (item.item_kind === "tool_result") pair.result ??= item;
			toolItems.set(id, pair);
		}
		for (const item of turn.items) {
   if (appliedIds.has(item.item_id) || displayedInputs.has(item.item_id)) continue;
   appendAppliedBefore(item.item_ordinal);
			appendHostedBefore(item.item_ordinal);
			// Reasoning remains in the durable model record, but the conversation UI
			// presents only the current summary as activity while the model thinks.
			if (item.reasoning) continue;
			if (item.tool) {
				const toolInvocationId = item.tool.tool_invocation_id;
				if (displayedToolIds.has(toolInvocationId)) continue;
				displayedToolIds.add(toolInvocationId);
				const pair = toolItems.get(toolInvocationId);
				const sourceItem = pair?.call ?? item;
				const resultItem = pair?.result;
				transcript.push({
					kind: "tool_invocation",
					id: `tool-invocation-${toolInvocationId}`,
					turn,
					sourceItem,
					...(resultItem ? { resultItem } : {}),
				});
				continue;
			}
			transcript.push({
				kind: "item",
				id: item.item_id,
				turn,
				item,
				role: "output",
			});
		}
		appendAppliedBefore(Infinity);
		appendHostedBefore(Infinity);
		const pendingInputs = turn.dependencies.flatMap((dependency) => {
			if (dependency.kind !== "input_request" || dependency.status !== "pending") {
				return [];
			}
			const input = pendingById.get(dependency.input_request_id);
			return input ? [input] : [];
		});
		for (const input of pendingInputs) {
			transcript.push({
				kind: "input_request",
				id: `input-request-${input.input_request_id}`,
				turn,
				input,
			});
		}
		if (turn.active_model_call_id && !isTerminalConversationTurn(turn.status)) {
			transcript.push({
				kind: "model_activity",
				id: `model-activity-${turn.active_model_call_id}`,
				turn,
				modelCallId: turn.active_model_call_id,
			});
		}
		if (showLifecycleBoundary(turn) || conversationTurnEndTime(turn)) {
			transcript.push({
				kind: "turn_lifecycle",
				id: `turn-lifecycle-${turn.turn_id}`,
				turn,
			});
		}
	}
	return transcript;
}

type ConversationTranscriptSegment = {
	/** Set when the segment is one AINode visit; direct chat segments have none. */
	nodeRunId?: string;
	nodeRef?: ConversationTurnSummaryDTO["node_ref"];
	/** 0–5: the tint for this visit; each distinct node visit takes the next colour. */
	colorIndex?: number;
	visitFact?: ConversationVisitFact;
	/** Set when the segment is one delegated Turn (agent.spawn into this Conversation). */
	delegation?: { turn: ConversationTurnSummaryDTO; parent: NonNullable<ConversationTurnSummaryDTO["delegation"]> };
	entries: ConversationTranscriptItem[];
};

const CONVERSATION_SEGMENT_COLORS = 6;

/**
 * Consecutive entries of the same AINode visit form one tinted segment with the
 * node's name on top; user chat and direct replies stay on the plain background.
 */
export function groupConversationSegments(
	transcript: readonly ConversationTranscriptItem[],
	facts: ReadonlyMap<string, ConversationVisitFact> = new Map(),
): (ConversationTranscriptSegment & { groupKey: string })[] {
	const segments: (ConversationTranscriptSegment & { groupKey: string })[] = [];
	// Stable even when older history is prepended or a visit has several Turns.
	const colorForVisit = (id: string) => {
		const fact = facts.get(id);
		if (fact) return (fact.attempt - 1) % CONVERSATION_SEGMENT_COLORS;
		return [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % CONVERSATION_SEGMENT_COLORS;
	};
	for (const entry of transcript) {
		const delegation = entry.turn.delegation;
		// Exact agent_spawns.child_turn_id provenance wins over inherited node context.
		const nodeRunId = delegation ? undefined : entry.turn.node_run_id;
		// One AINode visit or one delegated Turn forms a segment; direct chat stays plain.
		const groupKey = nodeRunId ?? (delegation ? `delegation:${entry.turn.turn_id}` : "");
		const last = segments.at(-1);
		if (last && last.groupKey === groupKey) {
			last.entries.push(entry);
			continue;
		}
		segments.push({
			groupKey,
			...(nodeRunId
				? {
						nodeRunId,
						nodeRef: entry.turn.node_ref,
						colorIndex: colorForVisit(nodeRunId),
						visitFact: facts.get(nodeRunId),
					}
				: {}),
			...(delegation ? { delegation: { turn: entry.turn, parent: delegation } } : {}),
			entries: [entry],
		});
	}
	return segments;
}



/** Failed Turns whose Guard rejection is followed by a repair (or re-check) attempt of the same node in the same Run. */
export function guardRejectionsRepaired(turns: readonly ConversationTurnSummaryDTO[]): Set<string> {
	const ordered = [...turns].sort((a, b) => a.turn_ordinal - b.turn_ordinal);
	const repaired = new Set<string>();
	ordered.forEach((turn, index) => {
		if (turn.status !== "failed" || !turn.node_ref || !["output_guard", "input_guard"].includes(turn.failure?.category ?? "")) return;
		const next = ordered.slice(index + 1).find(later => later.node_ref?.graph_node_id === turn.node_ref?.graph_node_id && later.node_ref?.flow_run_id === turn.node_ref?.flow_run_id);
		if (next?.repair_context) repaired.add(turn.turn_id);
	});
	return repaired;
}
