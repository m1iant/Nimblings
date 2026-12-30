import { END_RECORD_PENDING_NOTE, pendingEndConfirmation, reconcileTerminalScratchScopes, stopShellProcessRecordingFacts, writePendingEndConfirmation, type FlowRunShellProcessController } from "../../execution";
import { stopSpawnTargetAllowed, cancelAgentSpawnNotifyChild, readSpawnChildStopFencedShellRefsSync, type SessionDbHandle } from "../../storage";
import type { AgentStopOutcome, AgentStopToolCapabilities, ScratchDirectoryManager } from "../../tools";
import { shellCallerIsNamedAgent } from "../operations/shellNotifyCaller";

/**
 * tool:agent.stop for a named Agent outside any graph (Captain or a Teammate): stop
 * exactly one background spawn, by its spawn id. Allowed when the caller is Captain or a named Teammate outside any graph node, the spawn is
 * in this Session, it was started with mode background, and it was started by Captain or by a named Teammate outside any graph
 * node: the caller's own, or another's (the owner stays the one who started it and still gets the "was stopped" notice). The Turn's
 * terminal event records who stopped it: Captain, or the Teammate with its actor and Teammate id. Knowing an id is not enough to stop a
 * Flow's Agent, a Nimbling's or an ordinary Agent's spawn, or a foreground spawn's child. The stop reuses the one that the page's Stop uses (the child Turn and what it owns are
 * fenced in one transaction; other work of the same Agent is untouched), then aborts the provider calls the fence ended. The "was
 * stopped" notice is the ordinary spawn notice of the cancelled round, delivered once; this tool writes no notice of its own.
 *
 * Ending the round and ending the background commands it started are two things. The round ends in the one fence transaction; a
 * command is ended by the host afterwards, and may stay held (the controller cannot stop it). That is not a clean stop: the
 * answer lists the commands left (`unsettled_process_refs`), the failure is recorded as for any other cleanup (so Processes lists
 * the process as a Stop that failed and may be asked again, and the Teammate is busy until it is settled), and a second Stop of
 * the same round does not answer "already ended" while a command of it is still held: it asks the host again.
 */

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

type SpawnRow = {
	mode: string;
	child_turn_id: string;
	child_actor_id: string;
	child_status: string;
	caller_conversation_id: string;
	caller_actor_kind: string | null;
	caller_node_run_id: string | null;
};

type NotifySpawnStopDeps = {
	db: () => SessionDbHandle;
	abortFencedTurns: (turnIds: readonly string[]) => void;
	shellProcessController: () => FlowRunShellProcessController | undefined;
	scratchManager?: () => ScratchDirectoryManager | undefined;
	/** Test seam; defaults to the storage fence. */
	cancelChild?: typeof cancelAgentSpawnNotifyChild;
	/** Test seam for the stop's timestamp; defaults to the real clock. */
	now?: () => string;
};

export function createCaptainStopCapabilities(deps: NotifySpawnStopDeps): AgentStopToolCapabilities {
	return {
		callerIsNamedAgent: (context) => shellCallerIsNamedAgent(deps.db(), context),
		async stop(input, context): Promise<AgentStopOutcome> {
			const db = deps.db();
			const callerTurnId = context.provenance.turn_id;
			const caller = callerTurnId
				? db.sqlite.prepare(`SELECT actor.actor_id AS actor_id, actor.actor_kind AS actor_kind, actor.teammate_id AS teammate_id FROM turns turn_row
					JOIN conversations conversation ON conversation.conversation_id=turn_row.conversation_id
					JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE turn_row.turn_id=?`).get(callerTurnId) as { actor_id: string; actor_kind: string; teammate_id: string | null } | undefined
				: undefined;
			const stoppedBy: NotifyStopper = caller?.actor_kind === "teammate" && caller.teammate_id
				? { kind: "teammate", actor_id: caller.actor_id, teammate_id: caller.teammate_id }
				: { kind: "captain" };
			// A spawn Captain or a named Teammate started outside any graph node, the caller's own or another's. A spawn made inside a node
			// belongs to the Flow, and an ordinary Agent's or a Nimbling's spawn is not theirs to stop.
			return stopNotifySpawn(deps, input.agent_spawn_id, stoppedBy, (spawn) => Boolean(caller) && stopSpawnTargetAllowed(spawn),
				" A foreground spawn ends when its result returns; if earlier work needs stopping from inside a graph node, report it in your result to whoever started you or the user.");
		},
	};
}

/** Who is recorded as having stopped a spawn: Captain, the user (the page) or a named Teammate. */
type NotifyStopper = { kind: "captain" } | { kind: "user" } | { kind: "teammate"; actor_id: string; teammate_id: string };

/**
 * The one stop both Captain's agent.stop and the page's Stop use. `mayStop` says whose spawn this may be stopped by the caller;
 * `stoppedBy` is written on the child Turn's terminal event. Order of answers: unknown id, not allowed, wait spawn, already ended
 * (nothing is written), stopped.
 */
export async function stopNotifySpawn(
	deps: NotifySpawnStopDeps,
	agentSpawnId: string,
	stoppedBy: NotifyStopper,
	mayStop: (spawn: SpawnRow) => boolean,
	modelRefusalAdvice = "",
): Promise<AgentStopOutcome> {
	const db = deps.db();
	const spawn = db.sqlite.prepare(`
		SELECT spawn.mode, spawn.child_turn_id, child.actor_id AS child_actor_id, child.status AS child_status,
		       caller.conversation_id AS caller_conversation_id, caller_actor.actor_kind AS caller_actor_kind,
		       caller.node_run_id AS caller_node_run_id
		FROM agent_spawns spawn
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		LEFT JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		WHERE spawn.agent_spawn_id=?
	`).get(agentSpawnId) as SpawnRow | undefined;
	if (!spawn)
		return refused("agent_spawn_not_found", `No spawn ${agentSpawnId} in this Session. Pass the agent_spawn_id an agent.spawn call returned.`);
	// The checks above read, the stop below re-checks inside its transaction: a spawn that ended in between comes back
	// as already_terminal, so the gap cannot stop something it should not.
	if (!mayStop(spawn))
		return refused("agent_stop_forbidden", `Spawn ${agentSpawnId} was not started by Captain or by a Teammate outside a graph node, so it cannot be stopped here.${modelRefusalAdvice}`);
	if (spawn.mode !== "background")
		return refused("agent_stop_requires_background", `Spawn ${agentSpawnId} was started in the foreground: its result is that call's result and it cannot be stopped here.${modelRefusalAdvice}`);
	const base = { agent_spawn_id: agentSpawnId, child_turn_id: spawn.child_turn_id, child_actor_id: spawn.child_actor_id };
	if (TERMINAL.has(spawn.child_status)) return await alreadyEnded(deps, base, spawn.child_status);
	const cancelled = (deps.cancelChild ?? cancelAgentSpawnNotifyChild)(db, { agent_spawn_id: agentSpawnId, stopped_by: stoppedBy, ...(deps.now ? { terminal_at: deps.now() } : {}) });
	if (cancelled.kind === "already_terminal") {
		// It ended between the read and the stop; report how it really ended.
		const now = db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(spawn.child_turn_id) as { status: string };
		return await alreadyEnded(deps, base, now.status);
	}
	deps.abortFencedTurns(cancelled.turn_ids);
	// The fence recorded the stopped Turns' background commands as cancelled; end the real processes too (same reason as
	// Interrupt, so no "command ended" notice is owed for them).
	const cleanup = await endHeldProcesses(deps, cancelled.shell_process_refs, "fresh");
	reconcileTerminalScratchScopes(deps.db(), deps.scratchManager?.());
	return { status: "stopped", ...base, child_status: "cancelled", ...cleanupFields(cleanup) };
}

type Base = { agent_spawn_id: string; child_turn_id: string; child_actor_id: string };

/**
 * The round had already ended. Commands an earlier stop of it left held are still its work to clean up: ask the host again,
 * and only answer with the plain "already ended" when nothing is held.
 */
async function alreadyEnded(deps: NotifySpawnStopDeps, base: Base, childStatus: string): Promise<AgentStopOutcome> {
	const refs = readSpawnChildStopFencedShellRefsSync(deps.db(), base.agent_spawn_id);
	const cleanup = refs.length ? await endHeldProcesses(deps, refs, "retry") : { ended: [], unsettled: [] };
	return { status: "already_terminal", ...base, child_status: childStatus, ...cleanupFields(cleanup, "retry") };
}

type Cleanup = { ended: string[]; unsettled: string[]; /** Stopped by the host, but the end record is not written: also in `unsettled`, told apart in the note. */ recordPending?: string[]; /** Part of `ended`: only the missing end record was written, nothing was stopped again. */ recordWritten?: string[] };

function cleanupFields(cleanup: Cleanup, mode: "fresh" | "retry" = "fresh") {
	return {
		...(cleanup.unsettled.length ? { unsettled_process_refs: cleanup.unsettled, note: unsettledNote(cleanup) } : {}),
		...(cleanup.recordPending?.length ? { record_pending_process_refs: cleanup.recordPending } : {}),
		...(mode === "retry" && cleanup.ended.some((ref) => !cleanup.recordWritten?.includes(ref)) ? { retried_process_refs: cleanup.ended.filter((ref) => !cleanup.recordWritten?.includes(ref)) } : {}),
		...(cleanup.recordWritten?.length ? { record_written_process_refs: cleanup.recordWritten } : {}),
	};
}

function unsettledNote(cleanup: Cleanup): string {
	const pending = cleanup.recordPending ?? [];
	const open = cleanup.unsettled.filter((ref) => !pending.includes(ref));
	const parts: string[] = [];
	if (open.length) parts.push(`Still held by the host (stopping the Agent again retries the stop): ${open.join(", ")}.`);
	if (pending.length) parts.push(`${END_RECORD_PENDING_NOTE.replace(/\.$/u, "")}: ${pending.join(", ")}. Stopping the Agent again only writes the record for ${pending.length === 1 ? "it" : "them"}; no signal is sent for ${pending.length === 1 ? "it" : "them"}.`);
	return parts.join(" ");
}

/**
 * Ends the processes of a stopped round that the host holds. `fresh`: just fenced by this stop, so with no controller they are
 * unconfirmed; one the host no longer holds has nothing left to stop. `retry`: only what the host still holds is asked again.
 * Each stop keeps the facts the page reads (under way, failed and askable again).
 */
async function endHeldProcesses(deps: NotifySpawnStopDeps, refs: readonly string[], mode: "fresh" | "retry"): Promise<Cleanup> {
	const controller = deps.shellProcessController();
	const result: Cleanup = { ended: [], unsettled: [], recordPending: [], recordWritten: [] };
	for (const ref of refs) {
		try {
			// Stopped by this host earlier, only its end record was missing: write the record, send no signal.
			if (pendingEndConfirmation(ref) !== undefined) {
				if (writePendingEndConfirmation(deps.db(), ref, deps.now?.() ?? new Date().toISOString()) === "written") { result.ended.push(ref); result.recordWritten!.push(ref); }
				else { result.unsettled.push(ref); result.recordPending!.push(ref); }
				continue;
			}
			if (!controller) {
				if (mode === "fresh") result.unsettled.push(ref);
				continue;
			}
			// The runtime no longer holds it (already exited, or from before a restart): nothing to stop here.
			if (!controller.snapshot?.(ref)) continue;
			const stopped = await stopShellProcessRecordingFacts(controller, ref, "turn_interrupted", deps.now?.() ?? new Date().toISOString(), deps.db());
			if (stopped.kind === "terminal" && stopped.confirmation_write_failed !== undefined) { result.unsettled.push(ref); result.recordPending!.push(ref); }
			else (stopped.kind === "terminal" ? result.ended : result.unsettled).push(ref);
		} catch {
			result.unsettled.push(ref);
		}
	}
	return result;
}

function refused(code: "agent_spawn_not_found" | "agent_stop_forbidden" | "agent_stop_requires_background", message: string): AgentStopOutcome {
	return { status: "refused", code, message };
}
