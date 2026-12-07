import type { SessionDbHandle } from "../../../../storage";
import { resolveScenarioToolInvocation } from "../engine/modelCallChannelResolver";
import { isScenarioToolCoordinate } from "../engine/scenarioAsyncContracts";
import type { LoadedScenarioInput } from "../engine/scenarioInput";
import type { BusyTeammateFacts } from "./scenarioBusyTeammateChecks";

export type BusyBoundary = {
	flow_ids: string[]; event_seq: number;
	processes: { process_ref: string; operation_status: string }[];
};
export type BusyBoundaries = Map<string, { before?: BusyBoundary; after?: BusyBoundary }>;
type Source = { sqlite: { prepare(sql: string): { all(): unknown[]; get(): unknown } } };

/** Run only against this attempt's database, while its writer is alive. */
export function readBusyBoundary(db: Source): BusyBoundary {
	return {
		flow_ids: (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").all() as { flow_run_id: string }[]).map(row => row.flow_run_id),
		event_seq: (db.sqlite.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq FROM events").get() as { seq: number }).seq,
		processes: db.sqlite.prepare("SELECT process.process_ref,operation.operation_status FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref").all() as BusyBoundary["processes"],
	};
}

/** Resolve the recorded tool source, then read its actual stop and notice history. */
export function readBusyTeammateFacts(
	db: SessionDbHandle, scenario: LoadedScenarioInput, boundaries: BusyBoundaries,
	receipts: readonly (Pick<BusyTeammateFacts["rejections"][number], "code" | "visible_message" | "blockers"> & { action_id: string })[],
): BusyTeammateFacts {
	const action = scenario.scenario.actions.find(row => row.action_id === "wait-busy-background");
	if (!action || action.wait_for.kind !== "tool.status" || !isScenarioToolCoordinate(action.wait_for.source)) throw new Error("Busy story needs its exact background Shell source.");
	const tool = resolveScenarioToolInvocation(db, scenario, action.wait_for.source);
	if (tool.tool_id !== "tool:shell.exec") throw new Error("Busy story source is not shell.exec.");
	const process = db.sqlite.prepare(`SELECT shell.process_ref,shell.diagnostics_json,actor.teammate_id FROM shell_processes shell
		JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns turn ON turn.turn_id=call.turn_id
		JOIN actors actor ON actor.actor_id=turn.actor_id WHERE shell.origin_tool_invocation_id=?`).get(tool.tool_invocation_id) as { process_ref: string; diagnostics_json: string; teammate_id: string } | null;
	if (!process) throw new Error("Busy story source has no managed process.");
	const diagnostics = JSON.parse(process.diagnostics_json ?? "{}");
	const seq = (sql: string, ...params: string[]) => (db.sqlite.prepare(sql).get(...params) as { seq: number } | null)?.seq ?? NaN;
	const event = (type: string, id: string) => seq("SELECT MIN(event_seq) AS seq FROM events WHERE event_type=? AND (subject_id=? OR operation_id=?)", type, id, id);
	const confirmation = db.sqlite.prepare("SELECT payload_json FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed' ORDER BY event_seq LIMIT 1").get(process.process_ref) as { payload_json: string } | null;
	const stopped = confirmation && JSON.parse(confirmation.payload_json).reason === "stop_succeeded";
	const by = diagnostics.stopped_by_agent;
	const notices = db.sqlite.prepare(`SELECT delivery.notice_id,item.item_id,item.item_kind,item.producer_turn_id,turn.turn_id,turn.status,actor.teammate_id
		FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id
		LEFT JOIN turns turn ON turn.turn_id=item.producer_turn_id OR turn.input_item_id=item.item_id
		LEFT JOIN actors actor ON actor.actor_id=turn.actor_id
		WHERE delivery.notice_id=? ORDER BY delivery.delivery_id`).all(`shell_exit_${tool.tool_invocation_id}`) as { notice_id: string; item_id: string; item_kind: "system" | "user_input"; turn_id: string | null; status: string | null; teammate_id: string | null }[];
	const interruption = boundaries.get("editor-interrupt")?.after;
	return {
		rejections: receipts.map(receipt => {
			const boundary = boundaries.get(receipt.action_id);
			if (!boundary?.before || !boundary.after) throw new Error("Busy refusal lacks its native before/after boundary.");
			return { ...receipt, before_flow_ids: boundary.before.flow_ids, after_flow_ids: boundary.after.flow_ids, last_event_seq: boundary.after.event_seq };
		}),
		command: {
			process_ref: process.process_ref, launch_invocation: tool.tool_invocation_id, owner_teammate_id: process.teammate_id,
			started_seq: event("operation.running", process.process_ref), terminal_seq: event("shell_process.end_confirmed", process.process_ref),
			stop: { source: diagnostics.code === "shell_stop_requested" ? by ? "shell.stop" : "process.stop" : "unknown", by_teammate_id: by?.teammate_id ?? null, status: stopped ? "stopped" : "unconfirmed", requested_seq: event("operation.terminal", process.process_ref) },
		},
		notices: notices.map(notice => ({
			notice_id: notice.notice_id, process_ref: process.process_ref, teammate_id: notice.teammate_id ?? "", turn_id: notice.turn_id ?? "", carrier: notice.item_kind,
			delivered_seq: event("conversation_item.published", notice.item_id), handled_seq: notice.status === "completed" && notice.turn_id ? event("turn.terminal", notice.turn_id) : NaN,
			model_started_seq: notice.turn_id ? seq(`SELECT MIN(event.event_seq) AS seq FROM events event
				JOIN model_calls call ON call.model_call_id=event.operation_id WHERE call.turn_id=? AND event.event_type='operation.starting'
				AND event.event_seq>(SELECT MIN(event_seq) FROM events WHERE event_type='conversation_item.published' AND subject_id=?)`, notice.turn_id, notice.item_id) : NaN,
		})),
		flow_runs: db.sqlite.prepare("SELECT flow.flow_run_id,event.event_seq AS created_seq FROM flow_runs flow JOIN events event ON event.subject_id=flow.flow_run_id AND event.event_type='flow_run.created'").all() as BusyTeammateFacts["flow_runs"],
		...(interruption ? { interruption: {
			terminal_seq: seq("SELECT MAX(event_seq) AS seq FROM events WHERE event_type='turn.terminal' AND json_extract(payload_json,'$.status')='interrupted' AND event_seq<=?", String(interruption.event_seq)),
			process_ref: process.process_ref, background_status: interruption.processes.find(row => row.process_ref === process.process_ref)?.operation_status === "running" ? "running" : "not_running",
		} } : {}),
	};
}
