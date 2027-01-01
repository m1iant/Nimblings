import { conversationInterruptCleanupSchema } from "../core";
import {
	TURN_INTERRUPT_COMMAND_TYPES,
	hostedSearchActivitySchema,
	turnInterruptTransitionSchema,
	turnInterruptRequiredSchema,
	turnInterruptCleanupStepSchema,
	turnInterruptCleanupProgressSchema,
	turnInterruptCleanupRetrySchema,
	type JsonObject,
} from "../core";
import { z } from "zod";
import { operationStartingWorkCountPayloadSchema } from "./operations/toolWorkCountSchemas";
import { nodeExecutionEnteredSchema, nodeWorkProtectionSchema, nodeWorkResumedSchema } from "./flowRuns/nodeWorkCountSchemas";
import { flowRunAttemptLinkPayloadSchema } from "../core";
import { QUEUE_MANAGEMENT_COMMAND_TYPES } from "../core";
import type {
	StoredEvent,
	StorageTransaction,
	StorageReader,
} from "./types";
import { nowIso, parseJsonValue } from "./utils";
import { turnTerminalPayloadSchema } from "./conversations/turnTerminalDiagnostics";
import { inputDeliveryCancelledSchema } from "./commands/inputDeliveryFence";
import { modelRetryUpdatedSchema } from "./operations/modelRetrySchemas";
import { modelRequestProgressSchema } from "../core";
import { modelRequestDiagnosticsSchema } from "../core";
import { reopenReportPayloadSchema } from "./reopening/reopenReportSchemas";

export type StoredEventSubject =
	| { operation_id: string; subject_kind?: never; subject_id?: never }
	| {
			subject_kind:
				| "command"
				| "graph"
				| "graph_snapshot"
				| "flow_run"
				| "node_run"
				| "node_result"
				| "output_node_emission"
				| "turn"
				| "actor"
				| "conversation"
				| "conversation_item"
				| "input_request"
				| "guard_check"
				| "guard_policy_decision"
				| "artifact"
				| "runtime_epoch";
			subject_id: string;
			operation_id?: never;
	  };

type StoredSubjectKind = Exclude<
	StoredEventSubject["subject_kind"],
	undefined
>;

const emptyPayload = z.object({}).strict();
const commandType = z.enum([
	...TURN_INTERRUPT_COMMAND_TYPES,
	"turn.steer", "steer.cancel", "steer.retarget_as_queue",
	...QUEUE_MANAGEMENT_COMMAND_TYPES,
	"session.pause",
	"session.continue",
	"captain.send_message",
	"ainode.send_message",
	"graph.run",
	"input.answer",
	"turn.pause",
	"turn.continue",
	"turn.retry_interrupted",
	"turn.abandon_interrupted",
	"flow.pause",
	"flow.continue",
	"flow.stop",
	"flow.restart",
	"reminder.cancel",
	"conversation.interrupt",
]);
const dependencyStatus = z.enum([
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
]);
const flowRunStatus = z.enum([
	"queued",
	"running",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
]);
const turnStatus = z.enum([
	"queued",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
]);
const flowRunTerminalStatus = z.enum([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);
const nodeTerminalStatus = flowRunTerminalStatus;
const queueEffectBase = z.object({
	queue_scope: z.string().min(1),
	expected_snapshot_event_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

/**
 * The one exact normalized Event contract. Each entry owns both its subject
 * envelope and its strict payload schema. This module deliberately exposes no
 * SQL append primitive: a concrete fact owner parses its own Event draft and
 * inserts it in the same transaction as the domain mutation.
 */
const runtimeBoundaryKind = z.enum(["model", "shell", "between", "spawn", "graph"]);
const runtimeCut = z.object({
	had_work: z.boolean(),
	turns: z.array(z.object({ turn_id: z.string().min(1), boundary_kind: runtimeBoundaryKind }).strict()),
	flow_run_ids: z.array(z.string().min(1)), node_run_ids: z.array(z.string().min(1)), operation_ids: z.array(z.string().min(1)),
}).strict();
const flowRunPausePayload = z.union([
	z.object({ reason: z.enum(["user_pause", "node_execution_limit", "node_failure_limit", "flow_execution_limit"]) }).strict(),
	z.object({ reason: z.literal("host_reopen"), epoch_id: z.string().min(1), retry_node_run_ids: z.array(z.string().min(1)) }).strict(),
]);
const eventContracts = {
	"runtime_epoch.opened": { subject: "runtime_epoch", payload: emptyPayload },
	"runtime_epoch.closing": { subject: "runtime_epoch", payload: runtimeCut},
	"runtime_epoch.closed": { subject: "runtime_epoch", payload: emptyPayload },
	"runtime_epoch.lost": { subject: "runtime_epoch", payload: z.union([runtimeCut, emptyPayload])},
	"runtime_epoch.reopen_reported": { subject: "runtime_epoch", payload: reopenReportPayloadSchema },
	"turn.interrupted_abandoned": { subject: "turn", payload: emptyPayload },
	"conversation.interrupt_cleanup_observed": { subject: "command", payload: conversationInterruptCleanupSchema },
	"turn.model_retry_updated": { subject: "turn", payload: modelRetryUpdatedSchema },
	"conversation.input_delivery_cancelled": { subject: "conversation", payload: inputDeliveryCancelledSchema },
	"model_call.hosted_activity": { subject: "operation", payload: z.object({ activity: hostedSearchActivitySchema }).strict() },
	"model_call.progress": { subject: "operation", payload: z.object({ progress: modelRequestProgressSchema }).strict() },
	"model_call.request_diagnostics": { subject: "operation", payload: modelRequestDiagnosticsSchema },
 "interrupt.transitioned": {subject:"command",payload:turnInterruptTransitionSchema},
 "interrupt.cleanup_required": {subject:"command",payload:turnInterruptRequiredSchema},
 "interrupt.cleanup_progress": {subject:"command",payload:turnInterruptCleanupProgressSchema},
 "interrupt.cleanup_prepared": {subject:"command",payload:turnInterruptCleanupStepSchema},
 "interrupt.cleanup_retry_required": {subject:"command",payload:turnInterruptCleanupRetrySchema},
	"steer.applied": { subject: "command", payload: z.object({ model_call_id: z.string().min(1), model_input_ordinal: z.number().int().nonnegative() }).strict() },
	"steer.cancelled": { subject: "command", payload: z.object({ steer_command_id: z.string().min(1) }).strict() },
	"steer.retargeted": { subject: "command", payload: z.object({ steer_command_id: z.string().min(1) }).strict() },
	"steer.from_queue": { subject: "command", payload: queueEffectBase.extend({ source_command_id: z.string().min(1), input_item_id: z.string().min(1) }).strict() },
	"queue.item.cancelled": { subject: "command", payload: queueEffectBase.extend({ target_command_id: z.string().min(1) }).strict() },
	"queue.cleared": { subject: "command", payload: queueEffectBase.extend({ cancelled_command_ids: z.array(z.string().min(1)) }).strict() },
	"queue.item.edited": { subject: "command", payload: queueEffectBase.extend({ old_command_id: z.string().min(1), replacement_command_id: z.string().min(1), effective_position: z.number().int().positive() }).strict() },
	"queue.item.moved": { subject: "command", payload: z.union([
		queueEffectBase.extend({ target_command_id: z.string().min(1), before_command_id: z.string().min(1) }).strict(),
		queueEffectBase.extend({ target_command_id: z.string().min(1), after_command_id: z.string().min(1) }).strict(),
	]) },
	"queue.held": { subject: "command", payload: queueEffectBase.extend({ hold_reason: z.object({ kind: z.literal("reopen"), epoch_id: z.string().min(1) }).strict().optional() }).strict() },
	"queue.released": { subject: "command", payload: queueEffectBase.strict() },
	"command.accepted": {
		subject: "command",
		payload: z.object({ command_type: commandType }).strict(),
	},
	"command.applied": {
		subject: "command",
		payload: z.object({ command_type: commandType, reopen_fired_reminder_ids: z.array(z.string().min(1)).optional() }).strict(),
	},
	"command.cancelled": { subject: "command", payload: emptyPayload },
	"command.failed": {
		subject: "command",
		payload: z
			.object({ command_type: commandType, failure_code: z.string().min(1) })
			.strict(),
	},
	"graph.created": {
		subject: "graph",
		payload: z.object({ selected_snapshot_id: z.string().min(1) }).strict(),
	},
	"graph.snapshot_created": {
		subject: "graph_snapshot",
		payload: z
			.object({
				graph_id: z.string().min(1),
				revision_no: z.number().int().positive(),
			})
			.strict(),
	},
	"graph.snapshot_selected": {
		subject: "graph",
		payload: z.object({ graph_snapshot_id: z.string().min(1) }).strict(),
	},
	"flow_run.created": {
		subject: "flow_run",
		payload: z.object({ graph_snapshot_id: z.string().min(1) }).strict(),
	},
	"flow_run.running": {
		subject: "flow_run",
		payload: z
			.object({
				variables_restored_from: z.enum(["records", "final_values", "recomputation"]).optional(),
				inherited_extra_node_run_ids: z.array(z.string().min(1)).optional(),
			})
			.strict(),
	},
	"flow_run.pausing": { subject: "flow_run", payload: flowRunPausePayload },
	"flow_run.paused": { subject: "flow_run", payload: flowRunPausePayload },
	"flow_run.continued": {
		subject: "flow_run",
		payload: z.object({ status: flowRunStatus }).strict(),
	},
	"flow_run.terminal": {
		subject: "flow_run",
		payload: z
			.object({
				status: flowRunTerminalStatus,
				/** Why a queued Run was refused before its first node, e.g. a continuation that no longer applies. */
				reason: z.object({ code: z.string().min(1), message: z.string() }).strict().optional(),
				/** Why the Flow was failed by an unexpected runtime exception: error class/code, message (at most 2000 chars) and the stage that caught it. */
				failure: z.object({ kind: z.string().min(1), message: z.string().max(2000), where: z.string().min(1) }).strict().optional(),
			})
			.strict(),
	},
	"node_run.ready": { subject: "node_run", payload: emptyPayload },
	"node_run.running": { subject: "node_run", payload: emptyPayload },
	"node_run.paused": { subject: "node_run", payload: emptyPayload },
	"node_run.waiting": {
		subject: "node_run",
		payload: z.object({ status: dependencyStatus }).strict(),
	},
	"node_run.terminal": {
		subject: "node_run",
		payload: z.object({ status: nodeTerminalStatus }).strict(),
	},
	"node_run.attempt_linked": { subject: "node_run", payload: flowRunAttemptLinkPayloadSchema },
	"node_result.published": {
		subject: "node_result",
		payload: z.object({ node_run_id: z.string().min(1) }).strict(),
	},
	"output_node_emission.published": {
		subject: "output_node_emission",
		payload: z.object({ source_node_result_id: z.string().min(1) }).strict(),
	},
	"turn.ready": { subject: "turn", payload: emptyPayload },
	"turn.running": { subject: "turn", payload: emptyPayload },
	"turn.waiting": {
		subject: "turn",
		payload: z.object({ status: dependencyStatus }).strict(),
	},
	"turn.pausing": { subject: "turn", payload: emptyPayload },
	"turn.paused": { subject: "turn", payload: emptyPayload },
	"turn.continued": {
		subject: "turn",
		payload: z.object({ status: turnStatus }).strict(),
	},
	"turn.terminal": {
		subject: "turn",
		payload: turnTerminalPayloadSchema,
	},
	"turn.interrupted_retryable": { subject: "turn", payload: z.union([emptyPayload, z.object({ epoch_id: z.string().min(1), boundary_kind: runtimeBoundaryKind }).strict()]) },
	"turn.interrupted_retried": {
		subject: "turn",
		payload: z.object({ retry_turn_id: z.string().min(1) }).strict(),
	},
	"actor.created": {
		subject: "actor",
		payload: z
			.object({
				actor_kind: z.enum(["captain", "ordinary", "teammate", "nimbling"]),
			})
			.strict(),
	},
	"actor.lifecycle_changed": {
		subject: "actor",
		payload: z.object({ lifecycle: z.enum(["closed", "archived"]) }).strict(),
	},
	"conversation.created": {
		subject: "conversation",
		payload: z.object({ title: z.string() }).strict(),
	},
	"conversation.title_updated": {
		subject: "conversation",
		payload: z.object({ title: z.string() }).strict(),
	},
	"conversation.closed": {
		subject: "conversation",
		payload: emptyPayload,
	},
	"conversation_item.published": {
		subject: "conversation_item",
		// `refusal` marks an assistant message whose body is the provider's refusal text.
		payload: z.object({ phase: z.enum(["commentary", "final_answer"]).optional(), refusal: z.literal(true).optional() }).strict(),
	},
	"conversation_item.artifact_linked": {
		subject: "conversation_item",
		payload: z.object({ artifact_link_id: z.number().int().positive() }).strict(),
	},
	"input_request.created": { subject: "input_request", payload: emptyPayload },
	"input_request.answered": { subject: "input_request", payload: emptyPayload },
	"input_request.cancelled": {
		subject: "input_request",
		payload: emptyPayload,
	},
	"guard_check.recorded": {
		subject: "guard_check",
		payload: z.object({ outcome: z.enum(["passed", "failed"]) }).strict(),
	},
	"guard_policy_decision.recorded": {
		subject: "guard_policy_decision",
		payload: z.object({ outcome: z.enum(["allowed", "denied"]) }).strict(),
	},
	"artifact.published": {
		subject: "artifact",
		payload: z
			.object({
				artifact_kind: z.string().min(1),
				size_bytes: z.number().int().nonnegative(),
			})
			.strict(),
	},
	"operation.starting": { subject: "operation", payload: operationStartingWorkCountPayloadSchema },
	"node_run.execution_entered": { subject: "node_run", payload: nodeExecutionEnteredSchema },
	"flow_run.work_protected": { subject: "flow_run", payload: nodeWorkProtectionSchema },
	"flow_run.work_resumed": { subject: "flow_run", payload: nodeWorkResumedSchema },
	"operation.running": { subject: "operation", payload: emptyPayload },
	// An unsettled Shell process (unknown, stop_failed) is known to be gone: a person checked (user_confirmed_ended; sends no signal), or
	// the host's own Stop succeeded and let go of the process (system, stop_succeeded; written when it succeeds).
	"shell_process.end_confirmed": {
		subject: "operation",
		payload: z.union([
			z.object({ stopped_by: z.literal("user"), reason: z.literal("user_confirmed_ended") }).strict(),
			z.object({ stopped_by: z.literal("system"), reason: z.literal("stop_succeeded") }).strict(),
		]),
	},
	"operation.terminal": {
		subject: "operation",
		payload: z
			.object({
				operation_status: z.enum(["finished", "crashed"]),
				outcome: z.enum([
					"success",
					"failure",
					"denied",
					"invalid",
					"cancelled",
					"interrupted",
					"unknown",
				]),
			})
			.strict()
			.superRefine((payload, context) => {
				if (
					payload.operation_status === "crashed" &&
					payload.outcome !== "failure" &&
					payload.outcome !== "interrupted" &&
					payload.outcome !== "unknown"
				) {
					context.addIssue({
						code: "custom",
						path: ["outcome"],
						message: `crashed Operation cannot have outcome ${payload.outcome}`,
					});
				}
			}),
	},
} as const satisfies Record<
	string,
	{ subject: StoredSubjectKind | "operation"; payload: z.ZodType }
>;

export type StoredEventType = keyof typeof eventContracts;
type ContractFor<TType extends StoredEventType> =
	(typeof eventContracts)[TType];
type SubjectFor<TType extends StoredEventType> =
	ContractFor<TType>["subject"] extends "operation"
		? { operation_id: string; subject_kind?: never; subject_id?: never }
		: {
				subject_kind: ContractFor<TType>["subject"];
				subject_id: string;
				operation_id?: never;
			};

export type StoredEventDraft = {
	[TType in StoredEventType]: SubjectFor<TType> & {
		event_type: TType;
		occurred_at?: string;
		caused_by_event_seq?: number;
		payload: z.input<ContractFor<TType>["payload"]>;
	};
}[StoredEventType];

export type StoredPreparedEvent = {
	event_type: StoredEventType;
	occurred_at: string;
	operation_id: string | null;
	caused_by_event_seq: number | null;
	subject_kind: StoredSubjectKind | null;
	subject_id: string | null;
	payload: JsonObject;
};

export const eventTypes = Object.freeze(
	Object.keys(eventContracts) as StoredEventType[],
);

/** True when the Event type is registered for this subject kind. History readers use it to skip Events that do not change the state they rebuild. */
export function isRegisteredEventForSubject(
	eventType: string,
	subjectKind: StoredSubjectKind,
): boolean {
	const contract = (eventContracts as Record<string, { subject: string } | undefined>)[eventType];
	return contract?.subject === subjectKind;
}

/** True when a stored payload satisfies the registered schema of its Event type. History readers use it instead of restating each schema. */
export function isRegisteredEventPayload(
	eventType: string,
	payload: unknown,
): boolean {
	const contract = (eventContracts as Record<string, { payload: z.ZodType } | undefined>)[eventType];
	return contract?.payload.safeParse(payload).success === true;
}

/** Pure contract parsing only; it intentionally has no database capability. */
export function parseEventDraft(
	input: unknown,
): StoredPreparedEvent {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("invalid_normalized_event_envelope");
	}
	const draft = input as Record<string, unknown>;
	const eventType = draft.event_type;
	if (
		typeof eventType !== "string" ||
		!(eventType in eventContracts)
	) {
		throw new Error(`unregistered_event_type: ${String(eventType)}`);
	}
	const typedEventType = eventType as StoredEventType;
	const contract = eventContracts[typedEventType];
	const allowedKeys = new Set([
		"event_type",
		"occurred_at",
		"caused_by_event_seq",
		"payload",
		contract.subject === "operation" ? "operation_id" : "subject_kind",
		...(contract.subject === "operation" ? [] : ["subject_id"]),
	]);
	for (const key of Object.keys(draft)) {
		if (!allowedKeys.has(key))
			throw new Error(`unexpected_event_field: ${key}`);
	}
	if (
		draft.occurred_at !== undefined &&
		(typeof draft.occurred_at !== "string" || draft.occurred_at.length === 0)
	) {
		throw new Error("invalid_event_occurred_at");
	}
	if (
		draft.caused_by_event_seq !== undefined &&
		(!Number.isSafeInteger(draft.caused_by_event_seq) ||
			Number(draft.caused_by_event_seq) <= 0)
	) {
		throw new Error("invalid_event_cause");
	}
	let operationId: string | null = null;
	let subjectKind: StoredSubjectKind | null = null;
	let subjectId: string | null = null;
	if (contract.subject === "operation") {
		if (
			typeof draft.operation_id !== "string" ||
			draft.operation_id.length === 0
		) {
			throw new Error(`${eventType} requires an Operation subject.`);
		}
		operationId = draft.operation_id;
	} else {
		if (
			draft.subject_kind !== contract.subject ||
			typeof draft.subject_id !== "string" ||
			draft.subject_id.length === 0
		) {
			throw new Error(
				`${eventType} requires subject_kind=${contract.subject}.`,
			);
		}
		subjectKind = contract.subject;
		subjectId = draft.subject_id;
	}
	const parsedPayload = contract.payload.safeParse(draft.payload);
	if (!parsedPayload.success) {
		throw new Error(`invalid_event_payload: ${eventType}`);
	}
	return {
		event_type: typedEventType,
		occurred_at: (draft.occurred_at as string | undefined) ?? nowIso(),
		operation_id: operationId,
		caused_by_event_seq:
			(draft.caused_by_event_seq as number | undefined) ?? null,
		subject_kind: subjectKind,
		subject_id: subjectId,
		payload: parsedPayload.data as JsonObject,
	};
}

export function readStoredEventsSync(
	tx: StorageReader,
): StoredEvent[] {
	return (
		tx.sqlite
			.prepare("SELECT * FROM events ORDER BY event_seq ASC")
			.all() as EventRow[]
	).map((row) => storedEventFromRow(row));
}

function storedEventFromRow(row: EventRow): StoredEvent {
	return {
		event_seq: row.event_seq,
		event_type: row.event_type,
		payload_json: row.payload_json,
		occurred_at: row.occurred_at,
		operation_id: row.operation_id,
		caused_by_event_seq: row.caused_by_event_seq,
		subject_kind: row.subject_kind,
		subject_id: row.subject_id,
		payload: parseJsonValue(row.payload_json) ?? null,
	};
}

type EventRow = {
	event_seq: number;
	event_type: string;
	occurred_at: string;
	operation_id: string | null;
	caused_by_event_seq: number | null;
	subject_kind: string | null;
	subject_id: string | null;
	payload_json: string;
};
