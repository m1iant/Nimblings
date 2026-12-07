import type { ModelRequest } from "../modelContext";

export type ModelRetryState = {
	episode_id: string;
	first_model_call_id: string;
	current_model_call_id: string;
	first_failed_at: string;
	attempts_started: number;
	retry_at?: string;
	not_before?: string;
	phase: "waiting" | "retrying" | "closed";
	close_reason?: "succeeded" | "cancelled" | "permanent_failure" | "exhausted";
};

// Admission metadata is process-local authority, never part of model input.
const retryEpisodes = new WeakMap<ModelRequest, string>();
export function attachModelRetryEpisode(
	request: ModelRequest,
	episodeId: string,
): void {
	retryEpisodes.set(request, episodeId);
}
export function getModelRetryEpisode(
	request: ModelRequest,
): string | undefined {
	return retryEpisodes.get(request);
}
export function copyModelRetryEpisode(
	from: ModelRequest,
	to: ModelRequest,
): void {
	const id = getModelRetryEpisode(from);
	if (id) attachModelRetryEpisode(to, id);
}
