import {
	deliverNoticeSourcesAsInputBatch,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	type QueuedNoticeSource,
	type SessionDbHandle,
} from "../../storage";
import { agentSpawnNoticeText } from "./agentSpawnNotices";
import { deliverQueuedNotices } from "./noticeDelivery";
import { renderRuntimeNotice } from "./captainRuntimeNotices";

/** Each signal keeps its candidate Conversations, then merges every due kind inside each candidate. */
function deliverQueuedNoticeInputs(db: SessionDbHandle, owner: "captain" | "teammate", kind: QueuedNoticeSource["kind"], now?: string): string[] {
	const notices = [
		...readUndeliveredRuntimeNoticesForQueueSync(db, owner).map(notice => ({
			caller_conversation_id: notice.caller_conversation_id, ended_at: notice.ended_at,
			source: { kind: "runtime_notice", id: notice.notice_id } as QueuedNoticeSource,
		})),
		...readUndeliveredAgentSpawnNoticesForQueueSync(db, owner).map(notice => ({
			caller_conversation_id: notice.caller_conversation_id, ended_at: notice.ended_at,
			source: { kind: "agent_spawn", id: notice.agent_spawn_id } as QueuedNoticeSource,
		})),
	];
	// A scan must not move another kind's single-source input to an earlier clock sample or queue kick.
	// Keep the original candidate Conversation order as well as the source order inside each batch.
	const candidates = new Map<string, number>();
	for (const notice of notices) {
		if (notice.source.kind === kind && !candidates.has(notice.caller_conversation_id)) candidates.set(notice.caller_conversation_id, candidates.size);
	}
	const pending = notices.filter(notice => candidates.has(notice.caller_conversation_id)).sort((a, b) => {
		const conversationOrder = candidates.get(a.caller_conversation_id)! - candidates.get(b.caller_conversation_id)!;
		if (conversationOrder) return conversationOrder;
		if (a.ended_at !== b.ended_at) return a.ended_at < b.ended_at ? -1 : 1;
		const aKey = `${a.source.kind}:${a.source.id}`, bKey = `${b.source.kind}:${b.source.id}`;
		return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
	});
	return deliverQueuedNotices({
		notices: pending, combineByConversation: true, limitAutomaticTurns: owner === "teammate",
		deliver: batch => deliverNoticeSourcesAsInputBatch(db, {
			conversation_id: batch[0]!.caller_conversation_id, sources: batch.map(notice => notice.source),
			render: renderRuntimeNotice, render_agent_spawn: notice => agentSpawnNoticeText(db, notice), label_sources: true,
			...(now ? { now } : {}),
		}),
		reportError: (batch, error) => console.error(`[nimblings] Notice batch for ${owner} ${batch[0]!.caller_conversation_id} could not be queued:`, error),
	});
}

/** Legacy signal entrypoints share the same scan, transaction and once-per-input budget. */
export function deliverCaptainRuntimeNotices(db: SessionDbHandle, now?: string): string[] {
	return deliverQueuedNoticeInputs(db, "captain", "runtime_notice", now);
}
export function deliverTeammateRuntimeNotices(db: SessionDbHandle, now?: string): string[] {
	return deliverQueuedNoticeInputs(db, "teammate", "runtime_notice", now);
}
export function deliverCaptainSpawnNotices(db: SessionDbHandle, now?: string): string[] {
	return deliverQueuedNoticeInputs(db, "captain", "agent_spawn", now);
}
export function deliverTeammateAgentSpawnNotices(db: SessionDbHandle, now?: string): string[] {
	return deliverQueuedNoticeInputs(db, "teammate", "agent_spawn", now);
}
