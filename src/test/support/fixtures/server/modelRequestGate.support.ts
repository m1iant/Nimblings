import type { ModelRequest, ModelToolCall } from "../../../../model";

/** An explicit provider boundary; tests decide when the in-flight reply may finish. */
export function createModelRequestGate() {
	let enter!: (request: ModelRequest) => void;
	let release!: () => void;
	const entered = new Promise<ModelRequest>((resolve) => { enter = resolve; });
	const released = new Promise<void>((resolve) => { release = resolve; });
	return { entered, release, async wait(request: ModelRequest) { enter(request); await released; } };
}

/** A real read-only call gives the runtime another request boundary after a held reply. */
export const requestCheckpoint = (id = "request_checkpoint"): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:search.glob", arguments_json: { pattern: "__request_checkpoint_no_match__" },
});
