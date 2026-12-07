import type { OperationLaunchedByDTO } from "./operationRouteContracts";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

/**
 * What the page may say about a background Shell process. Three facts are kept apart:
 * the durable ending (`state`, `end_reason`), whether the host runtime still holds
 * the process (`runtime_owner`) and whether a Stop can still be asked (`can_stop`).
 * The list and the detail of one process get this block from the same function
 * (`describeShellProcessRuntime`), so they cannot disagree.
 */
export type ShellProcessRuntimeState =
	| "starting"
	| "running"
	| "stopping"
	| "stop_failed"
	| "exited"
	| "stopped"
	| "lost"
	| "unknown";

export type ShellProcessEndReason =
	| "exited"
	| "page_stop"
	| "agent_stop"
	| "flow_ended"
	| "session_closed"
	| "session_killed"
	| "turn_interrupted"
	| "recovery"
	| "lost"
	| "host_restart"
	| "user_confirmed_ended"
	| "unknown";

export type ShellProcessRuntimeOwner = "held" | "released" | "unknown";

export type ShellProcessStopAttemptDTO = {
	status: "kill_failed" | "error";
	at: string;
	message?: string;
};

/**
 * Who stopped a background object, kept apart from who owns it: Captain stopping a Teammate's Nimbling does not make Captain the
 * owner, and the owner is still told. `reason` is the machine reason (page_stop, session_close, flow_terminal,
 * user_confirmed_ended, ...). Absent for a natural ending and for data written before this was recorded.
 */
export type ProcessStoppedByDTO = {
	kind: "user" | "captain" | "teammate" | "system";
	label: string;
	reason?: string;
	at?: string;
};

/** Who started a background object (never the one who stopped it). */
export type ProcessOwnerDTO = {
	kind: "captain" | "teammate" | "nimbling" | "agent" | "flow_node";
	label: string;
	teammate_id?: string;
};

/** The Turn and Tool call a background object came from. */
export type ProcessOriginDTO = {
	/** The launching Tool call: a shell.exec call, or the agent.spawn call (the spawn id). */
	operation_id: string;
	turn_id?: string;
	turn_ordinal?: number;
	conversation_id?: string;
};

export type ShellProcessRuntimeDTO = {
	state: ShellProcessRuntimeState;
	end_reason?: ShellProcessEndReason;
	runtime_owner: ShellProcessRuntimeOwner;
	can_stop: boolean;
	/** Only meaningful while this host still holds the process. */
	stop_attempt?: ShellProcessStopAttemptDTO;
	/** The process stops when its Flow ends (`flow`) or when the Session closes (`session`). */
	stops_with: "flow" | "session";
	/** The end notice was sent three times and none of them reached the model: nothing more is sent. */
	notice_delivery_exhausted?: true;
	stopped_by?: ProcessStoppedByDTO;
	/** Present when something confirmed the process ended: a person (`user_confirmed_ended`) or the host's Stop that succeeded (`stop_succeeded`). */
	end_confirmation?: "user_confirmed_ended" | "stop_succeeded";
	/**
	 * Present only when a person may settle it: the ending is unknown, or a Stop could not finish. Confirming records that
	 * the user checked it is gone; it sends no signal and stops nothing.
	 */
	can_confirm_ended?: true;
	/**
	 * The host stopped the process but could not write the record of it (kept in this host's memory). `can_stop` is then true: Stop
	 * again writes only that record and signals nothing.
	 */
	end_record_pending?: true;
};

export type SessionProcessDTO = ShellProcessRuntimeDTO & {
	process_ref: string;
	/** The launching Tool call: it opens the output, the Stop route and the Operation detail. */
	operation_id: string;
	command: string;
	command_omitted?: boolean;
	exit_code?: number | null;
	signal?: string | null;
	started_at: string;
	ended_at?: string;
	launched_by?: OperationLaunchedByDTO;
	owner?: ProcessOwnerDTO;
	origin?: ProcessOriginDTO;
};

/** A notify-mode agent.spawn round (a background Nimbling, or a Teammate started on a task) of this Session. */
export type SessionBackgroundAgentDTO = {
	agent_spawn_id: string;
	child_turn_id: string;
	child_conversation_id: string;
	child_actor_id: string;
	/** The executing Teammate, distinct from the caller in owner. */
	child_teammate_id?: string;
	kind: "nimbling" | "teammate" | "agent";
	/** The child's conversation title; a reused Teammate may retain its name here. */
	title: string;
	/** The input of this particular task, separate from the reused conversation's title. */
	task_text?: string;
	/** The child Turn's own status: queued, running, completed, failed, cancelled, interrupted, ... */
	state: string;
	/**
	 * One Captain's agent.stop and the page's Stop may stop (not one a graph node started: the Flow owns it), and either still
	 * running or ended with a background command the host still holds, which a Stop asks the host to end again.
	 */
	can_stop: boolean;
	/**
	 * An ended round's background commands the host still holds because a stop could not confirm them ended: the Agent's Turn is
	 * stopped, their cleanup is not. They are the process refs listed (and retryable) in the Processes list.
	 */
	unsettled_process_refs?: string[];
	/** The round's result was sent to its caller three times and none of them reached the model: nothing more is sent. */
	result_delivery_exhausted?: true;
	owner?: ProcessOwnerDTO;
	origin: ProcessOriginDTO;
	started_at?: string;
	ended_at?: string;
	stopped_by?: ProcessStoppedByDTO;
};

export type SessionProcessesDTO = {
	status: "ok";
	session_id: string;
	/** Running and stopping processes: always all of them, never paged. */
	processes: SessionProcessDTO[];
	/** Background Agents (background spawns): every one still running, and the newest ended ones. */
	agents: SessionBackgroundAgentDTO[];
	running_count: number;
	/** Every ended process of the Session, not only this page. */
	ended_total: number;
	/** Pass back as `before` to read the next page of ended processes. */
	next_before?: string;
	latest_event_seq: number;
};

export type SessionProcessesRouteParams = {
	sessionId: string;
	/** Ended processes per page, 1..1000; default 50. */
	limit?: number;
	before?: string;
};

export type SessionProcessesReadDTO =
	| SessionProcessesDTO
	| { status: "not_found"; session_id: string }
	| {
			status: "invalid_request";
			session_id: string;
			code: "session_processes_query_invalid";
			message: string;
	  };

export type SessionProcessesRouteResponse = ReadRouteResponse<
	SessionProcessesReadDTO,
	200 | 400 | 404
>;
