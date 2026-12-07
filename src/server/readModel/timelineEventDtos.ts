import { uniqueRuntimeRefs } from "../../core";
import type { StoredEventType, StoredTimelineEvent, TimelineEventTarget } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	TimelineCompactDetailDTO,
	TimelineItemDTO,
	TimelineTargetDTO,
} from "./timelineRouteContracts";
import type {
	TimelineRuntimeRefDTO,
} from "../http/routeSharedContracts";

export function timelineEventToDTO(
	context: AppServerContext,
	event: StoredTimelineEvent,
): TimelineItemDTO {
	return {
		event_seq: event.event_seq,
		event_type: event.event_type,
		occurred_at: event.occurred_at,
		...(event.caused_by_event_seq === undefined
			? {}
			: { caused_by_event_seq: event.caused_by_event_seq }),
		title: timelineTitle(event),
		summary: timelineSummary(event),
		subject: event.subject,
		ancestry: event.ancestry,
		refs: timelineRefs(context, event),
		...compactTimelineDetail(event),
	};
}

export function timelineTargetDTO(
	context: AppServerContext,
	target: TimelineEventTarget,
): TimelineTargetDTO {
	return target.kind === "flow_run"
		? {
				kind: "flow_run",
				session_id: context.sessionId,
				flow_run_id: target.flow_run_id,
			}
		: { kind: "session", session_id: context.sessionId };
}

type TimelinePresentation = {
	title: string | ((event: StoredTimelineEvent) => string);
	summary: string | ((event: StoredTimelineEvent, status: string | undefined) => string);
	status?: string;
	lifecycle?: string;
};

const TIMELINE_PRESENTATIONS: Record<StoredEventType, TimelinePresentation> = {
 "runtime_epoch.reopen_reported":{title:"Reopen report",summary:"The host recorded the objects affected by reopening this Session."},
 "runtime_epoch.opened":{title:"Host opened",summary:"A Session runtime started."},
 "runtime_epoch.closing":{title:"Host closing",summary:"The host recorded its unfinished work before cleanup."},
 "runtime_epoch.closed":{title:"Host closed",summary:"The host finished cleanup."},
 "runtime_epoch.lost":{title:"Host stopped",summary:"The previous host did not finish closing."},
 "turn.interrupted_abandoned":{title:"Interrupted reply abandoned",summary:"The user chose to leave this reply interrupted."},
	"conversation.interrupt_cleanup_observed": { title: "Interrupted reply cleanup", summary: "The host observed cleanup of this node's interrupted foreground work." },
	"node_run.attempt_linked": {
		title: "Retry scheduled",
		summary: "A new attempt continues this step after repair or recovery.",
	},
	"interrupt.transitioned": {
		title: "Input execution",
		summary: "The selected input was assigned to its replacement Turn.",
	},
	"interrupt.cleanup_required": {
		title: "Execution cleanup",
		summary: "Replacement execution is waiting for interrupted work to stop.",
	},
	"interrupt.cleanup_progress": {
		title: "Execution cleanup",
		summary: "Some interrupted resources finished cleanup; replacement is still waiting.",
	},
	"interrupt.cleanup_prepared": {
		title: "Execution cleanup",
		summary: "Interrupted work finished cleanup; replacement can proceed when execution is allowed.",
	},
	"interrupt.cleanup_retry_required": {
		title: "Execution cleanup",
		summary: "Cleanup needs retry before replacement can execute.",
	},
	"steer.applied": {
		title: "Steer",
		summary: "Steer was included when the next Model call started.",
	},
	"steer.from_queue": {
		title: "Steer",
		summary: "Queued input was moved to Guide the current task.",
	},
	"steer.cancelled": {
		title: "Steer",
		summary: "Steer was cancelled before delivery.",
	},
	"steer.retargeted": {
		title: "Steer",
		summary: "Undelivered Steer was sent to the Queue.",
	},
	"queue.item.cancelled": {
		title: "Queue",
		summary: "Queued input was cancelled.",
	},
	"queue.cleared": {
		title: "Queue",
		summary: "Pending queue items were cancelled.",
	},
	"queue.item.edited": {
		title: "Queue",
		summary: "Queued input was replaced at the same position.",
	},
	"queue.item.moved": {
		title: "Queue",
		summary: "Queue order was updated.",
	},
	"queue.held": {
		title: "Queue",
		summary: "Automatic queue promotion is on hold.",
	},
	"queue.released": {
		title: "Queue",
		summary: "Automatic queue promotion was released.",
	},
	"command.accepted": {
		title: "Command",
		summary: (event) => `${commandLabel(stringPayload(event, "command_type"))} accepted.`,
	},
	"command.applied": {
		title: "Command",
		summary: (event) => `${commandLabel(stringPayload(event, "command_type"))} applied.`,
	},
	"command.cancelled": {
		title: "Command",
		summary: "Command cancelled.",
	},
	"command.failed": {
		title: "Command",
		summary: (event) => `${commandLabel(stringPayload(event, "command_type"))} failed.`,
	},
	"graph.created": {
		title: "Graph created",
		summary: "Graph and its first version were created.",
	},
	"graph.snapshot_created": {
		title: "Graph version created",
		summary: (event) => `Graph version ${numberPayload(event, "revision_no")} was created.`,
	},
	"graph.snapshot_selected": {
		title: "Graph version selected",
		summary: "This Graph version was selected.",
	},
	"flow_run.created": {
		title: "FlowRun created",
		summary: "FlowRun entered the queue.",
		status: "queued",
	},
	"flow_run.work_protected": {
		title: "Execution limit reached",
		summary: (event) => `Automatic execution paused at ${numberPayload(event, "count")}/${numberPayload(event, "limit")}; review the Flow controls to continue.`,
	},
	"flow_run.work_resumed": {
		title: "Execution permitted",
		summary: "The user permitted the waiting step to continue.",
	},
	"node_run.execution_entered": {
		title: "Node execution admitted",
		summary: "This node attempt entered execution.",
	},
	"flow_run.running": {
		title: "FlowRun",
		summary: "FlowRun started running.",
		status: "running",
	},
	"flow_run.pausing": {
		title: "FlowRun",
		summary: "FlowRun is pausing.",
		status: "pausing",
	},
	"flow_run.paused": {
		title: "FlowRun",
		summary: "FlowRun paused.",
		status: "paused",
	},
	"flow_run.continued": {
		title: "FlowRun",
		summary: (event, status) => `FlowRun continued in ${displayStatus(status)} state.`,
	},
	"flow_run.terminal": {
		title: "FlowRun",
		summary: (event, status) => terminalSummary("FlowRun", status),
	},
	"node_run.ready": {
		title: "Node run",
		summary: "Node attempt is ready.",
		status: "ready",
	},
	"node_run.running": {
		title: "Node run",
		summary: "Node attempt started running.",
		status: "running",
	},
	"node_run.paused": {
		title: "Node run",
		summary: "Node conversation was interrupted; the Flow waits for Continue.",
		status: "paused",
	},
	"node_run.waiting": {
		title: "Node run",
		summary: (event, status) => `Node attempt is ${displayStatus(status)}.`,
	},
	"node_run.terminal": {
		title: "Node run",
		summary: (event, status) => terminalSummary("Node attempt", status),
	},
	"node_result.published": {
		title: "Node result",
		summary: "Node result was published.",
	},
	"output_node_emission.published": {
		title: "Output",
		summary: "Output was published.",
	},
	"turn.ready": {
		title: "Turn",
		summary: "Turn is ready.",
		status: "ready",
	},
	"turn.model_retry_updated": {
		title: "Turn",
		summary: "Model connection retry state was updated.",
	},
	"turn.running": {
		title: "Turn",
		summary: "Turn started running.",
		status: "running",
	},
	"turn.waiting": {
		title: "Turn",
		summary: (event, status) => `Turn is ${displayStatus(status)}.`,
	},
	"turn.pausing": {
		title: "Turn",
		summary: "Turn is pausing.",
		status: "pausing",
	},
	"turn.paused": {
		title: "Turn",
		summary: "Turn paused.",
		status: "paused",
	},
	"turn.continued": {
		title: "Turn",
		summary: (event, status) => `Turn continued in ${displayStatus(status)} state.`,
	},
	"turn.terminal": {
		title: "Turn",
		summary: (event, status) => terminalSummary("Turn", status),
	},
	"turn.interrupted_retryable": {
		title: "Turn",
		summary: "Interrupted Turn can be retried.",
	},
	"turn.interrupted_retried": {
		title: "Turn",
		summary: "Interrupted Turn was retried as a fresh Turn.",
	},
	"actor.created": {
		title: "Actor",
		summary: (event) => `${displayStatus(stringPayload(event, "actor_kind"))} Actor was created.`,
	},
	"actor.lifecycle_changed": {
		title: "Actor",
		summary: (event) => `Actor was ${displayStatus(stringPayload(event, "lifecycle"))}.`,
	},
	"conversation.created": {
		title: "Conversation",
		summary: "Conversation was created.",
	},
	"conversation.input_delivery_cancelled": {
		title: "Conversation",
		summary: "Input was cancelled before delivery.",
	},
	"conversation.title_updated": {
		title: "Conversation",
		summary: "Conversation title was updated.",
	},
	"conversation.closed": {
		title: "Conversation",
		summary: "Conversation was closed.",
	},
	"conversation_item.published": {
		title: "Conversation item",
		summary: "Conversation item was published.",
	},
	"conversation_item.artifact_linked": {
		title: "Conversation item",
		summary: "Artifact was linked to a Conversation item.",
	},
	"input_request.created": {
		title: "Input requested",
		summary: "Waiting for user input.",
		status: "pending",
		lifecycle: "requested",
	},
	"input_request.answered": {
		title: "Input answered",
		summary: "User input was accepted.",
		status: "answered",
		lifecycle: "answered",
	},
	"input_request.cancelled": {
		title: "Input cancelled",
		summary: "Input request was cancelled.",
		status: "cancelled",
		lifecycle: "cancelled",
	},
	"guard_check.recorded": {
		title: "Guard check",
		summary: (event) => `Guard check ${displayStatus(stringPayload(event, "outcome"))}.`,
	},
	"guard_policy_decision.recorded": {
		title: "Guard policy",
		summary: (event) => `Guard policy ${displayStatus(stringPayload(event, "outcome"))}.`,
	},
	"artifact.published": {
		title: "Artifact",
		summary: "Artifact was published.",
	},
	"model_call.hosted_activity": {
		title: "Web search",
		summary: "The model's web-search activity was updated.",
	},
	"model_call.progress": {
		title: "Model request",
		summary: "The current model request phase was updated.",
	},
	"model_call.request_diagnostics": {
		title: "Model transport diagnostics",
		summary: "Request transport fingerprints were recorded.",
	},
	"operation.starting": {
		title: operationTitle,
		summary: (event) => `${operationTitle(event)} is starting.`,
		status: "starting",
	},
	"operation.running": {
		title: operationTitle,
		summary: (event) => `${operationTitle(event)} is running.`,
		status: "running",
	},
	"operation.terminal": {
		title: operationTitle,
		summary: (event) => terminalSummary(operationTitle(event), stringPayload(event, "outcome")),
	},
	"shell_process.end_confirmed": {
		title: "Process ending confirmed",
		summary: (event) => stringPayload(event, "stopped_by") === "system"
			? "A Stop of this process succeeded: the host let go of it."
			: "The user confirmed this process has ended. Nothing was signalled.",
	},
};

function timelineTitle(event: StoredTimelineEvent): string {
	const title = TIMELINE_PRESENTATIONS[event.event_type]?.title;
	return typeof title === "function" ? title(event) : title;
}

function timelineSummary(event: StoredTimelineEvent): string {
	const status = eventStatus(event);
	const summary = TIMELINE_PRESENTATIONS[event.event_type]?.summary;
	return typeof summary === "function" ? summary(event, status) : summary;
}

function compactTimelineDetail(
	event: StoredTimelineEvent,
): { detail: TimelineCompactDetailDTO } | Record<string, never> {
	const detail: TimelineCompactDetailDTO = {};
	const status = eventStatus(event);
	if (status) detail.status = status;
	const outcome = stringPayload(event, "outcome");
	if (outcome) detail.outcome = outcome;
	const operationStatus = stringPayload(event, "operation_status");
	if (operationStatus) detail.operation_status = operationStatus;
	const commandType = stringPayload(event, "command_type");
	if (commandType) detail.command_type = commandType;
	if (event.ancestry.node_attempt !== undefined) {
		detail.attempt = event.ancestry.node_attempt;
	}
	const revisionNo = numberPayload(event, "revision_no");
	if (revisionNo !== undefined) detail.revision_no = revisionNo;
	const actorKind = stringPayload(event, "actor_kind");
	if (actorKind) detail.actor_kind = actorKind;
	const lifecycle = inputLifecycle(event);
	if (lifecycle) detail.lifecycle = lifecycle;
	return Object.keys(detail).length > 0 ? { detail } : {};
}

type AncestryRefEntry = {
	kind: TimelineRuntimeRefDTO["kind"];
	fields: readonly (readonly [keyof StoredTimelineEvent["ancestry"], string])[];
	contentRole?: true;
};

// Every mapped identity is required, including the parent identity of a Turn,
// graph node or node run. Entry order also fixes the order before de-duplication.
const ANCESTRY_REF_ENTRIES: readonly AncestryRefEntry[] = [
	{ kind: "actor", fields: [["actor_id", "actor_id"]] },
	{ kind: "conversation", fields: [["conversation_id", "conversation_id"]] },
	{ kind: "conversation_turn", fields: [["conversation_id", "conversation_id"], ["turn_id", "turn_id"]] },
	{ kind: "conversation_turn", fields: [["conversation_id", "conversation_id"], ["result_turn_id", "turn_id"]] },
	{ kind: "graph", fields: [["graph_id", "graph_id"]] },
	{ kind: "graph_version", fields: [["graph_snapshot_id", "graph_version_id"]] },
	{ kind: "graph_node", fields: [["graph_snapshot_id", "graph_version_id"], ["graph_node_id", "graph_node_id"]] },
	{ kind: "flow_run", fields: [["flow_run_id", "flow_run_id"]] },
	{ kind: "flow_run", fields: [["result_flow_run_id", "flow_run_id"]] },
	{ kind: "node_run", fields: [["flow_run_id", "flow_run_id"], ["node_run_id", "node_run_id"]] },
	{ kind: "node_run", fields: [["flow_run_id", "flow_run_id"], ["result_node_run_id", "node_run_id"]] },
	{ kind: "operation", fields: [["operation_id", "operation_id"]] },
	{ kind: "input_request", fields: [["input_request_id", "input_request_id"]] },
	{ kind: "output_node_emission", fields: [["output_node_run_id", "output_emission_id"]] },
	{ kind: "content", fields: [["artifact_id", "content_id"]], contentRole: true },
];

function timelineRefs(context: AppServerContext, event: StoredTimelineEvent): TimelineRuntimeRefDTO[] {
	const ancestry = event.ancestry;
	const refs: TimelineRuntimeRefDTO[] = [{ kind: "session", session_id: context.sessionId }];
	if (event.subject.kind === "command")
		refs.push({ kind: "command", session_id: context.sessionId, command_id: event.subject.subject_id });
	for (const entry of ANCESTRY_REF_ENTRIES) {
		if (!entry.fields.every(([field]) => ancestry[field]))
			continue;
		const ref: {
			kind: TimelineRuntimeRefDTO["kind"];
			session_id: string;
			[field: string]: unknown;
		} = { kind: entry.kind, session_id: context.sessionId };
		for (const [source, target] of entry.fields)
			ref[target] = ancestry[source];
		if (entry.contentRole)
			ref.role = ancestry.artifact_role ?? "artifact.published";
		refs.push(ref as TimelineRuntimeRefDTO);
	}
	return uniqueRuntimeRefs(refs) as TimelineRuntimeRefDTO[];
}

function eventStatus(event: StoredTimelineEvent): string | undefined {
	return stringPayload(event, "status") || TIMELINE_PRESENTATIONS[event.event_type]?.status;
}

function inputLifecycle(event: StoredTimelineEvent): string | undefined {
	return TIMELINE_PRESENTATIONS[event.event_type]?.lifecycle;
}

function operationTitle(event: StoredTimelineEvent): string {
	if (event.ancestry.operation_id === event.ancestry.input_request_id) {
		return "Input tool";
	}
	if (event.ancestry.operation_kind === "typescript") {
		return "TypeScript execution";
	}
	if (event.ancestry.operation_kind === "tool") return "Tool invocation";
	if (event.ancestry.operation_kind === "shell") return "Shell process";
	if (event.ancestry.operation_kind === "model") return "Model call";
	return "Operation";
}

function commandLabel(commandType: string | undefined): string {
	if (commandType === "turn.interrupt_and_run") return "Interrupt and run";
	if (commandType === "queue.item.run_now") return "Run queued input";
	if (commandType === "turn.steer") return "Steer";
	if (commandType?.startsWith("steer.")) return "Steer action";
	if (commandType === "captain.send_message") return "Captain message";
	if (commandType === "ainode.send_message") return "AINode message";
	if (commandType === "graph.run") return "Run Graph command";
	if (commandType === "input.answer") return "Input answer";
	if (commandType?.startsWith("queue.")) return "Queue management command";
	if (commandType?.startsWith("flow.")) return "Flow control command";
	if (commandType?.startsWith("turn.")) return "Turn control command";
	return "Command";
}

function terminalSummary(owner: string, status: string | undefined): string {
	if (
		status === "succeeded" ||
		status === "completed" ||
		status === "success"
	) {
		return `${owner} completed successfully.`;
	}
	if (status === "failed" || status === "failure") return `${owner} failed.`;
	if (status === "cancelled") return `${owner} was cancelled.`;
	if (status === "interrupted") return `${owner} was interrupted.`;
	if (status === "unknown") return `${owner} ended with an unknown outcome.`;
	if (status === "denied") return `${owner} was denied.`;
	if (status === "invalid") return `${owner} was invalid.`;
	return `${owner} reached a terminal state.`;
}

function displayStatus(value: string | undefined): string {
	return (value ?? "updated").replaceAll("_", " ");
}

function stringPayload(
	event: StoredTimelineEvent,
	key: string,
): string | undefined {
	const value = event.payload[key];
	return typeof value === "string" ? value : undefined;
}

function numberPayload(
	event: StoredTimelineEvent,
	key: string,
): number | undefined {
	const value = event.payload[key];
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}
