import { type JsonValue, checkEffectiveWebPolicy, type JsonObject } from "../../core";
import { strictObject } from "./webInput";
import {
	WEB_URL_MAX_CHARS,
	WEB_FETCH_MAX_DECODED_BYTES,
	WEB_FETCH_MAX_REDIRECTS,
	WEB_FETCH_TOTAL_TIMEOUT_MS,
	WEB_MODEL_TEXT_MAX_BYTES,
	assertStructuredResultBounded,
	boundedDurationMs,
} from "./webLimits";
import { WEB_FETCH_TOOL_DESCRIPTION, WEB_FETCH_TOOL_MANUAL } from "../../prompts";
import { createHash } from "node:crypto";
import { type ToolExecutionContext, type ToolHandler, type ToolResult } from "../types";
import { WEB_FETCH_TOOL_ID } from "../toolIds";
import { WebToolExecutionError, abortFailure, webFailureResult } from "./webErrors";
import { truncateUtf8, normalizeFetchedText, htmlTitle, isHtmlMediaType } from "./htmlText";
import { createToolAbortScope } from "../abortScope";
import { createNodeWebHttpsTransport, createSystemWebDnsResolver } from "./nodeTransport";
import {
	type WebDnsResolver,
	type WebHttpsResponse,
	type WebHttpsTransport,
} from "./transport";
import { normalizePublicHttpsUrl } from "./publicInternetRules";
import {
	resolveWithRetry,
	requestReachableAddress,
	admitDnsAddresses,
	assertPinnedPeer,
	closeWebResponse,
} from "./fetchConnection";
import {
	singleHeader,
	parseContentLength,
	readWireBody,
	decodeBody,
	decodeText,
	htmlMetaCharset,
	parseContentType,
	isAcceptedMediaType,
} from "./fetchResponseBody";

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const STRUCTURED_TEXT_MAX_BYTES = 16_000;

/** Room kept at the end of the model text for the note that says the text was cut. */
const TRUNCATION_NOTE_MAX_BYTES = 600;

export type CreateWebFetchToolHandlerInput = Readonly<{
	dnsResolver?: WebDnsResolver;
	transport?: WebHttpsTransport;
	monotonicNow?: () => number;
}>;

export function createWebFetchToolHandler(
	input: CreateWebFetchToolHandlerInput = {},
): ToolHandler<WebFetchInput> {
	const dnsResolver = input.dnsResolver ?? createSystemWebDnsResolver();
	const transport = input.transport ?? createNodeWebHttpsTransport();
	const monotonicNow = input.monotonicNow ?? (() => performance.now());
	return {
		spec: {
			tool_id: WEB_FETCH_TOOL_ID,
			display_name: "Fetch public Web page",
			description:
				WEB_FETCH_TOOL_DESCRIPTION,
			manual:
				WEB_FETCH_TOOL_MANUAL,
			spec_version: 1,
			namespace: "web",
			phase: "phase2",
			input_schema: {
				type: "object",
				additionalProperties: false,
				required: ["url"],
				properties: {
					url: { type: "string", minLength: 1, maxLength: WEB_URL_MAX_CHARS },
				},
			},
			kind: "web",
			mutating: false,
			source: { component: "tools", ref: "web/fetch-tool" },
			annotations: {
				read_only: true,
				mutating: false,
				parallel_safe: true,
			},
		},
		validate: validateWebFetchInput,
		async execute(validated, context) {
			const startedAt = monotonicNow();
			const bounded = createToolAbortScope(
				context.cancellation,
				WEB_FETCH_TOTAL_TIMEOUT_MS,
			);
			try {
				return await executeBoundedFetch(
					validated,
					context,
					dnsResolver,
					transport,
					bounded.signal,
					startedAt,
					monotonicNow,
				);
			} catch (error) {
				if (bounded.signal.aborted) {
					return webFailureResult(abortFailure(bounded.reason(), "fetch"));
				}
				return webFailureResult(error);
			} finally {
				bounded.finish();
			}
		},
	};
}

async function executeBoundedFetch(
	input: WebFetchInput,
	context: ToolExecutionContext,
	dnsResolver: WebDnsResolver,
	transport: WebHttpsTransport,
	signal: AbortSignal,
	startedAt: number,
	monotonicNow: () => number,
): Promise<ToolResult> {
	let current = normalizePublicHttpsUrl(input.url);
	const requestedUrl = current.serialized;
	const visited = new Set<string>();
	const redirects: Array<{
		status_code: number;
		from_url: string;
		to_url: string;
	}> = [];

	for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop += 1) {
		if (signal.aborted) throw new Error("aborted");
		if (visited.has(current.serialized)) {
			throw new WebToolExecutionError({
				code: "web_redirect_loop",
				message: "Web fetch redirect loop detected.",
			});
		}
		visited.add(current.serialized);
		assertFetchPolicy(context, current.hostname);

		const addresses = await resolveWithRetry(
			dnsResolver,
			current.hostname,
			signal,
		);
		const admittedAddresses = admitDnsAddresses(addresses);
		const response = await requestReachableAddress(
			transport,
			current,
			admittedAddresses,
			signal,
		);
		try {
			assertPinnedPeer(response.peerAddress, admittedAddresses);
			if (REDIRECT_STATUS_CODES.has(response.statusCode)) {
				if (hop === WEB_FETCH_MAX_REDIRECTS) {
					throw new WebToolExecutionError({
						code: "web_redirect_limit",
						message: `Web fetch exceeded ${WEB_FETCH_MAX_REDIRECTS} redirects.`,
					});
				}
				const location = singleHeader(response, "location");
				if (!location) {
					throw new WebToolExecutionError({
						code: "web_redirect_invalid",
						message: "Web redirect did not provide one unambiguous location.",
					});
				}
				let target: string;
				try {
					target = new URL(location, current.url).toString();
				} catch {
					throw new WebToolExecutionError({
						code: "web_redirect_invalid",
						message: "Web redirect location is invalid.",
					});
				}
				const next = normalizePublicHttpsUrl(target);
				redirects.push({
					status_code: response.statusCode,
					from_url: current.serialized,
					to_url: next.serialized,
				});
				current = next;
				continue;
			}

			if (response.statusCode < 200 || response.statusCode >= 300) {
				throw new WebToolExecutionError({
					code: "web_http_status",
					message: `Web fetch returned HTTP ${response.statusCode}.`,
					retryable: response.statusCode === 429 || response.statusCode >= 500,
					detail: { status_code: response.statusCode },
				});
			}
			return await successfulFetchResult(
				context,
				requestedUrl,
				current.serialized,
				redirects,
				response,
				signal,
				startedAt,
				monotonicNow,
			);
		} finally {
			closeWebResponse(response);
		}
	}
	throw new WebToolExecutionError({
		code: "web_redirect_limit",
		message: `Web fetch exceeded ${WEB_FETCH_MAX_REDIRECTS} redirects.`,
	});
}

function assertFetchPolicy(
	context: ToolExecutionContext,
	domain: string,
): void {
	if (!context.effectivePolicy) return;
	const admission = checkEffectiveWebPolicy({
		policy: context.effectivePolicy,
		graphNodeId: context.provenance.graph_node_id,
		nodeRunId: context.provenance.node_run_id,
		refusalContext: context.refusalContext,
		action: "fetch",
		domains: [domain],
	});
	if (admission.allowed) return;
	throw new WebToolExecutionError({
		code: admission.code,
		message: admission.message,
		detail: { action: "fetch", domain },
	});
}

async function successfulFetchResult(
	context: ToolExecutionContext,
	requestedUrl: string,
	finalUrl: string,
	redirects: readonly {
		status_code: number;
		from_url: string;
		to_url: string;
	}[],
	response: WebHttpsResponse,
	signal: AbortSignal,
	startedAt: number,
	monotonicNow: () => number,
): Promise<ToolResult> {
	const contentDisposition = singleHeader(response, "content-disposition");
	if (/^attachment(?:\s*;|\s*$)/i.test(contentDisposition ?? "")) {
		throw new WebToolExecutionError({
			code: "web_attachment_denied",
			message: "Web fetch does not accept attachment responses.",
		});
	}
	const contentType = parseContentType(singleHeader(response, "content-type"));
	if (!contentType || !isAcceptedMediaType(contentType.mediaType)) {
		throw new WebToolExecutionError({
			code: "web_media_type_denied",
			message: "Web fetch response media type is not supported.",
			detail: { media_type: contentType?.mediaType ?? "missing" },
		});
	}
	const contentLength = parseContentLength(response);

	const wire = await readWireBody(response.body, signal);
	const decoded = await decodeBody(
		wire.bytes,
		singleHeader(response, "content-encoding"),
		wire.truncated,
	);
	const bodyTruncated = wire.truncated || decoded.truncated;
	const isHtml = isHtmlMediaType(contentType.mediaType);
	const text = decodeText(
		decoded.bytes,
		contentType.charset ?? (isHtml ? htmlMetaCharset(decoded.bytes) : undefined),
		bodyTruncated,
	);
	const normalized = normalizeFetchedText(
		text.value,
		contentType.mediaType,
		bodyTruncated,
	);
	const title = isHtml ? htmlTitle(text.value) : undefined;
	const fullModelText = truncateUtf8(normalized, WEB_MODEL_TEXT_MAX_BYTES);
	const modelTextTruncated = fullModelText !== normalized;
	const modelText =
		bodyTruncated || modelTextTruncated
			? `${truncateUtf8(normalized, WEB_MODEL_TEXT_MAX_BYTES - TRUNCATION_NOTE_MAX_BYTES)}\n\n${truncationNote(
					wire.truncated
						? { kind: "download", bytes: wire.bytes.byteLength, contentLength }
						: decoded.endedEarly
							? { kind: "ended" }
							: decoded.truncated
								? { kind: "decoded" }
								: { kind: "none" },
				)}`
			: fullModelText;
	const structuredText = truncateUtf8(normalized, STRUCTURED_TEXT_MAX_BYTES);
	const durationMs = boundedDurationMs(startedAt, monotonicNow(), WEB_FETCH_TOTAL_TIMEOUT_MS);
	const structured: JsonObject = {
		kind: "web.fetch",
		source_id: "source_1",
		requested_url: requestedUrl,
		final_url: finalUrl,
		status_code: response.statusCode,
		media_type: contentType.mediaType,
		charset: text.charset,
		title: title ?? null,
		text: structuredText,
		text_truncated: structuredText !== normalized,
		model_text_truncated: modelTextTruncated,
		body_truncated: bodyTruncated,
		content_length: contentLength ?? null,
		wire_bytes: wire.bytes.byteLength,
		decoded_bytes: decoded.bytes.byteLength,
		duration_ms: durationMs,
		content_sha256: createHash("sha256").update(decoded.bytes).digest("hex"),
		redirects: redirects.map((redirect) => ({ ...redirect })),
		fetched_at: context.now?.() ?? new Date().toISOString(),
	};
	assertStructuredResultBounded(structured);
	const host = new URL(finalUrl).hostname;
	return {
		ok: true,
		summary: `Fetched ${host} (${response.statusCode} ${contentType.mediaType}, ${decoded.bytes.byteLength} decoded bytes${bodyTruncated ? ", truncated" : ""}).`,
		modelText,
		uiText: title ? `${title} — ${finalUrl}` : finalUrl,
		structured,
	};
}

function truncationNote(
	cut:
		| { kind: "download"; bytes: number; contentLength: number | undefined }
		| { kind: "decoded" }
		| { kind: "ended" }
		| { kind: "none" },
): string {
	const size =
		cut.kind === "download"
			? ` The download stopped after ${cut.bytes} bytes${cut.contentLength ? ` of ${cut.contentLength}` : ""}.`
			: cut.kind === "decoded"
				? ` The page is longer than ${WEB_FETCH_MAX_DECODED_BYTES} bytes uncompressed; only that much was read.`
				: cut.kind === "ended"
					? " The page's compressed data ended early; only the part that arrived is shown."
					: "";
	return `[Only the beginning of this page's text is shown.${size} To read all of it, download it into the workspace with shell.exec (curl -L -o <path> <url>) and read it with search.grep or file.read.]`;
}

export type WebFetchInput = {
	url: string;
};

export function validateWebFetchInput(value: JsonValue): WebFetchInput {
	const record = strictObject(value, ["url"]);
	if (typeof record.url !== "string") throw new Error("url must be a string");
	if (record.url.length === 0 || record.url.length > WEB_URL_MAX_CHARS) {
		throw new Error(`url must contain 1 to ${WEB_URL_MAX_CHARS} characters`);
	}
	return { url: record.url };
}
