import { RUNTIME_LIFECYCLE_TABLE_SQL, RUNTIME_LIFECYCLE_TRIGGER_SQL } from "./schemaRuntimeLifecycle";
import { ADDITIONAL_INVARIANT_SQL } from "./schemaInvariants";
import { AGENT_SPAWN_INDEX_SQL, AGENT_SPAWN_TABLE_SQL, AGENT_SPAWN_TRIGGER_SQL } from "./schemaAgentSpawns";
import { CAPTAIN_RUNTIME_NOTICE_INDEX_SQL, CAPTAIN_RUNTIME_NOTICE_TABLE_SQL, CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL } from "./schemaCaptainRuntimeNotices";
import { CAPTAIN_FLOW_TERMINAL_NOTICE_INDEX_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_TABLE_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_TRIGGER_SQL } from "./schemaCaptainFlowTerminalNotices";
import { REMINDER_INDEX_SQL, REMINDER_TABLE_SQL, REMINDER_TRIGGER_SQL } from "./schemaReminders";
import { COMMANDS_INPUT_ITEM_INDEX_SQL, SESSION_STOP_INDEX_SQL, SESSION_STOP_TABLE_SQL, SESSION_STOP_TRIGGER_SQL } from "./schemaSessionStop";
import { TOOL_DETACHMENT_TABLE_SQL, TOOL_DETACHMENT_TRIGGER_SQL } from "./schemaToolDetachments";
import { COMMAND_TRIGGER_SQL } from "./schemaCommandTriggers";
import { SHELL_DIAGNOSTICS_MAX_BYTES } from "../../storagePolicy";
import { REOPEN_HANDBACK_TABLE_SQL, REOPEN_HANDBACK_TRIGGER_SQL } from "./schemaReopenHandback";

export const PRODUCT_TABLE_NAMES = [
	"storage_metadata",
	"reopen_report_resolutions",
	"reopen_handback_actions",
	"reopen_handback_steps",
	"reopen_report_handoffs",
	"reopen_report_section_deliveries",
 "session_runtime_epochs",
	"events",
	"operations",
	"commands",
	"graphs",
	"graph_snapshots",
	"flow_runs",
	"node_runs",
	"node_results",
	"output_node_emissions",
	"flow_variables",
	"guard_checks",
	"guard_policy_decisions",
	"conversations",
	"ai_node_owners",
	"turns",
	"conversation_items",
	"model_calls",
	"input_requests",
	"tool_invocations",
	"actors",
	"agent_spawns",
	"agent_spawn_deliveries",
	"captain_runtime_notice_deliveries",
	"reminders",
	"captain_flow_terminal_deliveries",
	"session_stop_actions",
	"session_stop_action_receivers",
	"session_stop_action_steps",
	"session_stop_summary_deliveries",
	"tool_invocation_detachments",
	"typescript_executions",
	"shell_processes",
	"shell_console_outputs",
	"artifacts",
	"artifact_links",
] as const;

export type ProductTableName = (typeof PRODUCT_TABLE_NAMES)[number];

const tableSql = `
CREATE TABLE storage_metadata (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (length(session_id) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
) STRICT;

CREATE TABLE events (
  event_seq INTEGER PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (length(event_type) > 0),
  occurred_at TEXT NOT NULL CHECK (length(occurred_at) > 0),
  operation_id TEXT REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  caused_by_event_seq INTEGER REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  subject_kind TEXT,
  subject_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  CHECK (
    (operation_id IS NOT NULL AND subject_kind IS NULL AND subject_id IS NULL)
    OR
    (operation_id IS NULL AND subject_kind IS NOT NULL AND subject_id IS NOT NULL)
  ),
  CHECK (
    subject_kind IS NULL OR subject_kind IN (
      'command', 'graph', 'graph_snapshot', 'flow_run', 'node_run',
      'node_result', 'output_node_emission', 'turn', 'actor',
      'conversation', 'conversation_item', 'input_request', 'guard_check',
      'guard_policy_decision', 'artifact', 'runtime_epoch'
    )
  ),
  CHECK (caused_by_event_seq IS NULL OR caused_by_event_seq < event_seq)
) STRICT;

CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK (length(operation_id) > 0),
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('model', 'tool', 'typescript', 'shell')),
  operation_status TEXT NOT NULL CHECK (operation_status IN ('starting', 'running', 'finished', 'crashed')),
  outcome TEXT CHECK (outcome IN ('success', 'failure', 'denied', 'invalid', 'cancelled', 'interrupted', 'unknown')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  started_at TEXT,
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  terminal_at TEXT,
  CHECK (
    (operation_status = 'starting' AND started_at IS NULL AND terminal_at IS NULL AND outcome IS NULL)
    OR (operation_status = 'running' AND started_at IS NOT NULL AND terminal_at IS NULL AND outcome IS NULL)
    OR (
      operation_status = 'finished'
      AND terminal_at IS NOT NULL
      AND outcome IN ('success', 'failure', 'denied', 'invalid', 'cancelled', 'interrupted', 'unknown')
    )
    OR (
      operation_status = 'crashed'
      AND terminal_at IS NOT NULL
      AND outcome IN ('failure', 'interrupted', 'unknown')
    )
  ),
  CHECK (created_at <= updated_at),
  CHECK (started_at IS NULL OR (created_at <= started_at AND started_at <= updated_at)),
  CHECK (terminal_at IS NULL OR updated_at <= terminal_at)
) STRICT;

CREATE TABLE commands (
  command_id TEXT PRIMARY KEY NOT NULL CHECK (length(command_id) > 0),
  client_command_id TEXT NOT NULL UNIQUE CHECK (length(client_command_id) > 0),
  request_hash TEXT NOT NULL CHECK (length(request_hash) > 0),
  command_type TEXT NOT NULL CHECK (command_type IN (
	'turn.interrupt_and_run', 'queue.item.run_now', 'session.pause', 'session.continue', 'turn.steer', 'steer.cancel', 'steer.retarget_as_queue',
    'queue.item.cancel','queue.clear','queue.item.edit','queue.item.move','queue.hold','queue.release',
    'captain.send_message', 'ainode.send_message', 'graph.run', 'input.answer',
    'turn.pause', 'turn.continue', 'turn.retry_interrupted', 'turn.abandon_interrupted',
    'flow.pause', 'flow.continue', 'flow.stop', 'flow.restart',
    'conversation.interrupt', 'reminder.cancel'
  )),
  queue_scope TEXT NOT NULL CHECK (length(queue_scope) > 0),
  queue_seq INTEGER NOT NULL CHECK (queue_seq > 0),
  input_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  answer_json TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
  target_graph_id TEXT REFERENCES graphs(graph_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  target_graph_snapshot_id TEXT,
  target_conversation_id TEXT REFERENCES conversations(conversation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  expected_retryable_event_seq INTEGER REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  captain_pending_choice TEXT CHECK(captain_pending_choice IS NULL OR (command_type='captain.send_message' AND captain_pending_choice IN ('abandon_and_send','resume_with_report'))),
  target_turn_id TEXT REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  target_flow_run_id TEXT REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  target_reminder_id TEXT REFERENCES reminders(reminder_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  target_input_request_id TEXT REFERENCES input_requests(input_request_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  continue_from_node_run_id TEXT REFERENCES node_runs(node_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
    CHECK (continue_from_node_run_id IS NULL OR command_type = 'graph.run'),
  initial_variables_json TEXT CHECK (
    initial_variables_json IS NULL
    OR (json_valid(initial_variables_json) AND json_type(initial_variables_json) = 'object'
      AND command_type IN ('graph.run', 'flow.restart'))
  ),
  status TEXT NOT NULL CHECK (status IN ('queued', 'applied', 'cancelled', 'failed')),
  applied_turn_id TEXT UNIQUE REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  applied_flow_run_id TEXT UNIQUE REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  failure_code TEXT,
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  terminal_at TEXT,
  UNIQUE (queue_scope, queue_seq),
  FOREIGN KEY (target_graph_id, target_graph_snapshot_id)
    REFERENCES graph_snapshots(graph_id, graph_snapshot_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK ((command_type='reminder.cancel')=(target_reminder_id IS NOT NULL)),
  CHECK (command_type <> 'reminder.cancel' OR (queue_scope='reminder:' || target_reminder_id
    AND target_conversation_id IS NOT NULL AND input_item_id IS NULL AND answer_json IS NULL
    AND target_graph_id IS NULL AND target_graph_snapshot_id IS NULL AND target_turn_id IS NULL
    AND target_flow_run_id IS NULL AND target_input_request_id IS NULL)),
  CHECK (created_at <= updated_at),
  CHECK ((command_type='turn.abandon_interrupted' OR captain_pending_choice IS NOT NULL)=(expected_retryable_event_seq IS NOT NULL)),
  CHECK (captain_pending_choice IS NULL OR target_turn_id IS NOT NULL),
  CHECK (terminal_at IS NULL OR updated_at <= terminal_at),
  CHECK (
    (status = 'queued' AND applied_turn_id IS NULL
      AND applied_flow_run_id IS NULL AND failure_code IS NULL AND failure_json IS NULL
      AND terminal_at IS NULL)
    OR
    (status = 'applied' AND failure_code IS NULL AND failure_json IS NULL AND terminal_at IS NOT NULL)
    OR
    (status = 'cancelled' AND applied_turn_id IS NULL
      AND applied_flow_run_id IS NULL AND failure_code IS NULL AND failure_json IS NULL
      AND terminal_at IS NOT NULL)
    OR
    (status = 'failed' AND applied_turn_id IS NULL
      AND applied_flow_run_id IS NULL AND failure_code IS NOT NULL AND terminal_at IS NOT NULL)
  ),
  CHECK (
    status <> 'queued'
    OR command_type IN ('captain.send_message', 'ainode.send_message', 'graph.run', 'turn.steer', 'steer.retarget_as_queue', 'reminder.cancel')
  ),
  CHECK (
    status = 'applied'
    OR command_type IN ('captain.send_message', 'graph.run', 'turn.steer', 'steer.retarget_as_queue', 'reminder.cancel')
    OR (command_type = 'ainode.send_message'
      AND target_flow_run_id IS NULL)
  ),
  CHECK (
    command_type <> 'captain.send_message'
    OR (
      input_item_id IS NOT NULL AND answer_json IS NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NOT NULL
      AND ((captain_pending_choice IS NULL AND target_turn_id IS NULL) OR (captain_pending_choice IS NOT NULL AND target_turn_id IS NOT NULL)) AND target_flow_run_id IS NULL
      AND target_input_request_id IS NULL
      AND queue_scope = 'conversation:' || target_conversation_id
    )
  ),
  CHECK (
    command_type <> 'ainode.send_message'
    OR (
      input_item_id IS NOT NULL AND answer_json IS NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NOT NULL
      AND target_turn_id IS NULL AND target_input_request_id IS NULL
      AND target_flow_run_id IS NULL
      AND queue_scope = 'conversation:' || target_conversation_id
    )
  ),
  CHECK (
    command_type <> 'graph.run'
    OR (
      input_item_id IS NULL AND answer_json IS NULL AND target_graph_id IS NOT NULL
      AND target_conversation_id IS NULL AND target_turn_id IS NULL
      AND target_flow_run_id IS NULL
      AND target_input_request_id IS NULL AND queue_scope = 'session:flow'
    )
  ),
  CHECK (
    command_type <> 'input.answer'
    OR (
      input_item_id IS NULL AND answer_json IS NOT NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NULL
      AND target_turn_id IS NULL AND target_flow_run_id IS NULL
      AND target_input_request_id IS NOT NULL
      AND queue_scope = 'input:' || target_input_request_id
    )
  ),
  CHECK (
    command_type NOT IN ('turn.pause', 'turn.continue', 'turn.retry_interrupted', 'turn.abandon_interrupted', 'conversation.interrupt')
    OR (
      input_item_id IS NULL AND answer_json IS NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NOT NULL
      AND target_turn_id IS NOT NULL AND target_flow_run_id IS NULL
      AND target_input_request_id IS NULL
      AND queue_scope = 'turn-control:' || target_turn_id
    )
  ),
  CHECK (
    command_type NOT IN ('flow.pause', 'flow.continue', 'flow.stop')
    OR (
      input_item_id IS NULL AND answer_json IS NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NULL
      AND target_turn_id IS NULL AND target_flow_run_id IS NOT NULL
      AND target_input_request_id IS NULL
      AND queue_scope = 'session:flow'
    )
  ),
  CHECK (
    command_type <> 'flow.restart'
    OR (
      input_item_id IS NULL AND answer_json IS NULL AND target_graph_id IS NULL
      AND target_graph_snapshot_id IS NULL AND target_conversation_id IS NULL
      AND target_turn_id IS NULL AND target_flow_run_id IS NOT NULL
      AND target_input_request_id IS NULL AND queue_scope = 'session:flow'
    )
  ),
  CHECK (
    status <> 'applied'
    OR (
      (command_type IN ('captain.send_message', 'ainode.send_message', 'steer.retarget_as_queue', 'turn.interrupt_and_run')
        AND applied_turn_id IS NOT NULL

        AND applied_flow_run_id IS NULL)
      OR (command_type = 'graph.run' AND applied_turn_id IS NULL
        AND applied_flow_run_id IS NOT NULL)
      OR (command_type = 'turn.retry_interrupted' AND applied_turn_id IS NOT NULL
        AND applied_flow_run_id IS NULL)
      OR (command_type = 'flow.restart' AND applied_turn_id IS NULL
        AND applied_flow_run_id IS NOT NULL)
      OR (command_type IN ('queue.item.run_now','turn.steer','steer.cancel','queue.item.cancel','queue.clear','queue.item.edit','queue.item.move','queue.hold','queue.release', 'session.pause', 'session.continue', 'input.answer', 'turn.pause', 'turn.continue', 'turn.abandon_interrupted', 'conversation.interrupt',
        'flow.pause', 'flow.continue', 'flow.stop', 'reminder.cancel')
        AND applied_turn_id IS NULL AND applied_flow_run_id IS NULL)
    )
  ),
  CHECK (command_type NOT IN ('turn.interrupt_and_run','queue.item.run_now') OR (
    status='applied' AND target_conversation_id IS NOT NULL AND queue_scope='conversation:' || target_conversation_id
    AND answer_json IS NULL AND target_graph_id IS NULL AND target_graph_snapshot_id IS NULL
    AND target_flow_run_id IS NULL AND target_input_request_id IS NULL
    AND ((command_type='turn.interrupt_and_run' AND target_turn_id IS NOT NULL AND input_item_id IS NOT NULL AND applied_turn_id IS NOT NULL)
      OR (command_type='queue.item.run_now' AND input_item_id IS NULL AND applied_turn_id IS NULL))
  )),
  CHECK (command_type NOT IN ('turn.steer','steer.cancel','steer.retarget_as_queue') OR (
    target_conversation_id IS NOT NULL AND target_turn_id IS NOT NULL
    AND answer_json IS NULL AND target_graph_id IS NULL AND target_graph_snapshot_id IS NULL
    AND target_flow_run_id IS NULL AND target_input_request_id IS NULL
    AND ((command_type='steer.cancel' AND input_item_id IS NULL AND status='applied')
      OR (command_type IN ('turn.steer','steer.retarget_as_queue') AND input_item_id IS NOT NULL))
    AND queue_scope=CASE WHEN command_type='steer.retarget_as_queue' THEN 'conversation:' || target_conversation_id ELSE 'turn-steer:' || target_turn_id END
  )),
  CHECK (command_type NOT IN ('queue.item.cancel','queue.clear','queue.item.edit','queue.item.move','queue.hold','queue.release') OR (
    status='applied' AND input_item_id IS NULL AND answer_json IS NULL
    AND target_graph_id IS NULL AND target_graph_snapshot_id IS NULL
    AND target_turn_id IS NULL AND target_flow_run_id IS NULL
    AND target_input_request_id IS NULL
    AND ((queue_scope='session:flow' AND target_conversation_id IS NULL)
      OR (target_conversation_id IS NOT NULL AND queue_scope='conversation:' || target_conversation_id))
  )),
  CHECK (command_type NOT IN ('session.pause','session.continue') OR (
    queue_scope='session:execution-control' AND status='applied'
    AND input_item_id IS NULL AND answer_json IS NULL
    AND target_graph_id IS NULL AND target_graph_snapshot_id IS NULL
    AND target_conversation_id IS NULL AND target_turn_id IS NULL
    AND target_flow_run_id IS NULL
    AND target_input_request_id IS NULL
  ))
) STRICT;

CREATE TABLE graphs (
  graph_id TEXT PRIMARY KEY NOT NULL CHECK (length(graph_id) > 0),
  selected_snapshot_id TEXT NOT NULL CHECK (length(selected_snapshot_id) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  FOREIGN KEY (graph_id, selected_snapshot_id)
    REFERENCES graph_snapshots(graph_id, graph_snapshot_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK (created_at <= updated_at)
) STRICT;

CREATE TABLE graph_snapshots (
  graph_snapshot_id TEXT PRIMARY KEY NOT NULL CHECK (length(graph_snapshot_id) > 0),
  graph_id TEXT NOT NULL REFERENCES graphs(graph_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  graph_json TEXT NOT NULL CHECK (json_valid(graph_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (graph_id, revision_no),
  UNIQUE (graph_id, graph_snapshot_id)
) STRICT;

CREATE TABLE flow_runs (
  flow_run_id TEXT PRIMARY KEY NOT NULL CHECK (length(flow_run_id) > 0),
  graph_snapshot_id TEXT NOT NULL REFERENCES graph_snapshots(graph_snapshot_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'pausing', 'paused', 'waiting_input', 'waiting_agent',
    'waiting_tool', 'succeeded', 'failed', 'cancelled', 'interrupted'
  )),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  started_at TEXT,
  terminal_at TEXT,
  continued_from_node_run_id TEXT REFERENCES node_runs(node_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  start_variables_json TEXT CHECK (
    start_variables_json IS NULL
    OR (json_valid(start_variables_json) AND json_type(start_variables_json) = 'object')
  ),
  CHECK (
    (status IN ('succeeded', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NOT NULL)
    OR (status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NULL)
  ),
  CHECK (
    status IN ('queued', 'pausing', 'paused', 'cancelled', 'interrupted')
    OR started_at IS NOT NULL
  ),
  CHECK (started_at IS NULL OR created_at <= started_at),
  CHECK (terminal_at IS NULL OR created_at <= terminal_at)
) STRICT;

CREATE TABLE node_runs (
  node_run_id TEXT PRIMARY KEY NOT NULL CHECK (length(node_run_id) > 0),
  flow_run_id TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT,
  graph_node_id TEXT NOT NULL CHECK (length(graph_node_id) > 0),
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'running', 'waiting_input', 'waiting_agent', 'waiting_tool', 'paused',
    'succeeded', 'failed', 'cancelled', 'interrupted'
  )),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  ready_event_seq INTEGER REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  started_at TEXT,
  terminal_at TEXT,
  UNIQUE (flow_run_id, graph_node_id, attempt),
  UNIQUE (flow_run_id, node_run_id),
  CHECK (
    (status IN ('succeeded', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NOT NULL)
    OR (status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NULL)
  ),
  CHECK (status NOT IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool', 'paused', 'succeeded', 'failed') OR started_at IS NOT NULL),
  CHECK (status <> 'succeeded' OR error_json IS NULL),
  CHECK (status <> 'failed' OR error_json IS NOT NULL),
  CHECK (started_at IS NULL OR created_at <= started_at),
  CHECK (terminal_at IS NULL OR created_at <= terminal_at),
  CHECK (status IN ('pending', 'cancelled', 'interrupted') OR ready_event_seq IS NOT NULL)
) STRICT;

CREATE TABLE node_results (
  node_result_id TEXT PRIMARY KEY NOT NULL CHECK (length(node_result_id) > 0),
  node_run_id TEXT NOT NULL UNIQUE REFERENCES node_runs(node_run_id) ON DELETE RESTRICT,
  value_kind TEXT NOT NULL CHECK (value_kind IN ('text', 'json', 'artifact')),
  text_body TEXT,
  json_body TEXT CHECK (json_body IS NULL OR json_valid(json_body)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (
    (value_kind = 'text' AND text_body IS NOT NULL AND json_body IS NULL)
    OR (value_kind = 'json' AND text_body IS NULL AND json_body IS NOT NULL)
    OR (value_kind = 'artifact' AND text_body IS NULL AND json_body IS NULL)
  )
) STRICT;

CREATE TABLE output_node_emissions (
  output_node_run_id TEXT PRIMARY KEY NOT NULL REFERENCES node_runs(node_run_id) ON DELETE RESTRICT,
  source_node_result_id TEXT NOT NULL REFERENCES node_results(node_result_id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
) STRICT;

CREATE TABLE flow_variables (
  flow_run_id TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT,
  variable_name TEXT NOT NULL CHECK (length(variable_name) > 0),
  is_set INTEGER NOT NULL CHECK (is_set IN (0, 1)),
  value_json TEXT CHECK (value_json IS NULL OR json_valid(value_json)),
  PRIMARY KEY (flow_run_id, variable_name),
  CHECK ((is_set = 0 AND value_json IS NULL) OR (is_set = 1 AND value_json IS NOT NULL))
) STRICT;

CREATE TABLE guard_checks (
  guard_check_id TEXT PRIMARY KEY NOT NULL CHECK (length(guard_check_id) > 0),
  node_run_id TEXT NOT NULL REFERENCES node_runs(node_run_id) ON DELETE RESTRICT,
  guard_id TEXT NOT NULL CHECK (length(guard_id) > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
) STRICT;

CREATE TABLE guard_policy_decisions (
  policy_decision_id TEXT PRIMARY KEY NOT NULL CHECK (length(policy_decision_id) > 0),
  node_run_id TEXT NOT NULL UNIQUE REFERENCES node_runs(node_run_id) ON DELETE RESTRICT,
  policy_id TEXT NOT NULL CHECK (length(policy_id) > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code TEXT NOT NULL CHECK (length(reason_code) > 0),
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
) STRICT;

CREATE TABLE actors (
  actor_id TEXT PRIMARY KEY NOT NULL CHECK (length(actor_id) > 0),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('captain', 'ordinary', 'teammate', 'nimbling')),
  parent_actor_id TEXT REFERENCES actors(actor_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  teammate_id TEXT,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'closed', 'archived')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  terminal_at TEXT,
  CHECK (parent_actor_id IS NULL OR parent_actor_id <> actor_id),
  CHECK (
    (actor_kind = 'captain' AND parent_actor_id IS NULL AND teammate_id IS NULL)
    OR (actor_kind IN ('ordinary', 'nimbling') AND parent_actor_id IS NOT NULL AND teammate_id IS NULL)
    OR (actor_kind = 'teammate' AND teammate_id IS NOT NULL)
  ),
  CHECK (
    (lifecycle = 'active' AND terminal_at IS NULL)
    OR (lifecycle IN ('closed', 'archived') AND terminal_at IS NOT NULL)
  ),
  CHECK (created_at <= updated_at),
  CHECK (terminal_at IS NULL OR updated_at <= terminal_at)
) STRICT;

CREATE TABLE conversations (
  conversation_id TEXT PRIMARY KEY NOT NULL CHECK (length(conversation_id) > 0),
  owner_actor_id TEXT UNIQUE REFERENCES actors(actor_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  owner_discriminator TEXT CHECK (owner_discriminator IS NULL OR owner_discriminator = 'actor_default_ai_node'),
  title TEXT NOT NULL,
  avatar_id TEXT CHECK (avatar_id IS NULL OR length(avatar_id) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  closed_at TEXT,
  CHECK ((owner_actor_id IS NOT NULL) <> (owner_discriminator IS NOT NULL)),
  CHECK (closed_at IS NULL OR created_at <= closed_at)
) STRICT;

-- node_run_id NULL: the node's owner in the Run (conversation_scope "run"); set: one visit's owner ("visit").
CREATE TABLE ai_node_owners (
  flow_run_id TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE RESTRICT,
  graph_node_id TEXT NOT NULL CHECK (length(graph_node_id) > 0),
  actor_id TEXT UNIQUE REFERENCES actors(actor_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(conversation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  node_run_id TEXT REFERENCES node_runs(node_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE UNIQUE INDEX ai_node_owners_run_scope_idx ON ai_node_owners(flow_run_id, graph_node_id) WHERE node_run_id IS NULL;
CREATE UNIQUE INDEX ai_node_owners_visit_scope_idx ON ai_node_owners(node_run_id) WHERE node_run_id IS NOT NULL;

CREATE TABLE conversation_items (
  item_id TEXT PRIMARY KEY NOT NULL CHECK (length(item_id) > 0),
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE RESTRICT,
  item_ordinal INTEGER NOT NULL CHECK (item_ordinal > 0),
  item_kind TEXT NOT NULL CHECK (item_kind IN (
    'user_input', 'assistant_output', 'tool_call', 'tool_result', 'result_handoff', 'system'
  )),
  text_body TEXT,
  json_body TEXT CHECK (json_body IS NULL OR json_valid(json_body)),
  producer_turn_id TEXT REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (conversation_id, item_ordinal),
  UNIQUE (conversation_id, item_id),
  CHECK (text_body IS NULL OR json_body IS NULL),
  CHECK (
    (item_kind = 'user_input' AND producer_turn_id IS NULL)
    OR (item_kind IN ('assistant_output', 'tool_call', 'tool_result', 'result_handoff') AND producer_turn_id IS NOT NULL)
    OR item_kind = 'system'
  )
) STRICT;

CREATE TABLE turns (
  turn_id TEXT PRIMARY KEY NOT NULL CHECK (length(turn_id) > 0),
  conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE RESTRICT,
  input_item_id TEXT NOT NULL,
  actor_id TEXT REFERENCES actors(actor_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  actor_discriminator TEXT CHECK (actor_discriminator IS NULL OR actor_discriminator = 'actor_default_ai_node'),
  node_run_id TEXT REFERENCES node_runs(node_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  parent_turn_id TEXT REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  retry_of_turn_id TEXT UNIQUE REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  execution_teammate_id TEXT,
  ready_event_seq INTEGER REFERENCES events(event_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'pausing', 'waiting_input', 'waiting_agent', 'waiting_tool',
    'paused', 'completed', 'failed', 'cancelled', 'interrupted'
  )),
  turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  started_at TEXT,
  terminal_at TEXT,
  UNIQUE (conversation_id, turn_ordinal),
  FOREIGN KEY (conversation_id, input_item_id)
    REFERENCES conversation_items(conversation_id, item_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK ((actor_id IS NOT NULL) <> (actor_discriminator IS NOT NULL)),
  CHECK (parent_turn_id IS NULL OR parent_turn_id <> turn_id),
  CHECK (retry_of_turn_id IS NULL OR retry_of_turn_id <> turn_id),
  CHECK (
    (status IN ('completed', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NOT NULL)
    OR (status NOT IN ('completed', 'failed', 'cancelled', 'interrupted') AND terminal_at IS NULL)
  ),
  CHECK (status NOT IN ('running', 'pausing', 'waiting_input', 'waiting_agent', 'waiting_tool', 'completed', 'failed') OR started_at IS NOT NULL),
  CHECK (status <> 'queued' OR ready_event_seq IS NOT NULL),
  CHECK (started_at IS NULL OR created_at <= started_at),
  CHECK (terminal_at IS NULL OR created_at <= terminal_at)
) STRICT;

CREATE TABLE model_calls (
  model_call_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE RESTRICT,
  call_ordinal INTEGER NOT NULL CHECK (call_ordinal > 0),
  provider_id TEXT NOT NULL CHECK (length(provider_id) > 0),
  model_id TEXT NOT NULL CHECK (length(model_id) > 0),
  response_first_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  response_last_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  stop_reason TEXT,
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  UNIQUE (turn_id, call_ordinal),
  CHECK ((response_first_item_id IS NULL) = (response_last_item_id IS NULL))
) STRICT;

CREATE TABLE tool_invocations (
  tool_invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  tool_id TEXT NOT NULL CHECK (length(tool_id) > 0),
  source_model_call_id TEXT REFERENCES model_calls(model_call_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  source_tool_call_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  direct_turn_id TEXT REFERENCES turns(turn_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  direct_node_run_id TEXT REFERENCES node_runs(node_run_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  direct_input_json TEXT CHECK (direct_input_json IS NULL OR json_valid(direct_input_json)),
  result_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  CHECK (
    (source_model_call_id IS NOT NULL AND source_tool_call_item_id IS NOT NULL
      AND direct_turn_id IS NULL AND direct_node_run_id IS NULL AND direct_input_json IS NULL
      AND result_json IS NULL)
    OR
    (source_model_call_id IS NULL AND source_tool_call_item_id IS NULL
      AND ((direct_turn_id IS NOT NULL) <> (direct_node_run_id IS NOT NULL))
      AND direct_input_json IS NOT NULL AND result_item_id IS NULL)
  )
) STRICT;

CREATE TABLE input_requests (
  input_request_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'cancelled'))
) STRICT;

CREATE TABLE typescript_executions (
  typescript_execution_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  node_run_id TEXT NOT NULL UNIQUE REFERENCES node_runs(node_run_id) ON DELETE RESTRICT,
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  diagnostics_json TEXT CHECK (diagnostics_json IS NULL OR json_valid(diagnostics_json)),
  variable_writes_json TEXT CHECK (
    variable_writes_json IS NULL
    OR (json_valid(variable_writes_json) AND json_type(variable_writes_json) = 'array')
  )
) STRICT;

CREATE TABLE shell_processes (
  process_ref TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  origin_tool_invocation_id TEXT NOT NULL UNIQUE REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT,
  command TEXT NOT NULL CHECK (length(command) > 0),
  cwd TEXT,
  shell TEXT,
  readiness_json TEXT CHECK (readiness_json IS NULL OR json_valid(readiness_json)),
  exit_code INTEGER,
  signal TEXT,
  timed_out INTEGER CHECK (timed_out IS NULL OR timed_out IN (0, 1)),
  stdout_bytes INTEGER NOT NULL DEFAULT 0 CHECK (stdout_bytes >= 0),
  stderr_bytes INTEGER NOT NULL DEFAULT 0 CHECK (stderr_bytes >= 0),
  stdout_truncated INTEGER NOT NULL DEFAULT 0 CHECK (stdout_truncated IN (0, 1)),
  stderr_truncated INTEGER NOT NULL DEFAULT 0 CHECK (stderr_truncated IN (0, 1)),
  stdout_tail TEXT,
  stderr_tail TEXT,
  diagnostics_json TEXT CHECK (
    diagnostics_json IS NULL OR (
      json_valid(diagnostics_json)
      AND length(CAST(diagnostics_json AS BLOB)) <= ${SHELL_DIAGNOSTICS_MAX_BYTES}
    )
  )
) STRICT;

-- What the page shows of a finished Shell command: stdout and stderr in arrival
-- order with their color codes, head and tail kept. The model never reads it.
CREATE TABLE shell_console_outputs (
  tool_invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_invocations(tool_invocation_id) ON DELETE RESTRICT,
  head_text TEXT NOT NULL,
  tail_text TEXT NOT NULL,
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  next_sequence INTEGER NOT NULL CHECK (next_sequence >= 0)
) STRICT;

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY NOT NULL CHECK (
    length(artifact_id) BETWEEN 1 AND 256
    AND artifact_id GLOB '[A-Za-z0-9]*'
    AND artifact_id NOT GLOB '*[^A-Za-z0-9._:-]*'
  ),
  artifact_kind TEXT NOT NULL CHECK (length(artifact_kind) > 0),
  mime TEXT NOT NULL CHECK (length(mime) > 0),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (
    length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('inline', 'file')),
  inline_bytes BLOB,
  storage_path TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (
    (storage_kind = 'inline' AND inline_bytes IS NOT NULL AND storage_path IS NULL
      AND length(inline_bytes) = size_bytes)
    OR
    (storage_kind = 'file' AND inline_bytes IS NULL AND storage_path IS NOT NULL
      AND length(storage_path) > 0)
  )
) STRICT;

CREATE TABLE artifact_links (
  artifact_link_id INTEGER PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT REFERENCES operations(operation_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  conversation_item_id TEXT REFERENCES conversation_items(item_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  node_result_id TEXT REFERENCES node_results(node_result_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL CHECK (length(role) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  CHECK (
    (operation_id IS NOT NULL) + (conversation_item_id IS NOT NULL) + (node_result_id IS NOT NULL) = 1
  )
) STRICT;
`;

const indexSql = `
CREATE INDEX events_event_type_seq_idx ON events(event_type, event_seq);
CREATE INDEX events_operation_seq_idx ON events(operation_id, event_seq) WHERE operation_id IS NOT NULL;
CREATE INDEX events_operation_lifecycle_page_idx
  ON events(event_seq DESC, operation_id DESC)
  WHERE operation_id IS NOT NULL AND event_type IN (
    'operation.starting', 'operation.running', 'operation.terminal'
  );
CREATE INDEX events_operation_active_state_page_idx
  ON events(event_type, event_seq DESC, operation_id);
CREATE INDEX events_operation_terminal_state_page_idx
  ON events(
    json_extract(payload_json, '$.operation_status'),
    event_seq DESC,
    operation_id
  )
  WHERE operation_id IS NOT NULL AND event_type='operation.terminal';
CREATE INDEX events_operation_terminal_outcome_page_idx
  ON events(
    json_extract(payload_json, '$.operation_status'),
    json_extract(payload_json, '$.outcome'),
    event_seq DESC,
    operation_id
  )
  WHERE operation_id IS NOT NULL AND event_type='operation.terminal';
CREATE INDEX events_operation_terminal_outcome_only_page_idx
  ON events(
    json_extract(payload_json, '$.outcome'),
    event_seq DESC,
    operation_id
  )
  WHERE operation_id IS NOT NULL AND event_type='operation.terminal';
CREATE INDEX events_subject_seq_idx ON events(subject_kind, subject_id, event_seq) WHERE subject_kind IS NOT NULL;
CREATE INDEX events_subject_state_page_idx
  ON events(
    subject_kind,
    event_type,
    json_extract(payload_json, '$.status'),
    event_seq,
    subject_id
  ) WHERE subject_kind IS NOT NULL;
CREATE INDEX events_conversation_closed_page_idx
  ON events(event_seq, subject_id)
  WHERE subject_kind='conversation' AND event_type='conversation.closed';
CREATE INDEX events_actor_lifecycle_page_idx
  ON events(json_extract(payload_json, '$.lifecycle'), event_seq, subject_id)
  WHERE subject_kind='actor' AND event_type='actor.lifecycle_changed';
CREATE UNIQUE INDEX events_one_captain_retry_resolution_idx
  ON events(caused_by_event_seq)
  WHERE event_type = 'turn.interrupted_retried';

CREATE UNIQUE INDEX commands_one_answer_idx
  ON commands(target_input_request_id)
  WHERE command_type = 'input.answer';
CREATE UNIQUE INDEX commands_one_queued_graph_run_idx
  ON commands((1))
  WHERE command_type = 'graph.run' AND status = 'queued';
CREATE INDEX commands_queue_head_idx ON commands(queue_scope, status, queue_seq);

CREATE UNIQUE INDEX flow_runs_one_nonterminal_idx
  ON flow_runs((1))
  WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted');
CREATE INDEX flow_runs_snapshot_idx ON flow_runs(graph_snapshot_id, created_at);

CREATE UNIQUE INDEX node_runs_one_nonterminal_attempt_idx
  ON node_runs(flow_run_id, graph_node_id)
  WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted');
CREATE INDEX node_runs_flow_status_idx ON node_runs(flow_run_id, status);
CREATE INDEX node_runs_graph_node_idx ON node_runs(graph_node_id, flow_run_id, node_run_id);

CREATE UNIQUE INDEX actors_one_captain_idx ON actors((1)) WHERE actor_kind = 'captain';
CREATE UNIQUE INDEX actors_one_teammate_idx ON actors(teammate_id) WHERE actor_kind = 'teammate';
CREATE INDEX actors_parent_idx ON actors(parent_actor_id) WHERE parent_actor_id IS NOT NULL;
CREATE INDEX actors_kind_idx ON actors(actor_kind, actor_id);
CREATE INDEX actors_lifecycle_idx ON actors(lifecycle, actor_id);

CREATE INDEX conversations_owner_idx
  ON conversations(owner_actor_id, conversation_id)
  WHERE owner_actor_id IS NOT NULL;
CREATE INDEX conversations_closed_idx ON conversations(closed_at, conversation_id);

CREATE UNIQUE INDEX turns_one_active_conversation_idx
  ON turns(conversation_id)
  WHERE status IN ('running', 'pausing', 'waiting_input', 'waiting_agent', 'waiting_tool');
CREATE UNIQUE INDEX turns_one_active_actor_idx
  ON turns(actor_id)
  WHERE actor_id IS NOT NULL AND status IN ('running', 'pausing', 'waiting_input', 'waiting_agent', 'waiting_tool');
CREATE UNIQUE INDEX turns_one_teammate_lane_idx
  ON turns(execution_teammate_id)
  WHERE execution_teammate_id IS NOT NULL AND status IN ('running', 'pausing');
CREATE UNIQUE INDEX turns_one_base_input_idx
  ON turns(input_item_id)
  WHERE retry_of_turn_id IS NULL;
CREATE INDEX turns_ready_idx ON turns(ready_event_seq) WHERE status = 'queued';
CREATE INDEX turns_global_ordinal_idx ON turns(turn_ordinal, turn_id);
CREATE INDEX turns_actor_ordinal_idx
  ON turns(actor_id, turn_ordinal DESC, turn_id DESC)
  WHERE actor_id IS NOT NULL;
CREATE INDEX turns_conversation_ordinal_idx
  ON turns(conversation_id, turn_ordinal, turn_id);
CREATE INDEX turns_node_ordinal_idx
  ON turns(node_run_id, turn_ordinal, turn_id) WHERE node_run_id IS NOT NULL;

CREATE INDEX operations_kind_idx ON operations(operation_kind, operation_id);
CREATE INDEX operations_status_idx ON operations(operation_status, operation_id);
CREATE INDEX model_calls_provider_idx ON model_calls(provider_id, model_call_id);
CREATE INDEX model_calls_model_idx ON model_calls(model_id, model_call_id);
CREATE INDEX model_calls_provider_model_idx
  ON model_calls(provider_id, model_id, model_call_id);

CREATE INDEX tool_invocations_model_source_idx
  ON tool_invocations(source_model_call_id) WHERE source_model_call_id IS NOT NULL;
CREATE INDEX tool_invocations_direct_turn_idx
  ON tool_invocations(direct_turn_id) WHERE direct_turn_id IS NOT NULL;
CREATE INDEX tool_invocations_direct_node_idx
  ON tool_invocations(direct_node_run_id) WHERE direct_node_run_id IS NOT NULL;
CREATE INDEX tool_invocations_tool_idx ON tool_invocations(tool_id, tool_invocation_id);

CREATE INDEX artifact_links_artifact_idx ON artifact_links(artifact_id);
CREATE UNIQUE INDEX artifact_links_operation_slot_idx
  ON artifact_links(operation_id, role, ordinal) WHERE operation_id IS NOT NULL;
CREATE UNIQUE INDEX artifact_links_item_slot_idx
  ON artifact_links(conversation_item_id, role, ordinal) WHERE conversation_item_id IS NOT NULL;
CREATE UNIQUE INDEX artifact_links_result_slot_idx
  ON artifact_links(node_result_id, role, ordinal) WHERE node_result_id IS NOT NULL;
`;

const triggerSql = `
CREATE TRIGGER storage_metadata_singleton_before_insert
BEFORE INSERT ON storage_metadata
WHEN EXISTS (SELECT 1 FROM storage_metadata)
BEGIN
  SELECT RAISE(ABORT, 'storage_metadata singleton already exists');
END;
CREATE TRIGGER storage_metadata_no_update BEFORE UPDATE ON storage_metadata
BEGIN SELECT RAISE(ABORT, 'storage_metadata is immutable'); END;
CREATE TRIGGER storage_metadata_no_delete BEFORE DELETE ON storage_metadata
BEGIN SELECT RAISE(ABORT, 'storage_metadata is immutable'); END;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_captain_retry_shape_after_insert
AFTER INSERT ON events
WHEN NEW.event_type IN ('turn.interrupted_retryable', 'turn.interrupted_retried')
BEGIN
  SELECT CASE WHEN NEW.subject_kind <> 'turn'
    THEN RAISE(ABORT, 'Captain retry Event must have a Turn subject') END;
  SELECT CASE
    WHEN NEW.event_type = 'turn.interrupted_retried' AND NOT EXISTS (
      SELECT 1 FROM events retryable
      WHERE retryable.event_seq = NEW.caused_by_event_seq
        AND retryable.event_type = 'turn.interrupted_retryable'
        AND retryable.subject_kind = 'turn'
    )
    THEN RAISE(ABORT, 'Captain retry resolution must target a retryable Event')
  END;
END;

CREATE TRIGGER operations_validate_child_after_insert
AFTER INSERT ON operations
BEGIN
  SELECT CASE WHEN (
    (SELECT count(*) FROM model_calls WHERE model_call_id = NEW.operation_id) +
    (SELECT count(*) FROM tool_invocations WHERE tool_invocation_id = NEW.operation_id) +
    (SELECT count(*) FROM typescript_executions WHERE typescript_execution_id = NEW.operation_id) +
    (SELECT count(*) FROM shell_processes WHERE process_ref = NEW.operation_id)
  ) <> 1 THEN RAISE(ABORT, 'Operation requires exactly one concrete child') END;
  SELECT CASE WHEN
    (NEW.operation_kind = 'model' AND NOT EXISTS (SELECT 1 FROM model_calls WHERE model_call_id = NEW.operation_id))
    OR (NEW.operation_kind = 'tool' AND NOT EXISTS (SELECT 1 FROM tool_invocations WHERE tool_invocation_id = NEW.operation_id))
    OR (NEW.operation_kind = 'typescript' AND NOT EXISTS (SELECT 1 FROM typescript_executions WHERE typescript_execution_id = NEW.operation_id))
    OR (NEW.operation_kind = 'shell' AND NOT EXISTS (SELECT 1 FROM shell_processes WHERE process_ref = NEW.operation_id))
    THEN RAISE(ABORT, 'Operation kind does not match its concrete child') END;
END;
CREATE TRIGGER operations_immutable_identity_before_update
BEFORE UPDATE ON operations
BEGIN
  SELECT CASE WHEN NEW.operation_id <> OLD.operation_id
    OR NEW.operation_kind <> OLD.operation_kind OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'Operation identity is immutable') END;
  SELECT CASE WHEN OLD.operation_status IN ('finished', 'crashed')
    THEN RAISE(ABORT, 'terminal Operation is immutable') END;
  SELECT CASE WHEN NOT (
    (OLD.operation_status = 'starting' AND NEW.operation_status IN ('starting', 'running', 'finished', 'crashed'))
    OR (OLD.operation_status = 'running' AND NEW.operation_status IN ('running', 'finished', 'crashed'))
  ) THEN RAISE(ABORT, 'illegal Operation lifecycle transition') END;
END;
CREATE TRIGGER operations_no_delete BEFORE DELETE ON operations
BEGIN SELECT RAISE(ABORT, 'Operation history cannot be deleted'); END;

CREATE TRIGGER model_calls_reject_late_subtype_before_insert
BEFORE INSERT ON model_calls
WHEN EXISTS (SELECT 1 FROM operations WHERE operation_id = NEW.model_call_id)
BEGIN SELECT RAISE(ABORT, 'Operation child must be inserted before its parent'); END;
CREATE TRIGGER tool_invocations_reject_late_subtype_before_insert
BEFORE INSERT ON tool_invocations
WHEN EXISTS (SELECT 1 FROM operations WHERE operation_id = NEW.tool_invocation_id)
BEGIN SELECT RAISE(ABORT, 'Operation child must be inserted before its parent'); END;
CREATE TRIGGER typescript_executions_reject_late_subtype_before_insert
BEFORE INSERT ON typescript_executions
WHEN EXISTS (SELECT 1 FROM operations WHERE operation_id = NEW.typescript_execution_id)
BEGIN SELECT RAISE(ABORT, 'Operation child must be inserted before its parent'); END;
CREATE TRIGGER shell_processes_reject_late_subtype_before_insert
BEFORE INSERT ON shell_processes
WHEN EXISTS (SELECT 1 FROM operations WHERE operation_id = NEW.process_ref)
BEGIN SELECT RAISE(ABORT, 'Operation child must be inserted before its parent'); END;

CREATE TRIGGER operations_validate_terminal_child_after_update
AFTER UPDATE OF operation_status, outcome, terminal_at ON operations
WHEN NEW.operation_status IN ('finished', 'crashed')
BEGIN
  SELECT CASE WHEN NEW.operation_kind = 'model' AND NOT EXISTS (
    SELECT 1 FROM model_calls child WHERE child.model_call_id = NEW.operation_id AND (
      (NEW.operation_status = 'finished' AND NEW.outcome = 'success'
        AND child.response_first_item_id IS NOT NULL AND child.response_last_item_id IS NOT NULL
        AND child.error_json IS NULL)
      OR (NOT (NEW.operation_status = 'finished' AND NEW.outcome = 'success')
        AND child.response_first_item_id IS NULL AND child.response_last_item_id IS NULL
        AND child.error_json IS NOT NULL)
    )
  ) THEN RAISE(ABORT, 'ModelCall terminal content does not match Operation outcome') END;

  SELECT CASE WHEN NEW.operation_kind = 'tool' AND NOT EXISTS (
    SELECT 1 FROM tool_invocations child WHERE child.tool_invocation_id = NEW.operation_id AND (
      (child.source_model_call_id IS NOT NULL AND (
        (NEW.operation_status = 'finished' AND NEW.outcome = 'success'
          AND child.result_item_id IS NOT NULL AND child.result_json IS NULL AND child.error_json IS NULL)
        OR (NEW.operation_status = 'finished' AND NEW.outcome IN ('failure', 'denied', 'invalid')
          AND child.result_item_id IS NOT NULL AND child.result_json IS NULL AND child.error_json IS NOT NULL)
        OR ((NEW.operation_status = 'crashed' OR NEW.outcome IN ('cancelled', 'interrupted', 'unknown'))
          AND child.result_item_id IS NULL AND child.result_json IS NULL AND child.error_json IS NOT NULL)
      ))
      OR (child.source_model_call_id IS NULL AND (
        (NEW.operation_status = 'finished' AND NEW.outcome = 'success'
          AND child.result_item_id IS NULL AND child.error_json IS NULL
          AND (child.result_json IS NOT NULL OR EXISTS (
            SELECT 1 FROM artifact_links link WHERE link.operation_id = NEW.operation_id
          )))
        OR (NEW.operation_status = 'finished' AND NEW.outcome IN ('failure', 'denied', 'invalid')
          AND child.result_item_id IS NULL AND child.result_json IS NULL AND child.error_json IS NOT NULL)
        OR ((NEW.operation_status = 'crashed' OR NEW.outcome IN ('cancelled', 'interrupted', 'unknown'))
          AND child.result_item_id IS NULL AND child.result_json IS NULL AND child.error_json IS NOT NULL)
      ))
    )
  ) THEN RAISE(ABORT, 'ToolInvocation terminal content does not match Operation outcome') END;

  SELECT CASE WHEN NEW.operation_kind = 'typescript' AND NOT EXISTS (
    SELECT 1 FROM typescript_executions child
    WHERE child.typescript_execution_id = NEW.operation_id AND (
      (NEW.operation_status = 'finished' AND NEW.outcome = 'success'
        AND child.result_json IS NOT NULL)
      OR (NOT (NEW.operation_status = 'finished' AND NEW.outcome = 'success')
        AND child.result_json IS NULL AND child.diagnostics_json IS NOT NULL)
    )
  ) THEN RAISE(ABORT, 'TypeScript terminal content does not match Operation outcome') END;

  SELECT CASE WHEN NEW.operation_kind = 'shell' AND NOT EXISTS (
    SELECT 1 FROM shell_processes child WHERE child.process_ref = NEW.operation_id AND (
      (NEW.operation_status = 'finished' AND NEW.outcome = 'success'
        AND child.exit_code = 0 AND child.signal IS NULL AND child.timed_out = 0)
      OR (NEW.operation_status = 'finished' AND NEW.outcome = 'failure'
        AND child.diagnostics_json IS NOT NULL AND child.timed_out IN (0, 1)
        AND (child.timed_out = 1 OR child.signal IS NOT NULL OR child.exit_code <> 0)
        AND (child.timed_out = 1 OR (child.exit_code IS NULL) <> (child.signal IS NULL)))
      OR (NEW.operation_status = 'finished' AND NEW.outcome IN ('denied', 'invalid')
        AND child.exit_code IS NULL AND child.signal IS NULL AND child.timed_out IS NULL
        AND child.diagnostics_json IS NOT NULL)
      OR ((NEW.operation_status = 'crashed' OR NEW.outcome IN ('cancelled', 'interrupted', 'unknown'))
        AND child.exit_code IS NULL AND child.signal IS NULL AND child.timed_out IS NULL
        AND child.diagnostics_json IS NOT NULL)
    )
  ) THEN RAISE(ABORT, 'ShellProcess terminal content does not match Operation outcome') END;
END;

CREATE TRIGGER commands_immutable_request_before_update
BEFORE UPDATE ON commands
BEGIN
  SELECT CASE WHEN NEW.command_id <> OLD.command_id
    OR NEW.client_command_id <> OLD.client_command_id
    OR NEW.request_hash <> OLD.request_hash OR NEW.command_type <> OLD.command_type
    OR NEW.queue_scope <> OLD.queue_scope OR NEW.queue_seq <> OLD.queue_seq
    OR NEW.input_item_id IS NOT OLD.input_item_id OR NEW.answer_json IS NOT OLD.answer_json
    OR NEW.target_graph_id IS NOT OLD.target_graph_id
    OR NEW.target_graph_snapshot_id IS NOT OLD.target_graph_snapshot_id
    OR NEW.target_conversation_id IS NOT OLD.target_conversation_id
    OR NEW.expected_retryable_event_seq IS NOT OLD.expected_retryable_event_seq
    OR NEW.captain_pending_choice IS NOT OLD.captain_pending_choice
    OR NEW.target_turn_id IS NOT OLD.target_turn_id
    OR NEW.target_flow_run_id IS NOT OLD.target_flow_run_id
    OR NEW.target_reminder_id IS NOT OLD.target_reminder_id
    OR NEW.target_input_request_id IS NOT OLD.target_input_request_id
    OR NEW.continue_from_node_run_id IS NOT OLD.continue_from_node_run_id
    OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'Command request and targets are immutable') END;
  SELECT CASE WHEN OLD.status <> 'queued'
    THEN RAISE(ABORT, 'terminal Command is immutable') END;
  SELECT CASE WHEN NEW.status = 'queued' AND (
    NEW.applied_turn_id IS NOT OLD.applied_turn_id
    OR NEW.applied_flow_run_id IS NOT OLD.applied_flow_run_id
    OR NEW.failure_code IS NOT OLD.failure_code OR NEW.failure_json IS NOT OLD.failure_json
    OR NEW.terminal_at IS NOT OLD.terminal_at
  ) THEN RAISE(ABORT, 'queued Command cannot acquire terminal fields') END;
END;
${COMMAND_TRIGGER_SQL}
CREATE TRIGGER graphs_immutable_fields_before_update
BEFORE UPDATE ON graphs
WHEN NEW.graph_id <> OLD.graph_id OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Graph identity is immutable'); END;
CREATE TRIGGER graphs_no_delete BEFORE DELETE ON graphs
BEGIN SELECT RAISE(ABORT, 'Graph history cannot be deleted'); END;

CREATE TRIGGER flow_runs_lifecycle_before_update
BEFORE UPDATE ON flow_runs
BEGIN
  SELECT CASE WHEN NEW.flow_run_id <> OLD.flow_run_id
    OR NEW.graph_snapshot_id <> OLD.graph_snapshot_id OR NEW.created_at <> OLD.created_at
    OR NEW.continued_from_node_run_id IS NOT OLD.continued_from_node_run_id
    OR (OLD.start_variables_json IS NOT NULL AND NEW.start_variables_json IS NOT OLD.start_variables_json)
    THEN RAISE(ABORT, 'FlowRun identity is immutable') END;
  SELECT CASE WHEN OLD.status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    THEN RAISE(ABORT, 'terminal FlowRun is immutable') END;
  SELECT CASE WHEN OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at
    THEN RAISE(ABORT, 'FlowRun start time is immutable once set') END;
  SELECT CASE WHEN NOT (
    (OLD.status = 'queued' AND NEW.status IN ('queued', 'running', 'pausing', 'paused', 'cancelled', 'interrupted'))
    OR (OLD.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool')
      AND NEW.status IN ('running', 'waiting_input', 'waiting_agent', 'waiting_tool',
        'pausing', 'succeeded', 'failed', 'cancelled', 'interrupted'))
    OR (OLD.status = 'pausing' AND NEW.status IN ('pausing', 'paused', 'cancelled', 'interrupted'))
    OR (OLD.status = 'paused' AND NEW.status IN ('paused', 'queued', 'running', 'waiting_input',
      'waiting_agent', 'waiting_tool', 'cancelled', 'interrupted'))
  ) THEN RAISE(ABORT, 'illegal FlowRun lifecycle transition') END;
END;
CREATE TRIGGER flow_runs_validate_continuation_after_insert
AFTER INSERT ON flow_runs WHEN NEW.continued_from_node_run_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM node_runs source
    JOIN flow_runs parent ON parent.flow_run_id = source.flow_run_id
    JOIN graph_snapshots parent_snapshot ON parent_snapshot.graph_snapshot_id = parent.graph_snapshot_id
    JOIN graph_snapshots fresh_snapshot ON fresh_snapshot.graph_snapshot_id = NEW.graph_snapshot_id
    WHERE source.node_run_id = NEW.continued_from_node_run_id
      AND parent.flow_run_id <> NEW.flow_run_id
      AND parent.status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
      AND source.ready_event_seq IS NOT NULL
      AND parent_snapshot.graph_id = fresh_snapshot.graph_id
  ) THEN RAISE(ABORT, 'FlowRun continuation must name a started attempt of an ended Run of the same Graph') END;
END;
CREATE TRIGGER flow_runs_no_delete BEFORE DELETE ON flow_runs
BEGIN SELECT RAISE(ABORT, 'FlowRun history cannot be deleted'); END;

CREATE TRIGGER node_runs_lifecycle_before_update
BEFORE UPDATE ON node_runs
BEGIN
  SELECT CASE WHEN NEW.node_run_id <> OLD.node_run_id OR NEW.flow_run_id <> OLD.flow_run_id
    OR NEW.graph_node_id <> OLD.graph_node_id OR NEW.attempt <> OLD.attempt
    OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'NodeRun identity and attempt are immutable') END;
  SELECT CASE WHEN OLD.status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    THEN RAISE(ABORT, 'terminal NodeRun is immutable') END;
  SELECT CASE WHEN OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at
    THEN RAISE(ABORT, 'NodeRun start time is immutable once set') END;
  SELECT CASE WHEN NOT (
    (OLD.status = 'pending' AND NEW.status IN ('pending', 'ready', 'cancelled', 'interrupted'))
    OR (OLD.status = 'ready' AND NEW.status IN ('ready', 'running', 'cancelled', 'interrupted'))
    OR (OLD.status = 'running' AND NEW.status IN ('running', 'waiting_input', 'waiting_agent',
      'waiting_tool', 'paused', 'succeeded', 'failed', 'cancelled', 'interrupted'))
    OR (OLD.status IN ('waiting_input', 'waiting_agent', 'waiting_tool')
      AND NEW.status IN ('waiting_input', 'waiting_agent', 'waiting_tool',
        'ready', 'paused', 'cancelled', 'interrupted'))
    OR (OLD.status = 'paused' AND NEW.status IN ('paused', 'running', 'ready', 'cancelled', 'interrupted'))
  ) THEN RAISE(ABORT, 'illegal NodeRun lifecycle transition') END;
END;
CREATE TRIGGER node_runs_validate_ready_event_after_insert
AFTER INSERT ON node_runs WHEN NEW.ready_event_seq IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events WHERE event_seq = NEW.ready_event_seq
      AND event_type = 'node_run.ready' AND subject_kind = 'node_run'
      AND subject_id = NEW.node_run_id
  ) THEN RAISE(ABORT, 'NodeRun ready_event_seq must name its node_run.ready Event') END;
END;
CREATE TRIGGER node_runs_validate_ready_event_after_update
AFTER UPDATE OF ready_event_seq, status ON node_runs WHEN NEW.ready_event_seq IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events WHERE event_seq = NEW.ready_event_seq
      AND event_type = 'node_run.ready' AND subject_kind = 'node_run'
      AND subject_id = NEW.node_run_id
  ) THEN RAISE(ABORT, 'NodeRun ready_event_seq must name its node_run.ready Event') END;
END;
CREATE TRIGGER node_runs_no_delete BEFORE DELETE ON node_runs
BEGIN SELECT RAISE(ABORT, 'NodeRun history cannot be deleted'); END;

CREATE TRIGGER node_results_validate_after_insert
AFTER INSERT ON node_results
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM node_runs producer JOIN flow_runs flow ON flow.flow_run_id = producer.flow_run_id
    WHERE producer.node_run_id = NEW.node_run_id AND producer.status = 'succeeded'
      AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'NodeResult requires a successful producer in a nonterminal Flow') END;
  SELECT CASE WHEN NEW.value_kind = 'artifact' AND NOT EXISTS (
    SELECT 1 FROM artifact_links link
    WHERE link.node_result_id = NEW.node_result_id AND link.role = 'result'
  ) THEN RAISE(ABORT, 'artifact NodeResult requires a result Artifact link') END;
END;

CREATE TRIGGER output_node_emissions_validate_after_insert
AFTER INSERT ON output_node_emissions
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM node_runs output_run
    JOIN node_results result ON result.node_result_id = NEW.source_node_result_id
    JOIN node_runs producer ON producer.node_run_id = result.node_run_id
    JOIN flow_runs flow ON flow.flow_run_id = output_run.flow_run_id
    WHERE output_run.node_run_id = NEW.output_node_run_id
      AND output_run.flow_run_id = producer.flow_run_id
      AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'Output emission source and OutputNode run must belong to one nonterminal Flow') END;
END;

CREATE TRIGGER flow_variables_immutable_owner_before_update
BEFORE UPDATE ON flow_variables
WHEN NEW.flow_run_id <> OLD.flow_run_id OR NEW.variable_name <> OLD.variable_name
BEGIN SELECT RAISE(ABORT, 'FlowVariable owner and declaration are immutable'); END;
CREATE TRIGGER flow_variables_fence_before_insert
BEFORE INSERT ON flow_variables
WHEN NOT EXISTS (
  SELECT 1 FROM flow_runs WHERE flow_run_id = NEW.flow_run_id
    AND status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'terminal Flow cannot accept a variable write'); END;
CREATE TRIGGER flow_variables_fence_before_update
BEFORE UPDATE ON flow_variables
WHEN NOT EXISTS (
  SELECT 1 FROM flow_runs WHERE flow_run_id = NEW.flow_run_id
    AND status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'terminal Flow cannot accept a variable write'); END;
CREATE TRIGGER flow_variables_no_delete BEFORE DELETE ON flow_variables
BEGIN SELECT RAISE(ABORT, 'FlowVariable rows cannot be deleted'); END;

CREATE TRIGGER guard_checks_fence_before_insert
BEFORE INSERT ON guard_checks
WHEN NOT EXISTS (
  SELECT 1 FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
  WHERE node.node_run_id = NEW.node_run_id
    AND node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'terminal ancestor cannot accept a GuardCheck'); END;
CREATE TRIGGER guard_policy_decisions_fence_before_insert
BEFORE INSERT ON guard_policy_decisions
WHEN NOT EXISTS (
  SELECT 1 FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
  WHERE node.node_run_id = NEW.node_run_id
    AND node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
    AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'terminal ancestor cannot accept a GuardPolicyDecision'); END;

CREATE TRIGGER actors_lifecycle_before_update
BEFORE UPDATE ON actors
BEGIN
  SELECT CASE WHEN NEW.actor_id <> OLD.actor_id OR NEW.actor_kind <> OLD.actor_kind
    OR NEW.parent_actor_id IS NOT OLD.parent_actor_id
    OR NEW.teammate_id IS NOT OLD.teammate_id OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'Actor identity, parent, and Teammate are immutable') END;
  SELECT CASE WHEN OLD.lifecycle = 'archived'
    OR NOT ((OLD.lifecycle = 'active' AND NEW.lifecycle IN ('active', 'closed', 'archived'))
      OR (OLD.lifecycle = 'closed' AND NEW.lifecycle IN ('closed', 'archived')))
    THEN RAISE(ABORT, 'illegal Actor lifecycle transition') END;
END;
CREATE TRIGGER actors_no_delete BEFORE DELETE ON actors
BEGIN SELECT RAISE(ABORT, 'Actor history cannot be deleted'); END;

CREATE TRIGGER conversations_mutation_before_update
BEFORE UPDATE ON conversations
BEGIN
  SELECT CASE WHEN NEW.conversation_id <> OLD.conversation_id
    OR NEW.owner_actor_id IS NOT OLD.owner_actor_id
    OR NEW.owner_discriminator IS NOT OLD.owner_discriminator
    OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'Conversation owner is immutable') END;
  SELECT CASE WHEN OLD.closed_at IS NOT NULL AND NEW.closed_at IS NOT OLD.closed_at
    THEN RAISE(ABORT, 'Conversation close is one-way') END;
END;
CREATE TRIGGER conversations_no_delete BEFORE DELETE ON conversations
BEGIN SELECT RAISE(ABORT, 'Conversation history cannot be deleted'); END;

CREATE TRIGGER ai_node_owners_no_update BEFORE UPDATE ON ai_node_owners
BEGIN SELECT RAISE(ABORT, 'AINode owner binding is immutable'); END;
CREATE TRIGGER ai_node_owners_no_delete BEFORE DELETE ON ai_node_owners
BEGIN SELECT RAISE(ABORT, 'AINode owner binding cannot be deleted'); END;
CREATE TRIGGER ai_node_owners_visit_matches_node_run BEFORE INSERT ON ai_node_owners WHEN NEW.node_run_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM node_runs node WHERE node.node_run_id=NEW.node_run_id AND node.flow_run_id=NEW.flow_run_id AND node.graph_node_id=NEW.graph_node_id)
BEGIN SELECT RAISE(ABORT, 'AINode visit owner must name a NodeRun of the same Run and node'); END;

CREATE TRIGGER conversation_items_validate_producer_after_insert
AFTER INSERT ON conversation_items WHEN NEW.producer_turn_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM turns producer
    JOIN flow_runs flow ON flow.flow_run_id = (
      SELECT node.flow_run_id FROM node_runs node WHERE node.node_run_id = producer.node_run_id
    )
    WHERE producer.turn_id = NEW.producer_turn_id
      AND producer.conversation_id = NEW.conversation_id
      AND producer.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND (producer.node_run_id IS NULL OR flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
  ) AND NOT EXISTS (
    SELECT 1 FROM turns producer
    WHERE producer.turn_id = NEW.producer_turn_id
      AND producer.conversation_id = NEW.conversation_id
      AND producer.node_run_id IS NULL
      AND producer.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'produced Item requires a nonterminal producer in the same Conversation') END;
END;

CREATE TRIGGER turns_validate_owner_after_insert
AFTER INSERT ON turns
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM conversations conversation
    LEFT JOIN actors actor ON actor.actor_id = NEW.actor_id
    WHERE conversation.conversation_id = NEW.conversation_id
      AND (
        (NEW.actor_id IS NOT NULL AND conversation.owner_actor_id = NEW.actor_id
          AND NEW.actor_discriminator IS NULL
          AND NEW.execution_teammate_id IS actor.teammate_id)
        OR (NEW.actor_id IS NULL
          AND conversation.owner_discriminator = 'actor_default_ai_node'
          AND NEW.actor_discriminator = 'actor_default_ai_node'
          AND NEW.execution_teammate_id IS NULL)
      )
  ) THEN RAISE(ABORT, 'Turn Actor must match its Conversation owner and Teammate lane') END;
  SELECT CASE WHEN NEW.retry_of_turn_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM turns source
    WHERE source.turn_id = NEW.retry_of_turn_id AND source.status = 'interrupted'
      AND source.conversation_id = NEW.conversation_id
      AND source.input_item_id = NEW.input_item_id
      AND source.actor_id IS NEW.actor_id
      AND source.actor_discriminator IS NEW.actor_discriminator
      AND NEW.parent_turn_id IS source.parent_turn_id
  ) THEN RAISE(ABORT, 'retry Turn must match its interrupted source') END;
END;
CREATE TRIGGER turns_lifecycle_before_update
BEFORE UPDATE ON turns
BEGIN
  SELECT CASE WHEN NEW.turn_id <> OLD.turn_id OR NEW.conversation_id <> OLD.conversation_id
    OR NEW.input_item_id <> OLD.input_item_id OR NEW.actor_id IS NOT OLD.actor_id
    OR NEW.actor_discriminator IS NOT OLD.actor_discriminator
    OR NEW.node_run_id IS NOT OLD.node_run_id OR NEW.parent_turn_id IS NOT OLD.parent_turn_id
    OR NEW.retry_of_turn_id IS NOT OLD.retry_of_turn_id
    OR NEW.execution_teammate_id IS NOT OLD.execution_teammate_id
    OR NEW.turn_ordinal <> OLD.turn_ordinal OR NEW.created_at <> OLD.created_at
    THEN RAISE(ABORT, 'Turn identity and ownership are immutable') END;
  SELECT CASE WHEN OLD.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    THEN RAISE(ABORT, 'terminal Turn is immutable') END;
  SELECT CASE WHEN OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at
    THEN RAISE(ABORT, 'Turn start time is immutable once set') END;
  SELECT CASE WHEN NOT (
    (OLD.status = 'queued' AND NEW.status IN ('queued', 'running', 'pausing', 'paused', 'cancelled', 'interrupted'))
    OR (OLD.status = 'running' AND NEW.status IN ('running', 'pausing', 'waiting_input', 'waiting_agent',
      'waiting_tool', 'completed', 'failed', 'cancelled', 'interrupted'))
    OR (OLD.status IN ('waiting_input', 'waiting_agent', 'waiting_tool')
      AND NEW.status IN ('queued', 'waiting_input', 'waiting_agent', 'waiting_tool',
        'pausing', 'paused', 'cancelled', 'interrupted'))
    OR (OLD.status = 'pausing' AND NEW.status IN ('pausing', 'paused', 'cancelled', 'interrupted'))
	    OR (OLD.status = 'paused' AND NEW.status IN (
	      'paused', 'queued', 'waiting_input', 'waiting_agent', 'waiting_tool',
	      'cancelled', 'interrupted'
	    ))
  ) THEN RAISE(ABORT, 'illegal Turn lifecycle transition') END;
END;
CREATE TRIGGER turns_validate_ready_event_after_insert
AFTER INSERT ON turns WHEN NEW.ready_event_seq IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events WHERE event_seq = NEW.ready_event_seq
      AND event_type = 'turn.ready' AND subject_kind = 'turn' AND subject_id = NEW.turn_id
  ) THEN RAISE(ABORT, 'Turn ready_event_seq must name its turn.ready Event') END;
END;
CREATE TRIGGER turns_validate_ready_event_after_update
AFTER UPDATE OF ready_event_seq, status ON turns WHEN NEW.ready_event_seq IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events WHERE event_seq = NEW.ready_event_seq
      AND event_type = 'turn.ready' AND subject_kind = 'turn' AND subject_id = NEW.turn_id
  ) THEN RAISE(ABORT, 'Turn ready_event_seq must name its turn.ready Event') END;
END;
CREATE TRIGGER turns_no_delete BEFORE DELETE ON turns
BEGIN SELECT RAISE(ABORT, 'Turn history cannot be deleted'); END;

CREATE TRIGGER model_calls_validate_range_after_insert
AFTER INSERT ON model_calls WHEN NEW.response_first_item_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM turns turn_row
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    WHERE turn_row.turn_id = NEW.turn_id
      AND first_item.conversation_id = turn_row.conversation_id
      AND last_item.conversation_id = turn_row.conversation_id
      AND first_item.producer_turn_id = NEW.turn_id
      AND last_item.producer_turn_id = NEW.turn_id
      AND first_item.item_ordinal <= last_item.item_ordinal
      AND NOT EXISTS (
        SELECT 1 FROM conversation_items item
        WHERE item.conversation_id = turn_row.conversation_id
          AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
          AND item.producer_turn_id IS NOT NEW.turn_id
      )
  ) THEN RAISE(ABORT, 'ModelCall response range must be contiguous output of its Turn') END;
END;
CREATE TRIGGER model_calls_lifecycle_before_update
BEFORE UPDATE ON model_calls
BEGIN
  SELECT CASE WHEN NEW.model_call_id <> OLD.model_call_id OR NEW.turn_id <> OLD.turn_id
    OR NEW.call_ordinal <> OLD.call_ordinal OR NEW.provider_id <> OLD.provider_id
    OR NEW.model_id <> OLD.model_id
    THEN RAISE(ABORT, 'ModelCall identity and source are immutable') END;
  SELECT CASE WHEN OLD.response_first_item_id IS NOT NULL AND (
    NEW.response_first_item_id IS NOT OLD.response_first_item_id
    OR NEW.response_last_item_id IS NOT OLD.response_last_item_id
  ) THEN RAISE(ABORT, 'ModelCall response range is write-once') END;
  SELECT CASE WHEN OLD.error_json IS NOT NULL AND NEW.error_json IS NOT OLD.error_json
    THEN RAISE(ABORT, 'ModelCall error is write-once') END;
	  SELECT CASE WHEN NOT EXISTS (
	    SELECT 1 FROM operations operation
    JOIN turns turn_row ON turn_row.turn_id = NEW.turn_id
    LEFT JOIN node_runs node ON node.node_run_id = turn_row.node_run_id
    LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
	    WHERE operation.operation_id = NEW.model_call_id
	      AND operation.operation_status NOT IN ('finished', 'crashed')
	      AND (
	        (turn_row.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
	          AND (turn_row.node_run_id IS NULL OR (
	            node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
	            AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
	          )))
	        OR (NEW.response_first_item_id IS NULL AND NEW.response_last_item_id IS NULL
	          AND NEW.error_json IS NOT NULL AND (
	            turn_row.status IN ('cancelled', 'interrupted')
	            OR flow.status IN ('cancelled', 'interrupted')
	          ))
	      )
  ) THEN RAISE(ABORT, 'terminal ancestor cannot accept a ModelCall result') END;
END;
CREATE TRIGGER model_calls_validate_range_after_update
AFTER UPDATE OF response_first_item_id, response_last_item_id ON model_calls
WHEN NEW.response_first_item_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM turns turn_row
    JOIN conversation_items first_item ON first_item.item_id = NEW.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = NEW.response_last_item_id
    WHERE turn_row.turn_id = NEW.turn_id
      AND first_item.conversation_id = turn_row.conversation_id
      AND last_item.conversation_id = turn_row.conversation_id
      AND first_item.producer_turn_id = NEW.turn_id
      AND last_item.producer_turn_id = NEW.turn_id
      AND first_item.item_ordinal <= last_item.item_ordinal
      AND NOT EXISTS (
        SELECT 1 FROM conversation_items item
        WHERE item.conversation_id = turn_row.conversation_id
          AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
          AND item.producer_turn_id IS NOT NEW.turn_id
      )
  ) THEN RAISE(ABORT, 'ModelCall response range must be contiguous output of its Turn') END;
END;

CREATE TRIGGER tool_invocations_validate_source_after_insert
AFTER INSERT ON tool_invocations
BEGIN
  SELECT CASE WHEN NEW.source_model_call_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM model_calls call
    JOIN turns turn_row ON turn_row.turn_id = call.turn_id
    JOIN conversation_items tool_item ON tool_item.item_id = NEW.source_tool_call_item_id
    JOIN conversation_items first_item ON first_item.item_id = call.response_first_item_id
    JOIN conversation_items last_item ON last_item.item_id = call.response_last_item_id
    WHERE call.model_call_id = NEW.source_model_call_id
      AND tool_item.item_kind = 'tool_call'
      AND tool_item.conversation_id = turn_row.conversation_id
      AND tool_item.producer_turn_id = turn_row.turn_id
      AND tool_item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
  ) THEN RAISE(ABORT, 'model Tool source must be a Tool-call Item in the ModelCall response') END;
  SELECT CASE WHEN NEW.result_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM conversation_items result_item
    JOIN model_calls call ON call.model_call_id = NEW.source_model_call_id
    JOIN turns turn_row ON turn_row.turn_id = call.turn_id
    WHERE result_item.item_id = NEW.result_item_id
      AND result_item.item_kind = 'tool_result'
      AND result_item.conversation_id = turn_row.conversation_id
      AND result_item.producer_turn_id = turn_row.turn_id
  ) THEN RAISE(ABORT, 'model Tool result must be a same-Conversation Tool-result Item') END;
END;
CREATE TRIGGER tool_invocations_lifecycle_before_update
BEFORE UPDATE ON tool_invocations
BEGIN
  SELECT CASE WHEN NEW.tool_invocation_id <> OLD.tool_invocation_id
    OR NEW.tool_id <> OLD.tool_id
    OR NEW.source_model_call_id IS NOT OLD.source_model_call_id
    OR NEW.source_tool_call_item_id IS NOT OLD.source_tool_call_item_id
    OR NEW.direct_turn_id IS NOT OLD.direct_turn_id
    OR NEW.direct_node_run_id IS NOT OLD.direct_node_run_id
    OR NEW.direct_input_json IS NOT OLD.direct_input_json
    THEN RAISE(ABORT, 'ToolInvocation identity, source, and input are immutable') END;
  SELECT CASE WHEN OLD.result_item_id IS NOT NULL AND NEW.result_item_id IS NOT OLD.result_item_id
    THEN RAISE(ABORT, 'ToolInvocation result Item is write-once') END;
  SELECT CASE WHEN OLD.result_json IS NOT NULL AND NEW.result_json IS NOT OLD.result_json
    THEN RAISE(ABORT, 'ToolInvocation direct result is write-once') END;
  SELECT CASE WHEN OLD.error_json IS NOT NULL AND NEW.error_json IS NOT OLD.error_json
    THEN RAISE(ABORT, 'ToolInvocation error is write-once') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM operations operation
    LEFT JOIN model_calls call ON call.model_call_id = NEW.source_model_call_id
    LEFT JOIN turns model_turn ON model_turn.turn_id = call.turn_id
    LEFT JOIN turns direct_turn ON direct_turn.turn_id = NEW.direct_turn_id
    LEFT JOIN node_runs direct_node ON direct_node.node_run_id = NEW.direct_node_run_id
    LEFT JOIN node_runs turn_node ON turn_node.node_run_id = coalesce(model_turn.node_run_id, direct_turn.node_run_id)
    LEFT JOIN flow_runs flow ON flow.flow_run_id = coalesce(direct_node.flow_run_id, turn_node.flow_run_id)
	    WHERE operation.operation_id = NEW.tool_invocation_id
	      AND operation.operation_status NOT IN ('finished', 'crashed')
	      AND (
	        ((model_turn.turn_id IS NULL OR model_turn.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted'))
	          AND (direct_turn.turn_id IS NULL OR direct_turn.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted'))
	          AND (direct_node.node_run_id IS NULL OR direct_node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
	          AND (turn_node.node_run_id IS NULL OR turn_node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
	          AND (flow.flow_run_id IS NULL OR flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')))
	        OR (NEW.result_item_id IS NULL AND NEW.result_json IS NULL
	          AND NEW.error_json IS NOT NULL AND (
	            model_turn.status IN ('cancelled', 'interrupted')
	            OR direct_turn.status IN ('cancelled', 'interrupted')
	            OR direct_node.status IN ('cancelled', 'interrupted')
	            OR turn_node.status IN ('cancelled', 'interrupted')
	            OR flow.status IN ('cancelled', 'interrupted')
	          ))
	      )
  ) THEN RAISE(ABORT, 'terminal ancestor cannot accept a ToolInvocation result') END;
END;
CREATE TRIGGER tool_invocations_validate_result_after_update
AFTER UPDATE OF result_item_id ON tool_invocations WHEN NEW.result_item_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM conversation_items result_item
    JOIN model_calls call ON call.model_call_id = NEW.source_model_call_id
    JOIN turns turn_row ON turn_row.turn_id = call.turn_id
    WHERE result_item.item_id = NEW.result_item_id
      AND result_item.item_kind = 'tool_result'
      AND result_item.conversation_id = turn_row.conversation_id
      AND result_item.producer_turn_id = turn_row.turn_id
  ) THEN RAISE(ABORT, 'model Tool result must be a same-Conversation Tool-result Item') END;
END;

CREATE TRIGGER input_requests_validate_after_insert
AFTER INSERT ON input_requests
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    WHERE tool.tool_invocation_id = NEW.input_request_id
      AND tool.tool_id = 'tool:user.input_request'
  ) THEN RAISE(ABORT, 'InputRequest must extend the built-in user-input ToolInvocation') END;
END;
CREATE TRIGGER input_requests_lifecycle_before_update
BEFORE UPDATE ON input_requests
BEGIN
  SELECT CASE WHEN NEW.input_request_id <> OLD.input_request_id
    OR OLD.status <> 'pending' OR NEW.status NOT IN ('answered', 'cancelled')
    THEN RAISE(ABORT, 'illegal InputRequest lifecycle transition') END;
END;
CREATE TRIGGER input_requests_validate_terminal_after_update
AFTER UPDATE OF status ON input_requests
BEGIN
  SELECT CASE WHEN NEW.status = 'answered' AND NOT EXISTS (
    SELECT 1 FROM tool_invocations tool
    JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
    WHERE tool.tool_invocation_id = NEW.input_request_id
      AND operation.operation_status = 'finished' AND operation.outcome = 'success'
      AND (
        (tool.source_model_call_id IS NOT NULL AND tool.result_item_id IS NOT NULL)
        OR (tool.source_model_call_id IS NULL AND tool.result_json IS NOT NULL)
      )
  ) THEN RAISE(ABORT, 'answered InputRequest requires its successful Tool result') END;
  SELECT CASE WHEN NEW.status = 'cancelled' AND NOT EXISTS (
    SELECT 1 FROM operations operation
    WHERE operation.operation_id = NEW.input_request_id
      AND operation.operation_status IN ('finished', 'crashed')
      AND operation.outcome IN ('cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'cancelled InputRequest requires a cancelled or interrupted Tool') END;
END;

CREATE TRIGGER artifact_links_validate_node_result_before_insert
BEFORE INSERT ON artifact_links WHEN NEW.node_result_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM node_results result
    WHERE result.node_result_id = NEW.node_result_id AND result.value_kind <> 'artifact'
  ) AND NEW.role = 'result'
  THEN RAISE(ABORT, 'result Artifact link requires an artifact-valued NodeResult') END;
END;
CREATE TRIGGER artifact_links_owner_fence_before_insert
BEFORE INSERT ON artifact_links
BEGIN
  SELECT CASE WHEN NEW.operation_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM operations operation
    WHERE operation.operation_id = NEW.operation_id
      AND operation.operation_status IN ('finished', 'crashed')
  ) THEN RAISE(ABORT, 'terminal Operation cannot accept an Artifact link') END;
  SELECT CASE WHEN NEW.conversation_item_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM conversation_items item
    JOIN turns producer ON producer.turn_id = item.producer_turn_id
    WHERE item.item_id = NEW.conversation_item_id
      AND producer.status IN ('completed', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'terminal producer cannot accept an Artifact link') END;
  SELECT CASE WHEN NEW.node_result_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM node_results result
    JOIN node_runs producer ON producer.node_run_id = result.node_run_id
    JOIN flow_runs flow ON flow.flow_run_id = producer.flow_run_id
    WHERE result.node_result_id = NEW.node_result_id
      AND flow.status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
  ) THEN RAISE(ABORT, 'terminal Flow cannot accept a NodeResult Artifact link') END;
END;

CREATE TRIGGER typescript_executions_lifecycle_before_update
BEFORE UPDATE ON typescript_executions
BEGIN
  SELECT CASE WHEN NEW.typescript_execution_id <> OLD.typescript_execution_id
    OR NEW.node_run_id <> OLD.node_run_id OR NEW.input_json <> OLD.input_json
    THEN RAISE(ABORT, 'TypeScriptExecution identity, owner, and input are immutable') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM operations operation
    JOIN node_runs node ON node.node_run_id = NEW.node_run_id
    JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
	    WHERE operation.operation_id = NEW.typescript_execution_id
	      AND operation.operation_status NOT IN ('finished', 'crashed')
	      AND (
	        (node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
	          AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
	        OR (NEW.result_json IS NULL AND NEW.diagnostics_json IS NOT NULL AND (
	          node.status IN ('cancelled', 'interrupted')
	          OR flow.status IN ('cancelled', 'interrupted')
	        ))
	      )
  ) THEN RAISE(ABORT, 'terminal ancestor cannot accept a TypeScript result') END;
END;
CREATE TRIGGER shell_processes_lifecycle_before_update
BEFORE UPDATE ON shell_processes
BEGIN
  SELECT CASE WHEN NEW.process_ref <> OLD.process_ref
    OR NEW.origin_tool_invocation_id <> OLD.origin_tool_invocation_id
    OR NEW.command <> OLD.command OR NEW.cwd IS NOT OLD.cwd OR NEW.shell IS NOT OLD.shell
    THEN RAISE(ABORT, 'ShellProcess identity and launch fields are immutable') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM operations operation
    WHERE operation.operation_id = NEW.process_ref
      AND operation.operation_status NOT IN ('finished', 'crashed')
  ) THEN RAISE(ABORT, 'terminal Shell Operation cannot accept process output') END;
END;

CREATE TRIGGER graph_snapshots_no_update BEFORE UPDATE ON graph_snapshots
BEGIN SELECT RAISE(ABORT, 'GraphSnapshot is immutable'); END;
CREATE TRIGGER graph_snapshots_no_delete BEFORE DELETE ON graph_snapshots
BEGIN SELECT RAISE(ABORT, 'GraphSnapshot history cannot be deleted'); END;
CREATE TRIGGER node_results_no_update BEFORE UPDATE ON node_results
BEGIN SELECT RAISE(ABORT, 'NodeResult is immutable'); END;
CREATE TRIGGER node_results_no_delete BEFORE DELETE ON node_results
BEGIN SELECT RAISE(ABORT, 'NodeResult history cannot be deleted'); END;
CREATE TRIGGER output_node_emissions_no_update BEFORE UPDATE ON output_node_emissions
BEGIN SELECT RAISE(ABORT, 'Output emission is immutable'); END;
CREATE TRIGGER output_node_emissions_no_delete BEFORE DELETE ON output_node_emissions
BEGIN SELECT RAISE(ABORT, 'Output emission history cannot be deleted'); END;
CREATE TRIGGER guard_checks_no_update BEFORE UPDATE ON guard_checks
BEGIN SELECT RAISE(ABORT, 'GuardCheck is immutable'); END;
CREATE TRIGGER guard_checks_no_delete BEFORE DELETE ON guard_checks
BEGIN SELECT RAISE(ABORT, 'GuardCheck history cannot be deleted'); END;
CREATE TRIGGER guard_policy_decisions_no_update BEFORE UPDATE ON guard_policy_decisions
BEGIN SELECT RAISE(ABORT, 'GuardPolicyDecision is immutable'); END;
CREATE TRIGGER guard_policy_decisions_no_delete BEFORE DELETE ON guard_policy_decisions
BEGIN SELECT RAISE(ABORT, 'GuardPolicyDecision history cannot be deleted'); END;
CREATE TRIGGER conversation_items_no_update BEFORE UPDATE ON conversation_items
BEGIN SELECT RAISE(ABORT, 'ConversationItem is immutable'); END;
CREATE TRIGGER conversation_items_no_delete BEFORE DELETE ON conversation_items
BEGIN SELECT RAISE(ABORT, 'ConversationItem history cannot be deleted'); END;
CREATE TRIGGER model_calls_no_delete BEFORE DELETE ON model_calls
BEGIN SELECT RAISE(ABORT, 'ModelCall history cannot be deleted'); END;
CREATE TRIGGER tool_invocations_no_delete BEFORE DELETE ON tool_invocations
BEGIN SELECT RAISE(ABORT, 'ToolInvocation history cannot be deleted'); END;
CREATE TRIGGER input_requests_no_delete BEFORE DELETE ON input_requests
BEGIN SELECT RAISE(ABORT, 'InputRequest history cannot be deleted'); END;
CREATE TRIGGER typescript_executions_no_delete BEFORE DELETE ON typescript_executions
BEGIN SELECT RAISE(ABORT, 'TypeScriptExecution history cannot be deleted'); END;
CREATE TRIGGER shell_processes_no_delete BEFORE DELETE ON shell_processes
BEGIN SELECT RAISE(ABORT, 'ShellProcess history cannot be deleted'); END;
CREATE TRIGGER artifacts_no_update BEFORE UPDATE ON artifacts
BEGIN SELECT RAISE(ABORT, 'Artifact is immutable'); END;
CREATE TRIGGER artifacts_no_delete BEFORE DELETE ON artifacts
BEGIN SELECT RAISE(ABORT, 'Artifact history cannot be deleted'); END;
CREATE TRIGGER artifact_links_no_update BEFORE UPDATE ON artifact_links
BEGIN SELECT RAISE(ABORT, 'ArtifactLink is immutable'); END;
CREATE TRIGGER artifact_links_no_delete BEFORE DELETE ON artifact_links
BEGIN SELECT RAISE(ABORT, 'ArtifactLink history cannot be deleted'); END;
`;

export const SESSION_SCHEMA_SQL = `${tableSql}\n${RUNTIME_LIFECYCLE_TABLE_SQL}\n${AGENT_SPAWN_TABLE_SQL}\n${CAPTAIN_RUNTIME_NOTICE_TABLE_SQL}\n${REMINDER_TABLE_SQL}\n${CAPTAIN_FLOW_TERMINAL_NOTICE_TABLE_SQL}\n${SESSION_STOP_TABLE_SQL}\n${TOOL_DETACHMENT_TABLE_SQL}\n${REOPEN_HANDBACK_TABLE_SQL}\n${indexSql}\n${AGENT_SPAWN_INDEX_SQL}\n${CAPTAIN_RUNTIME_NOTICE_INDEX_SQL}\n${REMINDER_INDEX_SQL}\n${CAPTAIN_FLOW_TERMINAL_NOTICE_INDEX_SQL}\n${SESSION_STOP_INDEX_SQL}\n${COMMANDS_INPUT_ITEM_INDEX_SQL}\n${triggerSql}\n${AGENT_SPAWN_TRIGGER_SQL}\n${CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL}\n${REMINDER_TRIGGER_SQL}\n${CAPTAIN_FLOW_TERMINAL_NOTICE_TRIGGER_SQL}\n${SESSION_STOP_TRIGGER_SQL}\n${TOOL_DETACHMENT_TRIGGER_SQL}\n${ADDITIONAL_INVARIANT_SQL}\n${RUNTIME_LIFECYCLE_TRIGGER_SQL}\n${REOPEN_HANDBACK_TRIGGER_SQL}`;
