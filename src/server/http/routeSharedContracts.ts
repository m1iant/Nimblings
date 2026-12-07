import type { z } from "zod";

import type { runtimeRefSchema } from "../../core";

export type ReadRouteResponse<
	TBody,
	TStatus extends number = 200 | 400 | 404 | 503,
> = {
	http_status: TStatus;
	body: TBody;
};

export type OperationRuntimeRefDTO =
	| { kind: "actor"; session_id: string; actor_id: string }
	| { kind: "graph_version"; session_id: string; graph_version_id: string }
	| { kind: "flow_run"; session_id: string; flow_run_id: string }
	| {
			kind: "node_run";
			session_id: string;
			flow_run_id: string;
			node_run_id: string;
	  }
	| {
			kind: "operation";
			session_id: string;
			operation_id: string;
			snapshot_event_seq?: number;
	  };

export type TimelineRuntimeRefDTO = z.input<typeof runtimeRefSchema>;

export type TextPreviewDTO = {
	text: string;
	truncated: boolean;
	omitted_chars: number;
	max_chars: number;
};

export type ContentRefDTO = {
	content_id: string;
	role: string;
};

export type PageActionDTO = {
	action_id: string;
	label: string;
	kind: string;
	target_ref?: OperationRuntimeRefDTO;
	disabled?: boolean;
	/** Server-decided sentence explaining a disabled action; WebUI shows it verbatim. */
	blocked_reason?: string;
};

export type CommandRouteResponse<
	TBody,
	TStatus extends number = 200 | 400 | 404,
> = {
	http_status: TStatus;
	body: TBody;
};

export type CommandRouteRequestedByDTO = {
	actor_id: string;
	conversation_id?: string;
	turn_id?: string;
};
