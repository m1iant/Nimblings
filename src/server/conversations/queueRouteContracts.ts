import type { CommandResultDTO } from "../../core";
import type { InterruptExecutionTargetDTO } from "./interruptRouteContracts";
import type { SteerExecutionTargetDTO } from "./steerRouteContracts";
import type {
	InputImageDetail,
	InputImageMime,
} from "../../core";
import type {
	QueueEditContent,
	QueueManagementCommandType,
} from "../../core";
import type { ConversationInputDisplayPart } from "./conversationInputDtos";
import type {
	CommandRouteRequestedByDTO,
	ReadRouteResponse,
} from "../http/routeSharedContracts";

export const QUEUE_ACTION_COMMAND_TYPES = {
	cancel: "queue.item.cancel",
	clear: "queue.clear",
	edit: "queue.item.edit",
	move: "queue.item.move",
	hold: "queue.hold",
	release: "queue.release",
} as const satisfies Record<string, QueueManagementCommandType>;
export type QueueManagementAction = keyof typeof QUEUE_ACTION_COMMAND_TYPES;
export type QueueManagementRouteParams = {
	sessionId: string;
	action: QueueManagementAction;
};
export type QueueManagementPayload<
	Action extends QueueManagementAction = QueueManagementAction,
> = {
	queue_scope: string;
	expected_snapshot_event_seq: number;
	requested_by: CommandRouteRequestedByDTO;
} & {
	cancel: { target_command_id: string };
	clear: Record<never, never>;
	edit: { target_command_id: string; input_content: QueueEditContent };
	move: { target_command_id: string } & (
		| { before_command_id: string; after_command_id?: never }
		| { after_command_id: string; before_command_id?: never }
	);
	hold: Record<never, never>;
	release: Record<never, never>;
}[Action];
export type QueueRouteErrorDTO = {
	status:
		| "invalid_request"
		| "not_found"
		| "stale_snapshot"
		| "stored_fact_error";
	session_id: string;
	error: { code: string; message: string };
};
export type QueueManagementRouteResponse = ReadRouteResponse<
	CommandResultDTO | QueueRouteErrorDTO,
	200 | 400 | 404
>;
export type QueuePageRouteParams = {
	sessionId: string;
	queueScope: string;
	limit?: number;
	cursor?: string;
};
export type QueueEditRouteParams = {
	sessionId: string;
	commandId: string;
	queueScope: string;
	expectedSnapshotEventSeq: number;
};

type QueueRowBase = {
	capabilities?: import("../../storage").QueueActionCapabilities;
	move_up?: import("../../storage").QueueActionDecision;
	move_up_before?: string;
	move_down?: import("../../storage").QueueActionDecision;
	move_down_after?: string;
	command_id: string;
	/** Present on current hosts; identifies a retained local send after a lost receipt. */
	client_command_id?: string;
	queue_seq: number;
	effective_position: number;
	created_at: string;
	updated_at: string;
};
export type QueueRowDTO = QueueRowBase &
	(
		| {
				kind: "input";
				command_type: "captain.send_message" | "ainode.send_message" | "steer.retarget_as_queue";
 origin_steer_command_id?: string;
				conversation_id: string;
				input_item_id: string;
				/** False for a runtime notice (cancelled, not edited); `edit_unavailable_reason` says why. */
				can_edit: boolean;
				edit_unavailable_reason?: string;
				preview_parts: ConversationInputDisplayPart[];
				preview_truncated: boolean;
		  }
		| {
				kind: "graph_run";
				command_type: "graph.run";
				graph_id: string;
				graph_snapshot_id?: string;
				can_edit: false;
		  }
	);
export type QueuePageDTO = {
	capabilities?: import("../../storage").QueueActionCapabilities;
	status: "ok";
	kind: "queue";
	session_id: string;
	queue_scope: string;
	snapshot_event_seq: number;
	held: boolean;
	hold?: ReturnType<typeof import("../../storage").readCommandQueueStateSync>["hold"];
	pending_ordinary_count?: number;
	can_release?: boolean;
	pending_count: number;
	/** Current exact execution target; queue ordering has its own snapshot. */
	execution_target?: InterruptExecutionTargetDTO;
	guide_target?: SteerExecutionTargetDTO;
	head_command_id?: string;
	automatic_head_command_id?: string;
	items: QueueRowDTO[];
	page: { limit: number; has_more: boolean; next_cursor?: string };
};
export type QueueEditImageDTO = {
	filename?: string;
	source_item_id: string;
	part_ordinal: number;
	artifact_id: string;
	sha256: string;
	mime: InputImageMime;
	size_bytes: number;
	width: number;
	height: number;
	detail: InputImageDetail;
	content_url: string;
};
export type QueueEditDTO = {
	status: "ok";
	kind: "queue_edit";
	session_id: string;
	queue_scope: string;
	snapshot_event_seq: number;
	command_id: string;
	input_item_id: string;
	queue_seq: number;
	effective_position: number;
	input_content: QueueEditContent;
	images: QueueEditImageDTO[];
	files?: (import("../../core").ModelInputFilePart & { content_url: string })[];
};
export type QueuePageRouteResponse = ReadRouteResponse<
	QueuePageDTO | QueueRouteErrorDTO,
	200 | 400 | 404 | 409 | 500
>;
export type QueueEditRouteResponse = ReadRouteResponse<
	QueueEditDTO | QueueRouteErrorDTO,
	200 | 400 | 404 | 409 | 500
>;
