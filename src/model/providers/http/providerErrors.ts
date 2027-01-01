import { ProviderRequestLifetime, ProviderRequestTimeoutError, readProviderResponseText } from "./requestLifetime";
import type { AdapterStreamInput } from "../adapter";
import type { ModelError, ModelStreamEvent } from "../../response";
import { ModelProxyError } from "./proxyFetch";
import { failedProviderEvent } from "./streamEvents";
import { isRecord, stringFrom } from "./valueReaders";

export function providerNetworkErrorMessage(
	providerName: string,
	error: unknown,
): string {
	if (error instanceof ProviderRequestTimeoutError) {
		return `${providerName} did not respond before the request timed out. Check the network connection and configured proxy or VPN, then try again.`;
	}
	if (error instanceof ModelProxyError) {
		return `Proxy error while connecting to ${providerName}: ${error.message}`;
	}
	const detail =
		error instanceof Error &&
		error.message &&
		!/^fetch failed$/i.test(error.message)
			? ` (${error.message})`
			: "";
	return `Could not reach ${providerName}. Check the network connection and configured proxy or VPN, then try again.${detail}`;
}

export function isProviderSecurityBlock(response: Response, body: string): boolean {
	return (
		response.headers.get("cf-mitigated") === "challenge" ||
		(response.status === 403 &&
			(response.headers.get("content-type")?.includes("text/html") === true ||
				/^\s*<!doctype html|^\s*<html/i.test(body)))
	);
}

export function providerHttpErrorMessage(
	providerName: string,
	response: Response,
	body: string,
	securityBlock: boolean,
): string {
	if (response.status === 407) {
		return "Proxy authentication required (HTTP 407). Check the configured proxy username and password.";
	}
	if (securityBlock) {
		return `${providerName} was blocked by a network security layer (HTTP ${response.status}). Check the configured proxy or VPN, then try again.`;
	}
	const providerMessage = providerErrorMessage(body);
	if (providerMessage) return providerMessage;
	const text = body.trim();
	if (text && !/^<!doctype html|^<html/i.test(text)) {
		return text.length <= 1_000 ? text : `${text.slice(0, 1_000)}…`;
	}
	return `${providerName} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`;
}

function providerErrorMessage(body: string): string | undefined {
	return stringFrom(providerErrorBody(body)?.message);
}

function providerErrorBody(body: string): Record<string, unknown> | undefined {
	if (!body.trimStart().startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(body) as unknown;
		if (!isRecord(parsed)) return undefined;
		return isRecord(parsed.error) ? parsed.error : parsed;
	} catch {
		return undefined;
	}
}

/** Only explicit context errors qualify; an arbitrary 400/413 is not a context overflow. */
function isProviderContextLengthError(error: Record<string, unknown> | undefined): boolean {
	if (!error) return false;
	const contextCodes = ["context_length_exceeded", "context_window_exceeded", "context_window_overflow", "prompt_too_long"];
	if ([error.code, error.type].some((value) => typeof value === "string" && contextCodes.includes(value.toLowerCase()))) return true;
	const message = stringFrom(error.message)?.slice(0, 2000) ?? "";
	return /\bprompt is too long\b/i.test(message)
		|| /\b(?:input|prompt|request)\b.{0,120}\bexceed(?:s|ed)?\b.{0,120}\bcontext (?:window|length|limit)\b/i.test(message)
		|| /\bcontext (?:length|window|limit)\b.{0,80}\b(?:exceeded|exceeds|too long)\b/i.test(message);
}

export async function safeResponseText(response: Response, lifetime: ProviderRequestLifetime): Promise<string> {
	try {
		return await readProviderResponseText(response, lifetime);
	} catch {
		return "";
	}
}

export function providerHttpError(
	status: number,
	securityBlock = false,
	body = "",
): {
	code: ModelError["code"];
	retryable: boolean;
} {
	if (securityBlock) {
		return { code: "provider_unavailable", retryable: true };
	}
	if (status === 401 || status === 403) {
		return { code: "provider_auth_failed", retryable: false };
	}
	if (status === 408 || status === 504) {
		return { code: "provider_timeout", retryable: true };
	}
	if (status === 429) {
		return { code: "provider_rate_limited", retryable: true };
	}
	if (status >= 500) {
		return { code: "provider_unavailable", retryable: true };
	}
	if ([400, 413, 422].includes(status) && isProviderContextLengthError(providerErrorBody(body))) {
		return { code: "provider_context_length", retryable: false };
	}
	return { code: "provider_bad_request", retryable: false };
}

export function failedProviderStreamError(
	input: AdapterStreamInput,
	event: Record<string, unknown>,
	fallbackMessage: string,
): ModelStreamEvent {
	const response = isRecord(event.response) ? event.response : event;
	const error = isRecord(response.error) ? response.error : response;
	const providerErrorCode =
		stringFrom(error.code) ?? stringFrom(error.type) ?? stringFrom(event.type);
	const classified = isProviderContextLengthError(error)
		? { code: "provider_context_length" as const, retryable: false }
		: providerStreamErrorCode(providerErrorCode);
	return failedProviderEvent(input, classified.code, fallbackMessage, {
		retryable: classified.retryable,
		providerErrorCode,
	});
}

function providerStreamErrorCode(providerErrorCode: string | undefined): {
	code: ModelError["code"];
	retryable: boolean;
} {
	if (!providerErrorCode) {
		return { code: "provider_stream_protocol_error", retryable: false };
	}
	if (providerErrorCode.includes("rate_limit")) {
		return { code: "provider_rate_limited", retryable: true };
	}
	if (
		providerErrorCode.includes("overloaded") ||
		providerErrorCode.includes("unavailable") ||
		// A provider-side failure of this one request (OpenAI server_error, Anthropic api_error,
		// internal or timeout errors) is transient: the same request can be sent again.
		providerErrorCode.includes("server_error") ||
		providerErrorCode.includes("api_error") ||
		providerErrorCode.includes("internal") ||
		providerErrorCode.includes("timeout")
	) {
		return { code: "provider_unavailable", retryable: true };
	}
	if (
		providerErrorCode.includes("auth") ||
		providerErrorCode.includes("permission")
	) {
		return { code: "provider_auth_failed", retryable: false };
	}
	if (
		providerErrorCode.includes("invalid_request") ||
		providerErrorCode.includes("bad_request")
	) {
		return { code: "provider_bad_request", retryable: false };
	}
	return { code: "provider_stream_protocol_error", retryable: false };
}
