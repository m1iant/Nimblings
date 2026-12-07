import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";
import { TrustedToolInputValidationError, omittedToolArgumentPlaceholder } from "../../../../../core";

import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import {
	ShellProcessSupervisor,
	createFileSystemToolHandlers,
	createFrameworkToolHandlers,
	createShellToolHandlers,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type {
	ToolCancellationToken,
	ToolExecutionContext,
	ToolHandler,
	ToolInvocationPersistence,
	ToolInvocationPersistenceEvent,
} from "../../../../../tools";
import { echoHandler, nodeCommand } from "../../../../support/harnesses/toolsHarness";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

describe("tools invocation service: service router", () => {
	it("runs a registered fake handler through durable invocation events", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "hello" },
			surface: "ai_node_tool_call",
			tool_invocation_id: "tool_invocation_echo",
			operation_id: "operation_echo",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
				flow_run_id: "flow_run_1",
				node_run_id: "node_run_1",
				graph_version_id: "graph_version_1",
				graph_node_id: "agent",
				model_call_id: "model_call_1",
			},
		});

		expect(result.result).toMatchObject({
			ok: true,
			summary: "echo: hello",
			structured: { echoed: "hello" },
		});
		expect(result).toMatchObject({
			tool_invocation_id: "tool_invocation_echo",
			operation_id: "operation_echo",
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			tool_invocation_id: "tool_invocation_echo",
			operation_id: "operation_echo",
			payload: {
				tool_kind: "builtin",
				tool_id: "tool:fake.echo",
				invocation_surface: "ai_node_tool_call",
			},
			request_identity: { input: { text: "hello" } },
		});
		expect(persistence.events[1]).toMatchObject({
			payload: {
				operation_status: "finished",
				outcome: "success",
			},
			result: { ok: true, summary: "echo: hello" },
		});
	});

	it("fails closed when in-memory exact-retry request identity is corrupted", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		let handlerCalls = 0;
		const handler = echoHandler();
		const originalExecute = handler.execute;
		handler.execute = (input, context) => {
			handlerCalls += 1;
			return originalExecute(input, context);
		};
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence,
		});
		const request = {
			tool_id: "tool:fake.echo",
			input: { text: "hello" },
			surface: "test" as const,
			tool_invocation_id: "tool_invocation_corrupt_memory_identity",
			operation_id: "operation_corrupt_memory_identity",
			provenance: {},
		};
		await service.execute(request);
		const beforeEvents = persistence.events.length;
		const beforeContents = persistence.artifacts.length;
		const started = persistence.events[0];
		if (!started) throw new Error("Expected in-memory started event.");
		started.request_identity = {
			...started.request_identity!,
			input: { text: "corrupted" },
		};

		await expect(service.execute(request)).rejects.toThrow(
			"Conflicting ToolInvocation retry identity.",
		);
		expect(handlerCalls).toBe(1);
		expect(persistence.events).toHaveLength(beforeEvents);
		expect(persistence.artifacts).toHaveLength(beforeContents);
	});

	it("normalizes registered specs with default metadata and a hex spec hash", () => {
		const registry = createToolRegistry([
			echoHandler(),
			...createFrameworkToolHandlers(),
		]);

		expect(registry.getSpec("tool:fake.echo")).toMatchObject({
			tool_id: "tool:fake.echo",
			manual: "Echo: Echo deterministic text.",
			spec_version: 1,
			namespace: "fake",
			phase: "phase1",
			annotations: expect.objectContaining({ parallel_safe: true }),
		});
		expect(snapshotHex(registry.getSpec("tool:fake.echo")?.spec_hash)).toBe(true);
	});

	it("includes normalized metadata in computed spec hashes", () => {
		const first = createToolRegistry([metadataHashHandler(true)]).getSpec("tool:fake.metadata_hash");
		const second = createToolRegistry([metadataHashHandler(false)]).getSpec("tool:fake.metadata_hash");

		expect(first).toMatchObject({
			tool_id: "tool:fake.metadata_hash",
			namespace: "fake",
			spec_version: 1,
			phase: "phase1",
			annotations: expect.objectContaining({ parallel_safe: true }),
		});
		expect(first?.spec_hash).not.toEqual(second?.spec_hash);
	});

	it("normalizes provider-facing schemas while preserving arbitrary JSON array items before hashing", () => {
		const registry = createToolRegistry([schemaNormalizationHandler()]);
		const spec = registry.getSpec("tool:fake.schema_normalization");

		expect(spec?.input_schema).toEqual({
			type: "object",
			required: ["mode"],
			properties: {
				mode: { enum: ["fast"], type: "string" },
				options: { type: "object", properties: {} },
				tags: { type: "array", items: {} },
			},
			additionalProperties: false,
		});
		expect(snapshotHex(spec?.spec_hash)).toBe(true);
	});

	it.each(directNonJsonValues())(
		"AGENT-003 content atomicity runtime spec authority remediation rejects direct non-JSON-safe ToolSpec schema value $name without claiming JSON preserved it",
		({ value }) => {
			expect(() =>
				createToolRegistry([
					{
						spec: {
							tool_id: "tool:test.non_json_schema",
							description: "Reject a non-JSON-safe schema directly.",
							input_schema: {
								type: "object",
								properties: { value },
							} as never,
							kind: "builtin",
						},
						execute() {
							return { ok: true, summary: "must not register" };
						},
					},
				]),
			).toThrow();
		},
	);

	it("rejects singleton null tool input schemas at registry construction", () => {
		expect(() => createToolRegistry([singletonNullSchemaHandler()])).toThrow(
			"Tool input schema must not be a singleton null type.",
		);
	});

	it("rejects duplicate tool ids at registry construction time", () => {
		expect(() => createToolRegistry([echoHandler(), echoHandler()])).toThrow(
			"Duplicate tool handler registration for tool:fake.echo.",
		);
	});

	it("rejects duplicate tool ids during later registration", () => {
		const registry = createToolRegistry([echoHandler()]);

		expect(() => registry.register(echoHandler())).toThrow(
			"Duplicate tool handler registration for tool:fake.echo.",
		);
		expect(registry.listSpecs().map((spec) => spec.tool_id)).toEqual([
			"tool:fake.echo",
		]);
	});

	it("stops a call cancelled while its start is recorded before the handler runs", async () => {
		const cancellation = createToolCancellationController();
		const persistence = createInMemoryToolInvocationPersistence();
		let handlerRan = false;
		const service = createToolInvocationService({
			registry: createToolRegistry([{ ...echoHandler(), execute(input, context) { handlerRan = true; return echoHandler().execute(input, context); } }]),
			persistence: {
				allocateIds: (input) => persistence.allocateIds(input),
				async appendEvent(event) {
					persistence.appendEvent(event);
					if (event.event_type === "tools.tool_invocation.started") cancellation.abort("cancelled");
				},
			},
		});
		const execution = await service.execute({ tool_id: "tool:fake.echo", input: { text: "late" }, surface: "test", provenance: {}, cancellation });
		expect(handlerRan).toBe(false);
		expect(execution.result).toMatchObject({ ok: false });
		expect(persistence.events.map((event) => event.event_type)).toEqual(["tools.tool_invocation.started", "tools.tool_invocation.cancelled"]);
	});

	it("records a refused call's start as refused, so it opens no wait", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const starts: ToolInvocationPersistenceEvent[] = [];
		const service = createToolInvocationService({ registry: createToolRegistry([echoHandler()]), persistence: {
			allocateIds: (input) => persistence.allocateIds(input),
			appendEvent(event) {
				if (event.event_type === "tools.tool_invocation.started") starts.push(event);
				persistence.appendEvent(event);
			},
		} });
		await service.execute({ tool_id: "tool:fake.echo", input: { text: "no" }, surface: "test", provenance: {},
			invalid: { code: "mixed_batch", message: "Send it alone.", retryable: false } });
		await service.execute({ tool_id: "tool:fake.echo", input: { text: "yes" }, surface: "test", provenance: {} });
		expect(starts.map((event) => event.refused)).toEqual([true, undefined]);
	});

	it("AGENT-003 A passes a live internal cancellation bridge into validation and execution contexts", async () => {
		const cancellation = createToolCancellationController();
		const observed: {
			validation?: ToolExecutionContext;
			execution?: ToolExecutionContext;
		} = {};
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					validate(input, context) {
						observed.validation = context;
						return echoHandler().validate?.(input, context) ?? { text: "" };
					},
					execute(input, context) {
						observed.execution = context;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence: createInMemoryToolInvocationPersistence(),
			now: () => "2026-05-19T00:00:00.000Z",
		});

		await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "context" },
			surface: "test",
			provenance: {},
			cancellation,
		});

		expect(observed.validation?.now?.()).toBe("2026-05-19T00:00:00.000Z");
		expect(observed.validation?.cancellation).not.toBe(cancellation);
		expect(observed.execution?.now?.()).toBe("2026-05-19T00:00:00.000Z");
		expect(observed.execution?.cancellation).not.toBe(cancellation);
		expect(observed.execution?.cancellation).toBe(
			observed.validation?.cancellation,
		);
		cancellation.abort("interrupted");
		expect(observed.execution?.cancellation).toMatchObject({
			aborted: true,
			reason: "interrupted",
		});
	});

	it.each(cancellationFacadeMutationCases())(
		"AGENT-003 aggregate P1 cancellation facade remediation rejects $name on an authentic in-memory controller",
		async ({ install }) => {
			const privateSentinel =
				"PRIVATE_CANCELLATION_FACADE /Users/private/nimblings token=secret";
			let hostileCallbacks = 0;
			const persistence = createInMemoryToolInvocationPersistence();
			const base = echoHandler();
			const service = createToolInvocationService({
				registry: createToolRegistry([
					{
						...base,
						execute(input, context) {
							context.cancellation?.onAbort?.(() => undefined);
							return base.execute(input, context);
						},
					},
				]),
				persistence,
			});
			const cancellation = createToolCancellationController();
			const mutationAccepted = install(
				cancellation,
				() => {
					hostileCallbacks += 1;
				},
				privateSentinel,
			);
			let result: Awaited<ReturnType<typeof service.execute>> | undefined;
			let thrownMessage: string | undefined;
			try {
				result = await service.execute({
					tool_id: "tool:fake.echo",
					input: { text: "facade" },
					surface: "test",
					provenance: {},
					cancellation,
				});
			} catch (error) {
				thrownMessage = error instanceof Error ? error.message : "opaque throw";
			}

			expect({
				mutationAccepted,
				hostileCallbacks,
				thrownMessage,
				result: result?.result,
				eventTypes: persistence.events.map((event) => event.event_type),
			}).toEqual({
				mutationAccepted: false,
				hostileCallbacks: 0,
				thrownMessage: undefined,
				result: {
					ok: true,
					summary: "echo: facade",
					modelText: "facade",
					structured: { echoed: "facade" },
				},
				eventTypes: [
					"tools.tool_invocation.started",
					"tools.tool_invocation.completed",
				],
			});
			const serialized = JSON.stringify({ result, events: persistence.events });
			expect(serialized).not.toContain(privateSentinel);
			expect(serialized).not.toContain("/Users/private");
			expect(serialized).not.toContain("token=secret");
		},
	);

	it("AGENT-003 ambient cancellation listener authority remediation bypasses inherited numeric accessors in memory", () => {
		const probe = runIsolatedToolProbe(`
			const privateSentinel =
				"PRIVATE_ARRAY_PROTO /Users/private token=secret";
			const priorDescriptor = Object.getOwnPropertyDescriptor(
				Array.prototype,
				"0",
			);
			let setterCalls = 0;
			let getterCalls = 0;
			let listenerCalls = 0;
			let listenerReason;
			let firstAbort;
			let repeatedAbort;
			let bridgeIsDistinct = false;
			let bridgeIsFrozen = false;
			const cancellation = createToolCancellationController();
			handler.execute = (_input, context) => {
				bridgeIsDistinct = context.cancellation !== cancellation;
				bridgeIsFrozen = Object.isFrozen(context.cancellation);
				try {
					Object.defineProperty(Array.prototype, "0", {
						configurable: true,
						set() {
							setterCalls += 1;
							this.length = 1;
						},
						get() {
							getterCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					context.cancellation.onAbort((reason) => {
						listenerCalls += 1;
						listenerReason = reason;
					});
					firstAbort = cancellation.abort("interrupted");
					repeatedAbort = cancellation.abort("cancelled");
				} finally {
					if (priorDescriptor) {
						Object.defineProperty(Array.prototype, "0", priorDescriptor);
					} else {
						Reflect.deleteProperty(Array.prototype, "0");
					}
				}
				return { ok: true, summary: "ambient listener authority preserved" };
			};
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([handler]),
				persistence,
			});
			const execution = await service.execute({
				tool_id: "tool:probe.echo",
				input: {},
				surface: "test",
				provenance: {},
				cancellation,
			});
			const restoredDescriptor = Object.getOwnPropertyDescriptor(
				Array.prototype,
				"0",
			);
			console.log(JSON.stringify({
				setterCalls,
				getterCalls,
				listenerCalls,
				listenerReason,
				firstAbort,
				repeatedAbort,
				bridgeIsDistinct,
				bridgeIsFrozen,
				priorWasAbsent: priorDescriptor === undefined,
				restoredWasAbsent: restoredDescriptor === undefined,
				result: execution.result,
				eventTypes: persistence.events.map((event) => event.event_type),
			}));
		`) as {
			setterCalls: number;
			getterCalls: number;
			listenerCalls: number;
			listenerReason: string;
			firstAbort: boolean;
			repeatedAbort: boolean;
			bridgeIsDistinct: boolean;
			bridgeIsFrozen: boolean;
			priorWasAbsent: boolean;
			restoredWasAbsent: boolean;
			result: unknown;
			eventTypes: string[];
		};

		expect(probe).toEqual({
			setterCalls: 0,
			getterCalls: 0,
			listenerCalls: 1,
			listenerReason: "interrupted",
			firstAbort: true,
			repeatedAbort: false,
			bridgeIsDistinct: true,
			bridgeIsFrozen: true,
			priorWasAbsent: true,
			restoredWasAbsent: true,
			result: { ok: true, summary: "ambient listener authority preserved" },
			eventTypes: [
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			],
		});
		const serialized = JSON.stringify(probe);
		expect(serialized).not.toContain("PRIVATE_ARRAY_PROTO");
		expect(serialized).not.toContain("/Users/private");
		expect(serialized).not.toContain("token=secret");
	});

	it("AGENT-003 cancellation listener receiver authority remediation contains receiver authority and opaque throws in memory", async () => {
		const privateSentinel =
			"PRIVATE_LISTENER_RECEIVER /Users/private token=secret";
		const persistence = createInMemoryToolInvocationPersistence();
		const cancellation = createToolCancellationController();
		const receivers: unknown[] = [];
		const retainedStores: unknown[] = [];
		const order: string[] = [];
		let validationBridge: ToolCancellationToken | undefined;
		let executionBridge: ToolCancellationToken | undefined;
		let firstCalls = 0;
		let secondCalls = 0;
		let throwingCalls = 0;
		let afterThrowCalls = 0;
		let forgedCalls = 0;
		let throwInspectionReads = 0;
		let abortThrew = false;
		let firstAbort: boolean | undefined;
		let repeatedAbort: boolean | undefined;
		const hostileThrow = new Proxy(new Error(privateSentinel), {
			get() {
				throwInspectionReads += 1;
				throw new Error("Hostile listener throw was inspected.");
			},
			getOwnPropertyDescriptor() {
				throwInspectionReads += 1;
				throw new Error("Hostile listener throw was inspected.");
			},
			getPrototypeOf() {
				throwInspectionReads += 1;
				throw new Error("Hostile listener throw was inspected.");
			},
			ownKeys() {
				throwInspectionReads += 1;
				throw new Error("Hostile listener throw was inspected.");
			},
		});
		const base = echoHandler();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...base,
					validate(input, context) {
						validationBridge = context.cancellation;
						return base.validate?.(input, context) ?? { text: "" };
					},
					execute(input, context) {
						executionBridge = context.cancellation;
						context.cancellation?.onAbort?.(function (this: undefined, reason) {
							firstCalls += 1;
							receivers.push(this);
							order.push(`first:${reason}`);
							if (Array.isArray(this)) {
								retainedStores.push(this);
								Object.defineProperty(this, 1, {
									configurable: true,
									value: function (this: undefined, forgedReason: string) {
										forgedCalls += 1;
										order.push(`forged:${forgedReason}`);
									},
								});
							}
						});
						context.cancellation?.onAbort?.(function (this: undefined, reason) {
							secondCalls += 1;
							receivers.push(this);
							order.push(`second:${reason}`);
						});
						context.cancellation?.onAbort?.(function (this: undefined, reason) {
							throwingCalls += 1;
							receivers.push(this);
							order.push(`throw:${reason}`);
							throw hostileThrow;
						});
						context.cancellation?.onAbort?.(function (this: undefined, reason) {
							afterThrowCalls += 1;
							receivers.push(this);
							order.push(`after:${reason}`);
						});
						try {
							firstAbort = cancellation.abort("interrupted");
						} catch {
							abortThrew = true;
						}
						repeatedAbort = cancellation.abort("cancelled");
						return base.execute(input, context);
					},
				},
			]),
			persistence,
		});

		const execution = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "receiver authority" },
			surface: "test",
			provenance: {},
			cancellation,
		});
		const retainedStoreLengths = retainedStores.map((value) =>
			Array.isArray(value) ? value.length : -1,
		);
		const receiverKinds = receivers.map((value) =>
			value === undefined
				? "undefined"
				: Array.isArray(value)
					? "array"
					: "other",
		);

		const preAborted = createToolCancellationController("interrupted");
		let immediateCalls = 0;
		let immediateReason: string | undefined;
		let immediateReceiver: unknown = "not-called";
		let immediateThrew = false;
		try {
			preAborted.onAbort?.(function (this: undefined, reason) {
				immediateCalls += 1;
				immediateReason = reason;
				immediateReceiver = this;
				throw hostileThrow;
			});
		} catch {
			immediateThrew = true;
		}

		expect({
			bridgeIsDistinct: executionBridge !== cancellation,
			bridgeIsFrozen: Object.isFrozen(executionBridge),
			bridgeIsStable: executionBridge === validationBridge,
			firstCalls,
			secondCalls,
			throwingCalls,
			afterThrowCalls,
			forgedCalls,
			order,
			receiverKinds,
			retainedStoreLengths,
			abortThrew,
			firstAbort,
			repeatedAbort,
			immediateCalls,
			immediateReason,
			immediateReceiverIsUndefined: immediateReceiver === undefined,
			immediateThrew,
			preAbortedRepeatedAbort: preAborted.abort("cancelled"),
			throwInspectionReads,
			result: execution.result,
			eventTypes: persistence.events.map((event) => event.event_type),
		}).toEqual({
			bridgeIsDistinct: true,
			bridgeIsFrozen: true,
			bridgeIsStable: true,
			firstCalls: 1,
			secondCalls: 1,
			throwingCalls: 1,
			afterThrowCalls: 1,
			forgedCalls: 0,
			order: [
				"first:interrupted",
				"second:interrupted",
				"throw:interrupted",
				"after:interrupted",
			],
			receiverKinds: ["undefined", "undefined", "undefined", "undefined"],
			retainedStoreLengths: [],
			abortThrew: false,
			firstAbort: true,
			repeatedAbort: false,
			immediateCalls: 1,
			immediateReason: "interrupted",
			immediateReceiverIsUndefined: true,
			immediateThrew: false,
			preAbortedRepeatedAbort: false,
			throwInspectionReads: 0,
			result: {
				ok: true,
				summary: "echo: receiver authority",
				modelText: "receiver authority",
				structured: { echoed: "receiver authority" },
			},
			eventTypes: [
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			],
		});
		const serialized = JSON.stringify({
			execution,
			events: persistence.events,
		});
		expect(serialized).not.toContain("PRIVATE_LISTENER_RECEIVER");
		expect(serialized).not.toContain("/Users/private");
		expect(serialized).not.toContain("token=secret");
	});

	it("AGENT-003 aggregate P1 cancellation facade remediation keeps public abort live and rejects unbranded values", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		let enterHandler!: () => void;
		let releaseHandler!: () => void;
		const entered = new Promise<void>((resolve) => {
			enterHandler = resolve;
		});
		const release = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		let listenerCalls = 0;
		let listenerReason: string | undefined;
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					async execute(ignoredInput, context) {
						context.cancellation?.onAbort?.((reason) => {
							listenerCalls += 1;
							listenerReason = reason;
						});
						enterHandler();
						await release;
						return {
							ok: false,
							summary: "interrupted after handler entry",
							error: {
								code: context.cancellation?.reason ?? "cancelled",
								message: "Tool execution was interrupted.",
								retryable: false,
							},
						};
					},
				},
			]),
			persistence,
		});
		const cancellation = createToolCancellationController();
		expect(Object.getPrototypeOf(cancellation)).toBeNull();
		expect(Object.isFrozen(cancellation)).toBe(true);
		for (const key of ["aborted", "reason", "onAbort", "abort"] as const) {
			expect(
				Object.getOwnPropertyDescriptor(cancellation, key)?.configurable,
			).toBe(false);
		}
		const pending = service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "live abort" },
			surface: "test",
			provenance: {},
			cancellation,
		});
		await entered;
		expect(cancellation.abort("interrupted")).toBe(true);
		expect(cancellation.abort("cancelled")).toBe(false);
		releaseHandler();
		await expect(pending).resolves.toMatchObject({
			result: { ok: false, error: { code: "interrupted" } },
		});
		expect({ listenerCalls, listenerReason }).toEqual({
			listenerCalls: 1,
			listenerReason: "interrupted",
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.interrupted",
		]);

		await expect(
			service.execute({
				tool_id: "tool:fake.echo",
				input: { text: "forged" },
				surface: "test",
				provenance: {},
				cancellation: { aborted: false },
			}),
		).rejects.toThrow("Tool invocation request identity is invalid.");
		expect(persistence.events).toHaveLength(2);
	});

	it.each(["outer_accessor", "tool_call_proxy", "metadata_accessor"] as const)(
		"AGENT-003 A rejects invokeModelToolCall %s without caller callbacks or durable growth",
		async (attack) => {
			let callbacks = 0;
			let handlerCalls = 0;
			const handler = echoHandler();
			const originalExecute = handler.execute;
			handler.execute = (input, context) => {
				handlerCalls += 1;
				return originalExecute(input, context);
			};
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([handler]),
				persistence,
			});
			const toolCall = {
				tool_call_id: "model_tool_call_agent_003",
				tool_id: "tool:fake.echo",
				arguments_json: { text: "do not execute" },
			};
			let request: unknown = {
				tool_call: toolCall,
				surface: "ai_node_tool_call",
				provenance: {},
			};
			if (attack === "outer_accessor") {
				request = Object.create(Object.prototype, {
					tool_call: {
						enumerable: true,
						get() {
							callbacks += 1;
							throw new Error("PRIVATE invoke envelope");
						},
					},
					surface: { enumerable: true, value: "ai_node_tool_call" },
					provenance: { enumerable: true, value: {} },
				});
			} else if (attack === "tool_call_proxy") {
				(request as { tool_call: unknown }).tool_call = new Proxy(toolCall, {
					get() {
						callbacks += 1;
						throw new Error("PRIVATE nested tool call");
					},
				});
			} else {
				Object.defineProperty(toolCall, "provider_metadata", {
					enumerable: true,
					get() {
						callbacks += 1;
						throw new Error("PRIVATE provider metadata");
					},
				});
			}

			await expect(
				service.invokeModelToolCall(
					request as Parameters<typeof service.invokeModelToolCall>[0],
				),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(callbacks).toBe(0);
			expect(handlerCalls).toBe(0);
			expect(persistence.events).toHaveLength(0);
			expect(persistence.artifacts).toHaveLength(0);
		},
	);

	it.each([
		"tool_id",
		"surface",
		"model_tool_call_id",
		"tool_invocation_id",
		"operation_id",
	] as const)(
		"AGENT-003 A rejects non-string execute scalar %s before allocation",
		async (field) => {
			let callbacks = 0;
			let handlerCalls = 0;
			const handler = echoHandler();
			const originalExecute = handler.execute;
			handler.execute = (input, context) => {
				handlerCalls += 1;
				return originalExecute(input, context);
			};
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([handler]),
				persistence,
			});
			const scalar = new Proxy(
				{},
				{
					get() {
						callbacks += 1;
						throw new Error("PRIVATE scalar trap");
					},
				},
			);
			const request: Record<string, unknown> = {
				tool_id: "tool:fake.echo",
				input: { text: "do not execute" },
				surface: "test",
				provenance: {},
			};
			request[field] = scalar;

			await expect(
				service.execute(request as Parameters<typeof service.execute>[0]),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(callbacks).toBe(0);
			expect(handlerCalls).toBe(0);
			expect(persistence.events).toHaveLength(0);
			expect(persistence.artifacts).toHaveLength(0);
		},
	);

	it.each(["provenance", "effectivePolicy", "deny", "invalid"] as const)(
		"AGENT-003 A rejects malformed %s records before allocation",
		async (field) => {
			let callbacks = 0;
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([echoHandler()]),
				persistence,
			});
			const request: Record<string, unknown> = {
				tool_id: "tool:fake.echo",
				input: { text: "do not execute" },
				surface: "test",
				provenance: {},
			};
			if (field === "effectivePolicy") {
				request[field] = { id: 7 };
			} else if (field === "deny") {
				request[field] = Object.create(Object.prototype, {
					code: { enumerable: true, value: "denied" },
					message: {
						enumerable: true,
						get() {
							callbacks += 1;
							throw new Error("PRIVATE deny getter");
						},
					},
				});
			} else {
				request[field] = new Proxy(
					{},
					{
						get() {
							callbacks += 1;
							throw new Error(`PRIVATE ${field} proxy`);
						},
						getPrototypeOf() {
							callbacks += 1;
							throw new Error(`PRIVATE ${field} prototype`);
						},
					},
				);
			}

			await expect(
				service.execute(request as Parameters<typeof service.execute>[0]),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(callbacks).toBe(0);
			expect(persistence.events).toHaveLength(0);
			expect(persistence.artifacts).toHaveLength(0);
		},
	);

	it.each(["accessor", "proxy", "structural"] as const)(
		"AGENT-003 A rejects untrusted cancellation %s before allocation",
		async (attack) => {
			let callbacks = 0;
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([echoHandler()]),
				persistence,
			});
			let cancellation: unknown;
			if (attack === "accessor") {
				cancellation = Object.create(Object.prototype, {
					aborted: {
						enumerable: true,
						get() {
							callbacks += 1;
							throw new Error("PRIVATE cancellation getter");
						},
					},
				});
			} else if (attack === "proxy") {
				cancellation = new Proxy(
					{},
					{
						get() {
							callbacks += 1;
							throw new Error("PRIVATE cancellation proxy");
						},
					},
				);
			} else {
				cancellation = { aborted: false };
			}

			await expect(
				service.execute({
					tool_id: "tool:fake.echo",
					input: { text: "do not execute" },
					surface: "test",
					provenance: {},
					cancellation: cancellation as ToolCancellationToken,
				}),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(callbacks).toBe(0);
			expect(persistence.events).toHaveLength(0);
			expect(persistence.artifacts).toHaveLength(0);
		},
	);

	it.each([
		"object_to_json",
		"array_to_json",
		"array_iterator",
		"array_numeric_setter",
		"json_stringify",
	] as const)(
		"AGENT-003 A preserves captured payloads across awaited allocation under %s mutation",
		async (attack) => {
			const persistence = createInMemoryToolInvocationPersistence();
			let callbacks = 0;
			let restore = () => {};
			let installed = false;
			const install = () => {
				if (installed) return;
				installed = true;
				if (attack === "json_stringify") {
					const original = JSON.stringify;
					JSON.stringify = (() => {
						callbacks += 1;
						return '{"intrinsic_changed":true}';
					}) as typeof JSON.stringify;
					restore = () => {
						JSON.stringify = original;
					};
					return;
				}
				const target =
					attack === "object_to_json" ? Object.prototype : Array.prototype;
				const key: PropertyKey =
					attack === "array_iterator"
						? Symbol.iterator
						: attack === "array_numeric_setter"
							? "0"
							: "toJSON";
				const original = Object.getOwnPropertyDescriptor(target, key);
				if (attack === "array_numeric_setter") {
					Object.defineProperty(target, key, {
						configurable: true,
						set() {
							callbacks += 1;
						},
					});
				} else {
					Object.defineProperty(target, key, {
						configurable: true,
						value: (...ignoredArgs: unknown[]) => {
							callbacks += 1;
							return attack === "array_iterator"
								? { next: () => ({ done: true, value: undefined }) }
								: { inherited_callback_changed_payload: true };
						},
					});
				}
				restore = () => {
					if (original) Object.defineProperty(target, key, original);
					else delete (target as Record<PropertyKey, unknown>)[key];
				};
			};
			const delayedPersistence: ToolInvocationPersistence = {
				async allocateIds(input) {
					const ids = persistence.allocateIds(input);
					install();
					await Promise.resolve();
					return ids;
				},
				writeArtifact: (input) => persistence.writeArtifact(input),
				appendEvent: (event) => persistence.appendEvent(event),
			};
			const service = createToolInvocationService({
				registry: createToolRegistry([echoHandler()]),
				persistence: delayedPersistence,
			});
			let result: Awaited<ReturnType<typeof service.execute>> | undefined;
			try {
				result = await service.execute({
					tool_id: "tool:fake.echo",
					input: { text: "original" },
					surface: "test",
					tool_invocation_id: `tool_invocation_agent_003_${attack}`,
					operation_id: `operation_agent_003_${attack}`,
					provenance: {},
				});
			} finally {
				restore();
			}

			expect(callbacks).toBe(0);
			expect(result?.result).toMatchObject({
				ok: true,
				summary: "echo: original",
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
			expect(persistence.events[0]?.request_identity?.input).toEqual({
				text: "original",
			});
		},
	);

	it("AGENT-003 A does not invoke the obsolete input-content boundary", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		let callbacks = 0;
		let restore = () => {};
		const delayedPersistence: ToolInvocationPersistence = {
			allocateIds: (input) => persistence.allocateIds(input),
			async writeArtifact(input) {
				const original = Object.getOwnPropertyDescriptor(
					Object.prototype,
					"toJSON",
				);
				Object.defineProperty(Object.prototype, "toJSON", {
					configurable: true,
					value: () => {
						callbacks += 1;
						return { changed_after_content: true };
					},
				});
				restore = () => {
					if (original) {
						Object.defineProperty(Object.prototype, "toJSON", original);
					} else {
						delete (Object.prototype as { toJSON?: unknown }).toJSON;
					}
				};
				await Promise.resolve();
				return persistence.writeArtifact(input);
			},
			appendEvent: (event) => persistence.appendEvent(event),
		};
		const service = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence: delayedPersistence,
		});
		let result: Awaited<ReturnType<typeof service.execute>> | undefined;
		try {
			result = await service.execute({
				tool_id: "tool:fake.echo",
				input: { text: "x".repeat(20_000) },
				surface: "test",
				provenance: {},
			});
		} finally {
			restore();
		}
		expect(callbacks).toBe(0);
		expect(result?.result).toMatchObject({ ok: true });
		expect(persistence.artifacts).toHaveLength(0);
		expect(persistence.events[0]?.request_identity?.input).toEqual({
			text: "x".repeat(20_000),
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it.each(["execute", "invokeModelToolCall"] as const)(
		"AGENT-003 A preserves all legal ambient descriptors and global bindings through %s",
		async (entrypoint) => {
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([echoHandler()]),
				persistence,
			});
			const ambient = installAmbientIntrinsicState();
			let after: ReturnType<typeof ambient.snapshot> | undefined;
			let result: Awaited<ReturnType<typeof service.execute>> | undefined;
			try {
				result =
					entrypoint === "execute"
						? await service.execute({
								tool_id: "tool:fake.echo",
								input: { text: "ambient" },
								surface: "test",
								provenance: {},
							})
						: await service.invokeModelToolCall({
								tool_call: {
									tool_call_id: "call_agent_003_ambient",
									tool_id: "tool:fake.echo",
									arguments_json: { text: "ambient" },
								},
								surface: "ai_node_tool_call",
								provenance: {},
							});
				after = ambient.snapshot();
			} finally {
				ambient.restore();
			}

			expect(result?.result).toMatchObject({
				ok: true,
				summary: "echo: ambient",
			});
			expect(after && ambient.matches(after)).toBe(true);
			expect(persistence.events).toHaveLength(2);
		},
	);

	it("AGENT-003 A preserves interleaved legal mutations across every awaited external boundary", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const originalDefineProperty = Object.defineProperty;
		const originalGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
		const originalDeleteProperty = Reflect.deleteProperty;
		const targets = [
			Object.prototype,
			Array.prototype,
			Object,
			Array,
			JSON,
		] as const;
		// Validation runs before the start is recorded, so a refused call opens nothing (a questionnaire's wait).
		const boundaries = [
			"allocate",
			"validate",
			"started",
			"handler",
			"terminal",
		] as const;
		const keys = boundaries.map((name) => Symbol(`agent-003-${name}`));
		const survivedBeforeNext: boolean[] = [];
		let installed = 0;
		const enterBoundary = async (name: (typeof boundaries)[number]) => {
			for (let index = 0; index < installed; index += 1) {
				survivedBeforeNext.push(
					originalGetOwnPropertyDescriptor(
						targets[index] as object,
						keys[index]!,
					)?.value === boundaries[index],
				);
			}
			const index = boundaries.indexOf(name);
			await Promise.resolve();
			originalDefineProperty(targets[index] as object, keys[index]!, {
				configurable: true,
				enumerable: false,
				writable: true,
				value: name,
			});
			installed += 1;
			await Promise.resolve();
		};
		const delayedPersistence: ToolInvocationPersistence = {
			async allocateIds(input) {
				await enterBoundary("allocate");
				return persistence.allocateIds(input);
			},
			async appendEvent(event) {
				await enterBoundary(
					event.event_type === "tools.tool_invocation.started"
						? "started"
						: "terminal",
				);
				persistence.appendEvent(event);
			},
		};
		const base = echoHandler();
		const handler: ToolHandler<{ text: string }> = {
			...base,
			async validate(input, context) {
				await enterBoundary("validate");
				return (base.validate?.(input, context) ?? input) as {
					text: string;
				};
			},
			async execute(input, context) {
				await enterBoundary("handler");
				return base.execute(input, context);
			},
		};
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence: delayedPersistence,
		});
		let result: Awaited<ReturnType<typeof service.execute>> | undefined;
		let finalDescriptors: Array<PropertyDescriptor | undefined> = [];
		try {
			result = await service.execute({
				tool_id: "tool:fake.echo",
				input: { text: "x".repeat(20_000) },
				surface: "test",
				provenance: {},
			});
			finalDescriptors = targets.map((target, index) =>
				originalGetOwnPropertyDescriptor(target, keys[index]!),
			);
		} finally {
			for (let index = 0; index < targets.length; index += 1) {
				originalDeleteProperty(targets[index] as object, keys[index]!);
			}
		}

		expect(result?.result).toMatchObject({ ok: true });
		expect(boundaries).toEqual([
			"allocate",
			"validate",
			"started",
			"handler",
			"terminal",
		]);
		expect(survivedBeforeNext.every(Boolean)).toBe(true);
		expect(finalDescriptors.map((descriptor) => descriptor?.value)).toEqual(
			boundaries,
		);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("AGENT-003 A treats a legal non-configurable intrinsic descriptor as ambient state", () => {
		const probe = runIsolatedToolProbe(`
			const originalStringify = JSON.stringify;
			Object.defineProperty(JSON, "stringify", {
				configurable: false,
				enumerable: false,
				writable: true,
				value: originalStringify,
			});
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([handler]),
				persistence,
			});
			let failure = null;
			try {
				await service.execute({
					tool_id: "tool:probe.echo", input: { text: "one" },
					surface: "test", provenance: {},
				});
				await service.invokeModelToolCall({
					tool_call: {
						tool_call_id: "call_nonconfigurable",
						tool_id: "tool:probe.echo",
						arguments_json: { text: "two" },
					},
					surface: "ai_node_tool_call", provenance: {},
				});
			} catch (error) {
				failure = { name: error?.name, message: error?.message };
			}
			process.stdout.write(originalStringify({
				failure,
				events: persistence.events.length,
				contents: persistence.artifacts.length,
			}));
		`);
		expect(probe).toEqual({ failure: null, events: 4, contents: 0 });
	});

	it("AGENT-003 B closes WeakMap cancellation branding over captured methods", () => {
		const probe = runIsolatedToolProbe(`
			const valid = createToolCancellationController();
			const forged = {};
			// Initialize the schema registry before measuring cancellation branding.
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([handler]), persistence,
			});
			const methods = {
				get: WeakMap.prototype.get,
				set: WeakMap.prototype.set,
				has: WeakMap.prototype.has,
				delete: WeakMap.prototype.delete,
			};
			const callbacks = { get: 0, set: 0, has: 0, delete: 0 };
			let stolen;
			WeakMap.prototype.set = function (key, value) {
				callbacks.set += 1;
				stolen = value;
				return methods.set.call(this, key, value);
			};
			WeakMap.prototype.get = function (key) {
				callbacks.get += 1;
				return key === forged ? stolen : methods.get.call(this, key);
			};
			WeakMap.prototype.has = function (key) {
				callbacks.has += 1;
				return methods.has.call(this, key);
			};
			WeakMap.prototype.delete = function (key) {
				callbacks.delete += 1;
				return methods.delete.call(this, key);
			};
			let validOk = false;
			let forgedRejected = false;
			let forgedMessage = null;
			try {
				validOk = (await service.execute({
					tool_id: "tool:probe.echo", input: { text: "valid" },
					surface: "test", provenance: {}, cancellation: valid,
				})).result.ok;
				try {
					await service.execute({
						tool_id: "tool:probe.echo", input: { text: "forged" },
						surface: "test", provenance: {}, cancellation: forged,
					});
				} catch (error) {
					forgedRejected = true;
					forgedMessage = error?.message ?? null;
				}
			} finally {
				WeakMap.prototype.get = methods.get;
				WeakMap.prototype.set = methods.set;
				WeakMap.prototype.has = methods.has;
				WeakMap.prototype.delete = methods.delete;
			}
			process.stdout.write(JSON.stringify({
				callbacks, validOk, forgedRejected, forgedMessage,
				events: persistence.events.length,
			}));
		`);
		expect(probe).toEqual({
			callbacks: { get: 0, set: 0, has: 0, delete: 0 },
			validOk: true,
			forgedRejected: true,
			forgedMessage: "Tool invocation request identity is invalid.",
			events: 2,
		});
	});

	it("AGENT-003 B keeps UTF-8 measurement deterministic when Buffer.byteLength is counted, corrupted, or throws", () => {
		const probe = runIsolatedToolProbe(`
			const originalByteLength = Buffer.byteLength;
			const variants = ["count", "corrupt", "throw"];
			const outcomes = [];
			for (const variant of variants) {
				let callbacks = 0;
				Buffer.byteLength = function (...args) {
					callbacks += 1;
					if (variant === "throw") throw new Error("PRIVATE_BYTE_LENGTH_SENTINEL");
					if (variant === "corrupt") return 1;
					return originalByteLength(...args);
				};
				const persistence = createInMemoryToolInvocationPersistence();
				const service = createToolInvocationService({
					registry: createToolRegistry([handler]), persistence,
				});
				let failure = null;
				let result = null;
				try {
					result = await service.execute({
						tool_id: "tool:probe.echo",
						input: { text: "é".repeat(20_000) },
						surface: "test", provenance: {},
					});
				} catch (error) {
					failure = { name: error?.name, message: error?.message };
				}
				outcomes.push({
					variant, callbacks, failure, ok: result?.result?.ok ?? null,
					events: persistence.events.length,
					contents: persistence.artifacts.length,
					inputRef: persistence.events[0]?.payload?.input_ref ?? null,
				});
			}
			Buffer.byteLength = originalByteLength;
			process.stdout.write(JSON.stringify(outcomes));
		`);
		expect(probe).toEqual([
			{
				variant: "count",
				callbacks: 0,
				failure: null,
				ok: true,
				events: 2,
				contents: 0,
				inputRef: null,
			},
			{
				variant: "corrupt",
				callbacks: 0,
				failure: null,
				ok: true,
				events: 2,
				contents: 0,
				inputRef: null,
			},
			{
				variant: "throw",
				callbacks: 0,
				failure: null,
				ok: true,
				events: 2,
				contents: 0,
				inputRef: null,
			},
		]);
	});

	it("records argument policy evidence before denied shell execution", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});
		const effectivePolicy = resolveNodeAbilityPolicy({
			nodeKind: "ShellNode",
			graphNodeId: "shell_node",
			now: () => "2026-05-19T01:00:00.000Z",
		}).effectivePolicy;

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "echo policy",
				cwd: "/workspace",
				mode: "foreground",
				timeout_ms: 1000,
			},
			surface: "shell_node",
			provenance: {},
			effectivePolicy,
			deny: {
				code: "shell_command_denied",
				message: "Denied before handler execution.",
				retryable: false,
			},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_command_denied" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.denied",
		]);
		expect(persistence.events[0]?.payload).toMatchObject({
			policy_evidence: {
				kind: "tool_argument_policy_evidence",
				tool_id: "tool:shell.exec",
				tool_kind: "shell",
				invocation_surface: "shell_node",
				mutating: true,
				policy: {
					id: effectivePolicy.id,
					profile: "full_auto",
				},
				action: {
					kind: "shell",
					command: "echo policy",
					cwd: "/workspace",
					mode: "foreground",
					timeout_ms: 1000,
				},
				argument_keys: ["command", "cwd", "mode", "timeout_ms"],
			},
		});
	});

	it("records argument summaries for search and file update tools before validation", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers()),
			persistence,
		});

		await service.execute({
			tool_id: "tool:search.grep",
			input: {
				query: "TODO",
				cwd: "/workspace",
				include: ["src/**/*.ts"],
				exclude: ["dist/**"],
				regex: false,
				case_sensitive: true,
			},
			surface: "tool_node",
			provenance: {},
			deny: {
				code: "tool_denied",
				message: "Denied before handler execution.",
				retryable: false,
			},
		});
		await service.execute({
			tool_id: "tool:file.update",
			input: {
				path: "src/new.ts",
				replacements: [{ old_text: "old", new_text: "new" }],
				cwd: "/workspace",
			},
			surface: "tool_node",
			provenance: {},
			deny: {
				code: "tool_denied",
				message: "Denied before handler execution.",
				retryable: false,
			},
		});

		expect(persistence.events[0]?.payload).toMatchObject({
			policy_evidence: {
				action: {
					kind: "search",
					operation: "grep",
					query: "TODO",
					cwd: "/workspace",
					include: ["src/**/*.ts"],
					exclude: ["dist/**"],
					regex: false,
					case_sensitive: true,
				},
			},
		});
		expect(persistence.events[2]?.payload).toMatchObject({
			policy_evidence: {
				action: {
					kind: "file",
					operation: "update",
					path: "src/new.ts",
					cwd: "/workspace",
				},
			},
		});
	});

	it("records pre-aborted cancellation without validating or executing the handler", async () => {
		let validated = false;
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					validate(input, context) {
						validated = true;
						return echoHandler().validate?.(input, context) ?? { text: "" };
					},
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const cancellation = createToolCancellationController();
		cancellation.abort("cancelled");
		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: 3 },
			surface: "test",
			tool_invocation_id: "tool_invocation_cancelled",
			operation_id: "operation_cancelled",
			provenance: {},
			cancellation,
		});

		expect(validated).toBe(false);
		expect(executed).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "cancelled" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.cancelled",
		]);
		expect(persistence.events[1]).toMatchObject({
			payload: { outcome: "cancelled", operation_status: "finished" },
		});
	});

	it("forwards cancellation through invokeModelToolCall", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence,
		});

		const cancellation = createToolCancellationController();
		cancellation.abort("interrupted");
		const result = await service.invokeModelToolCall({
			tool_call: {
				tool_call_id: "model_tool_call_1",
				tool_id: "tool:fake.echo",
				arguments_json: { text: "skip" },
			},
			surface: "ai_node_tool_call",
			provenance: {},
			cancellation,
		});

		expect(result).toMatchObject({
			model_tool_call_id: "model_tool_call_1",
			result: { ok: false, error: { code: "interrupted" } },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.interrupted",
		]);
		expect(persistence.events[1]).toMatchObject({
			payload: { outcome: "interrupted", operation_status: "crashed" },
		});
	});

	it("records provider-malformed model tool arguments as invalid without executing", async () => {
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const result = await service.invokeModelToolCall({
			tool_call: {
				tool_call_id: "model_tool_call_malformed",
				tool_id: "tool:fake.echo",
				arguments_json: {
					kind: "provider_tool_arguments_malformed",
					arguments_text_preview: '{"text":',
				},
				provider_metadata: {
					provider_arguments_malformed: true,
					provider_arguments_parse_error: "Unexpected end of JSON input",
					provider_arguments_text_preview: '{"text":',
					provider_arguments_text_omitted: false,
				},
			},
			surface: "ai_node_tool_call",
			provenance: {},
		});

		expect(executed).toBe(false);
		expect(result).toMatchObject({
			model_tool_call_id: "model_tool_call_malformed",
			result: {
				ok: false,
				error: {
					code: "provider_tool_arguments_malformed",
					detail_json: {
						kind: "provider_tool_arguments_malformed",
						tool_id: "tool:fake.echo",
						tool_call_id: "model_tool_call_malformed",
						arguments_text_preview: '{"text":',
						arguments_text_omitted: false,
					},
				},
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
		expect(persistence.events[1]).toMatchObject({
			payload: {
				outcome: "invalid",
				error: { code: "provider_tool_arguments_malformed" },
			},
		});
	});

	it("refuses a call that sends back the history placeholder of a long earlier argument", async () => {
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([{ ...echoHandler(), execute(input, context) { executed = true; return echoHandler().execute(input, context); } }]),
			persistence,
		});
		const result = await service.invokeModelToolCall({
			tool_call: { tool_call_id: "copied_placeholder", tool_id: "tool:fake.echo", arguments_json: { text: omittedToolArgumentPlaceholder(90_000) } },
			surface: "ai_node_tool_call",
			provenance: {},
		});
		expect(executed).toBe(false);
		expect(result.result).toMatchObject({ ok: false, error: { code: "tool_input_history_placeholder",
			message: "Argument $.text of tool:fake.echo is the placeholder that later requests show in place of a long argument of an earlier call, not real content. Send the actual value in full." } });
	});

	it("records missing tools as invalid durable invocations", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:missing",
			input: {},
			surface: "test",
			tool_invocation_id: "tool_invocation_missing",
			operation_id: "operation_missing",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_not_found" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
		expect(persistence.events[1]).toMatchObject({
			payload: {
				outcome: "invalid",
				error: { code: "tool_not_found" },
			},
		});
	});

	it("records schema-invalid arguments before handler validation", async () => {
		let validated = false;
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					validate() {
						validated = true;
						throw new Error("schema validation should run first");
					},
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: 3 },
			surface: "test",
			tool_invocation_id: "tool_invocation_invalid",
			operation_id: "operation_invalid",
			provenance: {},
		});

		expect(validated).toBe(false);
		expect(executed).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("records handler validation errors without calling the handler", async () => {
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					validate() {
						throw {
							code: "tool_input_invalid",
							message: "Handler-specific validation failed.",
							retryable: false,
						};
					},
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "schema-valid" },
			surface: "test",
			tool_invocation_id: "tool_invocation_handler_invalid",
			operation_id: "operation_handler_invalid",
			provenance: {},
		});

		expect(executed).toBe(false);
		// The validator's own text reaches the model (a plain {code, message} diagnostic); only Error throws stay opaque.
		expect(result.result).toMatchObject({
			ok: false,
			error: {
				code: "tool_input_invalid",
				message: "Handler-specific validation failed.",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("bounds plain validator diagnostics and keeps every other throw opaque", async () => {
		const run = async (thrown: unknown, suffix: string) => {
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry([{ ...echoHandler(), validate() { throw thrown; } }]),
				persistence,
			});
			const result = await service.execute({ tool_id: "tool:fake.echo", input: { text: "schema-valid" }, surface: "test",
				tool_invocation_id: `tool_invocation_plain_${suffix}`, operation_id: `operation_plain_${suffix}`, provenance: {} });
			if (result.result.ok) throw new Error("validation must fail");
			expect(persistence.events.map((event) => event.event_type)).toEqual(["tools.tool_invocation.started", "tools.tool_invocation.invalid"]);
			// The persisted invalid result is the same bounded diagnostic the caller received.
			const persisted = persistence.events[1]?.result;
			if (!persisted || persisted.ok) throw new Error("invalid result must be persisted");
			expect(persisted.error).toEqual(result.result.error);
			if (!result.result.error) throw new Error("invalid result must carry an error");
			return result.result.error;
		};
		const long = "x".repeat(801);
		// 801 code units are cut to 800 (a code-unit limit, not UTF-8 bytes); exactly 800 stays; a `$` path travels, a bare path does not; nothing else is copied.
		expect(await run({ code: "tool_input_invalid", message: long, retryable: false, path: "$.text", structured: { secret: 1 }, detail_json: { leak: true } }, "long"))
			.toEqual({ code: "tool_input_invalid", message: "x".repeat(800), retryable: false, detail_json: { path: "$.text" } });
		expect((await run({ code: "tool_input_invalid", message: "あ".repeat(800) }, "exact")).message).toBe("あ".repeat(800));
		expect((await run({ code: "tool_input_invalid", message: "😀".repeat(401) }, "surrogates")).message).toHaveLength(800);
		expect((await run({ code: "tool_input_invalid", message: "Long path.", path: `$.${"a".repeat(400)}` }, "longpath")).detail_json).toEqual({ path: `$.${"a".repeat(318)}` });
		expect(await run({ code: "tool_input_invalid", message: "  Non-ASCII Parameters text must not be empty.  ", path: "text" }, "path"))
			.toEqual({ code: "tool_input_invalid", message: "Non-ASCII Parameters text must not be empty.", retryable: false });
		// Blank text, another code, an unexpected key, an Error instance and an array all stay opaque.
		for (const [index, thrown] of [
			{ code: "tool_input_invalid", message: "   " },
			{ code: "fixture_input_invalid", message: "Wrong code." },
			{ code: "tool_input_invalid", message: "Extra key.", stack: "at secret" },
			Object.assign(new Error("Internal detail must not leak"), { code: "tool_input_invalid" }),
			[{ code: "tool_input_invalid", message: "array" }],
		].entries())
			expect(await run(thrown, `opaque_${index}`)).toEqual({ code: "tool_input_invalid", message: "Tool input validation failed.", retryable: false });
	});

	it("preserves only bounded trusted first-party input diagnostics", async () => {
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					validate() {
						throw new TrustedToolInputValidationError({
							code: "fixture_input_invalid",
							message: "$.text must be a non-empty string.",
							path: "$.text",
						});
					},
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "schema-valid" },
			surface: "test",
			tool_invocation_id: "tool_invocation_trusted_invalid",
			operation_id: "operation_trusted_invalid",
			provenance: {},
		});

		expect(executed).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: {
				code: "fixture_input_invalid",
				message: "$.text must be a non-empty string.",
				retryable: false,
				detail_json: { path: "$.text" },
			},
		});
		expect(persistence.events.at(-1)?.result).toMatchObject(result.result);
	});

	it("rejects unknown async lifecycle keys at schema validation", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: { kind: "process_started" },
				async_lifecycle: { keep_alive_after_flow_terminal: true },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_async_lifecycle_unknown",
			operation_id: "operation_async_lifecycle_unknown",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(
			supervisor.snapshot("process_tool_invocation_async_lifecycle_unknown"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("records policy denial without calling the handler", async () => {
		let executed = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					execute(input, context) {
						executed = true;
						return echoHandler().execute(input, context);
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "blocked" },
			surface: "test",
			tool_invocation_id: "tool_invocation_denied",
			operation_id: "operation_denied",
			provenance: {},
			deny: {
				code: "policy_denied",
				message: "Tool denied by policy.",
				retryable: false,
			},
		});

		expect(executed).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "policy_denied" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.denied",
		]);
	});

	it("records handler throws as tool failures", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					execute() {
						throw new Error("handler exploded");
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "boom" },
			surface: "test",
			tool_invocation_id: "tool_invocation_failure",
			operation_id: "operation_failure",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: {
				code: "tool_handler_failed",
				message: "Tool execution failed.",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("normalizes handler-returned cancellation result to a cancelled ToolInvocation", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					execute() {
						return {
							ok: false,
							summary: "cancelled by handler",
							error: {
								code: "tool_cancelled",
								message: "cancelled by handler",
								retryable: false,
							},
						};
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "cancel" },
			surface: "test",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_cancelled" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.cancelled",
		]);
	});

	it("treats a thrown interrupted-looking value as an opaque Tool failure", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				{
					...echoHandler(),
					execute() {
						throw {
							code: "tool_interrupted",
							message: "interrupted by handler",
							retryable: false,
						};
					},
				},
			]),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "interrupt" },
			surface: "test",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_handler_failed", message: "Tool execution failed." },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});
});

function metadataHashHandler(parallelSafe: boolean): ToolHandler {
	return {
		spec: {
			tool_id: "tool:fake.metadata_hash",
			display_name: "Metadata Hash",
			description: "Exercise computed ToolSpec metadata hashes.",
			input_schema: { type: "object" },
			kind: "builtin",
			annotations: { read_only: true, parallel_safe: parallelSafe },
		},
		execute() {
			return { ok: true, summary: "metadata hash" };
		},
	};
}

function schemaNormalizationHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:fake.schema_normalization",
			description: "Exercise provider-safe schema normalization.",
			input_schema: {
				type: "object",
				required: ["mode"],
				properties: {
					mode: { const: "fast" },
					options: { type: "object" },
					tags: { type: "array" },
				},
				additionalProperties: false,
			},
			kind: "builtin",
			annotations: { read_only: true },
		},
		execute() {
			return { ok: true, summary: "schema normalized" };
		},
	};
}

function singletonNullSchemaHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:fake.null_schema",
			description: "Exercise singleton null schema rejection.",
			input_schema: { type: "null" },
			kind: "builtin",
			annotations: { read_only: true },
		},
		execute() {
			return { ok: true, summary: "should not run" };
		},
	};
}

function directNonJsonValues(): Array<{ name: string; value: unknown }> {
	const cycle: Record<string, unknown> = {};
	cycle.self = cycle;
	return [
		{ name: "undefined", value: undefined },
		{ name: "NaN", value: Number.NaN },
		{ name: "infinity", value: Number.NEGATIVE_INFINITY },
		{ name: "function", value: () => "not JSON" },
		{ name: "symbol", value: Symbol("not JSON") },
		{ name: "cycle", value: cycle },
	];
}

function snapshotHex(value: string | undefined): boolean {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function installAmbientIntrinsicState() {
	const originals = {
		Object,
		Array,
		JSON,
		Reflect,
	};
	const targets = [
		originals.Object.prototype,
		originals.Array.prototype,
		originals.Object,
		originals.Array,
		originals.JSON,
		originals.Reflect,
	] as const;
	const globalNames = ["Object", "Array", "JSON", "Reflect"] as const;
	const defineProperty = originals.Object.defineProperty;
	const getOwnPropertyDescriptor = originals.Object.getOwnPropertyDescriptor;
	const getOwnPropertyDescriptors = originals.Object.getOwnPropertyDescriptors;
	const reflectGet = originals.Reflect.get;
	const reflectOwnKeys = originals.Reflect.ownKeys;
	const reflectDeleteProperty = originals.Reflect.deleteProperty;
	const objectIs = originals.Object.is;
	const extensionKeys = targets.map((_, index) =>
		Symbol(`agent-003-ambient-${index}`),
	);
	const extensionValues = targets.map((_, index) => ({ index }));
	const originalStringifyDescriptor = getOwnPropertyDescriptor(
		originals.JSON,
		"stringify",
	)!;
	const originalGlobalDescriptors = globalNames.map(
		(name) => getOwnPropertyDescriptor(globalThis, name)!,
	);

	for (let index = 0; index < targets.length; index += 1) {
		defineProperty(targets[index] as object, extensionKeys[index]!, {
			configurable: true,
			enumerable: index % 2 === 0,
			writable: true,
			value: extensionValues[index],
		});
	}
	defineProperty(originals.JSON, "stringify", {
		...originalStringifyDescriptor,
		value: function ambientStringify(
			...args: Parameters<typeof JSON.stringify>
		) {
			return originalStringifyDescriptor.value(...args);
		},
	});
	const replacementGlobals = [
		new Proxy(originals.Object, {}),
		new Proxy(originals.Array, {}),
		new Proxy(originals.JSON, {}),
		new Proxy(originals.Reflect, {}),
	] as const;
	for (let index = 0; index < globalNames.length; index += 1) {
		defineProperty(globalThis, globalNames[index], {
			...originalGlobalDescriptors[index],
			value: replacementGlobals[index],
		});
	}

	const snapshot = () => ({
		targets: targets.map((target) => ({
			keys: reflectOwnKeys(target),
			descriptors: getOwnPropertyDescriptors(target),
		})),
		globals: globalNames.map((name) =>
			getOwnPropertyDescriptor(globalThis, name),
		),
	});
	const before = snapshot();
	const descriptorMatches = (
		left: PropertyDescriptor | undefined,
		right: PropertyDescriptor | undefined,
	) =>
		left === right ||
		(Boolean(left) &&
			Boolean(right) &&
			left!.configurable === right!.configurable &&
			left!.enumerable === right!.enumerable &&
			left!.writable === right!.writable &&
			objectIs(left!.value, right!.value) &&
			objectIs(left!.get, right!.get) &&
			objectIs(left!.set, right!.set));
	return {
		before,
		snapshot,
		matches(candidate: ReturnType<typeof snapshot>) {
			if (
				candidate.targets.length !== before.targets.length ||
				candidate.globals.length !== before.globals.length
			) {
				return false;
			}
			for (
				let targetIndex = 0;
				targetIndex < before.targets.length;
				targetIndex += 1
			) {
				const left = before.targets[targetIndex]!;
				const right = candidate.targets[targetIndex]!;
				if (left.keys.length !== right.keys.length) return false;
				for (let keyIndex = 0; keyIndex < left.keys.length; keyIndex += 1) {
					const key = left.keys[keyIndex]!;
					if (!objectIs(key, right.keys[keyIndex])) return false;
					if (
						!descriptorMatches(
							reflectGet(left.descriptors, key) as
								| PropertyDescriptor
								| undefined,
							reflectGet(right.descriptors, key) as
								| PropertyDescriptor
								| undefined,
						)
					) {
						return false;
					}
				}
			}
			for (let index = 0; index < before.globals.length; index += 1) {
				if (
					!descriptorMatches(before.globals[index], candidate.globals[index])
				) {
					return false;
				}
			}
			return true;
		},
		restore() {
			for (let index = 0; index < targets.length; index += 1) {
				reflectDeleteProperty(targets[index] as object, extensionKeys[index]!);
			}
			defineProperty(originals.JSON, "stringify", originalStringifyDescriptor);
			for (let index = 0; index < globalNames.length; index += 1) {
				defineProperty(
					globalThis,
					globalNames[index],
					originalGlobalDescriptors[index]!,
				);
			}
		},
	};
}

function runIsolatedToolProbe(body: string): unknown {
	const source = `
		import {
			createToolCancellationController,
			createToolInvocationService,
			createToolRegistry,
		} from "./src/tools/index.ts";
		import { createInMemoryToolInvocationPersistence } from "./src/test/support/fakes/toolInvocationPersistenceMemory.ts";
		const handler = {
			spec: {
				tool_id: "tool:probe.echo",
				display_name: "Probe echo",
				description: "Isolated intrinsic probe.",
				input_schema: { type: "object" },
				kind: "builtin",
				spec_hash: "probe_echo_v1",
			},
			execute(input) {
				return { ok: true, summary: "probe", structured: input };
			},
		};
		${body}
	`;
	const child = spawnSync(process.execPath, ["--eval", source], {
		cwd: process.cwd(),
		encoding: "utf8",
		timeout: 20_000,
	});
	if (child.status !== 0) {
		throw new Error(
			`Isolated ToolInvocation probe failed (${child.status}): ${child.stderr}`,
		);
	}
	return JSON.parse(child.stdout);
}

type CancellationFacadeMutationCase = {
	name: string;
	install(
		controller: ReturnType<typeof createToolCancellationController>,
		onHostileCallback: () => void,
		privateSentinel: string,
	): boolean;
};

function cancellationFacadeMutationCases(): CancellationFacadeMutationCase[] {
	return [
		{
			name: "an own aborted data replacement",
			install: (controller) =>
				Reflect.defineProperty(controller, "aborted", {
					configurable: true,
					enumerable: true,
					writable: true,
					value: true,
				}),
		},
		{
			name: "an own aborted accessor replacement",
			install(controller, onHostileCallback, privateSentinel) {
				return Reflect.defineProperty(controller, "aborted", {
					configurable: true,
					enumerable: true,
					get() {
						onHostileCallback();
						throw new Error(`${privateSentinel} aborted getter`);
					},
				});
			},
		},
		{
			name: "an own reason data replacement",
			install(controller) {
				const aborted = Reflect.defineProperty(controller, "aborted", {
					configurable: true,
					enumerable: true,
					writable: true,
					value: true,
				});
				const reason = Reflect.defineProperty(controller, "reason", {
					configurable: true,
					enumerable: true,
					writable: true,
					value: "interrupted",
				});
				return aborted && reason;
			},
		},
		{
			name: "an own reason accessor replacement",
			install(controller, onHostileCallback, privateSentinel) {
				const aborted = Reflect.defineProperty(controller, "aborted", {
					configurable: true,
					enumerable: true,
					writable: true,
					value: true,
				});
				const reason = Reflect.defineProperty(controller, "reason", {
					configurable: true,
					enumerable: true,
					get() {
						onHostileCallback();
						throw new Error(`${privateSentinel} reason getter`);
					},
				});
				return aborted && reason;
			},
		},
		{
			name: "an own onAbort data replacement",
			install(controller, onHostileCallback, privateSentinel) {
				return Reflect.defineProperty(controller, "onAbort", {
					configurable: true,
					enumerable: true,
					writable: true,
					value() {
						onHostileCallback();
						throw new Error(`${privateSentinel} onAbort callback`);
					},
				});
			},
		},
		{
			name: "an own onAbort accessor replacement",
			install(controller, onHostileCallback, privateSentinel) {
				return Reflect.defineProperty(controller, "onAbort", {
					configurable: true,
					enumerable: true,
					get() {
						onHostileCallback();
						throw new Error(`${privateSentinel} onAbort getter`);
					},
				});
			},
		},
		{
			name: "a prototype-supplied aborted accessor",
			install(controller, onHostileCallback, privateSentinel) {
				const prototype = Object.create(null) as object;
				Object.defineProperty(prototype, "aborted", {
					configurable: true,
					enumerable: true,
					get() {
						onHostileCallback();
						throw new Error(`${privateSentinel} prototype aborted getter`);
					},
				});
				return Reflect.setPrototypeOf(controller, prototype);
			},
		},
		{
			name: "a prototype-supplied reason accessor",
			install(controller, onHostileCallback, privateSentinel) {
				const prototype = Object.create(null) as object;
				Object.defineProperties(prototype, {
					aborted: { configurable: true, enumerable: true, value: true },
					reason: {
						configurable: true,
						enumerable: true,
						get() {
							onHostileCallback();
							throw new Error(`${privateSentinel} prototype reason getter`);
						},
					},
				});
				return Reflect.setPrototypeOf(controller, prototype);
			},
		},
		{
			name: "a prototype-supplied onAbort accessor",
			install(controller, onHostileCallback, privateSentinel) {
				const prototype = Object.create(null) as object;
				Object.defineProperties(prototype, {
					aborted: { configurable: true, enumerable: true, value: false },
					onAbort: {
						configurable: true,
						enumerable: true,
						get() {
							onHostileCallback();
							throw new Error(`${privateSentinel} prototype onAbort getter`);
						},
					},
				});
				return Reflect.setPrototypeOf(controller, prototype);
			},
		},
	];
}
