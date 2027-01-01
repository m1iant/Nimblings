import type { JsonValue } from "../../../core";
import type { ModelProviderClock, ModelProviderFetch } from "../../../codexAccount";
import { ProviderRequestLifetime, ProviderRequestTimeoutError, ProviderStreamProtocolError } from "./requestLifetime";
import { parseModelRetryAfterMs } from "../../retryBackoff";
import type { AdapterStreamInput } from "../adapter";
import type { ModelStreamEvent } from "../../response";
import { isProviderSecurityBlock, providerHttpError, providerHttpErrorMessage, providerNetworkErrorMessage, safeResponseText } from "./providerErrors";
import { failedProviderEvent, modelCancellationEvent } from "./streamEvents";

/** The parts of one provider HTTP exchange that differ between OpenAI and Anthropic. */
export type ProviderExchange = {
	/** Provider name used in network and HTTP error text. */
	providerName: string;
	url: string;
	/** Request body as the request debug hook sees it. */
	body: JsonValue;
	redactionReason: string;
	/**
	 * Request headers, built after the request debug hook (sticky routing reads
	 * turn state another request of the same Turn may have just stored).
	 */
	headers: () => Record<string, string>;
	fetch: ModelProviderFetch;
	now: ModelProviderClock;
	lifetime: ProviderRequestLifetime;
	/** Runs after the request debug hook, before the `requesting` progress event. */
	beforeRequestProgress?: (headers: Record<string, string>, wire: string) => Promise<void>;
	/** Runs when the response headers arrive, before the status is checked. */
	afterResponseHeaders?: (response: Response) => Promise<void>;
};

/**
 * Request debug hook, `requesting` progress, fetch, and the non-2xx failure.
 * Returns the successful response, or undefined after yielding the terminal event.
 */
export async function* openProviderStream(
	input: AdapterStreamInput,
	exchange: ProviderExchange,
): AsyncGenerator<ModelStreamEvent, Response | undefined> {
	const abortSignal = exchange.lifetime.signal;
	await input.debug?.onProviderRequest?.({
		provider_id: input.request.model.provider_id,
		model_id: input.request.model.model_id,
		kind: "request",
		mime: "application/json",
		body: exchange.body,
		redaction: { applied: true, reason: exchange.redactionReason },
	});

	const headers = exchange.headers();
	const wire = JSON.stringify(exchange.body);
	await exchange.beforeRequestProgress?.(headers, wire);
	yield {kind:"request_progress",progress:{phase:"requesting",evidence:"model_fetch_started"}};
	let response: Response;
	try {
		response = await exchange.lifetime.fetch(
			exchange.fetch,
			exchange.url,
			{
				method: "POST",
				headers,
				signal: abortSignal,
				body: wire,
			},
		);
	} catch (error) {
		const cancellation = modelCancellationEvent(input, abortSignal);
		if (cancellation) {
			yield cancellation;
			return undefined;
		}
		yield failedProviderEvent(
			input,
			error instanceof ProviderRequestTimeoutError
				? "provider_timeout"
				: "provider_unavailable",
			providerNetworkErrorMessage(exchange.providerName, error),
			{ retryable: true },
		);
		return undefined;
	}

	await exchange.afterResponseHeaders?.(response);
	if (!response.ok) {
		const isProxyAuth = response.status === 407;
		const body = isProxyAuth
			? (await response.body?.cancel().catch(() => undefined), "Proxy authentication required.")
			: await safeResponseText(response, exchange.lifetime);
		const cancellation = modelCancellationEvent(input, abortSignal);
		if (cancellation) { yield cancellation; return undefined; }
		const securityBlock = isProxyAuth ? false : isProviderSecurityBlock(response, body);
		const httpError = providerHttpError(response.status, securityBlock, body);
		await input.debug?.onProviderError?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "error",
			mime: "text/plain",
			body,
			redaction: { applied: isProxyAuth },
		});
		yield failedProviderEvent(
			input,
			httpError.code,
			providerHttpErrorMessage(exchange.providerName, response, body, securityBlock),
			{
				providerStatus: response.status,
				retryable: httpError.retryable,
				retryAfterMs: parseModelRetryAfterMs(
					response.headers.get("retry-after"),
					exchange.now(),
				),
			},
		);
		return undefined;
	}
	return response;
}

/** The terminal event for an error thrown while reading the provider stream. */
export function* providerStreamFailure(
	input: AdapterStreamInput,
	providerName: string,
	error: unknown,
	abortSignal: AbortSignal,
): Generator<ModelStreamEvent> {
	const cancellation = modelCancellationEvent(input, abortSignal);
	if (cancellation) {
		yield cancellation;
		return;
	}
	yield failedProviderEvent(
		input,
		error instanceof ProviderStreamProtocolError ? "provider_stream_protocol_error" : error instanceof ProviderRequestTimeoutError ? "provider_timeout" : "provider_unavailable",
		error instanceof ProviderStreamProtocolError
			? error.message
			: providerNetworkErrorMessage(providerName, error),
		{ retryable: !(error instanceof ProviderStreamProtocolError) },
	);
}

/** Response debug hook, then the failure for a stream that ended without a terminal event. */
export async function* finishProviderStream(
	input: AdapterStreamInput,
	finish: {
		response: Response;
		eventCount: number;
		terminalSeen: boolean;
		abortSignal: AbortSignal;
		/** Failure text when the stream ended without a terminal event. */
		missingTerminalMessage: string;
	},
): AsyncGenerator<ModelStreamEvent> {
	await input.debug?.onProviderResponse?.({
		provider_id: input.request.model.provider_id,
		model_id: input.request.model.model_id,
		kind: "response",
		mime: "application/json",
		body: {
			status: finish.response.status,
			status_text: finish.response.statusText,
			event_count: finish.eventCount,
		},
		redaction: { applied: false },
	});

	if (!finish.terminalSeen) {
		const cancellation = modelCancellationEvent(input, finish.abortSignal);
		if (cancellation) {
			yield cancellation;
			return;
		}
		yield failedProviderEvent(
			input,
			"provider_unavailable",
			finish.missingTerminalMessage,
			{ retryable: true },
		);
	}
}
