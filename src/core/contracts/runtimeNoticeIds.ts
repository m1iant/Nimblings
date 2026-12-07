/**
 * The one source of the id prefixes that mark a Captain runtime notice.
 *
 * Two id spaces:
 *  - client command ids (the `commands.client_command_id` of the input the runtime queues for Captain): told apart from a real user
 *    message by prefix. Stored rows already carry these values, so a changed prefix would no longer match them (the project keeps no upgrade or compatibility step).
 *  - notice ids (the `notice_id` of `captain_runtime_notice_deliveries`; no source row exists, the id names the call): `shell_exit_<tool invocation>` and `reminder_<reminder id>`.
 *
 * Nothing outside this file may spell one of these prefixes; `runtime-notice-prefixes.test.ts` scans the production sources for it.
 */

export const AGENT_SPAWN_NOTICE_COMMAND_PREFIX = "agent_spawn_notice_";
export const CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX = "captain_runtime_notice_";
/** A Flow's end told to Captain as a queued Captain input: `captain_flow_terminal_<flow_run_id>_<n>` (n = which delivery of that Flow, from 1). */
export const CAPTAIN_FLOW_TERMINAL_COMMAND_PREFIX = "captain_flow_terminal_";
/** A batch of runtime notices delivered as one Captain input: `captain_runtime_notice_batch_<digest>` (a CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX id). */
export const CAPTAIN_RUNTIME_NOTICE_BATCH_COMMAND_PREFIX = `${CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX}batch_`;

/**
 * A notice delivered again: the first delivery keeps the spelling stored rows already carry, delivery n >= 2
 * adds `redelivery_<n>_` right after the prefix. Without it a second input of the same notice would meet the unique
 * `commands.client_command_id` of the first. A batch has no per-notice id; its digest counts the delivery numbers (storage), and the
 * id says only that it is not a first delivery.
 */
export const REDELIVERY_ID_MARKER = "redelivery_";

export const SHELL_EXIT_NOTICE_ID_PREFIX = "shell_exit_";
export const REMINDER_NOTICE_ID_PREFIX = "reminder_";
/** The live-push message id of an observed Shell exit (`shell_exit_<session>_<event_seq>`); it shares the Shell notice spelling. */
export const SHELL_EXIT_LIVE_MESSAGE_ID_PREFIX = SHELL_EXIT_NOTICE_ID_PREFIX;

/** Client command ids only the runtime writes, for the notices it queues for Captain. A client may not use them. */
export const RUNTIME_NOTICE_COMMAND_PREFIXES = [
	AGENT_SPAWN_NOTICE_COMMAND_PREFIX,
	CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX,
	CAPTAIN_FLOW_TERMINAL_COMMAND_PREFIX,
] as const;

/** Which kind of runtime notice a client command id names by prefix, if any. The id alone does not prove it is one. */
export function runtimeNoticeCommandKind(clientCommandId: string): "agent_spawn" | "captain_runtime" | "flow_terminal" | undefined {
	if (clientCommandId.startsWith(AGENT_SPAWN_NOTICE_COMMAND_PREFIX)) return "agent_spawn";
	if (clientCommandId.startsWith(CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX)) return "captain_runtime";
	if (clientCommandId.startsWith(CAPTAIN_FLOW_TERMINAL_COMMAND_PREFIX)) return "flow_terminal";
	return undefined;
}

/** `redelivery_<n>_` for the n-th delivery of one notice (n >= 2), nothing for the first. */
function redeliveryPart(deliveryNo: number): string {
	return deliveryNo >= 2 ? `${REDELIVERY_ID_MARKER}${deliveryNo}_` : "";
}

/** The client command id of the `deliveryNo`-th delivery (from 1) of a background spawn's result. */
export function agentSpawnNoticeCommandId(agentSpawnId: string, deliveryNo = 1): string {
	return `${AGENT_SPAWN_NOTICE_COMMAND_PREFIX}${redeliveryPart(deliveryNo)}${agentSpawnId}`;
}

/** The client command id of the `deliveryNo`-th delivery (from 1) of a runtime notice (an ended Shell command, a fired reminder). */
export function captainRuntimeNoticeCommandId(noticeId: string, deliveryNo = 1): string {
	return `${CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX}${redeliveryPart(deliveryNo)}${noticeId}`;
}

/** The id of a batch; `redelivery` when at least one member is delivered again (the digest already tells the batches apart). */
export function captainRuntimeNoticeBatchCommandId(digest: string, redelivery = false): string {
	return `${CAPTAIN_RUNTIME_NOTICE_BATCH_COMMAND_PREFIX}${redelivery ? REDELIVERY_ID_MARKER : ""}${digest}`;
}

export function captainFlowRunTerminalCommandId(flowRunId: string, deliveryNo: number): string {
	return `${CAPTAIN_FLOW_TERMINAL_COMMAND_PREFIX}${flowRunId}_${deliveryNo}`;
}

export function captainShellExitNoticeId(toolInvocationId: string): string {
	return `${SHELL_EXIT_NOTICE_ID_PREFIX}${toolInvocationId}`;
}

export function captainScheduledReminderNoticeId(reminderId: string): string {
	return `${REMINDER_NOTICE_ID_PREFIX}${reminderId}`;
}

/** SQL fragments for the places that join or compare on these ids. The prefixes contain only [a-z_], so inlining is safe. */
export const REMINDER_NOTICE_ID_SQL = (reminderIdExpr: string): string => `'${REMINDER_NOTICE_ID_PREFIX}' || ${reminderIdExpr}`;
export const SHELL_EXIT_NOTICE_ID_SQL = (toolInvocationIdExpr: string): string => `'${SHELL_EXIT_NOTICE_ID_PREFIX}' || ${toolInvocationIdExpr}`;
