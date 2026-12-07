import { TurnSteerSelectionStaleError } from "../core";
import { ModelContextBudgetError } from "../modelContext";
import type { ModelResponse } from "../model";
import { publishContextCheckpoint, type SessionDbHandle } from "../storage";
import { compactionCheckpointText } from "./contextCompaction";

type CompactionFailure = { kind: "failed"; reason: string };
type StaleCompaction = { kind: "stale" };

/** Captain lets a stale selection restart its whole turn; Agent and node rebuild locally. */
export function mapTurnCompactionError(error: unknown, allowStale: false): CompactionFailure;
export function mapTurnCompactionError(error: unknown, allowStale: true): CompactionFailure | StaleCompaction;
export function mapTurnCompactionError(error: unknown, allowStale: boolean): CompactionFailure | StaleCompaction {
	if (error instanceof ModelContextBudgetError) return { kind: "failed", reason: error.message };
	if (allowStale && error instanceof TurnSteerSelectionStaleError) return { kind: "stale" };
	throw error;
}

/** Owners keep their existing status-failure wording, including whether provider details appear. */
export function readTurnCompactionResponse(
	response: ModelResponse,
	failedStatusReason: (response: ModelResponse) => string,
): { kind: "checkpoint"; checkpointText: string } | CompactionFailure {
	if (response.status !== "completed") return { kind: "failed", reason: failedStatusReason(response) };
	if ((response.tool_calls?.length ?? 0) > 0) return { kind: "failed", reason: "the compaction call answered with a tool call instead of a checkpoint" };
	// Empty and whitespace-only replies fail without publishing a checkpoint.
	try { return { kind: "checkpoint", checkpointText: compactionCheckpointText(response) }; }
	catch (error) { return { kind: "failed", reason: error instanceof Error ? error.message : String(error) }; }
}

/** Evaluate publication fields inside the original transaction, preserving ID/time order. */
export function commitContextCheckpoint(
	db: SessionDbHandle,
	publishInput: () => Parameters<typeof publishContextCheckpoint>[1],
	afterPublish: () => void,
): ReturnType<typeof publishContextCheckpoint> {
	return db.transaction(() => {
		const published = publishContextCheckpoint(db, publishInput());
		afterPublish();
		return published;
	});
}
