import { describe, expect, it } from "vitest";

import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
	parseModelRetryAfterMs,
	planModelRetryBackoff,
} from "../../../../../model";
import type { ModelError, ModelRequest } from "../../../../../model";

describe("model retry and backoff metadata", () => {
	it("parses Retry-After seconds and HTTP dates deterministically", () => {
		const nowMs = Date.parse("2026-05-20T00:00:00.000Z");

		expect(parseModelRetryAfterMs("2.25", nowMs)).toBe(2250);
		expect(
			parseModelRetryAfterMs(new Date(nowMs + 4000).toUTCString(), nowMs),
		).toBe(4000);
		expect(parseModelRetryAfterMs("not a retry date", nowMs)).toBeUndefined();
		expect(parseModelRetryAfterMs(undefined, nowMs)).toBeUndefined();
	});

	it("plans deterministic retry backoff without replaying the provider call", () => {
		const retryable: ModelError = {
			code: "provider_rate_limited",
			message: "Rate limited.",
			retryable: true,
			retry_after_ms: 9000,
		};
		expect(
			planModelRetryBackoff(retryable, {
				attempt: 1,
				policy: { max_attempts: 3, base_delay_ms: 500, max_delay_ms: 5000 },
			}),
		).toEqual({
			retryable: true,
			should_retry: true,
			attempt: 1,
			max_attempts: 3,
			reason: "retry_after",
			delay_source: "retry_after",
			delay_ms: 9000,
			not_before_ms: 9000,
		});

		expect(
			planModelRetryBackoff(
				{ ...retryable, retry_after_ms: undefined },
				{
					attempt: 2,
					policy: {
						max_attempts: 4,
						base_delay_ms: 500,
						max_delay_ms: 10_000,
					},
				},
			),
		).toMatchObject({
			should_retry: true,
			reason: "exponential_backoff",
			delay_source: "exponential_backoff",
			delay_ms: 1000,
		});

		expect(
			planModelRetryBackoff({ ...retryable, retryable: false }),
		).toMatchObject({
			should_retry: false,
			reason: "not_retryable",
		});
		expect(
			planModelRetryBackoff(retryable, {
				attempt: 3,
				policy: { max_attempts: 3 },
			}),
		).toMatchObject({
			should_retry: false,
			reason: "attempts_exhausted",
		});
	});

	it("normalizes OpenAI Retry-After HTTP dates through the real-provider adapter boundary", async () => {
		const nowMs = Date.parse("2026-05-20T00:00:00.000Z");
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			now: () => nowMs,
			fetch: async () =>
				new Response("rate limited", {
					status: 429,
					headers: {
						"retry-after": new Date(nowMs + 7000).toUTCString(),
					},
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequest(),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_rate_limited",
				retryable: true,
				retry_after_ms: 7000,
			},
		});
	});
});

function modelRequest(): ModelRequest {
	return {
		model: { provider_id: "openai", model_id: "gpt-5.5-flow" },
		input: [
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text: "Call the provider.",
				priority: 5,
			},
		],
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
	};
}
