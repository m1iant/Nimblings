import type { JsonObject } from "../../core";
import { reopenReportPayloadSchema, type FrozenReopenReportItem } from "./reopenReportSchemas";
import { readReopenReportItemState, type ReopenReportAction, type ReopenReportCurrent } from "./reopenReportState";
import type { StorageReader } from "../types";
import { readReopenReportHandBackSourcesSync, reopenReportHandBackSourceKey } from "./reopenReportHandbackSource";

export type ReopenReportItem = {
	kind: FrozenReopenReportItem["kind"]; object_id: string; object_ids: FrozenReopenReportItem["ids"];
	boundary_ref: FrozenReopenReportItem["boundary_ref"];
	initiator: { actor_id: string | null; source_ref: { turn_id: string | null; tool_invocation_id: string | null; input_item_id: string | null; command_id: string | null }; first_line: string; truncated: boolean };
	boundary_kind: FrozenReopenReportItem["snapshot"]["boundary_kind"];
	resolutions?: Array<{actor_id:string;action:string;note:string|null;recorded_at:string;input_item_id:string;tool_invocation_id:string;outcome:JsonObject}>;
	at_generation: FrozenReopenReportItem["snapshot"]; current: ReopenReportCurrent; actions: ReopenReportAction[];
};
export type SessionReopenReport = {
	report_id: number; ended_epoch_id: string; opened_epoch_id: string; reopened_at: string; generated_at: string;
	exit_kind: "closed" | "lost"; resolved: boolean;
	sections: { conversation_id: string; actor: { actor_id: string | null; actor_kind: string; teammate_id: string | null; owner_discriminator: string | null }; items: ReopenReportItem[] }[];
};
export type SessionReopenReports = { session_id: string; snapshot_event_seq: number; reports: SessionReopenReport[] };

/** Current actionable members, using exactly the report reader's resolution rules. */
export function countOpenReopenReportItemsSync(source: StorageReader): number {
	return readSessionReopenReportsSync(source).reports.reduce((total, report) =>
		total + report.sections.reduce((sum, section) =>
			sum + section.items.filter(item => item.current.state === "open").length, 0), 0);
}

function initiator(source: StorageReader, item: FrozenReopenReportItem): ReopenReportItem["initiator"] {
	let turnId = item.origin_turn_id;
	let toolId = item.origin_tool_invocation_id;
	let commandId = item.ids.source_command_id ?? item.ids.command_id ?? null;
	let commandLabel: string | undefined;
	if (!turnId && item.ids.flow_run_id) {
		const origin = source.sqlite.prepare(`SELECT command.command_id,command.command_type,tool.tool_invocation_id,call.turn_id
		 FROM commands command LEFT JOIN tool_invocations tool ON tool.tool_id='tool:graph.run'
		 LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		 LEFT JOIN conversation_items input ON input.item_id=tool.source_tool_call_item_id
		 WHERE command.applied_flow_run_id=? AND command.command_type IN ('graph.run','flow.restart')
		 AND (tool.tool_invocation_id IS NULL OR command.client_command_id='captain_run_' || call.turn_id || '_' || call.model_call_id || '_' || json_extract(input.json_body,'$.model_tool_call_id'))
		 ORDER BY command.queue_seq LIMIT 1`).get(item.ids.flow_run_id) as {command_id:string;command_type:string;tool_invocation_id:string|null;turn_id:string|null}|null;
		// A direct page command has no model Turn. Its own durable identity remains the source.
		const direct = origin ?? source.sqlite.prepare(`SELECT command_id,command_type,NULL AS tool_invocation_id,NULL AS turn_id
		 FROM commands WHERE applied_flow_run_id=? AND command_type IN ('graph.run','flow.restart') ORDER BY queue_seq LIMIT 1`).get(item.ids.flow_run_id) as typeof origin;
		turnId = direct?.turn_id ?? null; toolId = direct?.tool_invocation_id ?? toolId;
		commandId = direct?.command_id ?? commandId;
		commandLabel = direct ? `${direct.command_type} ${item.ids.flow_run_id}` : undefined;
	}
	if (item.ids.source_command_id) {
		const queued=source.sqlite.prepare("SELECT command_type,target_graph_id FROM commands WHERE command_id=?").get(item.ids.source_command_id) as {command_type:string;target_graph_id:string|null};
		commandLabel=`${queued.command_type}${queued.target_graph_id ? ` ${queued.target_graph_id}` : ""}`;
	}
	if (item.ids.stop_action_id) {
		const stop=source.sqlite.prepare("SELECT kind,requested_by_json FROM session_stop_actions WHERE stop_action_id=?").get(item.ids.stop_action_id) as {kind:string;requested_by_json:string};
		const by=JSON.parse(stop.requested_by_json) as {kind:string};
		commandLabel=`session.${stop.kind} ${item.ids.stop_action_id} (${by.kind})`;
	}
	const turn = turnId ? source.sqlite.prepare(`SELECT turn.actor_id,turn.input_item_id,input.text_body,input.json_body FROM turns turn
	 LEFT JOIN conversation_items input ON input.item_id=turn.input_item_id WHERE turn.turn_id=?`).get(turnId) as {
		actor_id: string | null; input_item_id: string; text_body: string | null; json_body: string | null;
	} | null : null;
	const inputItemId = turn?.input_item_id ?? item.ids.input_item_id ?? null;
	const queued = inputItemId && !turn ? source.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?").get(inputItemId) as {text_body:string|null;json_body:string|null}|null : null;
	const shell = item.ids.operation_id ? source.sqlite.prepare("SELECT command FROM shell_processes WHERE process_ref=?").get(item.ids.operation_id) as { command: string } | null : null;
	const tool = toolId ? source.sqlite.prepare(`SELECT COALESCE(tool.direct_input_json,call.json_body) AS input
	 FROM tool_invocations tool LEFT JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id WHERE tool.tool_invocation_id=?`).get(toolId) as { input: string | null } | null : null;
	const input = (turn?.json_body ?? queued?.json_body) ? JSON.parse((turn?.json_body ?? queued?.json_body)!) as { text?: string; message_text?: string } : undefined;
	// A spawn's parent input may itself be a previous task's completion notice.
	// Quote this exact spawn's child input while retaining its caller/tool provenance.
	const task = item.ids.agent_spawn_id ? source.sqlite.prepare(`SELECT COALESCE(json_extract(input.json_body,'$.text'),input.text_body) AS text
	 FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	 JOIN conversation_items input ON input.item_id=child.input_item_id WHERE spawn.agent_spawn_id=?`)
		.get(item.ids.agent_spawn_id) as { text: string | null } | null : null;
	let text = task?.text ?? shell?.command ?? turn?.text_body ?? queued?.text_body ?? input?.text ?? input?.message_text ?? commandLabel ?? "Source text unavailable";
	if (!shell && item.kind === "unknown_operation" && tool?.input) {
		const invocation = JSON.parse(tool.input) as { arguments_json?: { command?: string }; command?: string };
		text = invocation.arguments_json?.command ?? invocation.command ?? text;
	}
	const chars = Array.from(text.split(/\r?\n/, 1)[0]);
	return { actor_id: turn?.actor_id ?? null, source_ref: { turn_id: turnId, tool_invocation_id: toolId, input_item_id: inputItemId, command_id: commandId },
		first_line: chars.slice(0, 300).join(""), truncated: chars.length > 300 };
}

/** One synchronous read snapshot. No command, delivery, clock, or model entry point. */
export function readSessionReopenReportsSync(source: StorageReader, options: { include_resolved?: boolean; max_node_runs_per_flow_run?: number | null } = {}): SessionReopenReports {
	// A caller may already hold a storage transaction. SQLite savepoints provide a
	// stable read snapshot without opening a nested transaction or writing a fact.
	source.sqlite.exec("SAVEPOINT read_reopen_reports");
	try {
		const handedBack = readReopenReportHandBackSourcesSync(source);
		const through = source.sqlite.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq FROM events").get() as { seq: number };
		const rows = source.sqlite.prepare(`SELECT report.event_seq,report.subject_id,report.occurred_at,report.payload_json,ended.end_kind,opened.occurred_at AS reopened_at
		 FROM events report JOIN session_runtime_epochs ended ON ended.epoch_id=report.subject_id
		 JOIN session_runtime_epochs runtime ON runtime.epoch_id=json_extract(report.payload_json,'$.opened_epoch_id')
		 JOIN events opened ON opened.event_seq=runtime.opened_event_seq
		 WHERE report.event_type='runtime_epoch.reopen_reported' ORDER BY runtime.opened_event_seq DESC,report.event_seq DESC`).all() as {
			event_seq: number; subject_id: string; occurred_at: string; payload_json: string; end_kind: "closed" | "lost"; reopened_at: string;
		}[];
		const reports = rows.map(row => {
			const payload = reopenReportPayloadSchema.parse(JSON.parse(row.payload_json));
			const sections = new Map<string, SessionReopenReport["sections"][number]>();
			for (const frozen of payload.items) {
				let section = sections.get(frozen.conversation_id);
				if (!section) {
					const actor = source.sqlite.prepare(`SELECT actor.actor_id,COALESCE(actor.actor_kind,conversation.owner_discriminator) AS actor_kind,actor.teammate_id,conversation.owner_discriminator FROM conversations conversation
					 LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE conversation.conversation_id=?`).get(frozen.conversation_id) as SessionReopenReport["sections"][number]["actor"];
					section = { conversation_id: frozen.conversation_id, actor, items: [] }; sections.set(frozen.conversation_id, section);
				}
				const item: ReopenReportItem = { kind: frozen.kind, object_id: frozen.object_id, object_ids: frozen.ids, boundary_ref: frozen.boundary_ref,
					initiator: initiator(source, frozen), boundary_kind: frozen.snapshot.boundary_kind, at_generation: frozen.snapshot,
                    resolutions: (source.sqlite.prepare(`SELECT actor_id,action,note,recorded_at,input_item_id,tool_invocation_id,outcome_json FROM reopen_report_resolutions WHERE report_id=? AND kind=? AND object_id=? AND boundary_json=? ORDER BY resolution_id`).all(row.event_seq,frozen.kind,frozen.object_id,JSON.stringify(frozen.boundary_ref)) as Array<{actor_id:string;action:string;note:string|null;recorded_at:string;input_item_id:string;tool_invocation_id:string;outcome_json:string}>).map(({outcome_json: outcomeJson,...resolution})=>({...resolution,outcome:JSON.parse(outcomeJson)})),
					...readReopenReportItemState(source, frozen, options.max_node_runs_per_flow_run) };

				const handBack = handedBack.get(reopenReportHandBackSourceKey(row.event_seq, frozen.conversation_id, item));
				if (handBack) item.current.resolved_by = {
					...item.current.resolved_by, handed_back: handBack,
				};
				section.items.push(item);

			}
			return { report_id: row.event_seq, ended_epoch_id: row.subject_id, opened_epoch_id: payload.opened_epoch_id,
				reopened_at: row.reopened_at, generated_at: row.occurred_at, exit_kind: row.end_kind,
				resolved: [...sections.values()].every(section => section.items.every(item => item.current.state !== "open")),
				sections: [...sections.values()].sort((left, right) => Number(right.actor.actor_kind === "captain") - Number(left.actor.actor_kind === "captain") || left.conversation_id.localeCompare(right.conversation_id)),
			};
		});
		return { session_id: source.session.session_id, snapshot_event_seq: through.seq,
			reports: options.include_resolved ? reports : reports.filter(report => !report.resolved) };
	} finally { source.sqlite.exec("RELEASE SAVEPOINT read_reopen_reports"); }
}
