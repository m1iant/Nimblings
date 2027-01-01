import type { SessionDbHandle } from "../../storage";
import { spawnTargetReservationDenial } from "../../storage";
import type { RuntimeSpawnTarget } from "../../storage";
export { TEAMMATE_RESERVED_BY_FLOW, TEAMMATE_NOT_BOUND_TO_GRAPH, TEAMMATE_SPAWN_FORBIDDEN_IN_GRAPH } from "../../storage";

export type TeammateSpawnTarget = RuntimeSpawnTarget;

/** Rechecked by single and atomic-batch spawn admission, inside the transaction that creates the child. */
export function teammateFlowRunReservationDenial(
	source: { sqlite: SessionDbHandle["sqlite"] },
	input: { turnId: string | undefined; target: TeammateSpawnTarget | undefined },
): { code: string; message: string } | undefined {
	return spawnTargetReservationDenial(source, input);
}
