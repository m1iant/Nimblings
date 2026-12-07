import type { SessionPageDTO, SessionStopPreviewDTO } from "../../../../server";
import { sessionStopAttention } from "../../../../server/sessions/sessionStopAttention";

type StopAction = NonNullable<SessionPageDTO["stop_actions"]>[number];
type Step = StopAction["steps"][number];

/** Fixed clock far from now: the page never compares these with the real time. */
export const FIXTURE_AT = "2030-01-01T00:00:00.000Z";

export function stopPreview(overrides: Partial<SessionStopPreviewDTO> = {}): SessionStopPreviewDTO {
	return {
		status: "ok",
		session_id: "session_x",
		kind: "stop",
		session_paused: false,
		turns: { captain: 1, teammate: 2, nimbling: 1, node: 0, other: 0, total: 4 },
		flow_run_ids: ["flow_1"],
		recovery_flow_run_ids: [],
		background_shells: 0,
		process_refs: [],
		reminders: 0,
		held_queues: [{ queue_scope: "conversation:root", queued_count: 2 }],
		queued_notices: 1,
		retained: { background_shells: 2, reminders: 1 },
		numbers_may_differ: true,
		...overrides,
	};
}

export function killPreview(overrides: Partial<SessionStopPreviewDTO> = {}): SessionStopPreviewDTO {
	return stopPreview({
		kind: "kill",
		background_shells: 3,
		process_refs: ["process_a", "process_b", "process_c"],
		reminders: 2,
		retained: { background_shells: 0, reminders: 0 },
		...overrides,
	});
}

export function step(stepKey: string, result: string, detail: Step["detail"] = null, attempt = 1, standing: Partial<Pick<Step, "resolved" | "retryable" | "confirm_ended_available">> = {}): Step {
	// What the server says for a command nobody confirmed and the host holds; a test passes `standing` for the other situations
	// (confirmed ended, or a failure left by a host that no longer exists).
	const open = stepKey.startsWith("process:") && (result === "failed" || result === "unknown_after_restart");
	return { step_key: stepKey, attempt, result, detail, recorded_at: FIXTURE_AT, resolved: !open, retryable: open && result === "failed", confirm_ended_available: open && result === "unknown_after_restart", ...standing };
}

export function stopAction(overrides: Partial<StopAction> = {}): StopAction {
	return {
		stop_action_id: "stop_action_1",
		client_command_id: "cmd_1",
		kind: "stop",
		requested_by: { kind: "user" },
		session_paused: false,
		requested_at: FIXTURE_AT,
		phase: "completed",
		scope: {
			turn_ids: [], stopped_turns: [], flow_run_ids: [], recovery_flow_run_ids: [], process_refs: [], reminder_ids: [],
			folded_notice_commands: [], held_queues: [], receivers: [], retained: { background_shells: 0, reminders: 0 },
			counts: {} as StopAction["scope"]["counts"],
		},
		steps: [],
		resolution: { unresolved: 0, retryable: 0, needs_confirmation: 0 },
		receivers: [],
		held_queues: [],
		...overrides,
	} as StopAction;
}

export function killAction(overrides: Partial<StopAction> = {}): StopAction {
	return stopAction({ stop_action_id: "kill_action_1", kind: "kill", phase: "recorded", ...overrides });
}

export function heldQueue(queueScope: string, overrides: Partial<StopAction["held_queues"][number]> = {}): StopAction["held_queues"][number] {
	return { queue_scope: queueScope, hold_command_id: `hold_${queueScope}`, queued_count: 1, hold_in_effect: true, queue_held_now: true, ...overrides };
}

export function sessionPage(overrides: Partial<SessionPageDTO> = {}): SessionPageDTO {
	return {
		status: "ok", kind: "session", session_id: "session_x", session_status: "open", graphs: [],
		execution_control: { status: "running", control_sequence: 3 } as NonNullable<SessionPageDTO["execution_control"]>,
		active_flow_run_ids: [], active_flow_runs: [],
		recovery: { recovery_flow_run_ids: [], interrupted_flow_run_ids: [] },
		...overrides,
	};
}

/** A Session page the way the server builds it: the listed actions, plus the attention list whenever any of them still asks something of the person. */
export function sessionPageWithStopActions(actions: StopAction[], overrides: Partial<SessionPageDTO> = {}): SessionPageDTO {
	const attention = sessionStopAttention(actions);
	const needs = attention.kills.length > 0 || attention.held_queue_scopes.length > 0 || attention.exhausted_summaries.length > 0;
	return sessionPage({ stop_actions: actions, ...(needs ? { stop_attention: attention } : {}), ...overrides });
}
