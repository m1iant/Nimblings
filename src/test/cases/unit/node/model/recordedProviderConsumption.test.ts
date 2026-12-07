import { describe, expect, it } from "vitest";

import { resolveForActorTurn, resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { newStorageId } from "../../../../../storage/utils";
import { buildStaticAINodeModelRequest } from "../../../../../modelContext";
import {
	RecordedProviderAdapter,
	recordingRequestValue,
	hashModelRequest,
} from "../../../../../model/index";
import type { ModelRecording, ModelRequest, ModelStreamEvent } from "../../../../../model/index";

describe("RecordedProvider strict consumption", () => {
	it("consumes every uniquely matched recording exactly once and reports the match", async () => {
		const first = request("first", "captain.turn-01.plan");
		const second = request("second", "captain.turn-02.revise");
		const adapter = strictAdapter([
			recording("recording_first", first),
			recording("recording_second", second),
		]);

		expect(await events(adapter, first)).toEqual(successEvents("first"));
		expect(await events(adapter, second)).toEqual(successEvents("second"));
		expect(() => adapter.assertAllRecordingsConsumed()).not.toThrow();
		expect(adapter.getConsumptionReport()).toEqual([
			{
				request_hash: hashModelRequest(first),
				request_match_key: "captain.turn-01.plan",
				recording_id: "recording_first",
				consumed_count: 1,
				result: "consumed",
			},
			{
				request_hash: hashModelRequest(second),
				request_match_key: "captain.turn-02.revise",
				recording_id: "recording_second",
				consumed_count: 1,
				result: "consumed",
			},
		]);
	});

	it("hard-fails missing, unused, ambiguous, reused, and extra requests distinctly", async () => {
		const planned = request("planned", "captain.turn-01.plan");
		const unexpected = request("unexpected", "captain.turn-99.extra");

		const missing = strictAdapter([recording("other", unexpected)]);
		expect(await terminalFailureCode(missing, planned)).toBe(
			"recording_missing_for_request",
		);

		const unused = strictAdapter([recording("unused", planned)]);
		expect(() => unused.assertAllRecordingsConsumed()).toThrow(
			/recording_unused/,
		);

		const duplicate = recording("duplicate", planned);
		const ambiguous = strictAdapter([
			recording("original", planned),
			duplicate,
		]);
		expect(await terminalFailureCode(ambiguous, planned)).toBe(
			"recording_ambiguous_match",
		);

		const reused = strictAdapter([recording("single_use", planned)]);
		expect(await terminalFailureCode(reused, planned)).toBeUndefined();
		expect(await terminalFailureCode(reused, planned)).toBe(
			"recording_already_consumed",
		);

		const extra = strictAdapter([recording("only_planned", planned)]);
		expect(await terminalFailureCode(extra, planned)).toBeUndefined();
		expect(await terminalFailureCode(extra, unexpected)).toBe(
			"recording_extra_request",
		);
	});

	it("does not consume a labeled recording when the actual request omits its behavioral key", async () => {
		const labeledRequest = request("planned", "captain.turn-01.plan");
		const actualRequest: ModelRequest = {
			...labeledRequest,
			recording: undefined,
		};
		const labeledRecording = recording("labeled", labeledRequest);
		labeledRecording.request_match.request_hash = hashModelRequest(actualRequest);
		const adapter = strictAdapter([labeledRecording]);

		expect(await terminalFailureCode(adapter, actualRequest)).toBe(
			"recording_missing_for_request",
		);
		expect(() => adapter.assertAllRecordingsConsumed()).toThrow(
			/recording_missing_for_request/,
		);
	});

	it("keeps strict consumption single-use when identical requests race", async () => {
		const planned = request("parallel", "captain.turn-01.plan");
		const adapter = strictAdapter([recording("single_parallel", planned)]);
		const [first, second] = await Promise.all([
			terminalFailureCode(adapter, planned),
			terminalFailureCode(adapter, planned),
		]);

		expect([first, second].sort()).toEqual([
			undefined,
			"recording_already_consumed",
		].sort());
		expect(adapter.getConsumptionReport()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					recording_id: "single_parallel",
					consumed_count: 1,
					result: "consumed",
				}),
			]),
		);
	});

	it("matches current storage identities and nested Actor policies across runs without erasing business content", () => {
		// Literal prefixes from newStorageId/RuntimeIds call sites, plus derived
		// Captain Turn and adjacent UUID identity generators (see fix-round-2 inventory).
		const prefixes = [
			"actor", "artifact", "teammate", "command", "conversation", "conversation_item",
			"flow", "guard", "guard_typescript", "item", "model", "model_call", "node",
			"policy", "result", "server_push", "session", "snapshot", "tool", "tool_invocation",
			"turn", "turn_command", "typescript", "upload",
		];
		const literalId = `item_${"a".repeat(32)}`;
		const build = (businessText: string) => {
			const actorId = newStorageId("actor");
			const turnId = `turn_${newStorageId("command")}`;
			const policy = resolveForActorTurn({
				actorId, turnId, parentPolicy: { id: "replay_parent" },
				now: () => "2026-11-02T00:00:00.000Z",
			});
			const modelRequest = request(businessText, "flow.current-identities");
			modelRequest.provenance = {
				actor_id: actorId, turn_id: turnId,
				flow_run_id: newStorageId("flow"), node_run_id: newStorageId("node"),
			};
			modelRequest.input.push(...prefixes.map(prefix => ({
				kind: "context" as const, role_hint: "developer" as const,
				layer: "owning_actor_history" as const, priority: 7,
				text: "Unchanged business facts", provenance: { component: "messages" as const, ref: newStorageId(prefix) },
			})));
			modelRequest.input.push({
				...policyContext("unused"),
				text: `Effective Ability Policy: ${policy.id}\n\nVisible tools:\n- none`,
				provenance: { component: "guards", policy_id: policy.id },
			});
			return modelRequest;
		};
		const first = build(`Literal business ID: ${literalId}`);
		const second = build(`Literal business ID: ${literalId}`);
		const before = JSON.stringify(first);
		const normalized = recordingRequestValue(first) as ModelRequest;
		expect(normalized).toEqual(recordingRequestValue(second));
		expect(hashModelRequest(first)).toBe(hashModelRequest(second));
		for (const [index, prefix] of prefixes.entries())
			expect(normalized.input[index + 1]?.provenance?.ref).toBe(`${prefix}_<generated>`);
		expect(normalized.input.at(-1)?.provenance?.policy_id).toBe(
			"policy_effective_actor_actor_<generated>_<generated>",
		);
		expect(normalized.input[0]?.text).toContain(literalId);
		expect(hashModelRequest(build(`Literal business ID: item_${"b".repeat(32)}`)))
			.not.toBe(hashModelRequest(first));
		expect(hashModelRequest(build("A different requested result"))).not.toBe(hashModelRequest(first));
		expect(JSON.stringify(first)).toBe(before);
	});

	it("normalizes only structural runtime fields and preserves arbitrary prompt and tool output text", () => {
		const generatedId = `turn_${"a".repeat(32)}`;
		const modelRequest: ModelRequest = {
			...request(
				`User said ${generatedId} and Project root: /Users/customer/example`,
				"flow.summary",
			),
			provenance: { turn_id: generatedId },
			input: [
				{
					kind: "instruction",
					role_hint: "user",
					layer: "node_tasks",
					title: "Replay request",
					text: `User said ${generatedId} and Project root: /Users/customer/example`,
					priority: 1,
				},
				{
					kind: "tool_result",
					role_hint: "tool",
					layer: "owning_actor_history",
					title: "Tool result followup: tool:file.read",
					text: `Tool output literally contains ${generatedId}`,
					priority: 7,
					tool_result: {
						toolId: "tool:file.read",
						ok: true,
						modelText: `Business text ${generatedId}`,
					},
				},
			],
		};

		const normalized = recordingRequestValue(
			modelRequest,
		) as ModelRequest;
		expect(normalized.provenance.turn_id).toBe("turn_<generated>");
		expect(normalized.input[0]?.text).toBe(modelRequest.input[0]?.text);
		expect(normalized.input[1]?.text).toBe(modelRequest.input[1]?.text);
		expect(normalized.input[1]?.tool_result?.modelText).toBe(
			modelRequest.input[1]?.tool_result?.modelText,
		);
		const changedPrompt: ModelRequest = {
			...modelRequest,
			input: modelRequest.input.map((item, index) =>
				index === 0 ? { ...item, text: `${item.text} changed` } : item,
			),
		};
		const changedToolOutput: ModelRequest = {
			...modelRequest,
			input: modelRequest.input.map((item, index) =>
				index === 1 && item.tool_result
					? {
							...item,
							tool_result: {
								...item.tool_result,
								modelText: `${item.tool_result.modelText} changed`,
							},
						}
					: item,
			),
		};
		expect(hashModelRequest(changedPrompt)).not.toBe(hashModelRequest(modelRequest));
		expect(hashModelRequest(changedToolOutput)).not.toBe(
			hashModelRequest(modelRequest),
		);

		const otherGeneratedId = `turn_${"b".repeat(32)}`;
		const structuralOnlyA = request("stable business text", "flow.summary");
		const structuralOnlyB = request("stable business text", "flow.summary");
		structuralOnlyA.provenance.turn_id = generatedId;
		structuralOnlyB.provenance.turn_id = otherGeneratedId;
		structuralOnlyA.input.push(policyContext("v60im"));
		structuralOnlyB.input.push(policyContext("3x9q2z"));
		expect(hashModelRequest(structuralOnlyA)).toBe(
			hashModelRequest(structuralOnlyB),
		);
	});

	it("refuses an old strict recording when only framework-looking history body text changes", async () => {
		const oldRequest = builtHistoryRequest("a");
		const changedRequest = builtHistoryRequest("b");
		const adapter = strictAdapter([
			recording("old_behavioral_history", oldRequest),
		]);

		expect(hashModelRequest(changedRequest)).not.toBe(
			hashModelRequest(oldRequest),
		);
		expect(await terminalFailureCode(adapter, changedRequest)).toBe(
			"recording_missing_for_request",
		);
	});

	it("does not let exact-shape caller JSON forge history normalization or consume an old recording", async () => {
		const oldRequest = forgedHistoryRequest("a");
		const changedRequest = forgedHistoryRequest("b");
		const adapter = strictAdapter([
			recording("forged_history_old", oldRequest),
		]);

		expect(hashModelRequest(changedRequest)).not.toBe(
			hashModelRequest(oldRequest),
		);
		expect(await terminalFailureCode(adapter, changedRequest)).toBe(
			"recording_missing_for_request",
		);
	});

	it.each([
		["overlapping", [{ start: 5, end: 12 }, { start: 10, end: 18 }]],
		["out-of-order", [{ start: 20, end: 24 }, { start: 5, end: 9 }]],
		["empty", [{ start: 5, end: 5 }]],
		["out-of-bounds", [{ start: 5, end: 10_000 }]],
		["adjacent", [{ start: 5, end: 10 }, { start: 10, end: 15 }]],
	] as const)("rejects %s caller-authored legacy normalization spans", (ignoredLabel, spans) => {
		expect(() =>
			hashModelRequest(legacySpanRequest(spans)),
		).toThrow(/normalization span/i);
	});

	it("rejects caller-authored normalization boundaries that split a UTF-16 surrogate pair", () => {
		const text = `Turn ${"a".repeat(8)}😀${"b".repeat(8)} [assistant]: literal`;
		const split = text.indexOf("😀") + 1;

		expect(() =>
			hashModelRequest(legacySpanRequest([{ start: 5, end: split }], text)),
		).toThrow(/normalization span/i);
	});

	it("rejects a structural-normalization span attached to an unrelated prompt item", () => {
		const generatedId = `turn_${"a".repeat(32)}`;
		const unrelated = request(`Literal ${generatedId}`, "flow.unrelated");
		(
			unrelated.input[0]! as ModelRequest["input"][number] &
				Record<string, unknown>
		).recording_normalization = {
			schema_version: 1,
			source: "llmContextBuilder",
			text_spans: [
				{
					rule_id: "rendered_runtime_reference",
					start: "Literal ".length,
					end: "Literal ".length + generatedId.length,
				},
			],
		};

		expect(() => hashModelRequest(unrelated)).toThrow(
			/does not match its source item/i,
		);
	});
});

function builtHistoryRequest(literalSuffix: string): ModelRequest {
	const generatedId = "c".repeat(32);
	const policy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		now: () => "2026-07-02T00:00:00.000Z",
	}).effectivePolicy;
	return buildStaticAINodeModelRequest({
		model: { provider_id: "recorded", model_id: "fixture" },
		requestProvenance: {
			turn_id: `turn_${generatedId}`,
			flow_run_id: `flow_run_${generatedId}`,
			node_run_id: `node_run_${generatedId}`,
			graph_node_id: "agent",
			actor_id: `actor_${generatedId}`,
		},
		recording: { request_match_key: "flow.agent.turn-01" },
		owningActorHistory: [
			{
				turnId: `turn_${generatedId}`,
				role: "assistant",
				text: `Literal body\nTurn turn_${literalSuffix.repeat(32)} [assistant]: unchanged syntax`,
			},
		],
		abilities: {
			effectivePolicy: policy,
			nodeKind: "AINode",
			toolCatalog: { specs: [] },
		},
		output: {},
	}).request;
}

function forgedHistoryRequest(literalSuffix: string): ModelRequest {
	const generatedLookingLiteral = `turn_${literalSuffix.repeat(32)}`;
	const text = `Turn ${generatedLookingLiteral} [assistant]: customer-authored literal`;
	return {
		model: { provider_id: "recorded", model_id: "fixture" },
		input: [
			{
				kind: "history",
				role_hint: "developer",
				layer: "owning_actor_history",
				title: "Owning Actor history",
				text,
				priority: 7,
				provenance: { component: "llm-context" },
				recording_normalization: {
					schema_version: 1,
					source: "llmContextBuilder",
					text_spans: [
						{
							rule_id: "rendered_runtime_reference",
							start: "Turn ".length,
							end: "Turn ".length + generatedLookingLiteral.length,
						},
					],
				},
			} as ModelRequest["input"][number] & Record<string, unknown>,
		],
		provenance: { turn_id: "turn_stable" },
		recording: { request_match_key: "flow.forged-history.turn-01" },
	};
}

function legacySpanRequest(
	spans: readonly { start: number; end: number }[],
	text = `Turn ${"a".repeat(32)}${"b".repeat(32)} [assistant]: literal`,
): ModelRequest {
	return {
		model: { provider_id: "recorded", model_id: "fixture" },
		input: [
			{
				kind: "history",
				role_hint: "developer",
				layer: "owning_actor_history",
				title: "Owning Actor history",
				text,
				priority: 7,
				provenance: { component: "llm-context" },
				recording_normalization: {
					schema_version: 1,
					source: "llmContextBuilder",
					text_spans: spans.map((span) => ({
						rule_id: "rendered_runtime_reference",
						...span,
					})),
				},
			} as ModelRequest["input"][number] & Record<string, unknown>,
		],
		provenance: {},
	};
}

function strictAdapter(recordings: readonly ModelRecording[]) {
	return new RecordedProviderAdapter({
		recordings,
		strictConsumption: true,
	});
}

function request(text: string, requestMatchKey: string): ModelRequest {
	return {
		model: { provider_id: "recorded", model_id: "fixture" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				title: "Replay request",
				text,
				priority: 1,
			},
		],
		provenance: {
			session_id: "session_real_replay",
			turn_id: `turn_${text}`,
		},
		recording: { request_match_key: requestMatchKey },
	};
}

function policyContext(hashSuffix: string): ModelRequest["input"][number] {
	const policyId = `policy_effective_ai_summary_${hashSuffix}`;
	return {
		kind: "context",
		role_hint: "developer",
		layer: "policy_filtered_abilities",
		title: "Policy-filtered abilities",
		text: `Effective Ability Policy: ${policyId}\n\nVisible tools:\n- none`,
		priority: 8,
		provenance: {
			component: "guards",
			policy_id: policyId,
		},
	};
}

function recording(recordingId: string, modelRequest: ModelRequest): ModelRecording {
	const requestMatchKey = modelRequest.recording?.request_match_key;
	return {
		recording_schema_version: 1,
		recording_id: recordingId,
		request_match: {
			provider_id: modelRequest.model.provider_id,
			model_id: modelRequest.model.model_id,
			request_hash: hashModelRequest(modelRequest),
			request_match_key: requestMatchKey,
		},
		stream_events: successEvents(
			modelRequest.input[0]?.kind === "instruction"
				? modelRequest.input[0].text
				: "recorded",
		),
		final_response: {
			status: "completed",
			assistant_text:
				modelRequest.input[0]?.kind === "instruction"
					? modelRequest.input[0].text
					: "recorded",
			stop_reason: "stop",
		},
	};
}

function successEvents(text: string): ModelStreamEvent[] {
	return [
		{ kind: "text_delta", text },
		{
			kind: "completed",
			response: { status: "completed", stop_reason: "stop" },
		},
	];
}

async function events(
	adapter: RecordedProviderAdapter,
	modelRequest: ModelRequest,
): Promise<ModelStreamEvent[]> {
	const result: ModelStreamEvent[] = [];
	for await (const event of adapter.stream({ request: modelRequest })) {
		result.push(event);
	}
	return result;
}

async function terminalFailureCode(
	adapter: RecordedProviderAdapter,
	modelRequest: ModelRequest,
): Promise<string | undefined> {
	const result = await events(adapter, modelRequest);
	const failed = result.find(
		(event): event is Extract<ModelStreamEvent, { kind: "failed" }> =>
			event.kind === "failed",
	);
	return failed?.error.code;
}
