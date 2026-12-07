import type { OrphanAsyncHostFacts } from "../../../../storage";

/**
 * What a host that finished its startup (recovery, startup deliveries, queue kick) holds, for `listOrphanAsyncSources`: the Flow
 * scheduler runs, the reminder timer is armed, no process and no child Turn is held. A test names only what differs.
 * `recovery` is the result of `recoverFreshSessionStartup` (only its two lists are read).
 */
export function hostFactsAfterStartup(
	recovery: { agentTurnIds: readonly string[]; flowRunIds: readonly string[] } = { agentTurnIds: [], flowRunIds: [] },
	over: Partial<OrphanAsyncHostFacts> = {},
): OrphanAsyncHostFacts {
	return {
		phase: "settled",
		recovery: { agentTurnIds: recovery.agentTurnIds, flowRunIds: recovery.flowRunIds },
		heldProcessRefs: new Set<string>(),
		flowSchedulerRunning: true,
		holdsChildTurn: () => false,
		reminderTimerArmed: true,
		...over,
	};
}
