/**
 * What an Agent Turn held by a pause keeps between letting go and Continue.
 *
 * A model call failure that came back while a pause held its Turn is kept per
 * runtime (keyed by the runtime's input) and applied once the Turn runs again
 * after Continue, so the Turn fails as it would have without the pause. An entry
 * lives only while its Turn can still be continued: forgetting the Turn's
 * execution, a terminal fence (Stop, Kill, interrupt, Flow cancel), the
 * runtime's stop and a sweep of ended Turns at each new entry all drop it.
 */
export type PausedTurnFailure = { code: string; message: string; retryable: boolean };

const failuresByOwner = new WeakMap<object, Map<string, PausedTurnFailure>>();
const ownersByRuntime = new WeakMap<object, object>();

function failuresFor(owner: object): Map<string, PausedTurnFailure> {
	let failures = failuresByOwner.get(owner);
	if (!failures) {
		failures = new Map();
		failuresByOwner.set(owner, failures);
	}
	return failures;
}

/** Links a runtime to the input its drains key their entries by, for the test reading below. */
export function registerPausedRoundFailureOwner(runtime: object, owner: object): void {
	ownersByRuntime.set(runtime, owner);
}

export function readPausedRoundFailure(owner: object, turnId: string): PausedTurnFailure | undefined {
	return failuresByOwner.get(owner)?.get(turnId);
}

/** Keeps a failure for a held Turn, first dropping entries whose Turns have ended. */
export function rememberPausedRoundFailure(owner: object, turnId: string, failure: PausedTurnFailure, ended: (turnId: string) => boolean): void {
	const failures = failuresFor(owner);
	for (const kept of [...failures.keys()]) if (ended(kept)) failures.delete(kept);
	failures.set(turnId, failure);
}

export function dropPausedRoundFailures(owner: object, turnIds: Iterable<string>): void {
	const failures = failuresByOwner.get(owner);
	if (!failures) return;
	for (const turnId of turnIds) failures.delete(turnId);
}

export function clearPausedRoundFailures(owner: object): void {
	failuresByOwner.get(owner)?.clear();
}

/** Test reading: the Turns that have a kept paused-round failure in this runtime. */
export function pausedRoundFailureTurnIds(runtime: object): string[] {
	const owner = ownersByRuntime.get(runtime);
	return owner ? [...(failuresByOwner.get(owner)?.keys() ?? [])] : [];
}

/** Thrown at a point that would start new work while a pause holds the Turn: the drain lets go instead. */
export class AgentTurnHeldByPauseError extends Error {
	constructor(turnId: string) {
		super(`agent_turn_held_by_pause: ${turnId}`);
		this.name = "AgentTurnHeldByPauseError";
	}
}
