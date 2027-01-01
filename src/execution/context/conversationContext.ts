import { createTwoFilesPatch } from "diff";
import { markKeptHistoryContextItem, type ModelInputItem } from "../../modelContext";
import { CONTEXT_CHANGE_PROMPT } from "../../prompts";
import {
	readContextBaseline,
	readContextChanges,
	storeContextBaseline,
	storeContextChange,
	turnKeepsHistorySql,
	type ContextVersions,
	type SessionDbHandle,
	type StoredContextChange,
	type StorageReader,
} from "../../storage";

/**
 * The project instructions, catalog and Teammate definition a conversation was given stay where they were sent: the
 * request keeps opening with the baseline versions, and a change made later reaches the model as one message
 * at the start of the next Turn, so the cached prefix survives an edit. A compaction starts a new baseline
 * with the versions the model has by then; a new conversation starts with the current files.
 */

const SUBJECTS: Record<keyof ContextVersions, string> = {
	project: "The project instructions",
	teammates: "The project Teammate catalog",
	definition: "Your Teammate definition",
};

/** The versions the model has now: the baseline with every later change it actually received applied. */
export function effectiveContextVersions(db: StorageReader, conversationId: string, currentTurnId?: string): ContextVersions | undefined {
	const baseline = readContextBaseline(db, conversationId);
	if (!baseline) return undefined;
	return receivedChanges(db, conversationId, baseline.ordinal, currentTurnId).at(-1)?.versions ?? baseline.versions;
}

/**
 * Changes after the baseline that reach the model: those of the current Turn and of Turns that stay in the
 * history. A change stored under a Turn that later dropped out (it failed before any model answered it, or was
 * replaced outside a node visit) never reached the model, so the next Turn sends it again; a node Turn that
 * "Send now" replaced within its visit stays, and its change with it.
 */
function receivedChanges(db: StorageReader, conversationId: string, afterOrdinal: number, currentTurnId?: string): StoredContextChange[] {
	const changes = readContextChanges(db, conversationId, afterOrdinal);
	if (changes.length === 0) return changes;
	const kept = new Set((db.sqlite.prepare(`
		SELECT t.turn_id FROM turns t WHERE t.conversation_id=?
		  AND (t.turn_id=? OR (t.status IN ('completed','failed','cancelled','interrupted') AND ${turnKeepsHistorySql("t")}))
	`).all(conversationId, currentTurnId ?? "") as Array<{ turn_id: string }>).map((row) => row.turn_id));
	return changes.filter((change) => kept.has(change.turn_id));
}

/** The versions a request opens with (the baseline), or undefined before the conversation's first Turn settled. */
export function baselineContextVersions(db: StorageReader, conversationId: string): ContextVersions | undefined {
	return readContextBaseline(db, conversationId)?.versions;
}

/**
 * At the first model call of a Turn. A conversation without a baseline takes the current versions as one; an
 * existing one whose instructions, catalog or definition differ from what the model has gets one change message
 * for this Turn. A Turn settles once: a change made while it runs waits for the next Turn. Graph revisions a person
 * saved on the Graph page (graphNotices) go into the same message, which records their Snapshots as told.
 */
export function settleTurnContext(
	db: SessionDbHandle,
	input: { conversationId: string; turnId: string; current: ContextVersions; graphNotices?: { snapshotIds: string[]; texts: string[] } },
): void {
	let baseline = readContextBaseline(db, input.conversationId);
	if (!baseline) {
		baseline = storeContextBaseline(db, { conversation_id: input.conversationId, turn_id: input.turnId, versions: input.current });
		// A first baseline has nothing to compare against, but the Graph notices still go out in this Turn.
		if (!input.graphNotices?.texts.length) return;
	}
	if (readContextChanges(db, input.conversationId, baseline.ordinal).some((change) => change.turn_id === input.turnId)) return;
	const known = receivedChanges(db, input.conversationId, baseline.ordinal, input.turnId).at(-1)?.versions ?? baseline.versions;
	const parts = (Object.keys(SUBJECTS) as (keyof ContextVersions)[]).flatMap((key) => {
		if ((known[key] ?? "") === (input.current[key] ?? "")) return [];
		return [renderChange(SUBJECTS[key], known[key] ?? "", input.current[key] ?? "")];
	});
	const notices = input.graphNotices?.texts ?? [];
	if (parts.length === 0 && notices.length === 0) return;
	const prompt = CONTEXT_CHANGE_PROMPT(parts, notices);
	storeContextChange(db, {
		conversation_id: input.conversationId,
		turn_id: input.turnId,
		title: prompt.title,
		text: prompt.text,
		versions: input.current,
		...(notices.length ? { graph_snapshot_ids: input.graphNotices!.snapshotIds } : {}),
	});
}

/**
 * Graph Snapshots a change message already told this conversation about, in a Turn that reached the model (see
 * receivedChanges); counted across compactions, so a summarized notice is not sent again.
 */
export function toldGraphSnapshotIds(db: StorageReader, conversationId: string, currentTurnId: string): Set<string> {
	return new Set(receivedChanges(db, conversationId, 0, currentTurnId).flatMap((change) => change.graph_snapshot_ids ?? []));
}

/** After a compaction: later requests open with the versions the model has by now, and earlier changes drop out. */
export function rebaseTurnContext(db: SessionDbHandle, input: { conversationId: string; turnId: string }): void {
	const versions = effectiveContextVersions(db, input.conversationId, input.turnId);
	if (!versions) return;
	storeContextBaseline(db, { conversation_id: input.conversationId, turn_id: input.turnId, versions });
}

/** Changes after the baseline that reached the model (see receivedChanges), oldest first. */
export function receivedContextChanges(db: StorageReader, conversationId: string, currentTurnId: string): StoredContextChange[] {
	const baseline = readContextBaseline(db, conversationId);
	return baseline ? receivedChanges(db, conversationId, baseline.ordinal, currentTurnId) : [];
}

/** Change messages after the current baseline, by the Turn they open. */
export function contextChangesByTurn(db: StorageReader, conversationId: string): Map<string, StoredContextChange> {
	const baseline = readContextBaseline(db, conversationId);
	if (!baseline) return new Map();
	return new Map(readContextChanges(db, conversationId, baseline.ordinal).map((change) => [change.turn_id, change]));
}

/** A change message in place in the history: a developer message the provider adapters keep where it is. */
export function contextChangeHistoryItem(change: StoredContextChange): ModelInputItem {
	return markKeptHistoryContextItem<ModelInputItem>({
		kind: "context",
		role_hint: "developer",
		layer: "owning_actor_history",
		title: change.title,
		text: change.text,
		priority: 7,
		provenance: { component: "storage", ref: change.item_id },
	});
}

function renderChange(subject: string, before: string, after: string): { subject: string; diff?: string; full?: string } {
	if (!after.trim()) return { subject, full: "(removed: there is no such text any more)" };
	const patch = createTwoFilesPatch("before", "after", before, after, undefined, undefined, { context: 3 })
		.split("\n").filter((line) => !/^={3,}$/.test(line)).join("\n").trimEnd();
	// A rewrite reads better whole than as a diff longer than the new text.
	return patch.length > after.length ? { subject, full: after } : { subject, diff: patch };
}
