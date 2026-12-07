/** Attempts include the original request. Successful delivery starts a new episode. */
export function networkRetryDelay(failedAttempts: number): number {
	return Math.min(
		300_000,
		5_000 * 2 ** Math.min(6, Math.max(0, failedAttempts - 1)),
	);
}

export function retryAfterTime(
	value: string | null,
	now = Date.now(),
): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	const at =
		Number.isFinite(seconds) && seconds >= 0
			? now + seconds * 1000
			: Date.parse(value);
	return Number.isFinite(at) ? Math.max(now, at) : undefined;
}
