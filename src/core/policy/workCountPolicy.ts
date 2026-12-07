/** Automatic work protection is independent of user-authored cumulative budgets. */
export const CONSECUTIVE_FAILURE_LIMIT = 10;
export const NODE_EXECUTION_LIMIT = 500;

/** null is the serializable, explicit absence of a cumulative work budget. */
export type WorkCountLimit = number | null;

export function resolveWorkCountLimit(
	value: unknown,
	fallback: WorkCountLimit = null,
): WorkCountLimit {
	if (value === null) return null;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: fallback;
}

export function workCountLimitReached(count: number, limit: WorkCountLimit): boolean {
	return limit !== null && count >= limit;
}

export function remainingWorkCountBudget(
	limit: WorkCountLimit,
	count: number,
): number | undefined {
	return limit === null ? undefined : Math.max(0, limit - count);
}
