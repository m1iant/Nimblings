import type { SessionStopActionDto, SessionStopKind } from "../../storage";
import type { SessionKillRetryOutcome } from "./sessionKillCleanup";

/**
 * The Session-wide Stop and Kill routes. One envelope for the commands,
 * `{client_command_id, payload: {requested_by: {actor_id}}}`, and one answer shape per outcome: the page tells a Stop that did
 * something from one that found nothing, and a Kill under way from a repeat, by `status`.
 */

export type SessionStopRouteParams = { sessionId: string; action: SessionStopKind };
export type SessionKillRetryRouteParams = { sessionId: string; stopActionId: string };
export type SessionStopPreviewRouteParams = { sessionId: string; kind?: string };

/** What a Stop or Kill would do now. Read only; the transaction counts again, and its answer is the truth. */
export type SessionStopPreviewDTO = {
	status: "ok";
	session_id: string;
	kind: SessionStopKind;
	session_paused: boolean;
	/** Agent runs that would be ended, by who runs them (a graph node's Turn counts under `node`). */
	turns: { captain: number; teammate: number; nimbling: number; node: number; other: number; total: number };
	flow_run_ids: string[];
	/** Interrupted Flows whose recovery would be cancelled. */
	recovery_flow_run_ids: string[];
	/** Kill: the background commands that would be killed. 0 for a Stop. */
	background_shells: number;
	process_refs: string[];
	/** Kill: the reminders that would be removed. 0 for a Stop. */
	reminders: number;
	/** The queues that would be held, with how many inputs wait in each. */
	held_queues: Array<{ queue_scope: string; queued_count: number }>;
	/** Queued notice commands (not notices: one command may report several) that the summary would take over; the summary's `counts.folded_notices` counts the same way. */
	queued_notices: number;
	/** What a Stop leaves running (a Kill leaves nothing). */
	retained: { background_shells: number; reminders: number };
	/** A Kill whose cleanup has not finished: nothing else can be applied until it has. */
	kill_in_progress?: { stop_action_id: string; client_command_id: string; requested_at: string };
	/** That Kill's record is unfinished and no cleanup of this host is running it (its writes kept failing): its card's Retry resumes it. */
	kill_stalled?: true;
	numbers_may_differ: true;
};

export type SessionStopRouteBody =
	| { status: "applied"; kind: SessionStopKind; action: SessionStopActionDto; /** Kill only: whether a cleanup service took the cleanup up. */ cleanup?: "started" | "not_started" }
	| { status: "already_applied"; kind: SessionStopKind; action: SessionStopActionDto }
	| { status: "nothing_to_stop" | "nothing_to_kill"; code: "nothing_to_stop" | "nothing_to_kill"; message: string }
	| { status: "session_kill_in_progress"; code: "session_kill_in_progress"; stop_action_id: string; message: string }
	| { status: "command_conflict"; reason: "request_hash_mismatch"; existing_stop_action_id: string }
	| { status: "failed"; code: "session_stop_not_authorized"; message: string }
	| { status: "invalid_request"; code: string; message: string }
	| { status: "not_found"; session_id: string; stop_action_id?: string };

export type SessionStopRouteResponse = { http_status: 200 | 400 | 404; body: SessionStopRouteBody };

export type SessionStopPreviewRouteResponse = {
	http_status: 200 | 400 | 404;
	body: SessionStopPreviewDTO | Extract<SessionStopRouteBody, { status: "invalid_request" | "not_found" }>;
};

export type SessionKillRetryRouteBody =
	| ({ status: "retry_started"; stop_action_id: string } & SessionKillRetryOutcome)
	| { status: "failed"; code: "session_stop_not_authorized" | "session_kill_cleanup_unavailable" | "session_kill_cleanup_running" | "session_stop_not_a_kill" | "session_kill_nothing_to_retry"; message: string }
	| Extract<SessionStopRouteBody, { status: "invalid_request" | "not_found" }>;

export type SessionKillRetryRouteResponse = { http_status: 200 | 400 | 404; body: SessionKillRetryRouteBody };
