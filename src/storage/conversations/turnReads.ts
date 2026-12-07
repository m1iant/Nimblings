import type { StorageTransaction, StorageReader } from "../types";

/** A Turn's status, or undefined when no Turn has this id. Reads only; no checks are added. */
export function readTurnStatus(db: StorageReader, turnId: string): string | undefined {
	const row = db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | null | undefined;
	return row?.status;
}

/** How many model calls a Turn has made so far (all of them: work, retries and compaction calls). */
export function countTurnModelCalls(db: StorageReader, turnId: string): number {
	return Number(
		(
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?")
				.get(turnId) as { count: number }
		).count,
	);
}

/** How many tool invocations belong to model calls made by this Turn. */
export function countTurnToolInvocations(db: StorageReader, turnId: string): number {
	return Number(
		(
			db.sqlite
				.prepare(`
					SELECT COUNT(*) AS count
					FROM tool_invocations tool
					JOIN model_calls call
					  ON call.model_call_id=tool.source_model_call_id
					WHERE call.turn_id=?
				`)
				.get(turnId) as { count: number }
		).count,
	);
}

/** A count reader runs only after a collision, preserving the caller's read order. */
export function nextUnusedModelCallId(
	db: StorageReader,
	preferred: string,
	recoveredCount: number | (() => number),
): string {
	const exists = db.sqlite
		.prepare("SELECT 1 FROM model_calls WHERE model_call_id=?")
		.get(preferred);
	if (!exists) return preferred;
	let ordinal = Math.max(1, (typeof recoveredCount === "function" ? recoveredCount() : recoveredCount) + 1);
	while (true) {
		const candidate = `${preferred}_recovered_${ordinal}`;
		if (
			!db.sqlite
				.prepare("SELECT 1 FROM model_calls WHERE model_call_id=?")
				.get(candidate)
		) {
			return candidate;
		}
		ordinal += 1;
	}
}
