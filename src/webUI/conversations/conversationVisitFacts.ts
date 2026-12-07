import { readQueryFn } from "../data/readQueryAttempt";
import { useQueries } from "@tanstack/react-query";
import type { FlowRunPageDTO } from "../../server";
import type { ConversationTranscriptItem } from "./conversationTranscriptEntries";
import { qk } from "../data/queryKeys";

export type ConversationVisitFact = { attempt: number; runIndex?: number };

export function conversationVisitFacts(flowRuns: readonly FlowRunPageDTO[]): Map<string, ConversationVisitFact> {
	const facts = new Map<string, ConversationVisitFact>();
	for (const flowRun of flowRuns) {
		if (flowRun.status !== "ok") continue;
		for (const node of flowRun.nodes) facts.set(node.node_run_id, { attempt: node.attempt, runIndex: flowRun.presentation?.run_index });
	}
	return facts;
}

/** Existing AppServer reads: numbering never depends on the loaded history window. */
export function useConversationVisitFacts(sessionId: string, entries: readonly ConversationTranscriptItem[]) {
	const flowRunIds = [...new Set(entries.flatMap(entry => entry.turn.node_ref?.flow_run_id ? [entry.turn.node_ref.flow_run_id] : []))].sort();
	const results = useQueries({ queries: flowRunIds.map(id => ({
		queryKey: qk.flowRun(sessionId, id),
		queryFn: readQueryFn(({ readClient }) => readClient.flowRun(sessionId, id)),
		retry: false,
	})) });
	const flowRuns = results.map(result => result.data);
	return conversationVisitFacts(flowRuns.filter((flowRun): flowRun is FlowRunPageDTO => flowRun !== undefined));
}
