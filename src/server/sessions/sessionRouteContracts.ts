import type { GraphExecutionProfile, GraphVariableType } from "../../graph";
import type { ReadRouteResponse } from "../http/routeSharedContracts";
import type { TextPreviewDTO } from "../http/routeSharedContracts";

export type SessionLifecycleStatus = "open";

export type SessionListItemDTO = {
	session_id: string;
	title: string;
	session_status: SessionLifecycleStatus;
	captain_conversation_id?: string;
	captain_conversation_title?: string;
	updated_at: string;
	conversation_count: number;
	flow_run_count: number;
	active_flow_run_count: number;
	interrupted_flow_run_count: number;
	/** Current open report members; null means the Session database is not already loaded. */
	reopen_report_open_item_count: number | null;
	/** Set only on a Session whose database cannot be opened (a schema mismatch): why, in words for the person. Such a row is listed, never opened. */
	unopenable_reason?: string;
};

export type SessionListReadDTO = {
	status: "ok";
	sessions: SessionListItemDTO[];
};

export type SessionActiveFlowRunDTO = {
	flow_run_id: string;
	graph_id: string;
	graph_version_id: string;
	status: string;
	created_at: string;
	started_at?: string;
};

export type SessionGraphSummaryDTO = {
	latest_failed_queued_run?: import("../../core").FlowRunFailure;
	latest_flow_run?: SessionActiveFlowRunDTO;
	graph_id: string;
	selected_graph_version_id: string;
	revision_ordinal: number;
	snapshot_count: number;
	name: string;
	execution_profile: GraphExecutionProfile;
	variables: SessionGraphVariableSummaryDTO[];
	created_at: string;
	updated_at: string;
};

export type SessionGraphVariableSummaryDTO = {
	name: string;
	type: GraphVariableType;
	watch_value?: {
		state: "current" | "initial" | "unset";
		preview?: TextPreviewDTO;
		/** The value is the empty string or null: shown as a marker, never as text. */
		marker?: "empty" | "null";
		/** The value is a string whose content is a JSON object or array; the preview reads that JSON. */
		json_in_text?: true;
	};
};

export type SessionRecoverySummaryDTO = {
	recovery_flow_run_ids: string[];
	interrupted_flow_run_ids: string[];
};

export type SessionPageDTO = {
	/** Explicit portrait choices by Conversation. Absent choices use their assigned portraits. */
	conversation_avatar_ids?: Record<string, string>;
	held_queues?: ReturnType<typeof import("../../storage").readSessionHeldQueuesSync>;
	background_work?: import("./sessionBackgroundContracts").SessionBackgroundWorkDTO;
	/** Latest unconfirmed Preview per Graph, including Graphs with saved Snapshots. */
	preview_graphs?: Array<{
		graph_id: string;
		graph_preview_id: string;
		name: string;
		revision_ordinal: number;
		eligible_for_confirmation: boolean;
		variables?: SessionGraphVariableSummaryDTO[];
		created_at: string;
	}>;
	recent_flow_runs?: SessionActiveFlowRunDTO[];
	execution_control?: import("../../storage").SessionExecutionState;
	/**
	 * The Session-wide Stop and Kill actions, newest first (at most ten), only when there are some: what each stopped, whether a Kill's
	 * cleanup is still under way or finished with failures, and whether its summary reached each held-back Conversation.
	 */
	stop_actions?: import("../../storage").SessionStopActionDto[];
	/**
	 * What a Stop or Kill still asks of the person, read from every action rather than the newest ten: Kills that are running or
	 * unresolved, queues still held, summaries never read. Only when there is something.
	 */
	stop_attention?: import("./sessionStopAttention").SessionStopAttentionDTO;
	/** Notices that wait for a held-back Conversation's next message (a Stop or Kill holds them back), only when there are some. */
	notices_awaiting_next_message?: { total: number; conversations: Record<string, number> };
	status: "ok";
	kind: "session";
	session_id: string;
	session_status: SessionLifecycleStatus;
	graphs: SessionGraphSummaryDTO[];
	active_flow_run_ids: string[];
	active_flow_runs: SessionActiveFlowRunDTO[];
	recovery: SessionRecoverySummaryDTO;
};

export type SessionPageNotFoundDTO = {
	status: "not_found";
	session_id: string;
};

export type SessionListRouteResponse = ReadRouteResponse<
	SessionListReadDTO,
	200
>;

export type SessionPageRouteResponse = ReadRouteResponse<
	SessionPageDTO | SessionPageNotFoundDTO,
	200 | 404
>;
