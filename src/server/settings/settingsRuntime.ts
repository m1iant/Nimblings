import type { AppServerContext } from "../bootstrap/contextTypes";
import { SettingsServiceError } from "./settingsService";

/** Synchronous admission protects context resolution, request bodies and background commands. */
export function createSettingsRuntimeGate() {
	let requests = 0;
	let applying: Promise<void> | undefined;
	let closing = false;
	return {
		isClosing: () => closing,
		beginRequest(): () => void {
			if (closing || applying)
				throw new SettingsServiceError(
					409,
					"The host is applying settings or closing. Retry shortly.",
				);
			requests++;
			let released = false;
			return () => {
				if (!released) {
					released = true;
					requests--;
				}
			};
		},
		async apply(work: () => Promise<void>): Promise<void> {
			if (closing || applying || requests > 0)
				throw new SettingsServiceError(
					409,
					"The host is busy. Wait for current requests and work to finish before applying settings.",
				);
			const task = Promise.resolve().then(work);
			applying = task;
			try {
				await task;
			} finally {
				applying = undefined;
			}
		},
		async close() {
			closing = true;
			await applying?.catch(() => undefined);
		},
	};
}

export type SettingsRuntimeGate = ReturnType<typeof createSettingsRuntimeGate>;

/** Read only durable supported-runtime facts, including paused/input-wait work. */
export function assertSettingsSessionIdle(context: AppServerContext): void {
	if (context.toolInvocationService?.hasPendingTerminalPersistenceCleanups?.())
		throw new SettingsServiceError(
			409,
			"A Session still owns tool cleanup work. Finish cleanup before applying settings.",
		);
	const busy = context.db.sqlite
		.prepare(`
		SELECT 1 AS busy WHERE
		 EXISTS (SELECT 1 FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')) OR
		 EXISTS (SELECT 1 FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')) OR
		 EXISTS (SELECT 1 FROM commands WHERE status IN ('accepted','queued')) OR
		 EXISTS (SELECT 1 FROM operations WHERE operation_status NOT IN ('finished','crashed'))
	`)
		.get();
	if (busy)
		throw new SettingsServiceError(
			409,
			"A Session has active or queued Captain, Agent, FlowRun, or tool work. Finish or stop that work before applying settings.",
		);
}

/** Terminal durable facts can precede a cancelled provider's final unwind. */
export async function waitForSettingsRuntimeIdle(
	work: Promise<unknown>,
	timeoutMs = 10_000,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new SettingsServiceError(
								409,
								"Runtime work is still finishing. Retry Apply after it settles.",
							),
						),
					timeoutMs,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
