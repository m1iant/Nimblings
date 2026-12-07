export type ModelContentDelta = {
	session_id?: string;
	model_call_id: string;
	stream_id: string;
	content_kind: "model_text" | "model_reasoning";
	content_ref?: string;
	text_delta: string;
	message_id?: string;
	message_phase?: "commentary" | "final_answer";
	text: string;
	target?: {
		conversation_id?: string;
		turn_id?: string;
		actor_id?: string;
		flow_run_id?: string;
		node_run_id?: string;
		graph_version_id?: string;
		graph_node_id?: string;
	};
	sequence?: number;
};

export type ModelToolCallActivity = {
	session_id?: string;
	model_call_id: string;
	tool_call_id: string;
	tool_id: string;
	target?: ModelContentDelta["target"];
};

export type ModelStreamSink = {
	contentDelta?: (delta: ModelContentDelta) => Promise<void> | void;
	toolCallStarted?: (activity: ModelToolCallActivity) => Promise<void> | void;
};

export type ModelExecutionContext = {
	operation_id?: string;
	model_call_id?: string;
	session_id?: string;
	owner_actor_id?: string;
};
