/** Explicit author-only test capabilities. No provider, route or normal startup imports these. */
import type { SessionDbHandle } from "../../../../storage";
import type { AppServerContext } from "../../../../server/bootstrap/contextTypes";
import { ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import type { StartupRecoveryResult } from "../../../../storage/sessions/startupRecovery";
import { AuthorCheckpointError, assertAuthorCheckpointQuiet, type AuthorCheckpointTakeover, type AuthorCheckpointClaims } from "./authorCheckpointState";

export function checkpointTakeoverClaims(items: readonly AuthorCheckpointTakeover[], sessionId: string): AuthorCheckpointClaims {
	const own = items.filter(item => item.session_id === sessionId);
	return { process_refs: new Set(own.flatMap(item => item.kind === "shell" ? [item.process_ref] : [])),
		turn_ids: new Set(own.flatMap(item => item.kind !== "shell" ? [item.turn_id] : [])) };
}

export async function freezeAuthorCheckpointTakeovers(input: {
	dbs: readonly SessionDbHandle[]; supervisors: readonly ShellProcessSupervisor[]; parked_turn_ids: ReadonlySet<string>;
}): Promise<AuthorCheckpointTakeover[]> {
	const result: AuthorCheckpointTakeover[] = [];
	for (const db of input.dbs) {
		const shells = db.sqlite.prepare("SELECT s.process_ref,s.origin_tool_invocation_id FROM shell_processes s JOIN operations o ON o.operation_id=s.process_ref WHERE o.operation_status NOT IN ('finished','crashed')").all() as { process_ref: string; origin_tool_invocation_id: string }[];
		for (const row of shells) {
			const owner = input.supervisors.find(supervisor => ["running", "ready"].includes(supervisor.snapshot(row.process_ref)?.status ?? ""));
			if (!owner) throw new AuthorCheckpointError("checkpoint_takeover_unowned", `The Shell is not owned by this test host：${row.process_ref}; ${JSON.stringify(input.supervisors.map(s => s.listHeldProcessRefs().map(ref => s.snapshot(ref))))}`);
			result.push({ ...await owner.freezeForCheckpoint(row.process_ref), session_id: db.session.session_id, tool_invocation_id: row.origin_tool_invocation_id });
		}
		const turns = db.sqlite.prepare(`SELECT t.turn_id,t.actor_id,t.conversation_id,a.actor_kind,s.agent_spawn_id
		 FROM turns t JOIN actors a ON a.actor_id=t.actor_id LEFT JOIN agent_spawns s ON s.child_turn_id=t.turn_id
		 WHERE t.status NOT IN ('completed','failed','cancelled','interrupted')`).all() as { turn_id: string; actor_id: string; conversation_id: string; actor_kind: string; agent_spawn_id: string | null }[];
		for (const turn of turns) {
			if (!input.parked_turn_ids.has(turn.turn_id)) throw new AuthorCheckpointError("checkpoint_turn_active", `The turn is not between model calls：${turn.turn_id}`);
			if (!db.sqlite.prepare("SELECT 1 FROM model_calls WHERE turn_id=? LIMIT 1").get(turn.turn_id)) throw new AuthorCheckpointError("checkpoint_turn_active", "The background turn has not completed its first model call");
			if (turn.actor_kind !== "captain" && (!turn.agent_spawn_id || !db.sqlite.prepare("SELECT 1 FROM agent_spawns WHERE agent_spawn_id=? AND mode='background'").get(turn.agent_spawn_id)))
				throw new AuthorCheckpointError("checkpoint_turn_active", "Takeover supports Captain between model calls and background Agents, not foreground Agents");
			result.push({ kind: turn.actor_kind === "captain" ? "captain" : "agent", session_id: db.session.session_id,
				turn_id: turn.turn_id, actor_id: turn.actor_id, conversation_id: turn.conversation_id,
				...(turn.agent_spawn_id ? { agent_spawn_id: turn.agent_spawn_id } : {}) });
		}
		assertAuthorCheckpointQuiet(db, checkpointTakeoverClaims(result, db.session.session_id));
	}
	return result;
}

/** Runs only through StartNimblingsServerInput.testCheckpointTakeover, before ordinary recovery. */
export async function reattachAuthorCheckpointTakeovers(input: {
	sessionId: string; db: SessionDbHandle; context: AppServerContext; items: readonly AuthorCheckpointTakeover[];
}): Promise<StartupRecoveryResult | undefined> {
	const items = input.items.filter(item => item.session_id === input.sessionId);
	if (!items.length) return undefined;
	const claims = checkpointTakeoverClaims(items, input.sessionId);
	// This is a complete capability claim: every other live/owed fact still fails the normal checker.
	assertAuthorCheckpointQuiet(input.db, claims);
	const epochs = input.db.sqlite.prepare("SELECT close_started_event_seq FROM session_runtime_epochs WHERE ended_event_seq IS NULL").all() as { close_started_event_seq: number | null }[];
	if (epochs.length !== 1 || epochs[0]!.close_started_event_seq !== null) throw new Error("Checkpoint continuation requires one still-open, non-closing source epoch.");
	const supervisor = input.context.shellProcessSnapshotSource;
	if (!(supervisor instanceof ShellProcessSupervisor)) throw new Error("Test checkpoint requires the exact native Shell supervisor.");
	for (const item of items) {
		if (item.kind === "shell") {
			for (const [pid, target] of [[item.previous_pid, "process"], [-item.previous_pid, "process group"]] as const) {
				try { process.kill(pid, 0); throw new Error(`Checkpoint source ${target} is still alive; takeover refused.`); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
			}
			const source = input.db.sqlite.prepare("SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?").get(item.process_ref) as { origin_tool_invocation_id: string } | undefined;
			if (source?.origin_tool_invocation_id !== item.tool_invocation_id) throw new Error("Checkpoint Shell ownership changed.");
			const started = await supervisor.startAsync(item.input, { processRef: item.process_ref, testCheckpoint: item });
			if (!["running", "ready"].includes(started.status)) throw new Error(`Checkpoint Shell did not restart: ${item.process_ref}: ${started.error?.message}`);
		} else {
			const turn = input.db.sqlite.prepare("SELECT actor_id,conversation_id FROM turns WHERE turn_id=?").get(item.turn_id) as { actor_id: string; conversation_id: string } | undefined;
			if (turn?.actor_id !== item.actor_id || turn.conversation_id !== item.conversation_id) throw new Error("Checkpoint Turn ownership changed.");
			if (item.kind === "agent" && !input.db.sqlite.prepare("SELECT 1 FROM agent_spawns WHERE agent_spawn_id=? AND child_turn_id=? AND mode='background'").get(item.agent_spawn_id!, item.turn_id)) throw new Error("Checkpoint background Agent spawn ownership changed.");
		}
	}
	return { observedAt: new Date().toISOString(), crashedOperationIds: [], interruptedTurnIds: [], interruptedNodeRunIds: [],
		interruptedFlowRunIds: [], captainTurnIds: items.flatMap(item => item.kind === "captain" ? [item.turn_id] : []),
		agentTurnIds: items.flatMap(item => item.kind === "agent" ? [item.turn_id] : []), flowRunIds: [], waitingInputRequestIds: [], removedArtifactStagingPaths: [] };
}
