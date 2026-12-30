import type { ModelError } from "./response";

export type ModelRetryBackoffPolicy = {
	max_attempts?: number | null;
	base_delay_ms?: number;
	max_delay_ms?: number;
};

export type ModelRetryBackoffPlan = {
	retryable: boolean;
	should_retry: boolean;
	attempt: number;
	max_attempts: number | null;
	reason:
		| "not_retryable"
		| "attempts_exhausted"
		| "retry_after"
		| "exponential_backoff";
	delay_ms?: number;
	/** Provider minimum delay; manual/online wake must preserve this floor. */
	not_before_ms?: number;
	delay_source?: "retry_after" | "exponential_backoff";
};

const DEFAULT_BASE_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 300_000;
export const DEFAULT_MODEL_RETRY_MAX_ATTEMPTS = 20;

export function resolveModelRetryMaxAttempts(
	policy?: ModelRetryBackoffPolicy,
): number | null {
	if (policy && "max_attempts" in policy) {
		const value = policy.max_attempts;
		return typeof value === "number" && Number.isSafeInteger(value) && value > 0
			? value
			: null;
	}
	return DEFAULT_MODEL_RETRY_MAX_ATTEMPTS;
}

/** Cap the configured retry budget using the caller's remaining-attempt calculation. */
export function capModelRetryAttempts(
	policy: ModelRetryBackoffPolicy | undefined,
	remaining: number,
): number {
	return Math.min(resolveModelRetryMaxAttempts(policy) ?? remaining, remaining);
}

export function parseModelRetryAfterMs(
	value: string | null | undefined,
	nowMs = Date.now(),
): number | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.ceil(seconds * 1000);
	}
	const retryAtMs = Date.parse(trimmed);
	if (!Number.isFinite(retryAtMs)) return undefined;
	return Math.max(0, retryAtMs - nowMs);
}

export function planModelRetryBackoff(
	error: ModelError,
	input: {
		attempt?: number;
		policy?: ModelRetryBackoffPolicy;
	} = {},
): ModelRetryBackoffPlan {
	const attempt = positiveInteger(input.attempt, 1);
	const maxAttempts = resolveModelRetryMaxAttempts(input.policy);
	if (!error.retryable) {
		return {
			retryable: false,
			should_retry: false,
			attempt,
			max_attempts: maxAttempts,
			reason: "not_retryable",
		};
	}
	if (maxAttempts !== null && attempt >= maxAttempts) {
		return {
			retryable: true,
			should_retry: false,
			attempt,
			max_attempts: maxAttempts,
			reason: "attempts_exhausted",
		};
	}

	const maxDelayMs = positiveInteger(
		input.policy?.max_delay_ms,
		DEFAULT_MAX_DELAY_MS,
	);
	const baseDelayMs = positiveInteger(
		input.policy?.base_delay_ms,
		DEFAULT_BASE_DELAY_MS,
	);
	const exponentialDelay = Math.min(
		baseDelayMs * 2 ** Math.min(1023, Math.max(0, attempt - 1)),
		maxDelayMs,
	);
	if (
		error.retry_after_ms !== undefined &&
		Number.isFinite(error.retry_after_ms)
	) {
		return {
			retryable: true,
			should_retry: true,
			attempt,
			max_attempts: maxAttempts,
			reason: "retry_after",
			delay_source: "retry_after",
			delay_ms: Math.max(exponentialDelay, error.retry_after_ms),
			not_before_ms: Math.max(0, error.retry_after_ms),
		};
	}

	return {
		retryable: true,
		should_retry: true,
		attempt,
		max_attempts: maxAttempts,
		reason: "exponential_backoff",
		delay_source: "exponential_backoff",
		delay_ms: exponentialDelay,
	};
}

function positiveInteger(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0
		? value
		: fallback;
}
