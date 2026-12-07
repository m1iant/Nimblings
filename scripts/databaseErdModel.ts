import type {
	DatabaseCatalog,
	DatabaseCatalogColumn,
	DatabaseCatalogForeignKey,
	DatabaseCatalogIndex,
	DatabaseCatalogTable,
	DatabaseCatalogTrigger,
} from "./databaseErdCatalog";

export const DATABASE_ERD_PAGES = [
	{
		id: "overview",
		name: "00 Overview",
		title: "Nimblings database: from Session to recoverable execution",
		description: "42 STRICT tables grouped by responsibility. Start with the overview, then inspect physical facts through the page tabs.",
		example: "A message becomes a ConversationItem; a Command admits it idempotently; a Turn executes it. ModelCall and ToolInvocation extend Operation; Event records meaningful ordering facts.",
	},
	{
		id: "core-command-event",
		name: "01 Admission, commands and events",
		title: "Session files, idempotent commands, events and operations",
		description: "Admit first, apply next, and recover from stable facts. Events do not duplicate business content.",
		example: "Two Run requests with the same client_command_id and request_hash are admitted once. The Command references the created FlowRun; Event.event_seq establishes order.",
	},
	{
		id: "graph-flow",
		name: "02 Graph, Snapshot and FlowRun",
		title: "An immutable Snapshot drives a FlowRun",
		description: "Graph is a stable identity; Snapshot is an immutable version; FlowRun, NodeRun and Result preserve execution history.",
		example: "Selecting an earlier Snapshot changes only the Graph pointer. A new FlowRun has its own history and preserves earlier Snapshots and FlowRuns.",
	},
	{
		id: "conversation-agent",
		name: "03 Conversation, Turn and Agent",
		title: "Content ledger, execution order and agent lineage",
		description: "ConversationItem stores admitted content; Turn stores application and execution order; Actor and Spawn record agent lineage.",
		example: "Item 22 can be waiting while Item 23 is a tool result. Model history follows Turn and producer lineage, not the maximum Item ordinal.",
	},
	{
		id: "operation-model-tool-input",
		name: "04 Operation, model, tool and input",
		title: "Shared lifecycle with exactly one execution subtype",
		description: "ModelCall, ToolInvocation, TypeScript and Shell extend Operation by a shared primary key. InputRequest extends ToolInvocation.",
		example: "A ModelCall produces a tool-call Item. Its ToolInvocation references that Item and the result Item. Only a user-input invocation has a same-ID InputRequest.",
	},
	{
		id: "execution-artifact",
		name: "05 TypeScript, Shell and Artifact",
		title: "Execution results, bounded diagnostics and explicit file capture",
		description: "Live output remains in the runtime. Durable diagnostics are bounded; full content enters storage through explicit Artifact capture.",
		example: "Shell stdout tails are bounded. A captured Artifact records bytes/path, size and SHA; ArtifactLink connects it to an owner.",
	},
	{
		id: "foreign-key-catalog",
		name: "06 Physical foreign keys",
		title: "Physical foreign keys and ordered endpoints",
		description: "Each physical FK has one normalized functional page. This catalog checks tuples, actions, cardinality and row endpoints.",
		example: "A nullable FK is 0..1 to many; a shared-primary-key extension is 1 to 0..1. A composite FK keeps the selected Snapshot within its Graph.",
	},
	{
		id: "constraint-catalog",
		name: "07 Keys, indexes, checks and triggers",
		title: "Complete constraint catalog",
		description: "Indexes, CHECKs, defaults and triggers come from the fresh SQLite schema. Hover a table summary to inspect every exact constraint.",
		example: "A partial UNIQUE INDEX on (1) permits at most one active row. Cross-row lifecycle rules require triggers rather than local CHECKs.",
	},
	{
		id: "logical-reference-catalog",
		name: "08 Logical references and JSON keys",
		title: "Identifiers, paths and JSON keys outside foreign keys",
		description: "Dashed logical references and dotted JSON keys are distinct from SQLite FKs. Resolve them through their Snapshot or runtime registry.",
		example: "Resolve node_runs.graph_node_id through flow_run to graph_snapshot.graph_json. In contrast, node_runs.flow_run_id is a physical SQLite FK.",
	},
	{
		id: "reopen-handback",
		name: "09 Reopen report and hand-back",
		title: "Hand-back authority, steps and section delivery",
		description: "Actions freeze the execution epoch and scope. Each report section belongs to its conversation and is carried by an actually started non-node turn.",
		example: "Record hand-back, then Resume, Continue and release the reopen Hold. Another host reopen reports unfinished steps; old actions do not resume automatically.",
	},
] as const;

export type DatabaseErdPageId = (typeof DATABASE_ERD_PAGES)[number]["id"];

export const FUNCTIONAL_PAGE_TABLES: Readonly<
	Record<DatabaseErdPageId, readonly string[]>
> = {
	overview: [],
	"core-command-event": [
		"storage_metadata",
		"session_runtime_epochs",
		"commands",
		"events",
		"operations",
	],
	"graph-flow": [
		"graphs",
		"graph_snapshots",
		"flow_runs",
		"node_runs",
		"node_results",
		"output_node_emissions",
		"flow_variables",
		"guard_checks",
		"guard_policy_decisions",
	],
	"conversation-agent": [
		"actors",
		"conversations",
		"conversation_items",
		"turns",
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
		"ai_node_owners",
	],
	"operation-model-tool-input": [
		"operations",
		"model_calls",
		"tool_invocations",
		"input_requests",
	],
	"execution-artifact": [
		"typescript_executions",
		"shell_processes",
		"shell_console_outputs",
		"artifacts",
		"artifact_links",
	],
	"foreign-key-catalog": [],
	"constraint-catalog": [],
	"logical-reference-catalog": [],
	"reopen-handback": ["reopen_report_resolutions", "reopen_handback_actions", "reopen_handback_steps", "reopen_report_handoffs", "reopen_report_section_deliveries"],
};

const FK_SOURCE_PAGE_BY_TABLE: Readonly<Record<string, DatabaseErdPageId>> = {
	session_runtime_epochs: "core-command-event",
	commands: "core-command-event",
	events: "core-command-event",
	graphs: "graph-flow",
	graph_snapshots: "graph-flow",
	flow_runs: "graph-flow",
	node_runs: "graph-flow",
	node_results: "graph-flow",
	output_node_emissions: "graph-flow",
	flow_variables: "graph-flow",
	guard_checks: "graph-flow",
	guard_policy_decisions: "graph-flow",
	actors: "conversation-agent",
	conversations: "conversation-agent",
	conversation_items: "conversation-agent",
	turns: "conversation-agent",
	agent_spawns: "conversation-agent",
	agent_spawn_deliveries: "conversation-agent",
	captain_runtime_notice_deliveries: "conversation-agent",
	reminders: "conversation-agent",
	captain_flow_terminal_deliveries: "conversation-agent",
	session_stop_actions: "conversation-agent",
	session_stop_action_receivers: "conversation-agent",
	session_stop_action_steps: "conversation-agent",
	session_stop_summary_deliveries: "conversation-agent",
	tool_invocation_detachments: "conversation-agent",
	reopen_report_resolutions: "reopen-handback",
	reopen_handback_actions: "reopen-handback",
	reopen_handback_steps: "reopen-handback",
	reopen_report_handoffs: "reopen-handback",
	reopen_report_section_deliveries: "reopen-handback",
	ai_node_owners: "conversation-agent",
	model_calls: "operation-model-tool-input",
	tool_invocations: "operation-model-tool-input",
	input_requests: "operation-model-tool-input",
	typescript_executions: "execution-artifact",
	shell_processes: "execution-artifact",
	shell_console_outputs: "execution-artifact",
	artifact_links: "execution-artifact",
};

export function physicalPageForForeignKey(
	foreignKey: DatabaseCatalogForeignKey,
): DatabaseErdPageId {
	const page = FK_SOURCE_PAGE_BY_TABLE[foreignKey.source_table];
	if (!page)
		throw new Error(
			`No normalized physical ER page owns FK source table ${foreignKey.source_table}`,
		);
	return page;
}

export const EXPECTED_PHYSICAL_FK_COUNTS: Readonly<
	Partial<Record<DatabaseErdPageId, number>>
> = {
	"core-command-event": 17,
	"graph-flow": 12,
	"conversation-agent": 36,
	"operation-model-tool-input": 11,
	"execution-artifact": 9,
	"reopen-handback": 14,
};

export type LogicalReferenceKind = "logical" | "json";

export type LogicalReference = {
	key: string;
	kind: LogicalReferenceKind;
	source_table: string;
	source_columns: readonly string[];
	target: string;
	authority: string;
	rebuild_route: string;
};

export const LOGICAL_REFERENCES: readonly LogicalReference[] = [
	{
		key: "session-file-identity",
		kind: "logical",
		source_table: "storage_metadata",
		source_columns: ["session_id"],
		target: "Session file identity",
		authority: "SessionDbRef at database open",
		rebuild_route: "One SQLite file belongs to one Session",
	},
	{
		key: "node-run-graph-node",
		kind: "json",
		source_table: "node_runs",
		source_columns: ["graph_node_id"],
		target: "graph_snapshots.graph_json node key",
		authority: "The owning FlowRun immutable GraphSnapshot",
		rebuild_route:
			"node_run.flow_run_id → flow_run.graph_snapshot_id → graph_json",
	},
	{
		key: "guard-check-graph-guard",
		kind: "json",
		source_table: "guard_checks",
		source_columns: ["guard_id"],
		target: "graph_snapshots.graph_json guard key",
		authority: "The owning NodeRun immutable GraphSnapshot",
		rebuild_route: "guard_check.node_run_id → flow_run → graph_json",
	},
	{
		key: "policy-decision-runtime-policy",
		kind: "logical",
		source_table: "guard_policy_decisions",
		source_columns: ["policy_id"],
		target: "runtime policy identity",
		authority: "Current runtime policy registry",
		rebuild_route: "Resolve policy_id in the current policy registry, not a database row",
	},
	{
		key: "actor-teammate",
		kind: "logical",
		source_table: "actors",
		source_columns: ["teammate_id"],
		target: "current Teammate configuration",
		authority: "Teammate registry rebuilt at startup",
		rebuild_route: "Resolve teammate_id in current in-memory configuration",
	},
	{
		key: "turn-execution-teammate",
		kind: "logical",
		source_table: "turns",
		source_columns: ["execution_teammate_id"],
		target: "current Teammate configuration",
		authority: "Teammate registry rebuilt at startup",
		rebuild_route: "Resolve execution_teammate_id in current in-memory configuration",
	},
	{
		key: "model-call-provider",
		kind: "logical",
		source_table: "model_calls",
		source_columns: ["provider_id"],
		target: "runtime provider registry",
		authority: "Current Provider registry",
		rebuild_route: "provider_id selects a runtime provider",
	},
	{
		key: "model-call-model",
		kind: "logical",
		source_table: "model_calls",
		source_columns: ["model_id"],
		target: "runtime model registry",
		authority: "Current Model registry",
		rebuild_route: "model_id selects a runtime model",
	},
	{
		key: "tool-invocation-tool",
		kind: "logical",
		source_table: "tool_invocations",
		source_columns: ["tool_id"],
		target: "runtime tool registry",
		authority: "Current Tool registry",
		rebuild_route: "tool_id selects a currently registered tool",
	},
	{
		key: "event-polymorphic-subject",
		kind: "logical",
		source_table: "events",
		source_columns: ["subject_kind", "subject_id"],
		target: "polymorphic runtime subject",
		authority: "event_type and subject_kind contract",
		rebuild_route: "Interpret subject_id through subject_kind; not a fixed-table FK",
	},
	{
		key: "artifact-storage-path",
		kind: "logical",
		source_table: "artifacts",
		source_columns: ["storage_path"],
		target: "filesystem object",
		authority: "Artifact storage_kind/size/SHA invariant",
		rebuild_route: "Explicitly read the path and verify size_bytes and sha256",
	},
	{
		key: "shell-working-directory",
		kind: "logical",
		source_table: "shell_processes",
		source_columns: ["cwd"],
		target: "filesystem directory",
		authority: "Working directory at execution",
		rebuild_route: "Path for diagnostics/recovery, not a database table reference",
	},
] as const;

export const TABLE_DOMAINS: Readonly<Record<string, string>> = {
	storage_metadata: "Core / Recovery",
	session_runtime_epochs: "Core / Recovery",
	commands: "Core / Recovery",
	events: "Core / Recovery",
	operations: "Core / Recovery",
	graphs: "Graph / FlowRun",
	graph_snapshots: "Graph / FlowRun",
	flow_runs: "Graph / FlowRun",
	node_runs: "Graph / FlowRun",
	node_results: "Graph / FlowRun",
	output_node_emissions: "Graph / FlowRun",
	flow_variables: "Graph / FlowRun",
	guard_checks: "Graph / FlowRun",
	guard_policy_decisions: "Graph / FlowRun",
	conversations: "Conversation / AI",
	conversation_items: "Conversation / AI",
	turns: "Conversation / AI",
	ai_node_owners: "Conversation / AI",
	model_calls: "Conversation / AI",
	tool_invocations: "Conversation / AI",
	input_requests: "Conversation / AI",
	actors: "Actor / Delegation",
	agent_spawns: "Actor / Delegation",
	agent_spawn_deliveries: "Actor / Delegation",
	captain_runtime_notice_deliveries: "Actor / Delegation",
	reminders: "Actor / Delegation",
	captain_flow_terminal_deliveries: "Actor / Delegation",
	session_stop_actions: "Actor / Delegation",
	session_stop_action_receivers: "Actor / Delegation",
	session_stop_action_steps: "Actor / Delegation",
	session_stop_summary_deliveries: "Actor / Delegation",
	tool_invocation_detachments: "Actor / Delegation",
	reopen_report_resolutions: "Actor / Delegation",
	reopen_handback_actions: "Actor / Delegation",
	reopen_handback_steps: "Actor / Delegation",
	reopen_report_handoffs: "Actor / Delegation",
	reopen_report_section_deliveries: "Actor / Delegation",
	typescript_executions: "Execution / Files",
	shell_processes: "Execution / Files",
	shell_console_outputs: "Execution / Files",
	artifacts: "Execution / Files",
	artifact_links: "Execution / Files",
};

export const TABLE_DESCRIPTIONS: Readonly<Record<string, string>> = {
	reopen_report_resolutions: "Append-only model decisions for an attached user report: invocation, caller, exact report member, leave reason and original hand-back step results.",
	reopen_handback_actions: "Idempotent hand-back intent with a frozen execution epoch and selection. Append-only; never continues automatically across a host reopen.",
	reopen_handback_steps: "Results for each attempt at handoff, Resume, Continue and reopen Hold Release. Successful steps are not repeated; failed steps support explicit Retry.",
	reopen_report_handoffs: "Immutable handoff of one report section to its owning conversation; authorizes input only within this epoch.",
	reopen_report_section_deliveries: "Runtime section items bound when the owning non-node turn actually starts. Delivery requires a model answer; at most three attempts.",
	actors: "Stable Captain, Teammate, Nimbling and ordinary Agent identities, parentage and lifecycle.",
	agent_spawns: "Shared-primary-key extension from ToolInvocation to the delegated child Turn; foreground waits and background notifies later.",
	agent_spawn_deliveries: "One row per background Agent delivery, with multiple sources allowed to share an item. Unique per Agent/item; unread items may be redelivered, at most three times per Agent.",
	captain_runtime_notice_deliveries: "Delivery facts for shell completion and reminder expiry. notice_id identifies the invocation or reminder without a source table. The destination item must belong to the initiating conversation; unread deliveries may be retried, at most three rows.",
	reminders: "A one-shot reminder set by Captain or an outside-graph Teammate. Due time is fixed; outcome changes once from NULL to fired or cancelled. Only the successful row update wins; notice identity derives from the reminder ID.",
	captain_flow_terminal_deliveries: "Captain delivery of a flow_run.terminal event via tool result, current turn or notice turn. Invalid unread deliveries may be retried up to three times. Owed delivery is derived from terminal events and valid delivery rows.",
	session_stop_actions: "Append-only Session Stop/Kill intent and scope frozen at admission. An unfinished Kill blocks another Stop/Kill.",
	session_stop_action_receivers: "Conversations owed a deferred summary at their next real input; stored separately for frequent reads.",
	session_stop_action_steps: "Append-only attempts for Kill turn/process/reminder/complete steps. Only failed or restart-unknown steps are retryable.",
	session_stop_summary_deliveries: "Summary system items in recipient conversations. Unread deliveries may be retried, at most three rows.",
	tool_invocation_detachments: "Append-only foreground-to-background transfer: the Captain UI detaches shell.exec or graph.run; handback_seconds detaches a Captain or outside-graph Teammate shell. One row per invocation; work continues and completion notifies its initiator. Detachment survives reopen.",
	ai_node_owners: "Anonymous AINode conversation ownership: one per graph node per FlowRun in run scope, or one per NodeRun in visit scope.",
	artifact_links: "Ordered, role-bearing many-to-many links between Artifacts and exactly one owner kind.",
	artifacts: "Verifiable content stored as exactly one of inline bytes or a filesystem path.",
	commands: "Idempotent admission, FIFO queue positions, targets and final applied effects.",
	conversation_items: "Text or JSON content admitted in Conversation ordinal order.",
	conversations: "Content ledger owned by exactly one of a real Actor or the default-AINode discriminator.",
	events: "Minimal facts, causality and logical subjects ordered by event_seq.",
	flow_runs: "Execution history pinned to one immutable GraphSnapshot.",
	flow_variables: "Current named variable values within a FlowRun.",
	graph_snapshots: "Immutable validated Graph JSON, unique by Graph and revision.",
	graphs: "Stable Graph identity and selected Snapshot pointer.",
	guard_checks: "A Guard verdict for one NodeRun.",
	guard_policy_decisions: "A runtime policy decision for one NodeRun.",
	input_requests: "Shared-primary-key state for a ToolInvocation waiting for user input.",
	model_calls: "A model call, response Item range, usage and errors.",
	node_results: "One text, json or artifact result per NodeRun; artifact content is linked through ArtifactLink.",
	node_runs: "One attempt at a Graph node within a FlowRun.",
	operations: "Shared lifecycle supertype for Model, Tool, TypeScript and Shell.",
	output_node_emissions: "Shared-primary-key extension from an Output NodeRun to its source NodeResult.",
	shell_processes: "Background Shell process and bounded stdout/stderr diagnostic snapshots.",
	shell_console_outputs: "Arrival-ordered interleaved head/tail console output, total bytes and truncation state for one Shell ToolInvocation; shared by live and finished views.",
	storage_metadata: "Single-Session identity and schema version of a SQLite file.",
	session_runtime_epochs: "Immutable host-open, close-sample and closed/lost boundaries. Event sequences are physical FKs; at most one epoch is open.",
	tool_invocations: "Tool calls and result content from model or direct execution.",
	turns: "Application order, Actor and retry lineage of admitted Items.",
	typescript_executions: "Input, result and diagnostic extension of a TypeScript Operation.",
};

const FIELD_COMMENT_OVERRIDES: Readonly<Record<string, string>> = {
	"commands.captain_pending_choice": "Report input choice for the exact resumable turn: abandon_and_send claims abandonment at admission; resume_with_report claims continuation when applied.",
	"reopen_report_resolutions.member_ref": "Stable r<report_id>:i<ordinal> member in the applied attachment; boundary_json locates its authority.",
	"reopen_report_resolutions.kind": "Frozen member kind identifying the exact report item; prose does not grant authority.",
	"reopen_report_resolutions.action": "hand_back reuses hand-back steps; leave records a reason only. Neither abandons, stops nor clears queues.",
	"reopen_report_resolutions.note": "Per-item note or leave reason, delivered only to its owner with speaker attribution.",
	"reopen_handback_actions.request_hash": "Normalized request SHA-256; the same client_command_id requires identical selections and notes.",
	"reopen_handback_actions.note": "Optional user note, frozen and delivered with the owning conversation's report section.",
	"reopen_handback_steps.step_key": "handoff, resume, continue or release within the frozen boundary; Retry retains the key and increments attempt.",
	"reopen_handback_steps.result": "done/already_resolved means handled; failed allows explicit Retry; not_attempted_host_reopened never continues automatically.",
	"reopen_report_handoffs.after_event_seq": "Event watermark; bind the section only to a later actually started non-node turn of its owner.",
	"tool_invocation_detachments.detached_by": "user: Captain's shell.exec/graph.run UI button; handback: Captain/outside-graph Teammate shell.exec handback_seconds. The invocation must still run at insertion.",
	"session_stop_actions.request_hash": "Normalized request SHA-256; an idempotent retry requires identical content.",
	"session_stop_actions.kind": "stop retains outside-graph shells and reminders; kill also cleans them through session_stop_action_steps.",
	"session_stop_actions.session_paused": "Pause state (1 means paused) at admission; the action preserves pause state.",
	"session_stop_action_steps.step_key": "turn:<id>, process:<ref>, reminders or complete; Stop has only complete.",
	"session_stop_action_steps.result": "done/not_running/already_ended/failed/unknown_after_restart; complete uses completed/completed_with_failures. Only failed and unknown_after_restart retry.",
	"captain_flow_terminal_deliveries.terminal_event_seq": "Delivered flow_run.terminal event_seq must belong to this FlowRun. At most three attempts are allowed. A valid delivery blocks further attempts.",
	"captain_flow_terminal_deliveries.channel": "tool_result: graph.run return; in_turn: Captain's current system item; notice_turn: queued Captain input.",
	"reminders.note": "Scheduling note of 1-200 characters copied unchanged into the due notice.",
	"actors.actor_kind": "Captain, Teammate, Nimbling or ordinary Agent, selecting allowed parent/Teammate fields.",
	"actors.parent_actor_id": "Captain has no parent; ordinary/Nimbling Agents reference their creator. Teammate records its first creator, possibly NULL, without restricting later delegates.",
	"actors.teammate_id": "Logical current Teammate registry locator, not an FK.",
	"ai_node_owners.actor_id": "Ordinary node Agent when a parent exists; otherwise NULL with the default-AINode conversation branch.",
	"ai_node_owners.conversation_id": "Node conversation, reused within the FlowRun in run scope or owned by one NodeRun in visit scope.",
	"agent_spawns.mode": "foreground waits for this response's child Agents; background returns immediately and notifies with the completed result.",
	"shell_console_outputs.head_text": "Retained beginning of arrival-ordered interleaved stdout/stderr, including color codes.",
	"shell_console_outputs.tail_text": "Retained ending after truncation; empty otherwise.",
	"shell_console_outputs.truncated": "1 means the middle exceeded the retained-output limit and the page shows an omission marker.",
	"shell_console_outputs.next_sequence": "Next output sequence for live deduplication and continuation.",
	"agent_spawns.agent_spawn_id": "Shared primary key with the Agent-creating ToolInvocation, identifying its subtype.",
	"agent_spawns.child_turn_id": "Delegated Turn, one-to-one with this spawn. Not necessarily the Agent's first Turn: existing Agents/Teammates can be reused.",
	"artifact_links.role": "Artifact purpose for this owner: input, output or diagnostic attachment.",
	"artifacts.artifact_kind": "Stable content-purpose discriminator, distinct from MIME.",
	"artifacts.mime": "Media type for interpreting captured bytes.",
	"artifacts.storage_kind": "Selects inline_bytes or storage_path.",
	"commands.client_command_id": "Client retry idempotency key; the same key must match request_hash.",
	"commands.request_hash": "Normalized request SHA-256 rejecting different content under the same key.",
	"commands.queue_scope": "FIFO partition, forming a queue position with queue_seq.",
	"commands.queue_seq": "Monotonically assigned FIFO position within queue_scope.",
	"commands.answer_json": "Validated JSON answer allowed only for input.answer.",
	"commands.failure_json": "Structured terminal-failure diagnostics constrained by JSON CHECKs.",
	"commands.input_item_id": "ConversationItem admitted/reused for message, Guide, Guide-to-Queue or interrupt-and-send; NULL for input-free controls.",
	"session_runtime_epochs.opened_event_seq": "Unique physical FK to this host's runtime_epoch.opened event.",
	"session_runtime_epochs.close_started_event_seq": "First runtime_epoch.closing sample, immutable once written.",
	"session_runtime_epochs.boundary_had_work": "Boolean sampled once at first close or lost boundary: whether work existed.",
	"session_runtime_epochs.ended_event_seq": "Closed/lost event, written once with end_kind.",
	"commands.expected_retryable_event_seq": "Exact turn.interrupted_retryable selection for abandonment; stale replacement choices are refused.",
	"commands.target_reminder_id": "User reminder.cancel target, a deferred physical FK.",
	"reminders.cancelled_by_command_id": "Actual user reminder.cancel Command; exactly one attribution among Command, model Turn and Kill.",
	"commands.applied_turn_id": "Turn actually created/applied by a successful terminal message command.",
	"commands.applied_flow_run_id": "FlowRun actually created by a successful terminal Run command.",
	"commands.failure_code": "Stable terminal-failure machine code, NULL otherwise.",
	"conversation_items.item_kind": "Selects text, JSON, model tool-call/result and other content shapes.",
	"conversation_items.text_body": "Text body; item_kind CHECKs select valid combinations with json_body.",
	"conversation_items.json_body": "Valid JSON body whose shape follows item_kind.",
	"conversation_items.producer_turn_id": "Optional producer lineage; user input may be NULL, execution output references its actual Turn.",
	"conversations.owner_discriminator": "Only actor_default_ai_node; strict XOR with owner_actor_id, not multiple channels under one Actor.",
	"conversations.title": "Required human-readable TEXT NOT NULL title, independent of identity/recovery.",
	"conversations.avatar_id": "Optional portrait ID for a Captain or Nimbling conversation. NULL uses the assigned portrait.",
	"events.operation_id": "Optional physical FK to the Operation producing this fact.",
	"events.event_seq": "INTEGER PRIMARY KEY rowid alias, also database-wide fact order.",
	"events.caused_by_event_seq": "Optional causal self-reference; does not replace business-owner FKs.",
	"events.subject_kind": "Polymorphic logical kind paired with subject_id, not an FK.",
	"events.subject_id": "Logical identifier interpreted by subject_kind, not a fixed-table FK.",
	"graph_snapshots.graph_json": "Immutable application-validated complete Graph document; internal keys are not FKs.",

	"graphs.selected_snapshot_id": "Composite FK with graph_id keeps the selected Snapshot in the same Graph.",
	"flow_runs.continued_from_node_run_id": "Earlier execution used for continuation; reused records reference it and its ready Event without copying.",
	"flow_runs.start_variables_json": "Initial variable values for this FlowRun. Recorded writes complete the reconstruction of a continuation cut.",
	"typescript_executions.variable_writes_json": "Ordered writes of a successful TypeScriptNode, used to reconstruct continuation variables.",
	"commands.continue_from_node_run_id": "graph.run only: earlier execution selected as the continuation cut, applied to a new FlowRun.",
	"node_runs.ready_event_seq": "Exact Event sequence making this attempt ready, for recovery causality.",
	"node_runs.graph_node_id": "Node key in the owning FlowRun's GraphSnapshot.graph_json.",
	"node_results.value_kind": "Complete three-way branch: text uses text_body, json uses json_body, artifact leaves both inline bodies NULL and uses a result-role ArtifactLink.",
	"node_results.text_body": "Body only for text; NULL for json/artifact. Artifact content is carried by ArtifactLink.",
	"node_results.json_body": "Valid JSON only for json; NULL for text/artifact. Artifact content is carried by ArtifactLink.",
	"output_node_emissions.output_node_run_id": "Shared primary key with the Output NodeRun, proving emission.",
	"output_node_emissions.source_node_result_id": "Actual emitted source NodeResult; content is not copied.",
	"flow_variables.variable_name": "Variable slot name; composite primary key with flow_run_id.",
	"flow_variables.value_json": "Current JSON value when is_set=1; NULL when unset.",
	"guard_checks.guard_id": "Guard key in the owning GraphSnapshot.graph_json, not an FK.",
	"guard_policy_decisions.policy_id": "Runtime Policy registry locator, not an FK.",
	"guard_policy_decisions.reason_code": "Stable machine code explaining allow/deny.",
	"guard_policy_decisions.detail_json": "Validated structured policy evidence and context.",
	"input_requests.input_request_id": "Shared primary key with user-input ToolInvocation, identifying a further subtype.",
	"model_calls.call_ordinal": "Stable model-call order within one Turn.",
	"model_calls.provider_id": "Current Provider registry locator, not an FK.",
	"model_calls.model_id": "Current Model registry locator, not an FK.",
	"model_calls.response_first_item_id": "Optional inclusive first response ConversationItem.",
	"model_calls.response_last_item_id": "Optional inclusive last response ConversationItem; present or NULL with first.",
	"model_calls.usage_json": "Validated provider token/usage structure; may be absent.",
	"model_calls.stop_reason": "Optional stable model stop reason.",
	"model_calls.error_json": "Structured call-failure diagnostics; NULL on success.",
	"operations.operation_kind": "Selects exactly one Model/Tool/TypeScript/Shell subtype.",
	"artifact_links.artifact_link_id": "INTEGER PRIMARY KEY rowid alias identifying one owner link.",
	"artifact_links.ordinal": "Ordered slot per owner/role; partial unique indexes constrain each owner kind separately.",
	"artifacts.inline_bytes": "Inline BLOB for small content; exactly one of inline_bytes/storage_path is present.",
	"artifacts.storage_path": "External content path; size_bytes and sha256 are verified on read.",
	"shell_processes.stdout_tail": "Bounded stdout tail, not complete output.",
	"shell_processes.stderr_tail": "Bounded stderr tail, not complete output.",
	"shell_processes.stdout_bytes": "Observed total stdout bytes, distinct from tail length.",
	"shell_processes.stderr_bytes": "Observed total stderr bytes, distinct from tail length.",
	"shell_processes.origin_tool_invocation_id": "Shell-starting ToolInvocation for execution provenance.",
	"shell_processes.command": "Actual shell command, not Replay input or an implicit script.",
	"shell_processes.cwd": "Filesystem working directory at execution, not a database relation.",
	"shell_processes.shell": "Shell identity used to execute the command.",
	"shell_processes.readiness_json": "Bounded structured background-process readiness diagnostics.",
	"shell_processes.exit_code": "Normal exit code; may be NULL after signal termination.",
	"shell_processes.signal": "Termination signal; may be NULL on normal exit.",
	"shell_processes.timed_out": "INTEGER 0/1 recording bounded-wait expiry.",
	"shell_processes.stdout_truncated": "INTEGER 0/1 indicating earlier unpersisted stdout.",
	"shell_processes.stderr_truncated": "INTEGER 0/1 indicating earlier unpersisted stderr.",
	"shell_processes.diagnostics_json": "Structured diagnostics bounded by bytes, depth, nodes, containers and Unicode validity.",
	"storage_metadata.session_id": "Single-Session file identity checked against SessionDbRef on open, not an FK.",
	"tool_invocations.tool_id": "Current Tool registry locator, not an FK.",
	"tool_invocations.source_model_call_id": "Initiating ModelCall; NULL for direct execution.",
	"tool_invocations.source_tool_call_item_id": "Exact model-response tool-call Item that triggered execution.",
	"tool_invocations.direct_turn_id": "Turn owner for non-model direct execution, paired with direct_node_run_id.",
	"tool_invocations.direct_node_run_id": "NodeRun owner for non-model direct execution, paired with direct_turn_id.",
	"tool_invocations.direct_input_json": "Validated input JSON stored only for direct calls.",
	"tool_invocations.result_item_id": "Exact Conversation tool-result Item, constrained by a partial unique index.",
	"tool_invocations.result_json": "Public structured tool result, written once.",
	"tool_invocations.detail_json": "Bounded internal diagnostics, not a substitute for public result_json.",
	"tool_invocations.error_json": "Structured tool-failure diagnostics; NULL on success.",
	"turns.input_item_id": "Accepted ConversationItem triggering the Turn, never inferred from maximum ordinal.",
	"turns.actor_id": "Physical executing Actor FK in strict XOR with actor_default_ai_node; exactly one is required.",
	"turns.actor_discriminator": "Only actor_default_ai_node, in strict XOR with actor_id; not multiple channels under one Actor.",
	"turns.node_run_id": "Optional NodeRun owner of a graph-created Turn.",
	"turns.parent_turn_id": "Agent/nested execution parent Turn lineage, not retry lineage.",
	"turns.turn_ordinal": "Conversation application/execution order, distinct from maximum Item ordinal.",
	"turns.retry_of_turn_id": "Optional self-reference retaining retry lineage into a new Turn after failure.",
	"turns.execution_teammate_id": "Current Teammate configuration locator selected for this execution, not an FK.",
	"turns.ready_event_seq": "Exact Event sequence making the Turn executable, for queue recovery causality.",
	"typescript_executions.typescript_execution_id": "Shared primary key with TypeScript Operation, identifying the subtype.",
	"typescript_executions.input_json": "Validated TypeScript input snapshot.",
	"typescript_executions.result_json": "Public structured TypeScript result.",
	"typescript_executions.diagnostics_json": "Bounded structured compile/runtime diagnostics.",
	"flow_variables.is_set": "CHECK-constrained 0/1 selecting whether value_json is present.",
};

export type DatabaseErdConstraintFact = {
	kind: "index" | "check" | "default" | "trigger";
	key: string;
	detail: string;
};

function splitIndexSqlTerms(index: DatabaseCatalogIndex): string[] {
	if (!index.sql) return [];
	const on = /\bON\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]+\]|[^\s(]+)\s*\(/iu.exec(
		index.sql,
	);
	if (!on || on.index === undefined) return [];
	const open = on.index + on[0].lastIndexOf("(");
	let depth = 1;
	let quote: "'" | '"' | "`" | "]" | null = null;
	let close = -1;
	for (let cursor = open + 1; cursor < index.sql.length; cursor += 1) {
		const character = index.sql[cursor];
		if (quote) {
			if (character === quote) {
				if (quote !== "]" && index.sql[cursor + 1] === quote) cursor += 1;
				else quote = null;
			}
			continue;
		}
		if (character === "'" || character === '"' || character === "`")
			quote = character;
		else if (character === "[") quote = "]";
		else if (character === "(") depth += 1;
		else if (character === ")") {
			depth -= 1;
			if (depth === 0) {
				close = cursor;
				break;
			}
		}
	}
	if (close < 0) return [];
	const body = index.sql.slice(open + 1, close);
	const terms: string[] = [];
	let start = 0;
	depth = 0;
	quote = null;
	for (let cursor = 0; cursor <= body.length; cursor += 1) {
		const character = body[cursor];
		if (quote) {
			if (character === quote) {
				if (quote !== "]" && body[cursor + 1] === quote) cursor += 1;
				else quote = null;
			}
			continue;
		}
		if (character === "'" || character === '"' || character === "`")
			quote = character;
		else if (character === "[") quote = "]";
		else if (character === "(") depth += 1;
		else if (character === ")") depth -= 1;
		else if ((character === "," && depth === 0) || cursor === body.length) {
			terms.push(body.slice(start, cursor).trim());
			start = cursor + 1;
		}
	}
	return terms;
}

export function classifyTriggerInvariant(
	trigger: DatabaseCatalogTrigger,
): string {
	const match = /\b(BEFORE|AFTER)\s+(INSERT|UPDATE|DELETE)\b/iu.exec(
		trigger.sql,
	);
	if (!match)
		throw new Error(`Cannot classify trigger ${trigger.name} timing/event`);
	const timing = (match[1] ?? "").toUpperCase();
	const event = (match[2] ?? "").toUpperCase();
	return `${timing} ${event} · ${timing === "BEFORE" ? "pre-write guard" : "post-write condition"}`;
}

export function constraintFactsForTable(
	table: DatabaseCatalogTable,
): DatabaseErdConstraintFact[] {
	const facts: DatabaseErdConstraintFact[] = [];
	for (const index of table.indexes) {
		const sqlTerms = splitIndexSqlTerms(index);
		const keys = index.fields
			.filter((field) => field.is_key)
			.map((field, ordinal) => {
				const term =
					sqlTerms[ordinal] ?? field.name ?? `expression@${field.column_id}`;
				return `#${field.sequence} ${term} | direction=${
					field.descending ? "DESC" : "ASC"
				} | collation=${field.collation ?? "∅"}`;
			})
			.join(" ; ");
		const predicate =
			/\bWHERE\b([\s\S]*)$/iu.exec(index.sql ?? "")?.[1]?.trim() ?? "∅";
		facts.push({
			kind: "index",
			key: index.name,
			detail: `[INDEX] name=${index.name} | origin=${index.origin} | unique=${
				index.unique ? "yes" : "no"
			} | partial=${index.partial ? "yes" : "no"}\nkeys=${keys}\npredicate=${predicate}\nsql=${
				index.sql ?? "SQLite autoindex (sqlite_schema.sql = NULL)"
			}`,
		});
	}
	for (const check of table.checks)
		facts.push({
			kind: "check",
			key: String(check.ordinal),
			detail: `[CHECK] ordinal=${check.ordinal} | expression=${check.expression}`,
		});
	for (const column of table.columns.filter(
		(candidate) => candidate.default_sql !== null,
	))
		facts.push({
			kind: "default",
			key: column.name,
			detail: `[DEFAULT] column=${column.name} | expression=${column.default_sql}`,
		});
	for (const trigger of table.triggers)
		facts.push({
			kind: "trigger",
			key: trigger.name,
			detail: `[TRIGGER] name=${trigger.name} | class=${classifyTriggerInvariant(
				trigger,
			)}\nsql=${trigger.sql}`,
		});
	return facts;
}

export function constraintTooltipForTable(table: DatabaseCatalogTable): string {
	return constraintFactsForTable(table)
		.map((fact) => fact.detail)
		.join("\n\n");
}

function checkedEnumValues(
	table: DatabaseCatalogTable,
	column: DatabaseCatalogColumn,
): string[] {
	const identifier = column.name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const enumExpression = new RegExp(
		`^\\s*${identifier}\\s+IN\\s*\\(([\\s\\S]*)\\)\\s*$`,
		"iu",
	);
	for (const check of table.checks) {
		const body = enumExpression.exec(check.expression)?.[1];
		if (body === undefined) continue;
		return [...body.matchAll(/'((?:''|[^'])*)'/gu)].map((match) =>
			(match[1] ?? "").replaceAll("''", "'"),
		);
	}
	return [];
}

function genericIntrospectionValueLabel(columnName: string): string | undefined {
	if (columnName === "outcome") return "business outcome";
	if (columnName === "lifecycle") return "lifecycle state";
	if (columnName.includes("status")) return "state";
	return undefined;
}

export function describeColumn(
	table: DatabaseCatalogTable,
	column: DatabaseCatalogColumn,
): string {
	const key = `${table.name}.${column.name}`;
	if (
		column.name === "outcome" ||
		column.name === "lifecycle" ||
		column.name.includes("status")
	) {
		const values = checkedEnumValues(table, column);
		if (values.length > 0) {
			const vocabulary = values.join("|");
			if (key === "operations.outcome")
				return `Nullable terminal outcome enum ${vocabulary}; starting/running requires NULL, finished accepts all seven values, crashed permits only failure|interrupted|unknown.`;
			const noun = column.name === "outcome" ? "outcome" : "state";
			return column.not_null
				? `Required ${noun} enum ${vocabulary}; this persisted row does not allow NULL.`
				: `Nullable ${noun} enum ${vocabulary}; this persisted row allows NULL.`;
		}
	}
	const override = FIELD_COMMENT_OVERRIDES[key];
	if (override) return override;
	if (column.primary_key_ordinal > 0) {
		const primaryKeyColumns = table.columns.filter(
			(candidate) => candidate.primary_key_ordinal > 0,
		);
		if (primaryKeyColumns.length === 1)
			return `Stable identity of one ${table.name} fact.`;
		const peers = primaryKeyColumns
			.filter((candidate) => candidate.name !== column.name)
			.map((candidate) => candidate.name)
			.join(", ");
		return `Composite ${table.name} identity with ${peers}; this column has ordinal ${column.primary_key_ordinal}.`;
	}
	if (column.name === "created_at")
		return "UTC RFC3339 TEXT time when the row was first persisted.";
	if (column.name === "updated_at")
		return "UTC RFC3339 TEXT time of the mutable owner last update.";
	if (column.name === "occurred_at")
		return "UTC RFC3339 TEXT time of the Event fact.";
	if (column.name === "started_at")
		return column.not_null
			? "UTC RFC3339 TEXT time of actual execution start."
			: "Written at actual execution start; NULL explicitly means not started.";
	if (column.name === "terminal_at")
		return column.not_null
			? "UTC RFC3339 TEXT time of terminal transition."
			: "Written on terminal transition; NULL explicitly means still nonterminal.";
	if (column.name === "closed_at")
		return "Written when the Conversation closes; NULL means it remains open.";
	if (column.name.endsWith("_at"))
		return column.not_null
			? "UTC RFC3339 TEXT time of this business boundary."
			: "UTC RFC3339 TEXT written when this optional boundary occurs; NULL beforehand.";
	if (column.name.endsWith("_json"))
		return "Structured JSON TEXT constrained by json_valid CHECK; shape follows its business state.";
	if (column.name.endsWith("_bytes"))
		return column.type === "BLOB"
			? "BLOB is used only for this explicit content payload."
			: "Byte count stored as INTEGER.";
	if (column.name.endsWith("_ordinal")) return "Stable ordered position within the parent scope.";
	if (column.name.startsWith("target_") && column.name.endsWith("_id"))
		return "Conditional target selected by command_type; NULL for unrelated command types.";
	if (column.name.startsWith("applied_") && column.name.endsWith("_id"))
		return "Exact durable command effect after success; NULL before application or for other types.";
	if (column.name.startsWith("parent_") && column.name.endsWith("_id"))
		return "Optional parent lineage identifier constrained by owner hierarchy rules.";
	if (column.name.startsWith("source_") && column.name.endsWith("_id"))
		return "Exact execution/content source identifier for producer lineage reconstruction.";
	if (column.name.endsWith("_id"))
		return `Identifies ${column.name.slice(0, -3).replaceAll("_", " ")}; FK/LOGICAL/JSON row badges specify whether it is a physical FK.`;
	if (column.name.endsWith("_kind") || column.name.endsWith("_type"))
		return "Stable discriminator selecting permitted fields and processing branch.";
	if (column.name === "role") return "Stable role interpreting the row purpose within its association.";
	const introspectionValueLabel = genericIntrospectionValueLabel(column.name);
	if (introspectionValueLabel)
		return column.not_null
			? `Required ${introspectionValueLabel} value; this column does not allow NULL.`
			: `Optional ${introspectionValueLabel} value; this column allows NULL.`;
	if (column.name.endsWith("_code"))
		return "Machine code for stable program branches and diagnostics.";
	if (column.name.endsWith("_body"))
		return "Content branch selected by kind/value_kind.";
	if (column.name === "sha256") return "Hexadecimal SHA-256 content digest.";
	if (column.name === "size_bytes") return "Exact Artifact content length in bytes.";
	if (column.name === "attempt")
		return "Attempt ordinal for the same Graph node in this FlowRun.";
	if (column.name === "revision_no")
		return "Monotonically increasing Snapshot revision within one Graph.";
	return `${TABLE_DESCRIPTIONS[table.name] ?? table.name} field ${column.name} business value.`;
}

export function assertDatabaseErdModel(catalog: DatabaseCatalog): void {
	const currentTables = new Set(catalog.tables.map((table) => table.name));
	const detailedTables = new Set(
		Object.values(FUNCTIONAL_PAGE_TABLES).flatMap((tables) => [...tables]),
	);
	for (const table of currentTables)
		if (!detailedTables.has(table))
			throw new Error(`No functional ER page owns ${table}`);
	for (const table of detailedTables)
		if (!currentTables.has(table))
			throw new Error(`ER page plan contains stale table ${table}`);
	for (const [page, expected] of Object.entries(EXPECTED_PHYSICAL_FK_COUNTS)) {
		const actual = catalog.foreign_keys.filter(
			(foreignKey) => physicalPageForForeignKey(foreignKey) === page,
		).length;
		if (actual !== expected)
			throw new Error(
				`ER page ${page} expected ${expected} physical FKs, received ${actual}`,
			);
	}
	for (const reference of LOGICAL_REFERENCES) {
		const table = catalog.tables.find(
			(candidate) => candidate.name === reference.source_table,
		);
		if (!table)
			throw new Error(
				`Logical reference ${reference.key} has an unknown table`,
			);
		for (const column of reference.source_columns)
			if (!table.columns.some((candidate) => candidate.name === column))
				throw new Error(
					`Logical reference ${reference.key} has an unknown column ${column}`,
				);
	}
}
