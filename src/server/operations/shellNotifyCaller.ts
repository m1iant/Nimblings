import type { ToolExecutionContext } from "../../tools";
import type { SessionDbHandle, StorageReader } from "../../storage";
import { backgroundShellDenial } from "../../execution";
import { namedToolCallerAllowed } from "../../storage";

/**
 * Whether the call was made by a named Agent outside any graph node: Captain, or a named Teammate whose Turn is not a node visit.
 * These are the callers of reminder, agent.stop and shell.stop. A graph node's Turn
 * (also a sub-Agent of a node), a Nimbling and a call with no known Turn are not.
 */
export function shellCallerIsNamedAgent(db: StorageReader, context: ToolExecutionContext): boolean {
	return namedToolCallerAllowed(db, context.provenance.turn_id);
}

/** The refusal for a background command (mode "background") from a graph node, a Nimbling, or a Teammate chatting while a Flow runs. */
export function shellBackgroundDenial(db: StorageReader, context: ToolExecutionContext, what: "background_command" | "handback" = "background_command"): { code: string; message: string } | undefined {
	return backgroundShellDenial(db, { surface: context.surface, turnId: context.provenance.turn_id, actorId: context.provenance.actor_id }, what);
}
