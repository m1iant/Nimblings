import {
	HttpModelProviderAdapter,
	type ConfiguredRealProviderAdapterInput,
	defaultModelProviderFetch,
	type ModelProviderFetch,
	type ModelRequest,
	type ModelResponse,
} from "../../../model";
import { finalizeModelStream } from "../../support/fakes/modelStreamFinalizer";
import { type FrozenRequest, sha256Text } from "./resendRequest";

export type FrozenSendResult = {
	response: ModelResponse;
	/** SHA-256 of the body string that actually left the process; absent when nothing was sent. */
	sent_body_sha256?: string;
	endpoint?: string;
	elapsed_ms: number;
};

export type FrozenSendAdapterInput = Omit<
	ConfiguredRealProviderAdapterInput,
	"provider_id" | "fetch" | "liveProviderCalls"
>;

/**
 * Sends one frozen body through the same adapter the runtime uses, so
 * authentication, routing headers, timeouts and stream parsing are the
 * runtime's own. The adapter builds its request from a small stand-in
 * ModelRequest; the injected fetch swaps that body for the frozen one just
 * before it leaves. Tool calls in the reply are returned, never executed.
 * A new adapter per send keeps one reply's routing state out of the next.
 */
export async function sendFrozenBody(input: {
	frozen: Pick<FrozenRequest, "provider_id" | "model_id" | "tool_ids" | "routing">;
	bodyText: string;
	adapter: FrozenSendAdapterInput;
	transportFetch?: ModelProviderFetch;
}): Promise<FrozenSendResult> {
	const frozenModel = (JSON.parse(input.bodyText) as { model?: unknown }).model;
	const transport = input.transportFetch ?? defaultModelProviderFetch;
	let modelPosts = 0;
	let refusal: string | undefined;
	let sentSha256: string | undefined;
	let endpoint: string | undefined;
	const refuse = (reason: string): never => {
		refusal ??= reason;
		throw new Error(reason);
	};
	const frozenFetch: ModelProviderFetch = async (url, init) => {
		// Anything addressed to the Responses endpoint is a model request and must be the
		// stand-in we expect; only other traffic (an auth refresh) passes through untouched.
		if (!new URL(String(url)).pathname.endsWith("/responses")) return transport(url, init);
		if ((init?.method ?? "GET").toUpperCase() !== "POST" || typeof init?.body !== "string")
			refuse("Unexpected request shape to the Responses endpoint.");
		let generatedModel: unknown;
		try {
			const generated = JSON.parse(String(init?.body)) as Record<string, unknown>;
			if (!Array.isArray(generated.input) || generated.stream !== true) refuse("Unexpected Responses body shape.");
			generatedModel = generated.model;
		} catch (error) {
			refuse(refusal ?? `Unreadable Responses body: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (generatedModel !== frozenModel)
			refuse(`The adapter would send model ${String(generatedModel)}, but the frozen body is for ${String(frozenModel)}.`);
		modelPosts += 1;
		if (modelPosts > 1) refuse("The adapter tried to send a second model request for one sample.");
		sentSha256 = sha256Text(input.bodyText);
		endpoint = String(url);
		return transport(url, { ...init, body: input.bodyText });
	};
	const adapter = new HttpModelProviderAdapter({
		...input.adapter,
		provider_id: "openai",
		liveProviderCalls: true,
		fetch: frozenFetch,
	});
	const began = Date.now();
	const response = await finalizeModelStream(
		adapter.stream({ request: standInRequest(input.frozen) }),
	);
	if (refusal) throw new Error(refusal);
	if (response.status === "completed" && (modelPosts !== 1 || sentSha256 !== sha256Text(input.bodyText)))
		throw new Error("A completed reply did not come from exactly one frozen send.");
	return {
		response,
		...(sentSha256 ? { sent_body_sha256: sentSha256 } : {}),
		...(endpoint ? { endpoint } : {}),
		elapsed_ms: Date.now() - began,
	};
}

/**
 * Gives the adapter the model, tool names and routing identity to send and
 * parse with; its own text never leaves the process.
 */
function standInRequest(
	frozen: Pick<FrozenRequest, "provider_id" | "model_id" | "tool_ids" | "routing">,
): ModelRequest {
	const { origin: ignoredOrigin, ...routing } = frozen.routing;
	return {
		model: { provider_id: frozen.provider_id, model_id: frozen.model_id },
		input: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				priority: 0,
				text: "Stand-in request; the frozen body replaces it before dispatch.",
			},
			{
				kind: "context",
				role_hint: "user",
				layer: "owning_actor_history",
				priority: 1,
				text: "Stand-in request.",
			},
		],
		tools: frozen.tool_ids.map((id) => ({
			id,
			description: "Stand-in tool.",
			input_schema: { type: "object", properties: {} },
			kind: "builtin" as const,
		})),
		provenance: routing,
	};
}
