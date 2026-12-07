import type { ModelProviderAdapter, ModelProviderRef, ModelRequest } from "../../model";
import { createModelCancellationController, generateAuxiliaryModelResponse } from "../../model";
import { SESSION_TITLE_PROMPT } from "../../prompts";

/** Longest first input the title request reads; the opening says what the conversation is about. */
const TITLE_INPUT_CODE_POINTS = 2_000;
const TITLE_MAX_CODE_POINTS = 60;
const TITLE_TIMEOUT_MS = 30_000;

/**
 * One request, outside every Conversation: the first input and the naming instruction, no tools, no history.
 * It is not a ModelCall of the Captain Turn, so it never enters Captain context, Turn history or Replay coordinates.
 */
export function sessionTitleRequest(input: {
	model: ModelProviderRef;
	sessionId: string;
	firstInput: string;
}): ModelRequest {
	const prompt = SESSION_TITLE_PROMPT(Array.from(input.firstInput).slice(0, TITLE_INPUT_CODE_POINTS).join(""));
	return {
		model: input.model,
		input: [
			{ kind: "instruction", role_hint: "developer", layer: "base_instructions", text: prompt.instruction, priority: 1 },
			{ kind: "instruction", role_hint: "user", layer: "owning_actor_history", text: prompt.input, priority: 2 },
		],
		tool_choice: "none",
		// A title needs no deliberation; the Captain's own effort would only make it slow.
		inference: input.model.provider_id === "openai" ? { reasoning_effort: "low", max_tokens: 1_000 } : { max_tokens: 200 },
		provenance: { session_id: input.sessionId },
	};
}

/** The model's reply as a title, or undefined when it gave nothing usable. */
export function cleanSessionTitle(text: string | undefined): string | undefined {
	const line = text?.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
	if (!line) return undefined;
	const title = line
		.replace(/^(?:title|\u6807\u9898)\s*[:：]\s*/iu, "")
		.replace(/^["'“”‘’「」『』《》*`]+/u, "")
		.replace(/["'“”‘’「」『』《》*`.。!！?？,，;；:：]+$/u, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (!title) return undefined;
	const codePoints = Array.from(title);
	return codePoints.length > TITLE_MAX_CODE_POINTS ? `${codePoints.slice(0, TITLE_MAX_CODE_POINTS - 1).join("").trimEnd()}…` : title;
}

/** Ask once; any failure, refusal, timeout or empty reply leaves the Session with its initial title. */
export async function generateSessionTitle(input: {
	model: ModelProviderRef;
	adapter: ModelProviderAdapter;
	sessionId: string;
	firstInput: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<string | undefined> {
	if (input.signal?.aborted) return undefined;
	const cancellation = createModelCancellationController();
	const abort = () => cancellation.abort("cancelled");
	const timer = setTimeout(abort, input.timeoutMs ?? TITLE_TIMEOUT_MS);
	input.signal?.addEventListener("abort", abort, { once: true });
	try {
		const response = await generateAuxiliaryModelResponse([input.adapter], {
			request: sessionTitleRequest(input),
			cancellation,
		});
		if (response.status !== "completed" || cancellation.aborted) return undefined;
		return cleanSessionTitle(response.assistant_text);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		input.signal?.removeEventListener("abort", abort);
	}
}
