import { stringField } from "../../core";
import {
	WebToolExecutionError,
} from "./webErrors";
import {
	type WebSearchBackend,
	type WebSearchBackendRequest,
	type WebSearchBackendResult,
} from "./searchTool";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const OPENAI_SEARCH_RESPONSE_MAX_BYTES = 1_048_576;
const OPENAI_SEARCH_POLICY_DOMAIN_LIMIT = 100;

export type CreateOpenAiResponsesWebSearchBackendInput = Readonly<{
	apiKey: string;
	model: string;
	fetch?: typeof globalThis.fetch;
}>;

/**
 * Public documented Responses API adapter. It deliberately does not use the
 * private Codex alpha/search protocol or expose raw provider payloads.
 * See https://developers.openai.com/api/docs/guides/tools-web-search
 */
export function createOpenAiResponsesWebSearchBackend(
	input: CreateOpenAiResponsesWebSearchBackendInput,
): WebSearchBackend {
	const apiKey = input.apiKey.trim();
	const model = input.model.trim();
	if (!apiKey) throw new Error("OpenAI Web search API key is required.");
	if (!model) throw new Error("OpenAI Web search model is required.");
	const fetchImpl = input.fetch ?? globalThis.fetch;
	return {
		async search(request, context) {
			const filters = openAiDomainFilters(request);
			let response: Response;
			try {
				response = await fetchImpl(OPENAI_RESPONSES_URL, {
					method: "POST",
					signal: context.signal,
					redirect: "error",
					headers: {
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						model,
						tools: [
							{
								type: "web_search",
								...(filters ? { filters } : {}),
							},
						],
						tool_choice: "auto",
						max_tool_calls: 1,
						include: ["web_search_call.action.sources"],
						store: false,
						input: openAiSearchPrompt(request),
					}),
				});
			} catch {
				throw new WebToolExecutionError({
					code: context.signal.aborted
						? "web_request_aborted"
						: "web_search_backend_failed",
					message: context.signal.aborted
						? "Web search request was aborted."
						: "Configured Web search backend request failed.",
					retryable: !context.signal.aborted,
				});
			}
			if (!response.ok) {
				await cancelResponseBody(response);
				throw new WebToolExecutionError({
					code: "web_search_backend_status",
					message: `Configured Web search backend returned HTTP ${response.status}.`,
					retryable: response.status === 429 || response.status >= 500,
					detail: { status_code: response.status },
				});
			}
			const contentType = response.headers.get("content-type")?.toLowerCase();
			if (!contentType?.startsWith("application/json")) {
				await cancelResponseBody(response);
				throw new WebToolExecutionError({
					code: "web_search_backend_response_invalid",
					message: "Configured Web search backend did not return JSON.",
				});
			}
			const text = await readBoundedResponseText(response);
			let payload: unknown;
			try {
				payload = JSON.parse(text);
			} catch {
				throw new WebToolExecutionError({
					code: "web_search_backend_response_invalid",
					message: "Configured Web search backend returned invalid JSON.",
				});
			}
			return {
				backend: "openai.responses.web_search",
				results: extractOpenAiSearchResults(payload).slice(
					0,
					request.maxResults * 5,
				),
			};
		},
	};
}

function openAiSearchPrompt(request: WebSearchBackendRequest): string {
	const lines = [
		"Search the public web for reliable sources answering this query:",
		request.query,
	];
	if (request.recencyDays) {
		lines.push(
			`Prefer sources published or updated within the last ${request.recencyDays} days when relevant.`,
		);
	}
	lines.push(
		`Return no more than ${request.maxResults} distinct source URLs with useful titles.`,
	);
	return lines.join("\n");
}

function openAiDomainFilters(
	request: WebSearchBackendRequest,
): Record<string, string[]> | undefined {
	const policyAllow =
		request.domainPolicy?.allow === "*" ||
		request.domainPolicy?.allow === undefined
			? []
			: request.domainPolicy.allow;
	const allowedDomains = uniqueDomains(
		request.domains.length > 0 ? request.domains : policyAllow,
	);
	const blockedDomains = uniqueDomains(request.domainPolicy?.deny ?? []);
	if (
		allowedDomains.length > OPENAI_SEARCH_POLICY_DOMAIN_LIMIT ||
		blockedDomains.length > OPENAI_SEARCH_POLICY_DOMAIN_LIMIT
	) {
		throw new WebToolExecutionError({
			code: "web_domain_policy_unsupported",
			message: "Web search domain policy exceeds the supported backend bound.",
		});
	}
	const filters: Record<string, string[]> = {};
	if (allowedDomains.length > 0) filters.allowed_domains = allowedDomains;
	if (blockedDomains.length > 0) filters.blocked_domains = blockedDomains;
	return Object.keys(filters).length > 0 ? filters : undefined;
}

function uniqueDomains(values: readonly string[]): string[] {
	return [
		...new Set(
			values
				.filter((value) => value !== "*")
				.map((value) => (value.startsWith("*.") ? value.slice(2) : value)),
		),
	].sort((left, right) => left.localeCompare(right));
}

async function readBoundedResponseText(response: Response): Promise<string> {
	const contentLength = response.headers.get("content-length");
	if (
		contentLength &&
		/^\d+$/.test(contentLength) &&
		Number(contentLength) > OPENAI_SEARCH_RESPONSE_MAX_BYTES
	) {
		await cancelResponseBody(response);
		throw new WebToolExecutionError({
			code: "web_search_backend_response_too_large",
			message:
				"Configured Web search backend response exceeded its size limit.",
		});
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			bytes += next.value.byteLength;
			if (bytes > OPENAI_SEARCH_RESPONSE_MAX_BYTES) {
				await reader.cancel();
				throw new WebToolExecutionError({
					code: "web_search_backend_response_too_large",
					message:
						"Configured Web search backend response exceeded its size limit.",
				});
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	const buffer = Buffer.concat(
		chunks.map((chunk) => Buffer.from(chunk)),
		bytes,
	);
	return new TextDecoder("utf-8").decode(buffer);
}

async function cancelResponseBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {}
}

function extractOpenAiSearchResults(
	payload: unknown,
): WebSearchBackendResult[] {
	const output = arrayField(record(payload), "output");
	const candidates: WebSearchBackendResult[] = [];
	for (const itemValue of output) {
		const item = record(itemValue);
		if (!item) continue;
		const action = record(item.action);
		for (const source of [
			...arrayField(action, "sources"),
			...arrayField(record(action?.search), "sources"),
		]) {
			appendSourceCandidate(candidates, record(source));
		}
		for (const contentValue of arrayField(item, "content")) {
			const content = record(contentValue);
			for (const annotationValue of arrayField(content, "annotations")) {
				const annotation = record(annotationValue);
				const citation = record(annotation?.url_citation);
				appendSourceCandidate(candidates, citation ?? annotation);
			}
		}
	}
	const deduplicated = new Map<string, WebSearchBackendResult>();
	for (const candidate of candidates) {
		const existing = deduplicated.get(candidate.url);
		deduplicated.set(candidate.url, {
			url: candidate.url,
			title: candidate.title ?? existing?.title,
			snippet: candidate.snippet ?? existing?.snippet,
			publishedAt: candidate.publishedAt ?? existing?.publishedAt,
		});
	}
	return [...deduplicated.values()];
}

function appendSourceCandidate(
	output: WebSearchBackendResult[],
	value: Record<string, unknown> | undefined,
): void {
	const url = stringField(value, "url");
	if (!url) return;
	output.push({
		url,
		title: stringField(value, "title"),
		snippet: stringField(value, "snippet") ?? stringField(value, "description"),
		publishedAt:
			stringField(value, "published_at") ?? stringField(value, "publishedAt"),
	});
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function arrayField(
	recordValue: Record<string, unknown> | undefined,
	key: string,
): readonly unknown[] {
	const value = recordValue?.[key];
	return Array.isArray(value) ? value : [];
}
