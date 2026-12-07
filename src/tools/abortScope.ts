import type { ToolCancellationReason, ToolCancellationToken } from "./types";

export type ToolAbortScope = Readonly<{
	signal: AbortSignal;
	finish(): void;
	reason(): "timeout" | ToolCancellationReason | undefined;
}>;

export function createToolAbortScope(
	cancellation: ToolCancellationToken | undefined,
	timeoutMs: number,
): ToolAbortScope {
	const controller = new AbortController();
	let reason: "timeout" | ToolCancellationReason | undefined;
	if (cancellation?.aborted) {
		reason = cancellation.reason ?? "cancelled";
		controller.abort();
	}
	cancellation?.onAbort?.((nextReason) => {
		if (reason) return;
		reason = nextReason;
		controller.abort();
	});
	const timeout = setTimeout(() => {
		if (reason) return;
		reason = "timeout";
		controller.abort();
	}, timeoutMs);
	return {
		signal: controller.signal,
		finish: () => clearTimeout(timeout),
		reason: () => reason,
	};
}

export type RaceWithAbortOptions<T> = {
	abortError: () => unknown;
	onAbort?: () => void;
	onLateResolve?: (value: T) => void;
};

export function raceWithAbort<T>(
	start: () => Promise<T>,
	signal: AbortSignal,
	hooks: RaceWithAbortOptions<T>,
): Promise<T> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let abortWon = false;
		const finish = (
			result:
				| { kind: "resolved"; value: T }
				| { kind: "rejected"; error: unknown },
		) => {
			if (settled) {
				if (abortWon && result.kind === "resolved") {
					try {
						hooks.onLateResolve?.(result.value);
					} catch {
						// Late cleanup is best-effort and must not reopen a settled call.
					}
				}
				return;
			}
			settled = true;
			signal.removeEventListener("abort", onAbort);
			if (result.kind === "resolved") resolve(result.value);
			else reject(result.error);
		};
		const onAbort = () => {
			if (settled) return;
			abortWon = true;
			try {
				hooks.onAbort?.();
			} catch {
				// Abort cleanup is best-effort; the hard boundary still settles.
			}
			finish({ kind: "rejected", error: hooks.abortError() });
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve()
			.then(start)
			.then(
				(value) => finish({ kind: "resolved", value }),
				(error: unknown) => finish({ kind: "rejected", error }),
			);
	});
}
