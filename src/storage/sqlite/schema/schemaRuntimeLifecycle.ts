import { hostRecoveryClosureSettledSql } from "../../sessions/hostRecoveryClosure";
/** Fresh-only host lifecycle and exact cut/resolution authority. No upgrade path. */
export const RUNTIME_LIFECYCLE_TABLE_SQL = `
CREATE TABLE session_runtime_epochs (
 epoch_id TEXT PRIMARY KEY NOT NULL CHECK(length(epoch_id)>0),
 opened_event_seq INTEGER NOT NULL UNIQUE REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 close_started_event_seq INTEGER UNIQUE REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 boundary_had_work INTEGER CHECK(boundary_had_work IN (0,1)),
 ended_event_seq INTEGER UNIQUE REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 end_kind TEXT CHECK(end_kind IN ('closed','lost')),
 CHECK((ended_event_seq IS NULL)=(end_kind IS NULL)),
 CHECK(close_started_event_seq IS NULL OR boundary_had_work IS NOT NULL),
 CHECK(end_kind IS NULL OR boundary_had_work IS NOT NULL),
 CHECK(end_kind IS NOT 'closed' OR close_started_event_seq IS NOT NULL),
 CHECK(boundary_had_work IS NULL OR close_started_event_seq IS NOT NULL OR end_kind IS 'lost')
) STRICT;
`;
export const RUNTIME_LIFECYCLE_TRIGGER_SQL = `
CREATE UNIQUE INDEX session_runtime_one_open ON session_runtime_epochs((1)) WHERE ended_event_seq IS NULL;
CREATE UNIQUE INDEX events_one_reopen_report_per_opened_epoch
 ON events(json_extract(payload_json,'$.opened_epoch_id')) WHERE event_type='runtime_epoch.reopen_reported';
CREATE TRIGGER events_validate_reopen_report BEFORE INSERT ON events
 WHEN NEW.event_type='runtime_epoch.reopen_reported' BEGIN
 SELECT CASE WHEN NEW.subject_kind IS NOT 'runtime_epoch' OR NOT EXISTS (
 SELECT 1 FROM session_runtime_epochs ended JOIN session_runtime_epochs opened
 ON opened.epoch_id=json_extract(NEW.payload_json,'$.opened_epoch_id')
 WHERE ended.epoch_id=NEW.subject_id AND ended.ended_event_seq=NEW.caused_by_event_seq
 AND ended.ended_event_seq<opened.opened_event_seq AND opened.ended_event_seq IS NULL
 AND COALESCE(ended.close_started_event_seq,ended.ended_event_seq)=json_extract(NEW.payload_json,'$.cut_event_seq')
 AND NOT EXISTS(SELECT 1 FROM session_runtime_epochs between_epoch
 WHERE between_epoch.opened_event_seq>ended.opened_event_seq AND between_epoch.opened_event_seq<opened.opened_event_seq))
 OR json_type(NEW.payload_json,'$.items') IS NOT 'array' OR json_array_length(NEW.payload_json,'$.items')=0
 THEN RAISE(ABORT,'reopen report requires the adjacent ended and current runtime epochs') END;
END;
CREATE UNIQUE INDEX events_one_turn_recovery_resolution ON events(caused_by_event_seq)
 WHERE event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned');
CREATE UNIQUE INDEX events_one_reopen_hold_per_queue
 ON events(json_extract(payload_json,'$.hold_reason.epoch_id'),json_extract(payload_json,'$.queue_scope'))
 WHERE event_type='queue.held' AND json_extract(payload_json,'$.hold_reason.kind')='reopen';
CREATE TRIGGER runtime_epoch_validate_insert BEFORE INSERT ON session_runtime_epochs BEGIN
 SELECT CASE WHEN NEW.close_started_event_seq IS NOT NULL OR NEW.ended_event_seq IS NOT NULL OR NEW.boundary_had_work IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM events WHERE event_seq=NEW.opened_event_seq AND event_type='runtime_epoch.opened' AND subject_kind='runtime_epoch' AND subject_id=NEW.epoch_id)
 THEN RAISE(ABORT,'runtime epoch must start with its own opened fact') END;
END;
CREATE TRIGGER runtime_epoch_validate_update BEFORE UPDATE ON session_runtime_epochs BEGIN
 SELECT CASE WHEN NEW.epoch_id<>OLD.epoch_id OR NEW.opened_event_seq<>OLD.opened_event_seq
 OR (OLD.close_started_event_seq IS NOT NULL AND NEW.close_started_event_seq IS NOT OLD.close_started_event_seq)
 OR (OLD.boundary_had_work IS NOT NULL AND NEW.boundary_had_work IS NOT OLD.boundary_had_work)
 OR (OLD.ended_event_seq IS NOT NULL AND (NEW.ended_event_seq IS NOT OLD.ended_event_seq OR NEW.end_kind IS NOT OLD.end_kind))
 THEN RAISE(ABORT,'runtime boundary is immutable once sampled') END;
 SELECT CASE WHEN NEW.close_started_event_seq IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM events e WHERE e.event_seq=NEW.close_started_event_seq AND e.event_type='runtime_epoch.closing'
 AND e.subject_kind='runtime_epoch' AND e.subject_id=NEW.epoch_id AND e.event_seq>NEW.opened_event_seq
 AND json_extract(e.payload_json,'$.had_work')=NEW.boundary_had_work)
 THEN RAISE(ABORT,'runtime closing must name its exact cut') END;
 SELECT CASE WHEN NEW.ended_event_seq IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM events e WHERE e.event_seq=NEW.ended_event_seq AND e.event_type='runtime_epoch.'||NEW.end_kind
 AND e.subject_kind='runtime_epoch' AND e.subject_id=NEW.epoch_id AND e.event_seq>NEW.opened_event_seq
 AND ((NEW.close_started_event_seq IS NOT NULL AND e.event_seq>NEW.close_started_event_seq AND e.caused_by_event_seq=NEW.close_started_event_seq)
 OR (NEW.close_started_event_seq IS NULL AND NEW.end_kind='lost' AND json_extract(e.payload_json,'$.had_work')=NEW.boundary_had_work)))
 THEN RAISE(ABORT,'runtime end must name its original cut') END;
END;
CREATE TRIGGER runtime_epoch_reject_delete BEFORE DELETE ON session_runtime_epochs BEGIN SELECT RAISE(ABORT,'runtime epoch is historical'); END;
CREATE TRIGGER events_validate_host_retry_cut BEFORE INSERT ON events
 WHEN NEW.event_type='turn.interrupted_retryable' AND json_type(NEW.payload_json,'$.epoch_id') IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM session_runtime_epochs epoch JOIN events cut
 ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq),json_each(cut.payload_json,'$.turns') member
 WHERE epoch.epoch_id=json_extract(NEW.payload_json,'$.epoch_id') AND cut.event_seq=NEW.caused_by_event_seq
 AND json_extract(member.value,'$.turn_id')=NEW.subject_id
 AND json_extract(member.value,'$.boundary_kind')=json_extract(NEW.payload_json,'$.boundary_kind'))
 THEN RAISE(ABORT,'retryable host boundary must name its exact sampled member') END;
 SELECT CASE WHEN NOT ${hostRecoveryClosureSettledSql("NEW.subject_id")}
 THEN RAISE(ABORT,'retryable host boundary requires settled foreground closure') END;
END;
CREATE TRIGGER events_validate_host_retried BEFORE INSERT ON events
 WHEN NEW.event_type='turn.interrupted_retried' AND EXISTS(SELECT 1 FROM events boundary WHERE boundary.event_seq=NEW.caused_by_event_seq AND json_type(boundary.payload_json,'$.epoch_id') IS NOT NULL) BEGIN
 SELECT CASE WHEN NOT ${hostRecoveryClosureSettledSql("NEW.subject_id")}
 THEN RAISE(ABORT,'host Resume requires settled foreground closure') END;
END;
CREATE TRIGGER events_validate_abandoned BEFORE INSERT ON events WHEN NEW.event_type='turn.interrupted_abandoned' BEGIN
 SELECT CASE WHEN NEW.subject_kind<>'turn' OR NOT EXISTS(SELECT 1 FROM events e JOIN turns t ON t.turn_id=e.subject_id
 WHERE e.event_seq=NEW.caused_by_event_seq AND e.event_type='turn.interrupted_retryable' AND e.subject_kind='turn'
 AND e.subject_id=NEW.subject_id AND t.status='interrupted')
 THEN RAISE(ABORT,'abandon must resolve its exact interrupted boundary') END;
END;
CREATE TRIGGER commands_validate_abandon_insert AFTER INSERT ON commands
 WHEN NEW.command_type='turn.abandon_interrupted' AND NEW.status='applied' BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events resolution JOIN events boundary ON boundary.event_seq=resolution.caused_by_event_seq
 JOIN turns source ON source.turn_id=boundary.subject_id
 WHERE resolution.event_type='turn.interrupted_abandoned' AND resolution.subject_kind='turn'
 AND resolution.subject_id=NEW.target_turn_id AND boundary.event_seq=NEW.expected_retryable_event_seq
 AND boundary.event_type='turn.interrupted_retryable' AND source.conversation_id=NEW.target_conversation_id)
 THEN RAISE(ABORT,'Abandon command requires its exact resolution') END;
END;
CREATE TRIGGER events_validate_reopen_hold BEFORE INSERT ON events WHEN json_type(NEW.payload_json,'$.hold_reason') IS NOT NULL BEGIN
 SELECT CASE WHEN NEW.event_type<>'queue.held' OR json_extract(NEW.payload_json,'$.hold_reason.kind') IS NOT 'reopen'
 OR json_type(NEW.payload_json,'$.hold_reason') IS NOT 'object'
 OR (SELECT COUNT(*) FROM json_each(NEW.payload_json,'$.hold_reason'))<>2
 OR json_type(NEW.payload_json,'$.hold_reason.epoch_id') IS NOT 'text'
 OR length(json_extract(NEW.payload_json,'$.hold_reason.epoch_id'))=0
 OR NOT EXISTS(SELECT 1 FROM session_runtime_epochs epoch JOIN commands c ON c.command_id=NEW.subject_id
 JOIN events applied ON applied.event_seq=NEW.caused_by_event_seq JOIN events accepted ON accepted.subject_id=c.command_id AND accepted.event_type='command.accepted'
 WHERE epoch.epoch_id=json_extract(NEW.payload_json,'$.hold_reason.epoch_id') AND epoch.ended_event_seq IS NULL
 AND c.command_type='queue.hold' AND c.status='applied' AND c.queue_scope=json_extract(NEW.payload_json,'$.queue_scope')
 AND applied.event_type='command.applied' AND applied.subject_id=c.command_id
 AND epoch.opened_event_seq<accepted.event_seq AND accepted.event_seq<applied.event_seq)
 THEN RAISE(ABORT,'reopen Hold requires the current epoch and its applied queue command') END;
END;
`;
