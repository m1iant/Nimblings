import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { createAINodeTurnRunner } from "../../../../../turnLoop";
import { contextToolResultBatch, estimateModelRequestInputTokens } from "../../../../../modelContext";
import { toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";
import {
	sortedJson,
	type EffectiveAbilityPolicy,
	type JsonValue,
	outputReserveTokens,
	resolveModelLimits,
	toolOutputByteLimit,
} from "../../../../../core";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import {
	type ModelRequest,
} from "../../../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderScript,
} from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import {
	createFileSystemToolHandlers,
	createFrameworkToolHandlers,
	createWebSearchToolHandler,
	createToolInvocationService,
	createToolRegistry,
	SHELL_EXEC_TOOL_ID,
	type ShellExecInput,
	type ToolHandler,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";
import { fakeShellExecHandler } from "../../../../support/fixtures/tools/fakeShell";

describe("conversations: AINode tool execution", () => {
	it("keeps all latest AINode sibling results under context pressure without repeating tool execution", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		let executions = 0;
		const handler = identityEchoToolHandler();
		handler.execute = () => { executions++; return { ok: true, modelText: "x".repeat(60_000), summary: `Observed ${executions}` }; };
		const calls = Array.from({ length: 7 }, (_, index) => ({ tool_call_id: `fresh_${index}`, tool_id: handler.spec.tool_id, arguments_json: {},
			provider_metadata: { provider_call_id: `fresh_${index}`, provider_tool_name: "identity_echo" } }));
		const observed: ModelRequest[] = [];
		const fake = new FakeProviderAdapter({ scripts: [
			{ script_id: "finished", match: { contains_text: "Tool call id: fresh_6" }, events: [{ kind: "tool_call_completed", tool_call: { tool_call_id: "done", tool_id: "tool:ai_node.complete", arguments_json: { text: "Done." } } }] },
			{ script_id: "batch", events: calls.map((toolCall) => ({ kind: "tool_call_completed" as const, tool_call: toolCall })) },
		] });
		// A window the seven results cannot share even after each is cut to the per-result cap: real pressure, so the
		// fresh batch must be narrowed together (and never re-executed) instead of merely capped.
		const modelLimits = { deterministic: { context_window: 64_000, max_output_tokens: 8_192 } };
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" }, persistence, modelLimits,
			adapter: { id: "fake", capabilities: (model) => fake.capabilities(model), stream(input) { observed.push(input.request); return fake.stream(input); } },
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry([...createFrameworkToolHandlers(), handler]), persistence: toolPersistence }),
		});
		expect(await runner.runAINodeTurn(turnInput())).toMatchObject({ kind: "completed" });
		const requests = persistence.events.filter((event) => event.event_type === "model.model_call.started");
		expect(requests).toHaveLength(2);
		const followup = observed[1];
		if (!followup) throw new Error("Missing followup request");
		const delivered = followup.input.filter((item) => item.tool_result);
		expect(delivered.map((item) => item.tool_result?.toolCallId)).toEqual(calls.map((call) => call.tool_call_id));
		// The final provider request contains no internal compaction metadata.
		expect(delivered.map(contextToolResultBatch)).toEqual(Array(7).fill(undefined));
		// Each result is shortened to this model's per-result cap (what the provider receives), and the whole
		// request fits the model's window with its output reserve (RUNTIME-TOOL-RESULT-PROJECTION-20261019).
		const limits = resolveModelLimits(followup.model, modelLimits);
		expect(limits.context_window).toBe(64_000);
		for (const item of delivered)
			expect(toolResultProviderBytes(item.tool_result as Parameters<typeof toolResultProviderBytes>[0], item)).toBeLessThanOrEqual(toolOutputByteLimit(limits));
		// Seven capped results would not fit this window: they were narrowed below the cap, all still present.
		expect(delivered.every((item) => toolResultProviderBytes(item.tool_result as Parameters<typeof toolResultProviderBytes>[0], item) < toolOutputByteLimit(limits))).toBe(true);
		expect(estimateModelRequestInputTokens(followup) + outputReserveTokens(limits, followup.inference?.max_tokens)).toBeLessThanOrEqual(limits.context_window);
		expect(executions).toBe(7);
	});

	it("completes workflow AINodes from tool:ai_node.complete", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Workflow handoff from model.",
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
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Workflow handoff from model.",
			sourceRef: {
				model_call_id: "model_call_turn",
				operation_id: "operation_turn",
				tool_invocation_id: expect.any(String),
				tool_call_id: "call_complete",
				tool_id: "tool:ai_node.complete",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.progress",
			"model.model_call.progress",
			"model.model_call.completed",
		]);
		expect(JSON.stringify(persistence.events[0]?.request)).toContain(
			"tool:ai_node.complete",
		);
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(toolPersistence.events[1]).toMatchObject({
			payload: {
				outcome: "success",
			},
			result: {
				structured: {
					kind: "ai_node.complete",
					text: "Workflow handoff from model.",
				},
			},
		});
	});

	it("retains whole-batch rejection when resuming only the final pending completion call", async () => {
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const persistence = createInMemoryModelCallPersistence();
		const premature = { tool_call_id: "pending_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "Must not finish yet." } };
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" }, persistence,
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "after_recovery", match: { contains_text: "Tool call id: pending_complete" }, events: [
				{ kind: "tool_call_completed", tool_call: { tool_call_id: "corrected_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "Corrected completion." } } },
			] }] }),
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: toolPersistence }),
		});
		const input = turnInput();
		input.context.recoveredModelResponse = {
			modelCallId: input.context.modelCallId!,
			response: { status: "completed", stop_reason: "tool_calls", tool_calls: [
				{ tool_call_id: "already_rejected_spawn", tool_id: "tool:agent.spawn", arguments_json: {} }, premature,
			] },
			pendingToolCalls: [premature],
		};
		expect(await runner.runAINodeTurn(input)).toMatchObject({ kind: "completed", resultText: "Corrected completion." });
		expect(toolPersistence.events.map(event => event.event_type)).toEqual([
			"tools.tool_invocation.started", "tools.tool_invocation.invalid", "tools.tool_invocation.started", "tools.tool_invocation.completed",
		]);
		expect(toolPersistence.events[1]).toMatchObject({ result: { ok: false, error: { code: "agent_spawn_mixed_batch_invalid" } } });
		expect(persistence.events.filter(event => event.event_type === "model.model_call.started")).toHaveLength(1);
	});

	it.each(["complete", "fail"] as const)("returns malformed ai_node.%s arguments to the model for correction", async (operation) => {
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" }, persistence,
			adapter: new FakeProviderAdapter({ scripts: [
				{ script_id: "corrected", match: { contains_text: "Tool call id: malformed" }, events: [
					{ kind: "tool_call_completed", tool_call: { tool_call_id: "corrected", tool_id: "tool:ai_node.complete", arguments_json: { text: "Done after correction." } } },
				] },
				{ script_id: "invalid", events: [
					{ kind: "tool_call_completed", tool_call: { tool_call_id: "malformed", tool_id: `tool:ai_node.${operation}`, arguments_json: operation === "complete" ? { text: 3 } : { reason: 3 } } },
				] },
			] }),
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: toolPersistence }),
		});
		expect(await runner.runAINodeTurn(turnInput())).toMatchObject({ kind: "completed", resultText: "Done after correction." });
		expect(toolPersistence.events.map(event => event.event_type)).toEqual([
			"tools.tool_invocation.started", "tools.tool_invocation.invalid", "tools.tool_invocation.started", "tools.tool_invocation.completed",
		]);
		const requests = persistence.events.filter(event => event.event_type === "model.model_call.started");
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1])).toContain("Tool input did not match schema");
		expect(JSON.stringify(requests[1])).toContain("malformed");
	});

	it("includes registered non-framework tools in the AINode ability layer", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_with_file_tools_visible",
						match: { provenance: { turn_id: "turn_1" } },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Workflow handoff from model.",
									},
								},
							},
						],
					},
				],
			}),
			persistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry([
					...createFrameworkToolHandlers(),
					...createFileSystemToolHandlers({ defaultCwd: "/workspace" }),
				]),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Workflow handoff from model.",
		});
		const request = persistence.events[0]?.request as ModelRequest;
		expect(request.tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "tool:file.read",
					display_name: "Read File",
					description: expect.stringContaining(
						"Read UTF-8 text, capped at 64 KiB and 2000 lines per read",
					),
				}),
				expect.objectContaining({ id: "tool:search.glob" }),
				expect.objectContaining({ id: "tool:search.grep" }),
		]),
		);
		expect(
			request.input.find((item) => item.layer === "policy_filtered_abilities")?.text,
		).toBe("");
	});

	it("lists Web search as an ordinary tool the program runs, for every AINode provider", async () => {
		const runForProvider = async (providerId: "openai" | "anthropic") => {
			const persistence = createInMemoryModelCallPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: providerId, model_id: "fixture-model" },
				adapter: new FakeProviderAdapter({
					id: providerId,
					scripts: [
						{
							script_id: `hosted_web_${providerId}`,
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: `complete_${providerId}`,
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text: `${providerId} complete`,
										},
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						createWebSearchToolHandler({ backend: { async search() { return { backend: "fixture", results: [] }; } } }),
					]),
					persistence: createInMemoryToolInvocationPersistence(),
				}),
			});
			await runner.runAINodeTurn(turnInput());
			return persistence.events[0]?.request as ModelRequest | undefined;
		};

		for (const providerId of ["openai", "anthropic"] as const) {
			const search = (await runForProvider(providerId))?.tools?.find((tool) => tool.id === "tool:web.search");
			expect(search).toBeDefined();
			expect(search?.provider_execution).toBeUndefined();
		}
	});

	it("preserves executable ToolSpec metadata in the model-visible ability layer", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_with_identity_tool_metadata",
						match: { provenance: { turn_id: "turn_1" } },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_identity_metadata",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Metadata preserved.",
									},
								},
							},
						],
					},
				],
			}),
			persistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry([
					...createFrameworkToolHandlers(),
					identityEchoToolHandler(),
				]),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Metadata preserved.",
		});
		const request = persistence.events.find(
			(event) => event.event_type === "model.model_call.started",
		)?.request as ModelRequest | undefined;
		const identityTool = request?.tools?.find(
			(tool) => tool.id === "tool:identity.echo",
		);
		expect(identityTool).toMatchObject({
			id: "tool:identity.echo",
			display_name: "Identity Echo",
			manual: "Use identity echo for metadata proof.",
			namespace: "identity",
			spec_version: 7,
			phase: "phase2",
			annotations: {
				read_only: true,
				parallel_safe: true,
			},
		});
		expect(
			request?.input.find((item) => item.layer === "policy_filtered_abilities")?.text,
		).toBe("");
	});

	it("dispatches a non-Shell tool unchanged under a capped Shell policy", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "nimblings-ai-node-tools-"));
		try {
			writeFileSync(join(tempRoot, "notes.txt"), "alpha\n", "utf8");
			const persistence = createInMemoryModelCallPersistence();
			const toolPersistence = createInMemoryToolInvocationPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_after_file_read",
							match: { contains_text: "Tool call id: call_file_read" },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_complete_after_file",
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text: "Read alpha.",
										},
									},
								},
							],
						},
						{
							script_id: "read_file",
							match: { provenance: { turn_id: "turn_1" } },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read",
										tool_id: "tool:file.read",
										arguments_json: { path: "notes.txt" },
									},
								},
								{
									kind: "completed",
									response_patch: {
										provider_metadata: {
											provider_response_id: "resp_file_read",
										},
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createFileSystemToolHandlers({ defaultCwd: tempRoot }),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput({}, { effectivePolicy: exactShellEffectivePolicy() }),
			);

			expect(result).toMatchObject({
				kind: "completed",
				resultText: "Read alpha.",
				sourceRef: {
					model_call_id: "model_call_turn_tool_1",
					operation_id: "operation_turn_tool_1",
					tool_call_id: "call_complete_after_file",
					tool_id: "tool:ai_node.complete",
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
			expect(requestTexts[0]).toContain("tool:file.read");
			expect(requestTexts[1]).toContain("Tool: tool:file.read");
			expect(requestTexts[1]).toContain("Tool call id: call_file_read");
			expect(requestTexts[1]).toContain("Model text:\\nTool execution:");
			expect(requestTexts[1]).toContain("\\nalpha\\n");
			const nextRequest = persistence.events.filter(
				(event) => event.event_type === "model.model_call.started",
			)[1]?.request as ModelRequest | undefined;
			expect(
				nextRequest?.input.find(
					(item) => item.tool_result?.toolCallId === "call_file_read",
				)?.tool_result,
			).toMatchObject({
				toolId: "tool:file.read",
				structured: { preview: "alpha\n", range: { start_byte: 0, end_byte: 6 } },
			});
			expect(requestTexts[1]).toContain("provider_response_id");
			expect(requestTexts[1]).toContain("resp_file_read");
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
			expect(toolPersistence.events[0]).toMatchObject({
				provenance: { model_call_id: "model_call_turn" },
				payload: { model_tool_call_id: "call_file_read" },
			});
			expect(toolPersistence.events[2]).toMatchObject({
				provenance: { model_call_id: "model_call_turn_tool_1" },
				payload: { model_tool_call_id: "call_complete_after_file" },
			});
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("executes an exactly allowed Shell call and feeds its real result into the next ModelRequest", async () => {
		const run = await runInstrumentedShellCall({
			toolCallId: "call_shell_exact",
			handoffText: "Exact Shell call completed.",
			argumentsJson: {
				command: "bun run build",
				cwd: "gallery",
				timeout_ms: 120_000,
				output_limit: {
					max_stdout_bytes: 131_072,
					max_stderr_bytes: 131_072,
				},
			},
		});

		expect(run.result).toMatchObject({
			kind: "completed",
			resultText: "Exact Shell call completed.",
			sourceRef: {
				model_call_id: "model_call_turn_tool_1",
			},
		});
		expect(run.executionCount).toBe(1);
		expect(run.executionInputs).toEqual([
			expect.objectContaining({
				timeout_ms: 120_000,
				output_limit: {
					max_stdout_bytes: 131_072,
					max_stderr_bytes: 131_072,
				},
			}),
		]);
		expect(
			run.modelPersistence.events
				.filter((event) => event.event_type === "model.model_call.started")
				.map((event) => JSON.stringify(event.request)),
		).toEqual([
			expect.stringContaining(SHELL_EXEC_TOOL_ID),
			expect.stringContaining("instrumented exact Shell result"),
		]);
		expect(run.toolPersistence.events[0]).toMatchObject({
			event_type: "tools.tool_invocation.started",
			provenance: { model_call_id: "model_call_turn" },
			payload: {
				tool_id: SHELL_EXEC_TOOL_ID,
				model_tool_call_id: "call_shell_exact",
			},
		});
		expect(run.toolPersistence.events[1]).toMatchObject({
			event_type: "tools.tool_invocation.completed",
			provenance: { model_call_id: "model_call_turn" },
			payload: { outcome: "success" },
		});
	});

	it("derives omitted Shell output limits from a smaller policy cap without rewriting persisted input", async () => {
		const argumentsJson = {
			command: "bun run build",
			cwd: "gallery",
			mode: "foreground",
		} satisfies JsonValue;
		const run = await runInstrumentedShellCall({
			toolCallId: "call_shell_defaulted_timeout",
			handoffText: "Defaulted Shell call completed.",
			argumentsJson,
			effectivePolicy: exactShellEffectivePolicy(32_768),
		});

		expect(run.result).toMatchObject({
			kind: "completed",
			resultText: "Defaulted Shell call completed.",
		});
		expect(run.executionCount).toBe(1);
		expect(run.executionInputs).toEqual([
			expect.objectContaining({
				command: "bun run build",
				cwd: "gallery",
				mode: "foreground",
				timeout_ms: 120_000,
				output_limit: {
					max_stdout_bytes: 32_768,
					max_stderr_bytes: 32_768,
				},
			}),
		]);
		expect(run.toolPersistence.events[0]).toMatchObject({
			event_type: "tools.tool_invocation.started",
			request_identity: { input: argumentsJson },
		});
		expect(
			run.toolPersistence.events[0]?.request_identity?.input,
		).not.toHaveProperty("timeout_ms");
		expect(
			run.toolPersistence.events[0]?.request_identity?.input,
		).not.toHaveProperty("output_limit");
		const requests = run.modelPersistence.events.filter(
			(event) => event.event_type === "model.model_call.started",
		);
		expect(requests).toHaveLength(2);
		const followup = requests[1]?.request as {
			input: Array<{
				kind: string;
				tool_result?: { toolArguments?: JsonValue };
			}>;
		};
		const toolResults = followup.input.filter(
			(item) => item.kind === "tool_result",
		);
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]).toMatchObject({
			tool_result: { toolArguments: argumentsJson },
		});
		expect(JSON.stringify(toolResults[0])).toContain(
			"instrumented exact Shell result",
		);
	});

	it.each([
		[
			"stdout explicit",
			{ max_stdout_bytes: 12_000 },
			{ max_stdout_bytes: 12_000, max_stderr_bytes: 32_768 },
		],
		[
			"stderr explicit",
			{ max_stderr_bytes: 14_000 },
			{ max_stdout_bytes: 32_768, max_stderr_bytes: 14_000 },
		],
	] as const)(
		"preserves %s and derives only the omitted peer",
		async (label, outputLimit, expected) => {
			const argumentsJson = {
				command: "bun run build",
				cwd: "gallery",
				output_limit: outputLimit,
			} satisfies JsonValue;
			const run = await runInstrumentedShellCall({
				toolCallId: `call_shell_${label.replaceAll(" ", "_")}`,
				handoffText: `${label} completed.`,
				argumentsJson,
				effectivePolicy: exactShellEffectivePolicy(32_768),
			});

			expect(run.executionCount).toBe(1);
			expect(run.executionInputs[0]?.output_limit).toEqual(expected);
			expect(run.toolPersistence.events[0]).toMatchObject({
				request_identity: { input: argumentsJson },
			});
		},
	);

	it("keeps the actual AINode Shell schema optional, closed, and policy-free", async () => {
		const run = await runInstrumentedShellCall({
			toolCallId: "call_shell_visible_schema",
			handoffText: "Visible schema checked.",
			argumentsJson: { command: "bun run build", cwd: "gallery" },
			effectivePolicy: exactShellEffectivePolicy(32_768),
		});
		const request = run.modelPersistence.events.find(
			(event) => event.event_type === "model.model_call.started",
		)?.request as { tools?: Array<{ id: string; input_schema: JsonValue }> };
		const schema = request.tools?.find(
			(tool) => tool.id === SHELL_EXEC_TOOL_ID,
		)?.input_schema;

		expect(schema).toMatchObject({
			type: "object",
			required: ["command"],
			additionalProperties: false,
			properties: {
				output_limit: {
					type: "object",
					properties: {
						max_stdout_bytes: { type: "integer" },
						max_stderr_bytes: { type: "integer" },
					},
					additionalProperties: false,
				},
			},
		});
		const schemaText = sortedJson(schema ?? null);
		expect(schemaText).not.toContain("maximum");
		// No JSON Schema default keyword (a description may say "by default").
		expect(schemaText).not.toContain('"default"');
		expect(schemaText).not.toContain("32768");
		expect(createHash("sha256").update(`${schemaText}\n`).digest("hex")).toBe(
			"e15dd757c855d0eaedb04324892e6d8ac11664336bd14a64dc6c6fc6a38dbb50",
		);
	});

	it.each<{
		label: string;
		argumentsJson: JsonValue;
		effectivePolicy?: EffectiveAbilityPolicy;
	}>([
		{
			label: "wrong command",
			argumentsJson: {
				command: "bun test",
				cwd: "gallery",
				timeout_ms: 120_000,
			},
		},
		{
			label: "wrong cwd",
			argumentsJson: {
				command: "bun run build",
				cwd: "elsewhere",
				timeout_ms: 120_000,
			},
		},
		{
			label: "omitted restrictive cwd",
			argumentsJson: {
				command: "bun run build",
				timeout_ms: 120_000,
			},
		},
		{
			label: "excessive timeout",
			argumentsJson: {
				command: "bun run build",
				cwd: "gallery",
				timeout_ms: 120_001,
			},
		},
		{
			label: "excessive stdout limit",
			argumentsJson: {
				command: "bun run build",
				cwd: "gallery",
				timeout_ms: 120_000,
				output_limit: { max_stdout_bytes: 131_073 },
			},
		},
		{
			label: "excessive stderr limit",
			argumentsJson: {
				command: "bun run build",
				cwd: "gallery",
				timeout_ms: 120_000,
				output_limit: { max_stderr_bytes: 131_073 },
			},
		},
	])(
		"durably denies Shell for $label without calling its handler",
		async ({ label, argumentsJson, effectivePolicy }) => {
			const toolCallId = `call_shell_denied_${label.replaceAll(" ", "_")}`;
			const run = await runInstrumentedShellCall({
				toolCallId,
				argumentsJson,
				handoffText: `Observed denial for ${label}.`,
				effectivePolicy,
			});

			expect(run.result).toMatchObject({
				kind: "completed",
				resultText: `Observed denial for ${label}.`,
			});
			expect(run.executionCount).toBe(0);
			expect(run.toolPersistence.events[0]).toMatchObject({
				event_type: "tools.tool_invocation.started",
				provenance: { model_call_id: "model_call_turn" },
				payload: {
					tool_id: SHELL_EXEC_TOOL_ID,
					model_tool_call_id: toolCallId,
				},
			});
			expect(run.toolPersistence.events[1]).toMatchObject({
				event_type: "tools.tool_invocation.denied",
				provenance: { model_call_id: "model_call_turn" },
				payload: {
					outcome: "denied",
					error: { code: "shell_command_denied" },
				},
			});
		},
	);

	it.each([
		[
			"zero timeout",
			{ command: "bun run build", cwd: "gallery", timeout_ms: 0 },
		],
		[
			"zero output limit",
			{
				command: "bun run build",
				cwd: "gallery",
				output_limit: { max_stdout_bytes: 0 },
			},
		],
		[
			"fractional output limit",
			{
				command: "bun run build",
				cwd: "gallery",
				output_limit: { max_stderr_bytes: 1.5 },
			},
		],
		[
			"extra outer key",
			{ command: "bun run build", cwd: "gallery", surprise: true },
		],
		[
			"extra nested key",
			{
				command: "bun run build",
				cwd: "gallery",
				output_limit: { surprise: 1 },
			},
		],
		[
			"non-object output limit",
			{ command: "bun run build", cwd: "gallery", output_limit: 32_768 },
		],
		["missing command", { cwd: "gallery" }],
	] satisfies ReadonlyArray<readonly [string, JsonValue]>)(
		"keeps malformed Shell arguments on the ordinary invalid path: %s",
		async (label, argumentsJson) => {
			const run = await runInstrumentedShellCall({
				toolCallId: `call_shell_invalid_${label.replaceAll(" ", "_")}`,
				handoffText: "Malformed Shell stayed invalid.",
				argumentsJson,
			});

			expect(run.result).toMatchObject({
				kind: "completed",
				resultText: "Malformed Shell stayed invalid.",
			});
			expect(run.executionCount).toBe(0);
			expect(run.toolPersistence.events[0]).toMatchObject({
				event_type: "tools.tool_invocation.started",
				payload: {
					tool_id: SHELL_EXEC_TOOL_ID,
					model_tool_call_id: `call_shell_invalid_${label.replaceAll(" ", "_")}`,
				},
			});
			expect(run.toolPersistence.events[1]).toMatchObject({
				event_type: "tools.tool_invocation.invalid",
				payload: {
					outcome: "invalid",
					error: { code: expect.stringContaining("invalid") },
				},
			});
		},
	);

	it.each([
		{ count: 6, runtimeLimits: { maxModelCallsPerTurn: 7, maxToolInvocationsPerTurn: 7 } },
		{ count: 35, runtimeLimits: undefined },
		{ count: 35, runtimeLimits: { maxModelCallsPerTurn: null, maxToolInvocationsPerTurn: null } },
	])("completes $count successful tool calls with optional authored budgets $runtimeLimits", async ({ count, runtimeLimits }) => {
		const modelPersistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const scripts: FakeProviderScript[] = [
			{
				script_id: "complete_after_identity_calls",
				match: { contains_text: `Tool call id: call_identity_${count}` },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_complete_after_identity",
							tool_id: "tool:ai_node.complete",
							arguments_json: {
								text: `Completed after ${count} tool calls.`,
							},
						},
					},
				],
			},
			...Array.from({ length: count - 1 }, (_, index) => count - index).map(
				(step): FakeProviderScript => ({
					script_id: `identity_call_${step}`,
					match: { contains_text: `Tool call id: call_identity_${step - 1}` },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: `call_identity_${step}`,
								tool_id: "tool:identity.echo",
								arguments_json: {},
							},
						},
					],
				}),
			),
			{
				script_id: "identity_call_1",
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_identity_1",
							tool_id: "tool:identity.echo",
							arguments_json: {},
						},
					},
				],
			},
		];
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts }),
			persistence: modelPersistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry([
					...createFrameworkToolHandlers(),
					identityEchoToolHandler(),
				]),
				persistence: toolPersistence,
			}),
		});

		const result = await runner.runAINodeTurn(
			turnInput(
				{},
				{
					runtimeLimits,
				},
			),
		);

		expect(result).toMatchObject({
			kind: "completed",
			resultText: `Completed after ${count} tool calls.`,
			sourceRef: {
				model_call_id: `model_call_turn_tool_${count}`,
				operation_id: `operation_turn_tool_${count}`,
				tool_call_id: "call_complete_after_identity",
				tool_id: "tool:ai_node.complete",
			},
		});
		expect(
			modelPersistence.events.filter(
				(event) => event.event_type === "model.model_call.started",
			),
		).toHaveLength(count + 1);
		const startedToolEvents = toolPersistence.events.filter(
			(event) => event.event_type === "tools.tool_invocation.started",
		);
		const expectedToolCallIds = [
			...Array.from({ length: count }, (_, index) => `call_identity_${index + 1}`),
			"call_complete_after_identity",
		];
		expect(startedToolEvents).toHaveLength(expectedToolCallIds.length);
		for (const [index, toolCallId] of expectedToolCallIds.entries()) {
			expect(startedToolEvents[index]).toMatchObject({
				payload: { model_tool_call_id: toolCallId },
			});
		}
	});

	it("fails a turn before a second model call when maxModelCallsPerTurn is reached", async () => {
		const tempRoot = mkdtempSync(
			join(tmpdir(), "nimblings-ai-node-model-limit-"),
		);
		try {
			writeFileSync(join(tempRoot, "notes.txt"), "alpha\n", "utf8");
			const persistence = createInMemoryModelCallPersistence();
			const toolPersistence = createInMemoryToolInvocationPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_after_file_read",
							match: { contains_text: "Model text:\nalpha" },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_complete_after_file",
										tool_id: "tool:ai_node.complete",
										arguments_json: { text: "Read alpha." },
									},
								},
							],
						},
						{
							script_id: "read_file",
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read",
										tool_id: "tool:file.read",
										arguments_json: { path: "notes.txt" },
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createFileSystemToolHandlers({ defaultCwd: tempRoot }),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput({}, { runtimeLimits: { maxModelCallsPerTurn: 1 } }),
			);

			expect(result).toMatchObject({
				kind: "failed",
				diagnostics: [
					{
						code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
						path: "runtime_limits.max_model_calls_per_turn",
					},
				],
				sourceRef: {
					model_call_id: "model_call_turn_tool_1",
					operation_id: "operation_turn_tool_1",
				},
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"model.model_call.started",
				"model.model_call.progress",
				"model.model_call.progress",
				"model.model_call.completed",
			]);
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("fails a turn before dispatching more tools than maxToolInvocationsPerTurn", async () => {
		const tempRoot = mkdtempSync(
			join(tmpdir(), "nimblings-ai-node-tool-limit-"),
		);
		try {
			writeFileSync(join(tempRoot, "a.txt"), "alpha\n", "utf8");
			writeFileSync(join(tempRoot, "b.txt"), "beta\n", "utf8");
			const toolPersistence = createInMemoryToolInvocationPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "two_file_reads",
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read_a",
										tool_id: "tool:file.read",
										arguments_json: { path: "a.txt" },
									},
								},
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read_b",
										tool_id: "tool:file.read",
										arguments_json: { path: "b.txt" },
									},
								},
							],
						},
					],
				}),
				persistence: createInMemoryModelCallPersistence(),
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createFileSystemToolHandlers({ defaultCwd: tempRoot }),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput({}, { runtimeLimits: { maxToolInvocationsPerTurn: 1 } }),
			);

			expect(result).toMatchObject({
				kind: "failed",
				diagnostics: [
					{
						code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
						path: "runtime_limits.max_tool_invocations_per_turn",
					},
				],
				sourceRef: {
					model_call_id: "model_call_turn",
					operation_id: "operation_turn",
					tool_call_id: "call_file_read_b",
					tool_id: "tool:file.read",
				},
			});
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
			expect(toolPersistence.events[0]).toMatchObject({
				payload: { model_tool_call_id: "call_file_read_a" },
			});
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("feeds provider-malformed non-framework tool arguments back for repair", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "nimblings-ai-node-malformed-"));
		try {
			const persistence = createInMemoryModelCallPersistence();
			const toolPersistence = createInMemoryToolInvocationPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_after_malformed_tool_args",
							match: {
								contains_text: "Provider returned malformed JSON arguments",
							},
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_complete_after_malformed",
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text: "Repaired malformed tool arguments.",
										},
									},
								},
							],
						},
						{
							script_id: "malformed_file_read_args",
							match: { provenance: { turn_id: "turn_1" } },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read_malformed",
										tool_id: "tool:file.read",
										arguments_json: {
											kind: "provider_tool_arguments_malformed",
											provider_tool_name: "m_tool_file_read_example",
											parse_error: "Unexpected end of JSON input",
											arguments_text_preview: '{"path":',
											arguments_text_omitted: false,
										},
										provider_metadata: {
											provider_arguments_malformed: true,
											provider_arguments_parse_error:
												"Unexpected end of JSON input",
											provider_arguments_text_preview: '{"path":',
											provider_arguments_text_omitted: false,
										},
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createFileSystemToolHandlers({ defaultCwd: tempRoot }),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(turnInput());

			expect(result).toMatchObject({
				kind: "completed",
				resultText: "Repaired malformed tool arguments.",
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
			expect(requestTexts[1]).toContain("tool:file.read");
			expect(requestTexts[1]).toContain("call_file_read_malformed");
			expect(requestTexts[1]).toContain("provider_tool_arguments_malformed");
			expect(requestTexts[1]).toContain(
				"Provider returned malformed JSON arguments",
			);
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.invalid",
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
			expect(toolPersistence.events[1]).toMatchObject({
				payload: {
					outcome: "invalid",
					error: { code: "provider_tool_arguments_malformed" },
				},
			});
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("counts invalid non-framework tool calls against maxToolInvocationsPerTurn", async () => {
		const tempRoot = mkdtempSync(
			join(tmpdir(), "nimblings-ai-node-invalid-tool-limit-"),
		);
		try {
			const persistence = createInMemoryModelCallPersistence();
			const toolPersistence = createInMemoryToolInvocationPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_after_invalid_tool_limit",
							match: {
								contains_text: "Provider returned malformed JSON arguments",
							},
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_complete_after_invalid_limit",
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text: "Should be blocked by tool limit.",
										},
									},
								},
							],
						},
						{
							script_id: "malformed_file_read_before_limit",
							match: { provenance: { turn_id: "turn_1" } },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_file_read_invalid_for_limit",
										tool_id: "tool:file.read",
										arguments_json: {
											kind: "provider_tool_arguments_malformed",
											provider_tool_name: "m_tool_file_read_example",
											parse_error: "Unexpected end of JSON input",
											arguments_text_preview: '{"path":',
											arguments_text_omitted: false,
										},
										provider_metadata: {
											provider_arguments_malformed: true,
										},
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createFileSystemToolHandlers({ defaultCwd: tempRoot }),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput({}, { runtimeLimits: { maxToolInvocationsPerTurn: 1 } }),
			);

			expect(result).toMatchObject({
				kind: "failed",
				diagnostics: [
					{
						code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
						path: "runtime_limits.max_tool_invocations_per_turn",
					},
				],
				sourceRef: {
					model_call_id: "model_call_turn_tool_1",
					operation_id: "operation_turn_tool_1",
					tool_call_id: "call_complete_after_invalid_limit",
					tool_id: "tool:ai_node.complete",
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
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.invalid",
			]);
			expect(toolPersistence.events[1]).toMatchObject({
				payload: {
					outcome: "invalid",
					error: { code: "provider_tool_arguments_malformed" },
				},
			});
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});

function identityEchoToolHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:identity.echo",
			display_name: "Identity Echo",
			description: "Echo metadata identity.",
			manual: "Use identity echo for metadata proof.",
			spec_version: 7,
			namespace: "identity",
			phase: "phase2",
			input_schema: {
				type: "object",
				additionalProperties: false,
			},
			kind: "builtin",
			mutating: false,
			source: { component: "tools", ref: "identity.echo" },
			annotations: { read_only: true, parallel_safe: true },
		},
		execute() {
			return { ok: true, summary: "identity echo" };
		},
	};
}

async function runInstrumentedShellCall(input: {
	toolCallId: string;
	argumentsJson: JsonValue;
	handoffText: string;
	effectivePolicy?: EffectiveAbilityPolicy;
}) {
	const modelPersistence = createInMemoryModelCallPersistence();
	const toolPersistence = createInMemoryToolInvocationPersistence();
	const executionInputs: ShellExecInput[] = [];
	const runner = createAINodeTurnRunner({
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({
			scripts: [
				{
					script_id: `complete_after_${input.toolCallId}`,
					match: { contains_text: "Tool: tool:shell.exec" },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: `call_complete_${input.toolCallId}`,
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: input.handoffText },
							},
						},
					],
				},
				{
					script_id: input.toolCallId,
					match: { provenance: { turn_id: "turn_1" } },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: input.toolCallId,
								tool_id: SHELL_EXEC_TOOL_ID,
								arguments_json: input.argumentsJson,
							},
						},
					],
				},
			],
		}),
		persistence: modelPersistence,
		toolInvocationService: createToolInvocationService({
			registry: createToolRegistry([
				...createFrameworkToolHandlers(),
				instrumentedShellHandler(executionInputs),
			]),
			persistence: toolPersistence,
		}),
	});
	const result = await runner.runAINodeTurn(
		turnInput(
			{},
			{ effectivePolicy: input.effectivePolicy ?? exactShellEffectivePolicy() },
		),
	);
	return {
		result,
		modelPersistence,
		toolPersistence,
		executionCount: executionInputs.length,
		executionInputs,
	};
}

function exactShellEffectivePolicy(outputMaxBytes = 131_072) {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy: {
			id: "policy_ai_node_exact_shell",
			profile: "custom",
			shell: {
				enabled: true,
				cwd: { allow: ["gallery"] },
				commands: { allow: ["bun run build"] },
				timeout_ms: { max: 120_000 },
				output: { max_bytes: outputMaxBytes },
			},
		},
		now: () => "2026-07-25T00:00:00.000Z",
	}).effectivePolicy;
}

function instrumentedShellHandler(
	executionInputs: ShellExecInput[],
): ToolHandler<ShellExecInput> {
	const base = fakeShellExecHandler();
	return {
		...base,
		execute(input) {
			executionInputs.push(input);
			return {
				ok: true,
				summary: "instrumented exact Shell result",
				modelText: "instrumented exact Shell result",
			};
		},
	};
}
