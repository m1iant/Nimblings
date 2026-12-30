import type { ModelSelectionDTO } from "../../server";
import { DEFAULT_MUTATION_TIMEOUT_MS, DEFAULT_READ_TIMEOUT_MS } from "../data/readClient";
import {
	ANTHROPIC_MODEL_PRESETS,
	MODEL_PRESETS,
	OPENAI_MODEL_PRESETS,
} from "../../core";

export type ModelSelectionTarget = {
	sessionId: string;
	conversationId: string;
};
export type ModelSelectionChange = {
	expected_revision: number;
	provider_id?: string | null;
	model_id: string | null;
	reasoning_effort: string | null;
};

export function modelSelectionQueryKey(target: ModelSelectionTarget) {
	return [
		"read",
		target.sessionId,
		"model-selection",
		target.conversationId,
	] as const;
}

export function modelPresetsForProvider(providerId: string | null) {
	return providerId === "openai"
		? OPENAI_MODEL_PRESETS
		: providerId === "anthropic"
			? ANTHROPIC_MODEL_PRESETS
			: MODEL_PRESETS;
}

/** A new read projection can change inherited defaults without changing the override revision. */
export function reconcileModelSelectionProjection(
	cached: ModelSelectionDTO | undefined,
	incoming: ModelSelectionDTO,
) {
	if (!incoming.control) return cached;
	if (
		cached?.control &&
		(cached.control.session_id !== incoming.control.session_id ||
			cached.control.conversation_id !== incoming.control.conversation_id ||
			cached.control.revision > incoming.control.revision)
	)
		return cached;
	return incoming;
}

export class ModelSelectionRequestError extends Error {
	constructor(
		message: string,
		readonly selection?: ModelSelectionDTO,
	) {
		super(message);
		this.name = "ModelSelectionRequestError";
	}
}

const pendingWrites = new Set<string>();

export async function readModelSelection(
	target: ModelSelectionTarget,
	signal?: AbortSignal,
	timeoutMs = DEFAULT_READ_TIMEOUT_MS,
) {
	return request(target, undefined, signal, timeoutMs);
}

/** One in-flight write per exact Conversation, including multiple visible badges. */
export async function changeModelSelection(
	target: ModelSelectionTarget,
	change: ModelSelectionChange,
) {
	const key = JSON.stringify(modelSelectionQueryKey(target));
	if (pendingWrites.has(key))
		throw new ModelSelectionRequestError(
			"A model change is already being saved. Wait for confirmation.",
		);
	pendingWrites.add(key);
	try {
		return await request(target, change);
	} finally {
		pendingWrites.delete(key);
	}
}

async function request(
	target: ModelSelectionTarget,
	change?: ModelSelectionChange,
	signal?: AbortSignal,
	timeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<ModelSelectionDTO> {
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	if (signal?.aborted) abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => controller.abort(), change ? DEFAULT_MUTATION_TIMEOUT_MS : timeoutMs);
	try {
		const response = await fetch(
			`/sessions/${encodeURIComponent(target.sessionId)}/conversations/${encodeURIComponent(target.conversationId)}/model-selection`,
			{
				method: change ? "PATCH" : "GET",
				headers: {
					accept: "application/json",
					...(change ? { "content-type": "application/json" } : {}),
				},
				...(change ? { body: JSON.stringify(change) } : {}),
				signal: controller.signal,
			},
		);
		const body = await response.json();
		if (!response.ok || body.status !== "ok") {
			throw new ModelSelectionRequestError(
				body.status === "conflict"
					? "The model selection changed elsewhere. Current values have been reloaded; choose again."
					: (body.message ??
							body.error?.message ??
							`Model selection request failed (${response.status}).`),
				body.status === "conflict" ? body.model_selection : undefined,
			);
		}
		const selection = body.model_selection as ModelSelectionDTO;
		if (
			selection?.control?.session_id !== target.sessionId ||
			selection.control.conversation_id !== target.conversationId
		) {
			throw new ModelSelectionRequestError(
				"The server did not confirm this conversation's model selection.",
			);
		}
		return selection;
	} catch (error) {
		if (error instanceof ModelSelectionRequestError) throw error;
		throw new ModelSelectionRequestError(
			change
				? "The change could not be confirmed. Current values will refresh; check them before trying again."
				: "Model selection could not be loaded. Reload and try again.",
		);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
	}
}
