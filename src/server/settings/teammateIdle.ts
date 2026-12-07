import type { GraphNode } from "../../graph";
import { graphBoundTeammateIds as storageGraphBoundTeammateIds, readTeammateBusyReasonsSync, type TeammateBusyReason, type TeammateIdleRuntime } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";

/**
 * App-layer "is this Teammate idle". The storage reader says what is
 * open in the database; whether the host still holds a process lives only in this host's memory, so this wrapper takes
 * that snapshot and passes it in. Flow admission, the dispatch exclusion and the Processes page read through here, so
 * they all see one answer.
 */

export type TeammateIdleReport = {
	teammate_id: string;
	idle: boolean;
	/** Every busy reason, none left out; empty when idle. */
	reasons: TeammateBusyReason[];
	/** `Teammate <id> is busy: ...` naming each reason with the ids to look at or stop; empty when idle. */
	text: string;
};

/** A compiled or draft graph: what binding needs of it. */
export type BoundTeammateGraph = {
	contract: { teammate_refs: ReadonlyArray<{ teammateId: string }> };
	nodes: readonly GraphNode[];
};

type IdleContext = Pick<AppServerContext, "db" | "shellProcessController">;

/**
 * The idle report of each given Teammate, in the order given (a repeated id once). Read it inside the transaction that
 * acts on the answer: the held-process snapshot is taken first, so a process released meanwhile only makes the answer
 * more cautious, never less.
 */
export function readTeammateIdleReports(context: IdleContext, teammateIds: readonly string[]): TeammateIdleReport[] {
	const ids = [...new Set(teammateIds)];
	const busy = readTeammateBusyReasonsSync(context.db, ids, teammateIdleRuntimeOf(context.shellProcessController));
	return ids.map((teammateId) => {
		const reasons = busy.get(teammateId) ?? [];
		return { teammate_id: teammateId, idle: reasons.length === 0, reasons, text: describeTeammateBusy(teammateId, reasons) };
	});
}

/** What only this host's memory knows: the processes it still holds. Read fresh on every check. */
export function teammateIdleRuntimeOf(controller: AppServerContext["shellProcessController"]): TeammateIdleRuntime {
	return { heldProcessRefs: new Set(controller?.heldProcessRefs?.() ?? []) };
}

export function describeTeammateBusy(teammateId: string, reasons: readonly TeammateBusyReason[]): string {
	if (reasons.length === 0) return "";
	return `Teammate ${teammateId} is busy: ${reasons.map((reason) => reason.description).join(" ")}`;
}

/**
 * The Teammates a graph binds, each once, in the order they first appear. A node's teammate_ref is what a run
 * executes as; the contract's refs are included too, so a ref no node uses yet is still checked. An AINode with no
 * Teammate (an anonymous one) binds nothing and is not checked.
 */
export const graphBoundTeammateIds = (graph: BoundTeammateGraph): string[] => storageGraphBoundTeammateIds(graph);
