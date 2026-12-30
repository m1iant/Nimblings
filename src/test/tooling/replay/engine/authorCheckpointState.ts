/** Author-only state. No live handle, Promise or process can cross this boundary. */
import { Database } from "bun:sqlite";
import { type SessionDbHandle } from "../../../../storage";
import { readCommandQueueStateSync } from "../../../../storage/commands/commandQueueState";
import { readReopenOwedNoticeItems } from "../../../../storage/reopening/reopenReportFacts";
import { countOpenReopenReportItemsSync } from "../../../../storage/reopening/reopenReportReader";
import { pendingStopSummaryActionIdsSync, readSessionKillInProgressSync } from "../../../../storage/sessions/sessionStopDeferral";
import { readSessionExecutionStateSync } from "../../../../storage/sessions/sessionExecutionControl";
import { readOpenDetachedShellCalls } from "../../../../storage/operations/toolDetachmentFactOwner";
import { initializeReplayLedger } from "./replayLedger";
import type { CapturedReplayRequest } from "./replayRequestExport";
import type { WaitEvidence } from "./waitObserver";
import type { LoadedScenarioInput } from "./scenarioInput";
import type { TriggerSourceCheckpointState } from "./triggerSourceCompat";
import type { ShellProcessCheckpoint } from "../../../../tools/shell/processSupervisor";

export type AuthorCheckpointTakeover =
	| (ShellProcessCheckpoint & { session_id: string; tool_invocation_id: string })
	| { kind: "agent" | "captain"; session_id: string; turn_id: string; actor_id: string; conversation_id: string; agent_spawn_id?: string };
export type AuthorCheckpointClaims = { process_refs: ReadonlySet<string>; turn_ids: ReadonlySet<string> };

export type AuthorCheckpointOption =
	| { kind: "save"; directory: string; after_responses: number; after_action_id?: string; allow_takeover?: boolean }
	| { kind: "resume"; directory: string };
export type AuthorCheckpointActionState = {
	current_action_id?: string;
	pending_captain_command?: { action_id: string; admission: Record<string, unknown>; client_command_id?: string };
	session_id?: string;
	graph_states: [string, { binding_id: string; graph_id: string; graph_preview_id?: string; graph_version_id?: string; flow_run_id?: string }][];
	preview_hashes: [string, string][];
	preview_requesters: [string, { actor_id: string; conversation_id?: string; turn_id?: string }][];
	/** Fresh confirmation whose automatic page Run has not yet been consumed. */
	pending_paired_runs?: [string, string][];
	pending_captain_previews: string[];
	executed: string[];
	observations: WaitEvidence[];
};
export type AuthorCheckpointState = {
	actions: AuthorCheckpointActionState;
	trigger: TriggerSourceCheckpointState | null;
	wrapper: Record<string, unknown>;
	requests: readonly CapturedReplayRequest[];
	takeovers?: AuthorCheckpointTakeover[];
};
export class AuthorCheckpointError extends Error {
	constructor(readonly code: string, message: string) { super(message); this.name = "AuthorCheckpointError"; }
}
export class AuthorCheckpointBoundary extends Error {
	constructor(readonly state: AuthorCheckpointState) { super("Author checkpoint action boundary"); }
}
export function checkpointProgress(path: string) {
	const db = new Database(path, { readonly: true });
	try {
		return db.query("SELECT e.* FROM replay_response_entries e JOIN replay_model_call_routes r ON r.response_entry_id=e.entry_id WHERE e.state NOT IN ('available','claimed') ORDER BY r.product_terminal_event_seq").all() as Array<Record<string, unknown> & { entry_id: string; channel_id: string; turn_ordinal: number; call_ordinal: number }>;
	} finally { db.close(); }
}
export function assertAuthorCheckpointLedgerQuiet(path: string): void {
	const db = new Database(path, { readonly: true });
	try {
		const entries = db.query("SELECT entry_id,state FROM replay_response_entries WHERE state NOT IN ('available','completed')").all();
		const routes = db.query("SELECT model_call_id,route_status,terminal_status FROM replay_model_call_routes WHERE route_status<>'matched' OR terminal_status<>'completed'").all();
		if (entries.length || routes.length) throw new AuthorCheckpointError("checkpoint_ledger_unsettled", `Response claims or model calls have not settled successfully: ${JSON.stringify({entries,routes})}`);
	} finally { db.close(); }
}
export function assertAuthorCheckpointQuiet(db: SessionDbHandle, claims?: AuthorCheckpointClaims): void {
	const refuse = (code: string, label: string, facts: unknown) => {
		throw new AuthorCheckpointError(code, `${label}: ${JSON.stringify(facts)}`);
	};
	const query = (sql: string) => db.sqlite.prepare(sql).all();
	const turns = query("SELECT turn_id,status FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')")
		.filter(row => !claims?.turn_ids.has((row as { turn_id: string }).turn_id));
	if (turns.length) refuse("checkpoint_turn_active", "Cannot checkpoint an unfinished turn", turns);
	const shells = query("SELECT s.process_ref,o.operation_status,json_extract(s.diagnostics_json,'$.status') AS stop_status FROM shell_processes s JOIN operations o ON o.operation_id=s.process_ref WHERE o.operation_status NOT IN ('finished','crashed') OR (json_extract(s.diagnostics_json,'$.status')='stop_requested' AND NOT EXISTS(SELECT 1 FROM events e WHERE e.operation_id=s.process_ref AND e.event_type='shell_process.end_confirmed'))")
		.filter(row => { const shell = row as { process_ref: string; stop_status: string }; return shell.stop_status === "stop_requested" || !claims?.process_refs.has(shell.process_ref); });
	if (shells.length) refuse("checkpoint_background_shell_active", "Cannot checkpoint an unfinished background Shell", shells);
	const detached = readOpenDetachedShellCalls(db);
	if (detached.length) refuse("checkpoint_background_shell_active", "A detached tool is unfinished", detached);
	const operations = query("SELECT operation_id,operation_status FROM operations WHERE operation_status NOT IN ('finished','crashed')")
		.filter(row => !claims?.process_refs.has((row as { operation_id: string }).operation_id));
	if (operations.length) refuse("checkpoint_operation_active", "A model or tool call is in flight", operations);
	const agents = query("SELECT s.agent_spawn_id,t.turn_id,t.status,v.result_item_id FROM agent_spawns s JOIN turns t ON t.turn_id=s.child_turn_id JOIN tool_invocations v ON v.tool_invocation_id=s.agent_spawn_id WHERE t.status NOT IN ('completed','failed','cancelled','interrupted') OR v.result_item_id IS NULL")
		.filter(row => { const agent = row as { turn_id: string; result_item_id: string | null }; return !agent.result_item_id || !claims?.turn_ids.has(agent.turn_id); });
	if (agents.length) refuse("checkpoint_agent_active", "A background Agent has not handed back", agents);
	const reminders = query("SELECT reminder_id FROM reminders WHERE outcome IS NULL");
	if (reminders.length) refuse("checkpoint_reminder_active", "A reminder subscription is active", reminders);
	const flowRuns = query("SELECT flow_run_id,status FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')");
	if (flowRuns.length) refuse("checkpoint_flow_active", "The Flow is unfinished (paused Flows cannot be checkpointed)", flowRuns);
	const nodes = query("SELECT node_run_id,status FROM node_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted','skipped')");
	if (nodes.length) refuse("checkpoint_flow_active", "A node is unfinished", nodes);
	const questions = query("SELECT input_request_id FROM input_requests WHERE status='pending'");
	if (questions.length) refuse("checkpoint_input_pending", "A questionnaire is unanswered", questions);
	for (const row of query("SELECT DISTINCT queue_scope FROM commands") as { queue_scope: string }[]) {
		const queue = readCommandQueueStateSync(db, row.queue_scope);
		if (queue.held) refuse("checkpoint_queue_held", "The queue is on Hold", queue);
	}
	const commands = query("SELECT command_id,command_type FROM commands WHERE status='queued'");
	if (commands.length) refuse("checkpoint_command_queued", "Commands are still queued", commands);
	const notices = readReopenOwedNoticeItems(db);
	if (notices.length) refuse("checkpoint_notice_owed", "Notices are owed (including exhausted notices not yet accounted for)", notices);
	for (const row of query("SELECT conversation_id FROM conversations") as { conversation_id: string }[]) {
		const owed = pendingStopSummaryActionIdsSync(db, row.conversation_id);
		if (owed.length) refuse("checkpoint_notice_owed", "A Stop summary is owed", owed);
	}
	const kill = readSessionKillInProgressSync(db);
	if (kill) refuse("checkpoint_cleanup_pending", "Kill cleanup is incomplete", kill);
	const cleanup = query("SELECT s.step_id,s.step_key,s.result FROM session_stop_action_steps s WHERE s.result IN ('failed','unknown_after_restart') AND NOT EXISTS(SELECT 1 FROM session_stop_action_steps newer WHERE newer.stop_action_id=s.stop_action_id AND newer.step_key=s.step_key AND newer.attempt>s.attempt) AND NOT EXISTS(SELECT 1 FROM events e WHERE e.operation_id=substr(s.step_key,9) AND e.event_type='shell_process.end_confirmed')");
	if (cleanup.length) refuse("checkpoint_cleanup_pending", "Cleanup items remain failed or unknown", cleanup);
	const execution = readSessionExecutionStateSync(db);
	if (execution.status !== "running") refuse("checkpoint_session_paused", "The Session has not been released", execution);
	if (countOpenReopenReportItemsSync(db)) refuse("checkpoint_reopen_pending", "The reopen report has unresolved items", true);
}

/** Fork tooling evidence, never product events. initialize creates current suffix declarations;
 * the unchanged prefix remains backed by the same real ModelCalls in the copied product DB. */
export function forkAuthorCheckpointLedger(input: {
	source: string; destination: string; run_id: string; scenario: LoadedScenarioInput;
}): string {
	const fresh = initializeReplayLedger({ artifact_path: input.destination, run_id: input.run_id, scenario_input: input.scenario });
	fresh.close();
	const old = new Database(input.source, { readonly: true });
	const next = new Database(input.destination);
	try {
		const sourceRun = old.query("SELECT run_id FROM replay_runs").get() as { run_id: string };
		next.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON");
		for (const row of old.query("SELECT * FROM replay_response_entries WHERE state<>'available'").all() as Record<string, unknown>[]) {
			const result = next.query("UPDATE replay_response_entries SET state=?,claimed_at=?,terminal_at=?,failure_code=? WHERE run_id=? AND entry_id=? AND response_json=?")
				.run(row.state as string, row.claimed_at as string, row.terminal_at as string, row.failure_code as string | null, input.run_id, row.entry_id as string, row.response_json as string);
			if (result.changes !== 1) throw new AuthorCheckpointError("checkpoint_prefix_mismatch", "The consumed response prefix changed; create a fresh checkpoint from the start");
		}
		for (const row of old.query("SELECT * FROM replay_channels WHERE status<>'declared'").all() as Record<string, unknown>[]) {
			next.query("UPDATE replay_channels SET status=?,failure_code=?,verified_at=? WHERE run_id=? AND channel_id=?")
				.run(row.status as string, row.failure_code as string | null, row.verified_at as string | null, input.run_id, row.channel_id as string);
		}
		for (const row of old.query("SELECT * FROM replay_model_call_routes ORDER BY model_call_created_event_seq").all() as Record<string, unknown>[]) {
			const keys = Object.keys(row);
			next.query(`INSERT INTO replay_model_call_routes (${keys.map(k => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
				.run(...keys.map(k => (k === "run_id" ? input.run_id : row[k]) as string | number | null));
		}
		next.exec("COMMIT");
		return sourceRun.run_id;
	} catch (error) { if (next.inTransaction) next.exec("ROLLBACK"); throw error; }
	finally { old.close(); next.close(); }
}
