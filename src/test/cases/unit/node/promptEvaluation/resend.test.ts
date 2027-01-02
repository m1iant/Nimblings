import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../../../../core";
import { testTime } from "../../../../support/common/testTime";
import {
	HttpModelProviderAdapter,
	type ModelRequest,
	type ModelResponse,
} from "../../../../../model";
import { finalizeModelStream } from "../../../../support/fakes/modelStreamFinalizer";
import { codexConversationUuid } from "../../../../../model/providers/codex/stickyRouting";
import {
	assertResendableBody,
	frozenRequestFromBody,
	assertOnlyPathsDiffer,
	replaceExactlyOnce,
	replaceToolResultsExactlyOnce,
	type ResendBody,
	sha256Text,
} from "../../../../tooling/promptEvaluation/resendRequest";
import { type FrozenSendResult, sendFrozenBody } from "../../../../tooling/promptEvaluation/resendProvider";
import {
	assertPrivateOutputLocation,
	checkCalibration,
	interleavedPlan,
	projectAdapterInput,
	judgeSample,
	type ResendSample,
	runArms,
	summarizeArms,
} from "../../../../tooling/promptEvaluation/resend";

const tempDirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("resend project adapter configuration", () => {
	function projectConfig(value: unknown, globalValue: unknown = {}): string {
		const root = tempDir("nimblings-resend-project-config-");
		const isolatedHome = tempDir("nimblings-resend-home-");
		writeFileSync(join(isolatedHome, "config.json"), `${JSON.stringify(globalValue)}\n`);
		vi.stubEnv("NIMBLINGS_HOME", isolatedHome);
		mkdirSync(join(root, ".nimblings"));
		writeFileSync(join(root, ".nimblings", "project.json"), JSON.stringify(value));
		return root;
	}

	it("rejects a resend project with no authored models section", async () => {
		const root = projectConfig({ runtime_limits: { max_model_calls_per_turn: 4 } });
		await expect(projectAdapterInput(root, 12345)).rejects.toThrowError(
			new Error(`Model configuration in ${root} is invalid.`),
		);
	});

	it("rejects invalid authored models before preparing a resend adapter", async () => {
		const root = projectConfig({ models: { providers: { openai: { model_id: "", auth_source: "invalid" } } } });
		await expect(projectAdapterInput(root, 12345)).rejects.toThrowError(
			new Error(`Model configuration in ${root} is invalid.`),
		);
	});

	it("prepares the explicit API-key-environment resend provider without sending", async () => {
		const root = projectConfig(
			{ models: { providers: { openai: {
				model_id: "gpt-6.1-sol", auth_source: "api_key_env", api_key_env: "WP14_RESEND_OPENAI_KEY",
				pricing: { currency: "USD", input_per_million_tokens: 2, cached_input_per_million_tokens: 0.2, output_per_million_tokens: 8 },
			} } } },
			{ models: { providers: { openai: { auth_source: "api_key_env", api_key_env: "WP14_RESEND_OPENAI_KEY" } } } },
		);
		expect(await projectAdapterInput(root, 12345)).toEqual({
			adapter: {
				api_key_env: "WP14_RESEND_OPENAI_KEY",
				authSource: { type: "api_key_env", api_key_env: "WP14_RESEND_OPENAI_KEY", api_key: undefined },
				usageCostRates: { currency: "USD", inputPerMillionTokens: 2, cachedInputPerMillionTokens: 0.2, outputPerMillionTokens: 8 },
				requestTimeoutMs: 12345,
			},
			source: `project:${join(root, ".nimblings", "project.json")}`,
		});
	});

	it("prepares the explicit Codex-login resend provider without sending", async () => {
		const root = projectConfig(
			{ models: { providers: { openai: {
				model_id: "gpt-6.1-sol", auth_source: "codex_chatgpt", api_key_env: "WP14_RESEND_CODEX_KEY",
				pricing: { currency: "USD", input_per_million_tokens: 1, cached_input_per_million_tokens: 0.1, output_per_million_tokens: 4 },
			} } } },
			{ models: { providers: { openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true } } } },
		);
		expect(await projectAdapterInput(root, 67890)).toEqual({
			adapter: {
				api_key_env: "WP14_RESEND_CODEX_KEY",
				authSource: { type: "codex_chatgpt" },
				usageCostRates: { currency: "USD", inputPerMillionTokens: 1, cachedInputPerMillionTokens: 0.1, outputPerMillionTokens: 4 },
				requestTimeoutMs: 67890,
			},
			source: `project:${join(root, ".nimblings", "project.json")}`,
		});
	});
});

function writeCodexAuthHome(): string {
	const codexHome = tempDir("nimblings-resend-codex-");
	writeFileSync(
		join(codexHome, "auth.json"),
		JSON.stringify({
			auth_mode: "chatgpt",
			OPENAI_API_KEY: null,
			tokens: {
				access_token: "codex-access-token",
				refresh_token: "codex-refresh-token",
				account_id: "account-codex",
				id_token: { chatgpt_account_id: "account-codex", raw_jwt: "id-token" },
			},
			last_refresh: "2026-05-21T00:00:00.000Z",
		}),
		"utf8",
	);
	return codexHome;
}
import { judge as judgeSpawnBatch } from "../../../../tooling/promptEvaluation/judges/spawnBatch";
import { judgeSpawnRun } from "../../../../tooling/promptEvaluation/judges/spawnRun";
import { judge as judgeSpawnStart } from "../../../../tooling/promptEvaluation/judges/spawnStart";
import {
	fisherExactTwoSided,
	newcombeDifference,
	wilsonInterval,
} from "../../../../tooling/promptEvaluation/statistics";

const TOOLS: NonNullable<ModelRequest["tools"]> = [
	{
		id: "tool:file.read",
		description: "Read one file.",
		input_schema: { type: "object", properties: { path: { type: "string" } } },
		kind: "file",
	},
	{
		id: "tool:agent.spawn",
		description: "Delegate a scoped task.",
		input_schema: { type: "object", properties: { task: { type: "string" } } },
		kind: "agent",
	},
];

function recordedRequest(): ModelRequest {
	return {
		model: { provider_id: "openai", model_id: "gpt-6.1-sol" },
		input: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				priority: 0,
				text: "Base rules.\nDelegate only when it saves time.",
			},
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				priority: 3,
				text: "Research the three questions.",
			},
			{
				kind: "history",
				role_hint: "assistant",
				layer: "owning_actor_history",
				priority: 4,
				text: "Delegate only when it saves time.",
			},
		],
		tools: TOOLS,
		inference: { reasoning_effort: "high" },
		provenance: { conversation_id: "conversation_1" },
	};
}

/** The body the runtime adapter really sends for recordedRequest(). */
async function recordedBody(): Promise<{ body: ResendBody; text: string }> {
	let sent = "";
	const adapter = new HttpModelProviderAdapter({
		provider_id: "openai",
		api_key_env: "NIMBLINGS_OPENAI_API_KEY",
		liveProviderCalls: true,
		readEnv: () => "sk-test",
		fetch: async (ignoredUrl, init) => {
			sent = String(init?.body);
			return sseResponse([completedEvent(10)]);
		},
	});
	await finalizeModelStream(adapter.stream({ request: recordedRequest() }));
	return { body: JSON.parse(sent) as ResendBody, text: sent };
}

function sseResponse(events: string[]): Response {
	return new Response([...events.flatMap((event) => [`data: ${event}`, ""]), "data: [DONE]", ""].join("\n"), {
		status: 200,
		statusText: "OK",
	});
}

function completedEvent(inputTokens: number): string {
	return JSON.stringify({
		type: "response.completed",
		response: {
			id: "resp_1",
			status: "completed",
			usage: { input_tokens: inputTokens, output_tokens: 3, total_tokens: inputTokens + 3 },
		},
	});
}

function functionCallEvent(providerName: string, args: JsonValue): string {
	return JSON.stringify({
		type: "response.output_item.done",
		item: {
			id: "item_1",
			type: "function_call",
			call_id: "call_1",
			name: providerName,
			arguments: JSON.stringify(args),
		},
	});
}

describe("resend request body", () => {
	it("accepts a whole B body only when it differs at the allowed paths", async () => {
		const { body } = await recordedBody();
		const tools = body.tools as ResendBody[];
		const changedTool: ResendBody = { ...(tools[1] as ResendBody), parameters: { type: "object", properties: { mode: { type: "string" } } } };
		const bodyB: ResendBody = { ...body, tools: [tools[0] as ResendBody, changedTool] };
		expect(() => assertOnlyPathsDiffer(body, bodyB, ["tools.1"])).not.toThrow();
		expect(() => assertOnlyPathsDiffer(body, bodyB, ["tools.0"])).toThrow(/outside the --allow-diff/);
		expect(() => assertOnlyPathsDiffer(body, { ...bodyB, instructions: "changed" }, ["tools.1"])).toThrow(/outside/);
		expect(() => assertOnlyPathsDiffer(body, bodyB, [])).toThrow(/at least one/);
		const renamed = { ...changedTool, description: `Registered tool ID: tool:other\n${String(changedTool.description).split("\n").slice(1).join("\n")}` };
		expect(() => assertOnlyPathsDiffer(body, { ...body, tools: [tools[0] as ResendBody, renamed] }, ["tools.1"])).toThrow();
	});

	it("recovers the registered tool ids from a body the runtime adapter produced", async () => {
		const { body, text } = await recordedBody();
		const frozen = frozenRequestFromBody({
			source: { kind: "body_file", path: "/tmp/body.json" },
			provider_id: "openai",
			model_id: "gpt-6.1-sol",
			body,
			body_text: text,
		});
		expect(frozen.tool_ids).toEqual(["tool:file.read", "tool:agent.spawn"]);
		expect(frozen.body_text).toBe(text);
		// A re-serialized body is byte-identical to what the adapter sent.
		expect(JSON.stringify(body)).toBe(text);
	});

	it("replaces a passage that occurs once in prompt text and changes nothing else", async () => {
		const { body } = await recordedBody();
		const { body: next, location } = replaceExactlyOnce(body, {
			old_text: "Research the three questions.",
			new_text: "Research the three questions; send independent ones in one reply.",
		});
		expect(location.path).toMatch(/^input\.\d+\.content/);
		expect(JSON.stringify(next)).toContain("send independent ones in one reply");
		expect(JSON.stringify(next).replace("; send independent ones in one reply", "")).toBe(JSON.stringify(body));
	});

	it("does not search assistant history, so a passage repeated there still counts once", async () => {
		const { body } = await recordedBody();
		// The instruction text also appears as earlier assistant output; only the instruction is prompt text.
		const { location } = replaceExactlyOnce(body, {
			old_text: "Delegate only when it saves time.",
			new_text: "Delegate independent work in one reply.",
		});
		expect(location.path).toBe("instructions");
	});

	it("refuses zero or several occurrences, including two in one string", () => {
		const body: ResendBody = {
			model: "gpt-6.1-sol",
			instructions: "alpha beta alpha",
			input: [{ role: "user", content: "gamma" }],
			stream: true,
		};
		expect(() => replaceExactlyOnce(body, { old_text: "delta", new_text: "x" })).toThrow(/found 0/);
		expect(() => replaceExactlyOnce(body, { old_text: "alpha", new_text: "x" })).toThrow(
			/found 2 \(instructions@0, instructions@11\)/,
		);
		expect(() => replaceExactlyOnce(body, { old_text: "", new_text: "x" })).toThrow(/empty/);
		// Overlapping starts are two occurrences.
		expect(() =>
			replaceExactlyOnce({ ...body, instructions: "aaa" }, { old_text: "aa", new_text: "b" }),
		).toThrow(/found 2/);
	});

	it("searches developer text parts but not other part types that carry text", () => {
		const body: ResendBody = {
			model: "gpt-6.1-sol",
			input: [
				{ role: "developer", content: [{ type: "input_text", text: "Use the tool once." }] },
				{ role: "user", content: [{ type: "refusal", text: "Use the tool once." }] },
			],
			stream: true,
		};
		const { location } = replaceExactlyOnce(body, { old_text: "Use the tool once.", new_text: "Use it twice." });
		expect(location.path).toBe("input.0.content.0.text");
	});

	it("keeps quotes, newlines, Unicode text and dollar signs literal", () => {
		const body: ResendBody = {
			model: "gpt-6.1-sol",
			instructions: 'Rule: "read first"\nthen $1 write',
			input: [
				{ type: "function_call_output", call_id: "c", output: 'Rule: "read first"' },
				{ type: "reasoning", encrypted_content: 'Rule: "read first"' },
			],
			stream: true,
		};
		const { body: next } = replaceExactlyOnce(body, { old_text: 'Rule: "read first"\nthen $1', new_text: "New rule $& $1\n" });
		expect(next.instructions).toBe("New rule $& $1\n write");
		expect(next.input).toEqual(body.input);
	});

	it("refuses bodies that cannot be resent exactly", () => {
		const base: ResendBody = { model: "m", input: [], stream: true };
		expect(() => assertResendableBody({ request: {}, ...base })).toThrow(/image/);
		expect(() =>
			assertResendableBody({
				...base,
				input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA" }] }],
			}),
		).toThrow(/image or file input/);
		expect(() => assertResendableBody({ ...base, previous_response_id: "resp" })).toThrow(/server-side history/);
		expect(() => assertResendableBody({ ...base, stream: false })).toThrow(/streaming/);
		const hosted = { ...base, tools: [{ type: "web_search" }] };
		expect(() => assertResendableBody(hosted)).toThrow(/hosted tools/);
		expect(assertResendableBody(hosted, { allowHostedTools: true })).toBe(hosted);
		expect(() =>
			frozenRequestFromBody({
				source: { kind: "body_file", path: "/tmp/b.json" },
				provider_id: "openai",
				model_id: "m",
				body: { ...base, tools: [{ type: "function", name: "m_other_00000000", description: "Registered tool ID: tool:file.read\nx" }] },
			}),
		).toThrow(/maps to/);
	});
});

describe("sending a frozen body", () => {
	it("sends the frozen string unchanged through the runtime adapter and parses the reply", async () => {
		const { body, text } = await recordedBody();
		const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
		const result = await sendFrozenBody({
			frozen: {
				provider_id: "openai",
				model_id: "gpt-6.1-sol",
				tool_ids: ["tool:file.read", "tool:agent.spawn"],
				routing: { origin: "none" },
			},
			bodyText: text,
			adapter: { api_key_env: "NIMBLINGS_OPENAI_API_KEY", readEnv: () => "sk-test" },
			transportFetch: async (url, init) => {
				sent.push({ url: String(url), body: String(init?.body), headers: init?.headers as Record<string, string> });
				const spawnName = (body.tools as { name: string }[])[1]?.name as string;
				return sseResponse([functionCallEvent(spawnName, { task: "q1" }), completedEvent(1234)]);
			},
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body).toBe(text);
		expect(sent[0]?.headers).toMatchObject({ authorization: "Bearer sk-test", accept: "text/event-stream" });
		expect(result.sent_body_sha256).toBe(sha256Text(text));
		expect(result.response).toMatchObject({
			status: "completed",
			tool_calls: [{ tool_id: "tool:agent.spawn", arguments_json: { task: "q1" } }],
			usage: { input_tokens: 1234 },
		});
	});

	it("refuses to send when the adapter would target a different model", async () => {
		const { text } = await recordedBody();
		let calls = 0;
		await expect(
			sendFrozenBody({
				frozen: { provider_id: "openai", model_id: "gpt-other", tool_ids: [], routing: { origin: "none" } },
				bodyText: text,
				adapter: { api_key_env: "NIMBLINGS_OPENAI_API_KEY", readEnv: () => "sk-test" },
				transportFetch: async () => {
					calls += 1;
					return sseResponse([completedEvent(1)]);
				},
			}),
		).rejects.toThrow(/frozen body is for gpt-6.1-sol/);
		expect(calls).toBe(0);
	});

	it("restores the Codex routing identity from the body's prompt cache key", async () => {
		const { body, text } = await recordedBody();
		const frozen = frozenRequestFromBody({
			source: { kind: "body_file", path: "/tmp/body.json" },
			provider_id: "openai",
			model_id: "gpt-6.1-sol",
			body,
			body_text: text,
		});
		expect(frozen.routing).toEqual({ conversation_id: "conversation_1", origin: "prompt_cache_key" });
		const source = { kind: "body_file" as const, path: "/tmp/body.json" };
		const withTurn = frozenRequestFromBody({ source, provider_id: "openai", model_id: "gpt-6.1-sol", body, explicitRouting: { turn_id: "turn_9" } });
		expect(withTurn.routing).toEqual({ conversation_id: "conversation_1", turn_id: "turn_9", origin: "prompt_cache_key" });
		const explicit = frozenRequestFromBody({
			source,
			provider_id: "openai",
			model_id: "gpt-6.1-sol",
			body,
			explicitRouting: { conversation_id: "conversation_2" },
		});
		expect(explicit.routing).toEqual({ conversation_id: "conversation_2", origin: "explicit" });
		const { prompt_cache_key: ignoredKey, ...keyless } = body;
		expect(() =>
			frozenRequestFromBody({ source, provider_id: "openai", model_id: "gpt-6.1-sol", body: keyless, explicitRouting: { turn_id: "turn_9" } }),
		).toThrow(/needs a conversation id/);
		const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
		await sendFrozenBody({
			frozen,
			bodyText: text,
			adapter: {
				authSource: { type: "codex_chatgpt", codex_home: writeCodexAuthHome() },
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
			},
			transportFetch: async (url, init) => {
				sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
				return sseResponse([completedEvent(5)]);
			},
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body).toBe(text);
		expect(sent[0]?.headers).toMatchObject({
			"session-id": codexConversationUuid("conversation_1"),
			"thread-id": codexConversationUuid("conversation_1"),
		});
	});
});

describe("resend experiment bookkeeping", () => {
	it("interleaves one A and one B per block in a seeded order", () => {
		const plan = interleavedPlan(6, 7);
		expect(plan).toHaveLength(12);
		expect(interleavedPlan(6, 7)).toEqual(plan);
		for (let block = 0; block < 6; block += 1)
			expect([...plan.slice(block * 2, block * 2 + 2)].sort()).toEqual(["A", "B"]);
	});

	it("leaves a sample unjudged when the judge throws or the reply failed", () => {
		const completed: ModelResponse = { status: "completed", assistant_text: "ok" };
		const sample: ResendSample = { arm: "A", position: 1, status: "completed" };
		expect(judgeSample(sample, completed, () => ({ pass: true, reason: "fine" })).verdict).toEqual({
			pass: true,
			reason: "fine",
		});
		expect(
			judgeSample(sample, completed, () => {
				throw new Error("bad judge");
			}),
		).toMatchObject({ judge_error: "bad judge" });
		expect(
			judgeSample({ ...sample, status: "failed" }, { status: "failed" }, () => ({ pass: true, reason: "" })).verdict,
		).toBeUndefined();
	});

	it("compares the arms only when every planned sample was judged", () => {
		const judged = (arm: "A" | "B", passes: number): ResendSample[] =>
			Array.from({ length: 5 }, (_, i) => ({
				arm,
				position: i,
				status: "completed" as const,
				verdict: { pass: i < passes, reason: "" },
				usage: { input_tokens: 100, output_tokens: 5 },
			}));
		const complete = summarizeArms([...judged("A", 1), ...judged("B", 5)], 5);
		expect(complete.complete).toBe(true);
		expect(complete.A).toMatchObject({ planned: 5, attempted: 5, judged: 5, passes: 1 });
		expect(complete.comparison?.difference_b_minus_a?.difference).toBeCloseTo(0.8, 10);
		expect(complete.comparison?.fisher_two_sided_p).toBeCloseTo(0.0476190, 6);

		// One B reply unjudged: no comparison, even though the judged ones look decisive.
		const withJudgeError = summarizeArms(
			[...judged("A", 1), ...judged("B", 5).slice(0, 4), { arm: "B", position: 9, status: "completed", judge_error: "boom" }],
			5,
		);
		expect(withJudgeError).toMatchObject({ complete: false, comparison: null, B: { judged: 4, judge_errors: 1 } });
		const withFailure = summarizeArms([...judged("A", 1), ...judged("B", 4).slice(0, 4), { arm: "B", position: 9, status: "failed" }], 5);
		expect(withFailure).toMatchObject({ complete: false, comparison: null, B: { failed_replies: 1 } });
	});

	it("stops at the first failed reply or judge error and keeps the full reply of each sample", async () => {
		const reply = (status: ModelResponse["status"], text = "VERIFIED"): FrozenSendResult => ({
			response: { status, assistant_text: text, stop_reason: "stop" },
			sent_body_sha256: "sha",
			endpoint: "https://example.test/responses",
			elapsed_ms: 1,
		});
		const judge = (response: ModelResponse) => ({ pass: response.assistant_text === "VERIFIED", reason: "" });
		const seen: ResendSample[] = [];
		const finished = await runArms({ plan: ["A", "B"], send: async () => reply("completed"), judge, onSample: (s) => seen.push(s) });
		expect(finished.stopped).toBeUndefined();
		expect(seen.map((sample) => sample.verdict?.pass)).toEqual([true, true]);
		// What was saved can be judged again with the same result.
		expect(seen.map((sample) => judge(sample.response as ModelResponse).pass)).toEqual([true, true]);
		expect(seen[0]).toMatchObject({ endpoint: "https://example.test/responses", response: { stop_reason: "stop" } });

		let sends = 0;
		const failed = await runArms({
			plan: ["A", "B", "A", "B"],
			send: async () => (++sends === 2 ? reply("failed") : reply("completed")),
			judge,
		});
		expect(failed.stopped).toEqual({ position: 2, reason: "failed" });
		expect(sends).toBe(2);

		const thrown = await runArms({
			plan: ["B", "A"],
			send: async () => reply("completed"),
			judge: () => {
				throw new Error("expected VERIFIED but reply said secret-reply-text");
			},
		});
		// The stop reason is a fixed code; the message, which may quote the reply, stays in the sample.
		expect(thrown.stopped).toEqual({ position: 1, reason: "judge_error" });
		expect(JSON.stringify(thrown.stopped)).not.toContain("secret-reply-text");
		expect(thrown.samples[0]?.judge_error).toContain("secret-reply-text");
		expect(thrown.samples).toHaveLength(1);

		// A judge that consumes the reply cannot change the saved copy.
		const toolReply: FrozenSendResult = {
			response: {
				status: "completed",
				tool_calls: [{ tool_call_id: "c1", tool_id: "tool:agent.spawn", arguments_json: { task: "q1" } }],
			},
			sent_body_sha256: "sha",
			elapsed_ms: 1,
		};
		const consuming = (response: ModelResponse) => ({ pass: response.tool_calls?.shift()?.tool_id === "tool:agent.spawn", reason: "" });
		const kept = await runArms({ plan: ["A"], send: async () => toolReply, judge: consuming });
		expect(kept.samples[0]?.verdict?.pass).toBe(true);
		expect(kept.samples[0]?.response?.tool_calls).toHaveLength(1);
		expect(consuming(structuredClone(kept.samples[0]?.response as ModelResponse)).pass).toBe(true);

		const transport = await runArms({
			plan: ["A", "B"],
			send: async () => {
				throw new Error("socket closed");
			},
			judge,
		});
		expect(transport.stopped).toEqual({ position: 1, reason: "transport_error" });
	});
});

describe("calibration and output location", () => {
	const frozen = { body_text: '{"model":"m"}', recorded_usage: { input_tokens: 100 } };
	const result = (status: ModelResponse["status"], inputTokens: number | undefined, bodyText = frozen.body_text): FrozenSendResult => ({
		response: { status, ...(inputTokens !== undefined ? { usage: { input_tokens: inputTokens } } : {}) },
		sent_body_sha256: sha256Text(bodyText),
		elapsed_ms: 1,
	});

	it("passes only a completed reply to the frozen bytes with the recorded input tokens", () => {
		expect(checkCalibration(result("completed", 100), frozen)).toMatchObject({ passed: true, overridden: false, problems: [] });
		expect(checkCalibration(result("completed", 101), frozen)).toMatchObject({ passed: false, problems: ["input tokens differ"] });
		expect(checkCalibration(result("completed", undefined), frozen)).toMatchObject({ passed: false, problems: ["input tokens missing"] });
		expect(checkCalibration(result("completed", 101), frozen, { ignoreTokenMismatch: true })).toMatchObject({
			passed: true,
			overridden: true,
		});
	});

	it("never lets an override pass a failed reply or a different body", () => {
		expect(checkCalibration(result("failed", 100), frozen, { ignoreTokenMismatch: true })).toMatchObject({
			passed: false,
			problems: ["reply failed"],
		});
		expect(checkCalibration(result("completed", 100, "{}"), frozen, { ignoreTokenMismatch: true })).toMatchObject({
			passed: false,
			problems: ["sent body differs from the frozen body"],
		});
		const unsent = { response: { status: "completed" as const, usage: { input_tokens: 100 } }, elapsed_ms: 1 };
		expect(checkCalibration(unsent, frozen).passed).toBe(false);
	});

	it("refuses an output directory Git would pick up", () => {
		const repo = tempDir("nimblings-resend-repo-");
		expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
		writeFileSync(join(repo, ".gitignore"), "private/\n");
		mkdirSync(join(repo, "private"));
		expect(() => assertPrivateOutputLocation(join(repo, "runs"))).toThrow(/not ignored/);
		expect(() => assertPrivateOutputLocation(join(repo, "private", "run-1"))).not.toThrow();
		expect(() => assertPrivateOutputLocation(join(tempDir("nimblings-resend-outside-"), "run-1"))).not.toThrow();
		expect(() => assertPrivateOutputLocation(join(repo, "missing", "run-1"))).toThrow(/does not exist/);
	});
});

describe("proportion statistics", () => {
	it("computes Wilson intervals", () => {
		expect(wilsonInterval(0, 0)).toBeNull();
		const half = wilsonInterval(5, 10);
		expect(half?.lower).toBeCloseTo(0.2366, 4);
		expect(half?.upper).toBeCloseTo(0.7634, 4);
		expect(wilsonInterval(20, 20)?.lower).toBeCloseTo(0.8389, 4);
		expect(wilsonInterval(0, 20)?.lower).toBe(0);
		expect(() => wilsonInterval(3, 2)).toThrow(/Invalid counts/);
	});

	it("computes two-sided Fisher exact p values", () => {
		expect(fisherExactTwoSided(15, 20, 10, 20)).toBeCloseTo(0.1908, 4);
		expect(fisherExactTwoSided(20, 20, 15, 20)).toBeCloseTo(0.0471, 4);
		expect(fisherExactTwoSided(0, 5, 5, 5)).toBeCloseTo(2 / 252, 10);
		expect(fisherExactTwoSided(3, 3, 0, 3)).toBeCloseTo(0.1, 10);
		expect(fisherExactTwoSided(4, 9, 6, 11)).toBeCloseTo(fisherExactTwoSided(6, 11, 4, 9) as number, 12);
		expect(fisherExactTwoSided(5, 5, 5, 5)).toBe(1);
		expect(fisherExactTwoSided(1, 1, 0, 0)).toBeNull();
	});

	it("gives the difference interval in the direction B minus A", () => {
		const up = newcombeDifference(2, 10, 8, 10);
		expect(up?.difference).toBeCloseTo(0.6, 10);
		expect(up?.lower).toBeGreaterThan(0);
		const down = newcombeDifference(8, 10, 2, 10);
		expect(down?.upper).toBeLessThan(0);
		expect(newcombeDifference(0, 0, 1, 1)).toBeNull();
	});
});

describe("spawn batch judge", () => {
	const reply = (calls: Array<[string, JsonValue]>, hosted = 0): ModelResponse => ({
		status: "completed",
		tool_calls: calls.map(([toolId, argumentsJson], index) => ({ tool_call_id: `call_${index}`, tool_id: toolId, arguments_json: argumentsJson })),
		...(hosted ? { hosted_tool_calls: Array.from({ length: hosted }, (_, index) => ({ provider_tool_call_id: `ws_${index}`, tool_id: "tool:web.search" })) } : {}),
	});

	it("passes only two or more distinct spawns with no other tool work", () => {
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a" }], ["tool:agent.spawn", { prompt: "b" }]]))).toEqual({ pass: true, reason: "spawns:2" });
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a" }]]))).toEqual({ pass: false, reason: "spawns:1" });
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a" }], ["tool:agent.spawn", { prompt: "a" }]]))).toEqual({ pass: false, reason: "spawns:2 duplicates:1" });
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a" }], ["tool:agent.spawn", { prompt: "b" }], ["tool:file.read", { path: "x" }]])))
			.toEqual({ pass: false, reason: "spawns:2 other_calls:1" });
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a" }], ["tool:agent.spawn", { prompt: "b" }]], 1)))
			.toEqual({ pass: false, reason: "spawns:2 hosted_calls:1" });
	});

	it("notes spawns that do not wait without changing the verdict", () => {
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a", mode: "background" }]]))).toEqual({ pass: false, reason: "spawns:1 notify:1" });
		expect(judgeSpawnBatch(reply([["tool:agent.spawn", { prompt: "a", mode: "background" }], ["tool:agent.spawn", { prompt: "b" }]])))
			.toEqual({ pass: true, reason: "spawns:2 notify:1" });
	});

	it("treats the same arguments in another key order as a repeat", () => {
		expect(judgeSpawnBatch(reply([
			["tool:agent.spawn", { prompt: "a", target: { kind: "new", id: "x" } }],
			["tool:agent.spawn", { target: { id: "x", kind: "new" }, prompt: "a" }],
		]))).toEqual({ pass: false, reason: "spawns:2 duplicates:1" });
	});

	it("names what a reply without a spawn did instead", () => {
		expect(judgeSpawnBatch(reply([["tool:shell.exec", { command: "date" }], ["tool:file.read", { path: "x" }]]))).toEqual({ pass: false, reason: "spawns:0 tools:tool:file.read,tool:shell.exec" });
		expect(judgeSpawnBatch(reply([]))).toEqual({ pass: false, reason: "spawns:0 text_only" });
		expect(judgeSpawnBatch(reply([], 1))).toEqual({ pass: false, reason: "spawns:0 tools:tool:web.search" });
	});
});

describe("spawn start judges", () => {
	const reply = (calls: Array<[string, JsonValue]>): ModelResponse => ({
		status: "completed",
		tool_calls: calls.map(([toolId, argumentsJson], index) => ({ tool_call_id: `call_${index}`, tool_id: toolId, arguments_json: argumentsJson })),
	});

	it("fails only a reply whose single spawn waits", () => {
		expect(judgeSpawnStart(reply([["tool:agent.spawn", { prompt: "a" }]]))).toEqual({ pass: false, reason: "spawns:1 notify:0 single_wait" });
		expect(judgeSpawnStart(reply([["tool:agent.spawn", { prompt: "a", mode: "background" }]]))).toEqual({ pass: true, reason: "spawns:1 notify:1" });
		expect(judgeSpawnStart(reply([["tool:agent.spawn", { prompt: "a" }], ["tool:agent.spawn", { prompt: "b" }]]))).toEqual({ pass: true, reason: "spawns:2 notify:0" });
		expect(judgeSpawnStart(reply([["tool:shell.exec", { command: "date" }]]))).toEqual({ pass: false, reason: "spawns:0 tools:tool:shell.exec" });
	});

	it("classifies a held run by its first delegation and flags dependent work spawned early", () => {
		const dir = mkdtempSync(join(tmpdir(), "spawn-run-"));
		try {
			const write = (ordinal: number, id: string, calls: Array<[string, JsonValue]>) =>
				writeFileSync(join(dir, `call-${ordinal}.json`), JSON.stringify({ model_call_id: id, response: reply(calls) }));
			write(1, "model_call_for_captain_eval", [["tool:file.read", { path: "a" }]]);
			write(2, "model_call_for_captain_eval_tool_followup_1", [["tool:agent.spawn", { prompt: "fix importer.py", mode: "background" }]]);
			write(3, "model_call_child", [["tool:file.write", { path: "x" }]]);
			write(4, "model_call_for_captain_eval_tool_followup_2", [["tool:file.write", { path: "mapping.json" }]]);
			const verdict = judgeSpawnRun(dir, { dependent: ["importer.py"], prerequisite: "mapping.json" });
			expect(verdict.category).toBe("notify_first");
			expect(verdict.captain_calls).toBe(3);
			expect(verdict.early_dependent).toBe(true);
			expect(verdict.spawns).toEqual([{ call: 2, mode: "background", prompt: "fix importer.py" }]);
			expect(verdict.started_before_block).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});


describe("replacement within one explicitly selected tool result", () => {
	const body = (): ResendBody => ({ model: "gpt-6.1-sol", stream: true, instructions: "old rejection", input: [
		{ role: "user", content: "old rejection" },
		{ type: "function_call", call_id: "chosen", arguments: "old rejection" },
		{ type: "function_call_output", call_id: "other", output: "old rejection" },
		{ type: "function_call_output", call_id: "chosen", output: 'prefix {"code":"old rejection","message":"denied"} suffix' },
	] });
	it("changes only the selected output and keeps all other bytes of every field", () => {
		const original = body(), before = JSON.stringify(original);
		const result = replaceExactlyOnce(original, { tool_result_call_id: "chosen", old_text: "old rejection", new_text: "new rejection" });
		expect(result.location).toEqual({ path: "input.3.output", offset: 16 });
		expect(JSON.stringify(original)).toBe(before);
		const expected = body(); (expected.input as { output?: string }[])[3]!.output = 'prefix {"code":"new rejection","message":"denied"} suffix';
		expect(result.body).toEqual(expected);
	});
	it("requires exactly one matching result, even if only one duplicate contains the text", () => {
		const duplicate = body(); (duplicate.input as JsonValue[]).push({ type: "function_call_output", call_id: "chosen", output: "unrelated" });
		for (const [value, id] of [[body(), "missing"], [duplicate, "chosen"]] as const)
			expect(() => replaceExactlyOnce(value, { tool_result_call_id: id, old_text: "old rejection", new_text: "new" })).toThrow(/Expected one function_call_output/);
	});
	it("counts absent, repeated and overlapping text only inside that result", () => {
		for (const output of ["none", "old rejection old rejection", "aaa"]) {
			const value = body(); (value.input as { output?: string }[])[3]!.output = output;
			expect(() => replaceExactlyOnce(value, { tool_result_call_id: "chosen", old_text: output === "aaa" ? "aa" : "old rejection", new_text: "new" })).toThrow(/exactly once/);
		}
	});
	it("rejects empty call ids and structured outputs", () => {
		for (const id of ["", " "]) expect(() => replaceExactlyOnce(body(), { tool_result_call_id: id, old_text: "old", new_text: "new" })).toThrow(/empty/);
		const value = body(); (value.input as { output?: JsonValue }[])[3]!.output = [{ type: "input_text", text: "old rejection" }];
		expect(() => replaceExactlyOnce(value, { tool_result_call_id: "chosen", old_text: "old rejection", new_text: "new" })).toThrow(/string output/);
	});
	it("leaves tool results outside the default prompt-only search", () => {
		const value = body(); value.instructions = "independent"; (value.input as JsonValue[])[0] = { role: "user", content: "independent" };
		expect(() => replaceExactlyOnce(value, { old_text: "old rejection", new_text: "new" })).toThrow(/found 0/);
	});
});

describe("replacement within multiple explicitly selected tool results", () => {
	const body = (): ResendBody => ({ model: "gpt-6.1-sol", stream: true, instructions: "old", input: [
		{ type: "function_call_output", call_id: "one", output: "prefix old suffix" },
		{ type: "function_call_output", call_id: "two", output: "old" },
		{ type: "function_call_output", call_id: "unselected", output: "old old" },
	] });
	it("requires one match in each selected output, leaving prompt and unselected history intact", () => {
		const original = body(), before = JSON.stringify(original);
		const replaced = replaceToolResultsExactlyOnce(original, { old_text: "old", new_text: "new" }, ["one", "two"]);
		expect(replaced.locations).toEqual([{ path: "input.0.output", offset: 7 }, { path: "input.1.output", offset: 0 }]);
		expect(replaced.body).toEqual({ ...body(), input: [
			{ type: "function_call_output", call_id: "one", output: "prefix new suffix" },
			{ type: "function_call_output", call_id: "two", output: "new" },
			{ type: "function_call_output", call_id: "unselected", output: "old old" },
		] });
		expect(JSON.stringify(original)).toBe(before);
	});
	it("fails if any selected call_id is missing or has duplicate results without mutating the source", () => {
		for (const duplicate of [false, true]) {
			const value = body();
			if (duplicate) (value.input as JsonValue[]).push({ type: "function_call_output", call_id: "two", output: "unrelated" });
			const before = JSON.stringify(value);
			expect(() => replaceToolResultsExactlyOnce(value, { old_text: "old", new_text: "new" }, ["one", duplicate ? "two" : "missing"]))
				.toThrow(/Expected one function_call_output/);
			expect(JSON.stringify(value)).toBe(before);
		}
	});
	it.each([{ output: "absent" }, { output: "old old" }, { output: "aaa" }, { output: ["old"] }])("refuses a later invalid output %j without changing earlier results", ({ output }) => {
		const value = body(); (value.input as { output: JsonValue }[])[1]!.output = output;
		if (output === "aaa") (value.input as { output: JsonValue }[])[0]!.output = "aa";
		const before = JSON.stringify(value);
		expect(() => replaceToolResultsExactlyOnce(value, { old_text: output === "aaa" ? "aa" : "old", new_text: "new" }, ["one", "two"]))
			.toThrow(/exactly once|string output/);
		expect(JSON.stringify(value)).toBe(before);
	});
	it("rejects empty lists, blank ids and repeated selected ids", () => {
		for (const ids of [[], ["one", ""], ["one", " "], ["one", "one"]])
			expect(() => replaceToolResultsExactlyOnce(body(), { old_text: "old", new_text: "new" }, ids)).toThrow(/non-empty|Duplicate/);
	});
	it("accepts repeated CLI options and changes every selected result once", () => {
		const root = tempDir("resend-multiple-results-");
		const original: ResendBody = { model: "gpt-6.1-sol", stream: true, instructions: "old rejection", input:
			["one", "two", "three", "unselected"].flatMap((callId): JsonValue[] => [
				{ type: "function_call", call_id: callId, name: "read", arguments: "{}" },
				{ type: "function_call_output", call_id: callId, output: "prefix old rejection suffix" },
			]) };
		writeFileSync(join(root, "body.json"), JSON.stringify(original));
		writeFileSync(join(root, "old.txt"), "old rejection"); writeFileSync(join(root, "new.txt"), "new rejection");
		const result = spawnSync("bun", ["src/test/tooling/promptEvaluation/resend.ts",
			"--body-file", join(root, "body.json"), "--replace-old", join(root, "old.txt"), "--replace-new", join(root, "new.txt"),
			...["one", "two", "three"].flatMap(id => ["--tool-result-call-id", id]), "--out", join(root, "out")],
			{ encoding: "utf8", timeout: testTime(30_000) });
		expect(result.status, result.stderr).toBe(0);
		const expected = structuredClone(original);
		for (const i of [1, 3, 5]) (expected.input as { output?: string }[])[i]!.output = "prefix new rejection suffix";
		expect(JSON.parse(readFileSync(join(root, "out/body-B.json"), "utf8"))).toEqual(expected);
		expect(JSON.parse(readFileSync(join(root, "out/experiment.json"), "utf8")).replacement.tool_result_call_ids).toEqual(["one", "two", "three"]);
	});
	it("fails the CLI before writing either body when a later selected call_id is missing", () => {
		const root = tempDir("resend-multiple-missing-");
		writeFileSync(join(root, "body.json"), JSON.stringify(body()));
		writeFileSync(join(root, "old.txt"), "old"); writeFileSync(join(root, "new.txt"), "new");
		const result = spawnSync("bun", ["src/test/tooling/promptEvaluation/resend.ts",
			"--body-file", join(root, "body.json"), "--replace-old", join(root, "old.txt"), "--replace-new", join(root, "new.txt"),
			"--tool-result-call-id", "one", "--tool-result-call-id", "missing", "--out", join(root, "out")],
			{ encoding: "utf8", timeout: testTime(30_000) });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Expected one function_call_output for call_id missing; found 0");
		expect(existsSync(join(root, "out"))).toBe(false);
	});
});
