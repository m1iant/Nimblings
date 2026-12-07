import { MAX_NOTICE_DELIVERIES } from "./schemaNoticeCarrier";
import { turnModelAnsweredSql } from "../../conversations/unansweredTurn";

export const REOPEN_HANDBACK_TABLE_SQL = `
CREATE TABLE reopen_report_resolutions (
 resolution_id INTEGER PRIMARY KEY,
 input_item_id TEXT NOT NULL REFERENCES conversation_items(item_id) ON DELETE RESTRICT,
 tool_invocation_id TEXT NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT,
 actor_id TEXT NOT NULL REFERENCES actors(actor_id) ON DELETE RESTRICT,
 report_id INTEGER NOT NULL REFERENCES events(event_seq) ON DELETE RESTRICT,
 member_ref TEXT NOT NULL, kind TEXT NOT NULL, object_id TEXT NOT NULL,
 boundary_json TEXT NOT NULL CHECK(json_valid(boundary_json)),
 action TEXT NOT NULL CHECK(action IN ('hand_back','leave')), note TEXT,
 handback_action_id TEXT REFERENCES reopen_handback_actions(action_id) ON DELETE RESTRICT,
 outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json)), recorded_at TEXT NOT NULL,
 UNIQUE(tool_invocation_id,member_ref)
) STRICT;
CREATE INDEX reopen_report_resolutions_input ON reopen_report_resolutions(input_item_id,member_ref,resolution_id);
CREATE TABLE reopen_handback_actions (
 action_id TEXT PRIMARY KEY NOT NULL CHECK(length(action_id)>0),
 client_command_id TEXT NOT NULL UNIQUE CHECK(length(client_command_id)>0),
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
 execution_epoch_id TEXT NOT NULL REFERENCES session_runtime_epochs(epoch_id) ON DELETE RESTRICT,
 requested_by_json TEXT NOT NULL CHECK(json_valid(requested_by_json) AND json_type(requested_by_json)='object'),
 note TEXT, scope_json TEXT NOT NULL CHECK(json_valid(scope_json) AND json_type(scope_json)='object'),
 requested_at TEXT NOT NULL CHECK(length(requested_at)>0)
) STRICT;
CREATE TABLE reopen_handback_steps (
 step_id INTEGER PRIMARY KEY, action_id TEXT NOT NULL REFERENCES reopen_handback_actions(action_id) ON DELETE RESTRICT,
 step_key TEXT NOT NULL CHECK(length(step_key)>0), attempt INTEGER NOT NULL CHECK(attempt>0),
 result TEXT NOT NULL CHECK(result IN ('done','already_resolved','failed','not_attempted_host_reopened')),
 detail_json TEXT NOT NULL CHECK(json_valid(detail_json) AND json_type(detail_json)='object'),
 recorded_at TEXT NOT NULL CHECK(length(recorded_at)>0), UNIQUE(action_id,step_key,attempt)
) STRICT;
CREATE TABLE reopen_report_handoffs (
 report_id INTEGER NOT NULL REFERENCES events(event_seq) ON DELETE RESTRICT,
 conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE RESTRICT,
 action_id TEXT NOT NULL REFERENCES reopen_handback_actions(action_id) ON DELETE RESTRICT,
 execution_epoch_id TEXT NOT NULL REFERENCES session_runtime_epochs(epoch_id) ON DELETE RESTRICT,
 after_event_seq INTEGER NOT NULL REFERENCES events(event_seq) ON DELETE RESTRICT,
 created_at TEXT NOT NULL CHECK(length(created_at)>0), PRIMARY KEY(report_id,conversation_id)
) STRICT;
CREATE TABLE reopen_report_section_deliveries (
 delivery_id INTEGER PRIMARY KEY, report_id INTEGER NOT NULL,
 conversation_id TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES conversation_items(item_id) ON DELETE RESTRICT,
 created_at TEXT NOT NULL CHECK(length(created_at)>0),
 FOREIGN KEY(report_id,conversation_id) REFERENCES reopen_report_handoffs(report_id,conversation_id) ON DELETE RESTRICT,
 UNIQUE(report_id,conversation_id,item_id)
) STRICT;
`;

export const REOPEN_HANDBACK_TRIGGER_SQL = `
${["reopen_report_resolutions", "reopen_handback_actions", "reopen_handback_steps", "reopen_report_handoffs", "reopen_report_section_deliveries"].map(table => `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, 'reopen hand-back history is immutable'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, 'reopen hand-back history cannot be deleted'); END;`).join("\n")}
CREATE TRIGGER reopen_report_handoffs_owner_before_insert BEFORE INSERT ON reopen_report_handoffs
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events report,json_each(report.payload_json,'$.items') item
  WHERE report.event_seq=NEW.report_id AND report.event_type='runtime_epoch.reopen_reported'
   AND json_extract(item.value,'$.conversation_id')=NEW.conversation_id)
 THEN RAISE(ABORT,'handoff requires the report conversation') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM reopen_handback_actions action JOIN session_runtime_epochs epoch ON epoch.epoch_id=action.execution_epoch_id
  WHERE action.action_id=NEW.action_id AND action.execution_epoch_id=NEW.execution_epoch_id
   AND epoch.ended_event_seq IS NULL AND epoch.close_started_event_seq IS NULL)
 THEN RAISE(ABORT,'handoff requires the current execution epoch') END;
END;
CREATE TRIGGER reopen_report_section_delivery_before_insert BEFORE INSERT ON reopen_report_section_deliveries
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM conversation_items item JOIN turns turn ON turn.turn_id=item.producer_turn_id
  WHERE item.item_id=NEW.item_id AND item.conversation_id=NEW.conversation_id AND item.item_kind='system'
   AND json_extract(item.json_body,'$.kind')='reopen_report_section' AND turn.node_run_id IS NULL AND turn.status='running')
 THEN RAISE(ABORT,'report section requires its own non-node running Turn') END;
 SELECT CASE WHEN (SELECT COUNT(*) FROM reopen_report_section_deliveries prior
  WHERE prior.report_id=NEW.report_id AND prior.conversation_id=NEW.conversation_id)>=${MAX_NOTICE_DELIVERIES}
 THEN RAISE(ABORT,'report section delivery limit') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM reopen_report_section_deliveries prior
	  JOIN conversation_items carrier ON carrier.item_id=prior.item_id JOIN turns carrier_turn ON carrier_turn.turn_id=carrier.producer_turn_id
	  WHERE prior.report_id=NEW.report_id AND prior.conversation_id=NEW.conversation_id
	  AND (carrier_turn.status NOT IN ('completed','failed','cancelled','interrupted') OR ${turnModelAnsweredSql("carrier_turn.turn_id")}))
 THEN RAISE(ABORT,'report section already carried') END;
END;
`;
