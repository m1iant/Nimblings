export type ReplayAppServerRequestWorkTracker = {
	track(task: Promise<unknown>, cancel?: () => void): void;
	cancel(): void;
	seal(): void;
	waitForQuiescence(): Promise<void>;
};

export class ReplayAppServerListenerCloseError extends AggregateError {
	readonly listenerAndRequestsQuiesced: boolean;

	constructor(
		errors: readonly unknown[],
		listenerAndRequestsQuiesced: boolean,
	) {
		super(
			[...errors],
			"One or more replay HTTP listener resources failed to close.",
		);
		this.name = "ReplayAppServerListenerCloseError";
		this.listenerAndRequestsQuiesced = listenerAndRequestsQuiesced;
	}
}

export function createReplayAppServerRequestWorkTracker(): ReplayAppServerRequestWorkTracker {
	const active = new Map<Promise<unknown>, () => void>();
	let cancelled = false;
	let sealed = false;
	return Object.freeze({
		track(task, cancel = () => undefined) {
			if (sealed) {
				cancel();
				throw new Error(
					"Replay AppServer request work registration is closed.",
				);
			}
			if (cancelled) cancel();
			active.set(task, cancel);
			void task.then(
				() => active.delete(task),
				() => active.delete(task),
			);
		},
		cancel() {
			if (cancelled) return;
			cancelled = true;
			for (const cancel of active.values()) cancel();
		},
		seal() {
			sealed = true;
		},
		async waitForQuiescence() {
			while (active.size > 0) {
				const settled = [...active.keys()];
				await Promise.allSettled(settled);
				for (const task of settled) active.delete(task);
			}
		},
	});
}

/**
 * Replay-only listener/request registration barrier. The listener starts
 * closing before cancellation, and registration is sealed only after that
 * close settles. The post-seal join is the positive quiescence proof.
 */
export async function closeReplayAppServerRequestWork(input: {
	requestWork: ReplayAppServerRequestWorkTracker;
	closeListener(): Promise<unknown>;
}): Promise<void> {
	const outcome = await settleReplayAppServerRequestWork(input);
	throwReplayAppServerListenerCloseFailure(
		outcome.failures,
		outcome.listenerAndRequestsQuiesced,
	);
}

export async function settleReplayAppServerRequestWork(input: {
	requestWork: ReplayAppServerRequestWorkTracker;
	closeListener(): Promise<unknown>;
}): Promise<{
	failures: unknown[];
	listenerAndRequestsQuiesced: boolean;
}> {
	const failures: unknown[] = [];
	let listenerClose: Promise<unknown>;
	try {
		listenerClose = Promise.resolve(input.closeListener());
	} catch (error) {
		listenerClose = Promise.reject(error);
	}
	try {
		input.requestWork.cancel();
	} catch (error) {
		failures.push(error);
	}
	const firstJoin = await Promise.allSettled([
		Promise.resolve().then(() => input.requestWork.waitForQuiescence()),
	]);
	failures.push(...rejectedReasons(firstJoin));
	const listener = await Promise.allSettled([listenerClose]);
	failures.push(...rejectedReasons(listener));
	let registrationSealed = false;
	try {
		input.requestWork.seal();
		registrationSealed = true;
	} catch (error) {
		failures.push(error);
	}
	const finalJoin = await Promise.allSettled([
		Promise.resolve().then(() => input.requestWork.waitForQuiescence()),
	]);
	failures.push(...rejectedReasons(finalJoin));
	return {
		failures,
		listenerAndRequestsQuiesced:
			listener[0]?.status === "fulfilled" &&
			registrationSealed &&
			finalJoin[0]?.status === "fulfilled",
	};
}

export function throwReplayAppServerListenerCloseFailure(
	failures: readonly unknown[],
	listenerAndRequestsQuiesced: boolean,
): void {
	if (failures.length === 0) return;
	throw new ReplayAppServerListenerCloseError(
		failures,
		listenerAndRequestsQuiesced,
	);
}

function rejectedReasons(
	results: readonly PromiseSettledResult<unknown>[],
): unknown[] {
	return results
		.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		)
		.map((result) => result.reason);
}
