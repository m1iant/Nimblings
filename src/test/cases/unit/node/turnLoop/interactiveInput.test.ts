

import { questionnaireArgs, questionnaireText } from "../../../../support/fixtures/questionnaire.support";
import { describe, expect, it } from "vitest";

import {
	createAINodeTurnRunner,
} from "../../../../../turnLoop";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import {
	turnInput,
} from "../../../../support/harnesses/conversationsHarness";

describe("conversations: AINode interactive input", () => {
	it.each(["", " \t\r\n"])("rejects empty final text %j without waiting for user input", async text => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "blank", events: [{ kind: "text_delta", text }] }] }),
			persistence,
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: toolPersistence }),
		});
		expect(await runner.runAINodeTurn(turnInput())).toMatchObject({ kind: "failed", diagnostics: [{ code: "AI_NODE_PROTOCOL_INVALID" }] });
		expect(persistence.events.filter(event => event.event_type === "model.model_call.started")).toHaveLength(1);
		expect(toolPersistence.events).toEqual([]);
	});

	it("returns waiting interaction for assistant text without a framework completion tool", async () => {
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "plain_text",
						events: [{ kind: "text_delta", text: "Plain assistant text." }],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "waiting_interaction",
			assistantText: "Plain assistant text.",
		});
	});

	it("records tool:ai_node.fail as framework tool success and fails the AINode", async () => {
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "fail",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_fail",
									tool_id: "tool:ai_node.fail",
									arguments_json: { reason: "Cannot complete safely." },
								},
							},
						],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "failed",
			diagnostics: [
				{
					code: "AI_NODE_FAIL_CALLED",
					message: "Cannot complete safely.",
				},
			],
			sourceRef: {
				tool_invocation_id: expect.any(String),
				tool_call_id: "call_fail",
				tool_id: "tool:ai_node.fail",
			},
		});
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(toolPersistence.events[1]).toMatchObject({
			payload: {
				outcome: "success",
			},
			result: {
				ok: true,
				structured: {
					kind: "ai_node.fail",
					reason: "Cannot complete safely.",
				},
			},
		});
	});

	it("allows interactive assistant text to wait for interaction", async () => {
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "interactive_text",
						events: [{ kind: "text_delta", text: "What should we refine?" }],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(
			turnInput(),
		);

		expect(result).toMatchObject({
			kind: "waiting_interaction",
			assistantText: "What should we refine?",
		});
	});

	it("turns allowed tool:user.input_request calls into waiting_input", async () => {
		const toolPersistence = createDeferredToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "input_request",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_input_request",
									tool_id: "tool:user.input_request",
									arguments_json: questionnaireArgs("Which branch should continue?", "Branch"),
								},
							},
						],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "waiting_input",
			inputRequestId: expect.any(String),
			prompt: questionnaireText("Which branch should continue?", "Branch"),
				sourceRef: {
				tool_invocation_id: expect.any(String),
				tool_call_id: "call_input_request",
					tool_id: "tool:user.input_request",
				input_request_id: expect.any(String),
				},
		});
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
		]);
	});

	it("feeds invalid tool:user.input_request arguments back for correction", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createDeferredToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "valid_input_request_after_reask",
						match: {
							contains_text: "Tool input did not match schema",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_input_request_reasked",
									tool_id: "tool:user.input_request",
									arguments_json: questionnaireArgs("Choose staging or production.", "Environment"),
								},
							},
						],
					},
					{
						script_id: "invalid_input_request_args",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_input_request_invalid",
									tool_id: "tool:user.input_request",
									arguments_json: { prompt: 3 },
								},
							},
						],
					},
				],
			}),
			persistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "waiting_input",
			inputRequestId: expect.any(String),
			prompt: questionnaireText("Choose staging or production.", "Environment"),
			sourceRef: {
				tool_call_id: "call_input_request_reasked",
				tool_id: "tool:user.input_request",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.progress",
			"model.model_call.progress",
			"model.model_call.completed",
			"model.model_call.started",
			"model.model_call.progress",
			"model.model_call.progress",
			"model.model_call.completed",
		]);
		const requestTexts = persistence.events
			.filter((event) => event.event_type === "model.model_call.started")
			.map((event) => JSON.stringify(event.request));
		expect(requestTexts).toHaveLength(2);
		expect(requestTexts[1]).toContain("Tool: tool:user.input_request");
		expect(requestTexts[1]).toContain(
			"Tool call id: call_input_request_invalid",
		);
		expect(requestTexts[1]).toContain("ok: false");
		expect(requestTexts[1]).toContain("Tool input did not match schema");
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
			"tools.tool_invocation.started",
		]);
	});

	it("allows multiple input-request corrections in the same Turn", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createDeferredToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" }, persistence,
			adapter: new FakeProviderAdapter({ scripts: [
				{ script_id: "corrected", match: { contains_text: "Tool call id: invalid_again" }, events: [
					{ kind: "tool_call_completed", tool_call: { tool_call_id: "corrected", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Choose a target.") } },
				] },
				{ script_id: "invalid_again", match: { contains_text: "Tool call id: invalid_initial" }, events: [
					{ kind: "tool_call_completed", tool_call: { tool_call_id: "invalid_again", tool_id: "tool:user.input_request", arguments_json: { prompt: 4 } } },
				] },
				{ script_id: "invalid_initial", events: [
					{ kind: "tool_call_completed", tool_call: { tool_call_id: "invalid_initial", tool_id: "tool:user.input_request", arguments_json: { prompt: 3 } } },
				] },
			] }),
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: toolPersistence }),
		});
		expect(await runner.runAINodeTurn(turnInput())).toMatchObject({ kind: "waiting_input", prompt: questionnaireText("Choose a target.") });
		const requests = persistence.events.filter(event => event.event_type === "model.model_call.started");
		expect(requests).toHaveLength(3);
		expect(JSON.stringify(requests[2])).toContain("invalid_initial");
		expect(JSON.stringify(requests[2])).toContain("invalid_again");
		expect(toolPersistence.events.map(event => event.event_type)).toEqual([
			"tools.tool_invocation.started", "tools.tool_invocation.invalid", "tools.tool_invocation.started", "tools.tool_invocation.invalid", "tools.tool_invocation.started",
		]);
	});

	it("renders answered tool:user.input_request input into a resumed ModelRequest", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_input_response",
						match: { contains_text: "Model text:\nstaging" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_after_input",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Deploy to staging.",
									},
								},
							},
						],
					},
				],
			}),
			persistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(
			turnInput(
				{},
				{
					turnId: "turn_original_input_request",
					resumedInputResponse: {
						inputRequestId: "input_request_tool",
						answerText: "staging",
						prompt: "Choose a deployment target.",
						answerLabel: "Target",
						responseMessageId: "message_input_response",
						toolInvocationId: "tool_invocation_request",
						modelToolCallId: "call_input_request",
						requestModelCallId: "model_call_request",
					},
				},
			),
		);

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Deploy to staging.",
		});
		const requestText = JSON.stringify(persistence.events[0]?.request);
		expect(requestText).toContain('"kind":"tool_result"');
		expect(requestText).toContain("Tool: tool:user.input_request");
		expect(requestText).toContain("Tool call id: call_input_request");
		expect(requestText).toContain("user.input_response");
		expect(requestText).toContain("input_request_tool");
		expect(requestText).toContain("Model text:\\nstaging");
		expect(requestText).toContain("turn_original_input_request");
	});

	it("fails input_request when normalized deferred persistence is unavailable", async () => {
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "input_request_denied",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_input_request_denied",
									tool_id: "tool:user.input_request",
									arguments_json: questionnaireArgs("Should not wait?"),
								},
							},
						],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "failed",
			diagnostics: [{ code: "input_request_persistence_unavailable" }],
		});
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("denies fabricated tool:user.input_request calls hidden by policy", async () => {
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_no_mutating_tools",
				profile: "custom",
				tools: { mutating: "deny" },
			},
			now: () => "2026-05-16T05:00:00.000Z",
		}).effectivePolicy;
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{ script_id: "reply_after_denial", match: { contains_text: "Tool call id: call_hidden_input_request" }, events: [{ kind: "text_delta", text: "I need a permitted way to continue." }] },
					{
						script_id: "hidden_input_request",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_hidden_input_request",
									tool_id: "tool:user.input_request",
									arguments_json: questionnaireArgs("Hidden wait?"),
								},
							},
						],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(
			turnInput(
				{},
				{
					effectivePolicy: policy,
				},
			),
		);

		expect(result).toMatchObject({
			kind: "waiting_interaction",
		});
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.denied",
		]);
	});
});

function createDeferredToolInvocationPersistence() {
	return Object.assign(createInMemoryToolInvocationPersistence(), {
		supportsDeferredCompletion: true as const,
	});
}
