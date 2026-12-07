import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	createAINodeExecutionServices,
	createShellProcessCleanupService,
	createRuntimeToolCapabilityManifest,
	createRuntimeToolInvocationService,
} from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	closeSessionDb,
	ensureCaptainActorConversation,
	getArtifactSync,
	openSessionDb,
	readArtifactBytesSync,
	readOperationDetailFacts,
	readStoredEventsSync,
	type SessionDbHandle,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	createImageGenerationToolHandler,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
	IMAGE_GENERATION_TOOL_ID,
	type ImageGenerationBackend,
	type ToolHandler,
	type ToolTerminalPersistenceCleanup,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { appendNativeModelCallEvent } from "../../../../support/fixtures/server/nativeModelCallFixtures.support";

const handles: SessionDbHandle[] = [];
const tempDirs: string[] = [];
const disabledWebToolIds = ["tool:web.fetch", "tool:web.search"];
const TOOL_OPERATION_EVENT_TYPES = [
	"operation.starting",
	"operation.running",
	"operation.terminal",
] as const;
const SOURCE_PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const EDITED_PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 2]);

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTerminalCleanupFailureService(input: {
	resourceId: string;
	resourceKind?: string;
	cleanup: ToolTerminalPersistenceCleanup["cleanup"];
	fallback: { kind: "persist" } | { kind: "throw"; error: unknown };
}) {
	const persistence = createInMemoryToolInvocationPersistence();
	const append = persistence.appendEvent.bind(persistence);
	persistence.appendEvent = (event) => {
		if (event.event_type === "tools.tool_invocation.started") {
			append(event);
			return;
		}
		if (event.event_type === "tools.tool_invocation.failed") {
			if (input.fallback.kind === "persist") {
				append(event);
				return;
			}
			throw input.fallback.error;
		}
		throw new Error("private_primary_terminal_persistence_failure");
	};
	const handler: ToolHandler = {
		spec: {
			tool_id: `tool:test.cleanup.${input.resourceId}`,
			description: "Register an exact external cleanup owner.",
			input_schema: { type: "object" },
			kind: "builtin",
		},
		execute(ignoredValue, context) {
			context.registerTerminalPersistenceCleanup?.({
				resource_kind: input.resourceKind ?? "test_resource",
				resource_id: input.resourceId,
				cleanup: input.cleanup,
			});
			return { ok: true, summary: "resource started" };
		},
	};
	return createToolInvocationService({
		registry: createToolRegistry([handler]),
		persistence,
	});
}

describe("flow runtime ToolInvocationService assembly", () => {
	it("retains exact terminal-persistence cleanup owners across bounded failures and later retry", async () => {
		let transientAttempts = 0;
		const transient = createTerminalCleanupFailureService({
			resourceId: "resource_fail_once",
			fallback: { kind: "persist" },
			cleanup() {
				transientAttempts += 1;
				if (transientAttempts === 1) throw new Error("fail_once");
				return { status: "cleaned" };
			},
		});
		const transientExecution = await transient.execute({
			tool_id: "tool:test.cleanup.resource_fail_once",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(transientAttempts).toBe(2);
		expect(transientExecution.result.error?.detail_json).toMatchObject({
			fallback_terminal_status: "persisted",
			cleanup: [
				{
					resource_kind: "test_resource",
					resource_id: "resource_fail_once",
					status: "cleaned",
					attempts: 2,
					last_failure_code: "terminal_cleanup_threw",
				},
			],
		});
		expect(await transient.retryPendingTerminalPersistenceCleanups()).toEqual({
			cleaned: [],
			pending: [],
		});

		let releaseRetained = false;
		let retainedAttempts = 0;
		const retained = createTerminalCleanupFailureService({
			resourceId: "resource_retained",
			fallback: {
				kind: "throw",
				error: new Error("private_fallback_terminal_secret"),
			},
			cleanup() {
				retainedAttempts += 1;
				if (!releaseRetained) throw new Error("private_cleanup_throw_secret");
				return { status: "cleaned" };
			},
		});
		const retainedExecution = await retained.execute({
			tool_id: "tool:test.cleanup.resource_retained",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(retainedAttempts).toBe(2);
		expect(retainedExecution.result.error?.detail_json).toMatchObject({
			fallback_terminal_status: "failed",
			fallback_terminal_failure_code: "fallback_terminal_persistence_failed",
			cleanup: [
				expect.objectContaining({
					resource_id: "resource_retained",
					status: "retained",
					attempts: 2,
					fallback_terminal_failure_code:
						"fallback_terminal_persistence_failed",
					last_failure_code: "terminal_cleanup_threw",
				}),
			],
		});
		const serializedInitial = JSON.stringify(retainedExecution.result);
		expect(serializedInitial).not.toContain("private_fallback_terminal_secret");
		expect(serializedInitial).not.toContain("private_cleanup_throw_secret");
		expect(await retained.retryPendingTerminalPersistenceCleanups()).toEqual({
			cleaned: [],
			pending: [
				{
					resource_kind: "test_resource",
					resource_id: "resource_retained",
					status: "retained",
					attempts: 4,
					fallback_terminal_failure_code:
						"fallback_terminal_persistence_failed",
					last_failure_code: "terminal_cleanup_threw",
				},
			],
		});
		expect(retainedAttempts).toBe(4);
		releaseRetained = true;
		expect(await retained.retryPendingTerminalPersistenceCleanups()).toEqual({
			cleaned: [
				{
					resource_kind: "test_resource",
					resource_id: "resource_retained",
					status: "cleaned",
					attempts: 5,
					fallback_terminal_failure_code:
						"fallback_terminal_persistence_failed",
					last_failure_code: "terminal_cleanup_threw",
				},
			],
			pending: [],
		});
		expect(retainedAttempts).toBe(5);
	});

	it("distinguishes cleanup throw, kill-failed, and bounded negative diagnostics without leaking hostile payloads", async () => {
		let releaseKillFailure = false;
		let killAttempts = 0;
		const killFailure = createTerminalCleanupFailureService({
			resourceId: "process_bounded_kill_failure",
			resourceKind: "shell_process",
			fallback: { kind: "persist" },
			cleanup() {
				killAttempts += 1;
				return releaseKillFailure
					? { status: "cleaned" }
					: { status: "failed", failure_code: "kill_failed" };
			},
		});
		const killExecution = await killFailure.execute({
			tool_id: "tool:test.cleanup.process_bounded_kill_failure",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(killExecution.result.error?.detail_json).toMatchObject({
			fallback_terminal_status: "persisted",
			cleanup: [
				{
					resource_kind: "shell_process",
					resource_id: "process_bounded_kill_failure",
					status: "retained",
					attempts: 2,
					last_failure_code: "terminal_cleanup_kill_failed",
				},
			],
		});

		const shutdownDb = await openTempSessionDb();
		const shutdownCleanup = createShellProcessCleanupService({
			db: shutdownDb,
			toolInvocationService: killFailure,
		});
		await expect(
			shutdownCleanup.cleanupManagedProcesses({ reason: "session_close" }),
		).resolves.toMatchObject({
			reason: "session_close",
			failures: [
				{
					component: "shell_process",
					code: "shell_process_cleanup_failed",
					processRef: "process_bounded_kill_failure",
					attempts: 4,
					last_failure_code: "terminal_cleanup_kill_failed",
					retryable: true,
				},
			],
		});
		expect(killAttempts).toBe(4);
		releaseKillFailure = true;
		await expect(
			killFailure.retryPendingTerminalPersistenceCleanups(),
		).resolves.toEqual({
			cleaned: [
				{
					resource_kind: "shell_process",
					resource_id: "process_bounded_kill_failure",
					status: "cleaned",
					attempts: 5,
					last_failure_code: "terminal_cleanup_kill_failed",
				},
			],
			pending: [],
		});

		let releaseNegative = false;
		const negativeFailure = createTerminalCleanupFailureService({
			resourceId: "resource_bounded_negative",
			fallback: { kind: "persist" },
			cleanup() {
				return releaseNegative
					? { status: "cleaned" }
					: { status: "failed", failure_code: "negative_result" };
			},
		});
		const negativeExecution = await negativeFailure.execute({
			tool_id: "tool:test.cleanup.resource_bounded_negative",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(negativeExecution.result.error?.detail_json).toMatchObject({
			cleanup: [
				expect.objectContaining({
					resource_id: "resource_bounded_negative",
					last_failure_code: "terminal_cleanup_negative_result",
				}),
			],
		});
		releaseNegative = true;
		await negativeFailure.retryPendingTerminalPersistenceCleanups();

		let hostileGetterCalls = 0;
		const hostileResult = Object.defineProperty(
			{ status: "failed", failure_code: "unbounded_private_code" },
			"private_secret_payload",
			{
				enumerable: true,
				get() {
					hostileGetterCalls += 1;
					return "/private/project/secret-token";
				},
			},
		);
		const hostileFailure = createTerminalCleanupFailureService({
			resourceId: "resource_hostile_negative",
			fallback: { kind: "persist" },
			cleanup: (() =>
				hostileResult) as ToolTerminalPersistenceCleanup["cleanup"],
		});
		const hostileExecution = await hostileFailure.execute({
			tool_id: "tool:test.cleanup.resource_hostile_negative",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(hostileGetterCalls).toBe(0);
		expect(hostileExecution.result.error?.detail_json).toMatchObject({
			cleanup: [
				expect.objectContaining({
					last_failure_code: "terminal_cleanup_negative_result",
				}),
			],
		});
		const serializedHostile = JSON.stringify(hostileExecution.result);
		expect(serializedHostile).not.toContain("private_secret_payload");
		expect(serializedHostile).not.toContain("/private/project/secret-token");
		expect(serializedHostile).not.toContain("unbounded_private_code");
	});

	it("registers framework tools and storage-backed agent spawn without implicit optional real handlers", async () => {
		const db = await openTempSessionDb();
		const service = createRuntimeToolInvocationService({
			db,
		});

		expect(service.listSpecs().map((spec) => spec.tool_id)).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
		expect(service.getSpec("tool:agent.spawn")).toMatchObject({
			kind: "agent",
			mutating: true,
			source: { component: "agents", ref: "agent.spawn" },
		});
		expect(service.getSpec("tool:shell.exec")).toBeUndefined();
		expect(service.getSpec("tool:skill.load")).toBeUndefined();
		expect(service.getSpec("tool:introspection.query")).toBeUndefined();
		expect(service.getSpec("tool:teammate.list")).toBeUndefined();
		for (const toolId of disabledWebToolIds) {
			expect(service.getSpec(toolId)).toBeUndefined();
		}
	});

	it("exposes a manifest for runtime tool capability attribution", async () => {
		const db = await openTempSessionDb();
		const build = createRuntimeToolCapabilityManifest({
			db,
			now: () => "2026-05-19T02:10:00.000Z",
			extraHandlers: [extraReadOnlyHandler()],
		});

		expect(build.manifest).toMatchObject({
			kind: "tool_runtime_manifest",
			generated_at: "2026-05-19T02:10:00.000Z",
			handler_count: 7,
			runtime_capability_id_by_tool_id: {
				"tool:ai_node.complete": "runtime.framework_controls",
				"tool:ai_node.fail": "runtime.framework_controls",
				"tool:user.input_request": "runtime.framework_controls",
				"tool:agent.spawn": "runtime.agent_spawn.normalized",
				"tool:flow.variables.list": "runtime.flow_variables",
				"tool:flow.variables.get": "runtime.flow_variables",
				"tool:extra.read": "runtime.extra_handlers",
			},
			tool_ids: [
				"tool:ai_node.complete",
				"tool:ai_node.fail",
				"tool:user.input_request",
				"tool:flow.variables.list",
				"tool:flow.variables.get",
				"tool:agent.spawn",
				"tool:extra.read",
			],
			capabilities: [
				{
					capability_id: "runtime.framework_controls",
					status: "enabled",
					phase: "phase1",
					handler_count: 3,
				},
				{
					capability_id: "runtime.flow_variables", status: "enabled", phase: "phase1", handler_count: 2,
				},
				{
					capability_id: "runtime.agent_spawn.normalized",
					status: "enabled",
					phase: "phase2",
					tool_ids: ["tool:agent.spawn"],
				},
				{
					capability_id: "runtime.extra_handlers",
					status: "enabled",
					phase: "phase2",
					tool_ids: ["tool:extra.read"],
				},
			],
		});
		expect(build.manifest.tool_ids).not.toEqual(
			expect.arrayContaining(disabledWebToolIds),
		);
	});

	it("allows callers to append already-resolved extra handlers explicitly", async () => {
		const db = await openTempSessionDb();
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [extraReadOnlyHandler()],
		});

		expect(service.listSpecs().map((spec) => spec.tool_id)).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:extra.read",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
	});

	it("registers named extra capabilities without using raw handler attribution", async () => {
		const db = await openTempSessionDb();
		const service = createRuntimeToolInvocationService({
			db,
			extraCapabilities: [
				{
					capability_id: "runtime.extra.named_read",
					display_name: "Named extra read capability",
					phase: "phase2",
					handlers: [extraReadOnlyHandler()],
				},
			],
		});

		expect(service.listSpecs().map((spec) => spec.tool_id)).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:extra.read",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
	});

	it("passes named extra capabilities through AINode runtime FlowServices assembly", async () => {
		const db = await openTempSessionDb();
		const services = createAINodeExecutionServices({
			db,
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
			extraCapabilities: [
				{
					capability_id: "runtime.extra.named_read",
					phase: "phase2",
					handlers: [extraReadOnlyHandler()],
				},
			],
		});

		expect(
			services.toolInvocationService.listSpecs().map((spec) => spec.tool_id),
		).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:extra.read",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
		expect(services.toolRuntimeManifest).toMatchObject({
			kind: "tool_runtime_manifest",
			capabilities: [
				{ capability_id: "runtime.framework_controls", handler_count: 3 },
				{ capability_id: "runtime.flow_variables", handler_count: 2 },
				{ capability_id: "runtime.agent_spawn.normalized", handler_count: 1 },
				{
					capability_id: "runtime.extra.named_read",
					tool_ids: ["tool:extra.read"],
				},
			],
			tool_ids: [
				"tool:ai_node.complete",
				"tool:ai_node.fail",
				"tool:user.input_request",
				"tool:flow.variables.list",
				"tool:flow.variables.get",
				"tool:agent.spawn",
				"tool:extra.read",
			],
		});
	});

	it.each([
		{ label: "Captain", surface: "captain_agent_tool_call" },
		{ label: "AINode", surface: "ai_node_tool_call" },
	] as const)(
		"forwards file-backed image Artifacts through the $label production ToolInvocation assembly",
		async ({ label, surface }) => {
			const db = await openTempSessionDb();
			const requests: Parameters<ImageGenerationBackend["render"]>[0][] = [];
			const backend: ImageGenerationBackend = {
				async render(request) {
					requests.push(request);
					return {
						mime: "image/png",
						bytes:
							request.references.length === 0
								? SOURCE_PNG_BYTES
								: EDITED_PNG_BYTES,
					};
				},
			};
			const suffix = label.toLowerCase();
			const services = createAINodeExecutionServices({
				db,
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({ scripts: [] }),
				extraHandlers: [
					createImageGenerationToolHandler({
						workspaceRoot: db.session.project_root,
						backend,
					}),
				],
			});
			const provenance = toolProvenance(db);
			const generated = await services.toolInvocationService.execute({
				tool_id: IMAGE_GENERATION_TOOL_ID,
				input: { prompt: `Generate a ${label} reference image` },
				surface,
				tool_invocation_id: `tool_invocation_image_generate_${suffix}`,
				operation_id: `tool_invocation_image_generate_${suffix}`,
				provenance,
			});
			expect(generated.result).toMatchObject({
				ok: true,
				structured: { mode: "generate", reference_count: 0 },
			});
			const generatedArtifactId = imageArtifactId(generated.result.structured);
			expect(getArtifactSync(db, generatedArtifactId)).toMatchObject({
				artifact_kind: "tool.image.generated",
				mime: "image/png",
				storage_kind: "file",
				size_bytes: SOURCE_PNG_BYTES.byteLength,
			});
			expect(
				Array.from(readArtifactBytesSync(db, generatedArtifactId) ?? []),
			).toEqual(Array.from(SOURCE_PNG_BYTES));

			startTurn(db, "turn_runtime_tools", "2026-05-19T02:00:01.003Z");
			const edited = await services.toolInvocationService.execute({
				tool_id: IMAGE_GENERATION_TOOL_ID,
				input: {
					prompt: `Edit the ${label} reference image`,
					referenced_artifact_ids: [generatedArtifactId],
				},
				surface,
				tool_invocation_id: `tool_invocation_image_edit_${suffix}`,
				operation_id: `tool_invocation_image_edit_${suffix}`,
				provenance,
			});
			expect(edited.result).toMatchObject({
				ok: true,
				structured: { mode: "edit", reference_count: 1 },
			});
			const editedArtifactId = imageArtifactId(edited.result.structured);
			expect(editedArtifactId).not.toBe(generatedArtifactId);
			expect(requests).toHaveLength(2);
			expect(requests[1]?.references).toHaveLength(1);
			expect(requests[1]?.references[0]).toMatchObject({
				mime: "image/png",
				name: `${generatedArtifactId}.png`,
			});
			expect(Array.from(requests[1]?.references[0]?.bytes ?? [])).toEqual(
				Array.from(SOURCE_PNG_BYTES),
			);
			expect(getArtifactSync(db, editedArtifactId)).toMatchObject({
				artifact_kind: "tool.image.generated",
				mime: "image/png",
				storage_kind: "file",
				size_bytes: EDITED_PNG_BYTES.byteLength,
			});
			expect(
				Array.from(readArtifactBytesSync(db, editedArtifactId) ?? []),
			).toEqual(Array.from(EDITED_PNG_BYTES));
			const detail = await readFreshToolInvocation(
				db,
				`tool_invocation_image_edit_${suffix}`,
			);
			expect(detail).toMatchObject({
				outcome: "success",
				artifact_ids: [editedArtifactId],
			});
			expect(detail).not.toHaveProperty("tool_kind");
			expect(detail).not.toHaveProperty("invocation_surface");
		},
	);

	it("fails before registry construction when a capability duplicates a runtime-owned tool", async () => {
		const db = await openTempSessionDb();

		expect(() =>
			createRuntimeToolCapabilityManifest({
				db,
				extraCapabilities: [
					{
						capability_id: "runtime.duplicate_agent_spawn",
						handlers: [duplicateAgentSpawnHandler()],
					},
				],
			}),
		).toThrow(
			"Tool tool:agent.spawn is registered by both runtime.agent_spawn.normalized and runtime.duplicate_agent_spawn.",
		);
	});

	it("turns a SQLite-like Error with code and message into a bounded generic terminal ToolError", async () => {
		const db = await openTempSessionDb();
		const sqliteLike = Object.assign(
			new Error(
				"database is locked at /Users/private/nimblings.sqlite token=secret",
			),
			{
				code: "SQLITE_BUSY_SNAPSHOT",
				errno: 517,
				byteOffset: -1,
			},
		);
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [throwingHandler(sqliteLike)],
		});

		const execution = await service.execute({
			tool_id: "tool:test.sqlite-like",
			input: {},
			surface: "test",
			tool_invocation_id: "tool_invocation_sqlite_error_privacy",
			operation_id: "tool_invocation_sqlite_error_privacy",
			provenance: toolProvenance(db),
		});

		expect(execution.result).toEqual({
			ok: false,
			summary: "Tool execution failed.",
			error: {
				code: "tool_handler_failed",
				message: "Tool execution failed.",
				retryable: false,
			},
		});
		expect(JSON.stringify(execution.result)).not.toContain("SQLITE_BUSY");
		expect(JSON.stringify(execution.result)).not.toContain("/Users/private");
		expect(
			await readFreshToolInvocation(db, "tool_invocation_sqlite_error_privacy"),
		).toMatchObject({
			operation_status: "finished",
			outcome: "failure",
			error_json: {
				code: "tool_handler_failed",
				message: "Tool execution failed.",
			},
		});
	});

	it("treats every arbitrary thrown shape as opaque and keeps exact retry durably event-idempotent", async () => {
		const genericFailure = {
			ok: false,
			summary: "Tool execution failed.",
			error: {
				code: "tool_handler_failed",
				message: "Tool execution failed.",
				retryable: false,
			},
		};
		const cases = thrownPrivacyCases();

		for (const [index, privacyCase] of cases.entries()) {
			const db = await openTempSessionDb();
			let handlerCalls = 0;
			const handler = throwingHandler(privacyCase.value);
			const originalExecute = handler.execute;
			handler.execute = (...args) => {
				handlerCalls += 1;
				return originalExecute(...args);
			};
			const suffix = `${index}_${privacyCase.name}`;
			const invocationId = `tool_invocation_opaque_throw_${suffix}`;
			const operationId = invocationId;
			const service = createRuntimeToolInvocationService({
				db,
				extraHandlers: [handler],
			});
			const request = {
				tool_id: "tool:test.sqlite-like",
				input: {},
				surface: "test",
				tool_invocation_id: invocationId,
				operation_id: operationId,
				provenance: toolProvenance(db),
			} as const;

			const first = await service.execute(request);
			expect(first.result, privacyCase.name).toEqual(genericFailure);
			expect(
				toolInvocationEventTypes(db, invocationId),
				privacyCase.name,
			).toEqual(TOOL_OPERATION_EVENT_TYPES);

			const second = await service.execute(request);
			expect(second.result, privacyCase.name).toEqual(first.result);
			expect(handlerCalls, privacyCase.name).toBe(1);
			expect(privacyCase.readCount(), privacyCase.name).toBe(0);
			expect(
				toolInvocationEventTypes(db, invocationId),
				privacyCase.name,
			).toEqual(TOOL_OPERATION_EVENT_TYPES);

			const invocation = await readFreshToolInvocation(db, invocationId);
			expect(invocation, privacyCase.name).toMatchObject({
				operation_status: "finished",
				outcome: "failure",
				error_json: {
					code: "tool_handler_failed",
					message: "Tool execution failed.",
				},
			});
			const serialized = JSON.stringify({ first, second, invocation });
			expect(serialized, privacyCase.name).not.toContain("private");
			expect(serialized, privacyCase.name).not.toContain("/Users/secret");
			expect(serialized, privacyCase.name).not.toContain("token=value");
		}
	});

	it.each(unsafeToolRequestIdentityCases())(
		"rejects unsafe exact-retry identity $name without callbacks or durable growth",
		async (identityCase) => {
			const db = await openTempSessionDb();
			let handlerCalls = 0;
			const service = createRuntimeToolInvocationService({
				db,
				extraHandlers: [identityHandler(() => (handlerCalls += 1))],
			});
			const invocationId = `tool_invocation_unsafe_identity_${identityCase.name}`;
			const operationId = invocationId;
			const request = {
				tool_id: "tool:test.identity",
				input: identityCase.initial as never,
				surface: "test" as const,
				tool_invocation_id: invocationId,
				operation_id: operationId,
				provenance: toolProvenance(db),
			};

			const first = await service.execute(request);
			expect(first.result).toEqual({ ok: true, summary: "identity executed" });
			expect(handlerCalls).toBe(1);
			const before = toolIdentityDurableCounts(db, invocationId, operationId);
			const attack = identityCase.attack();

			await expect(
				service.execute({ ...request, input: attack.value as never }),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(attack.callbacks()).toBe(0);
			expect(handlerCalls).toBe(1);
			expect(toolIdentityDurableCounts(db, invocationId, operationId)).toEqual(
				before,
			);
			expect(toolInvocationEventTypes(db, invocationId)).toEqual(
				TOOL_OPERATION_EVENT_TYPES,
			);
		},
	);

	it.each(["accessor", "proxy"] as const)(
		"rejects an unsafe %s execution-request envelope without callbacks or durable growth",
		async (attackKind) => {
			const db = await openTempSessionDb();
			let handlerCalls = 0;
			const service = createRuntimeToolInvocationService({
				db,
				extraHandlers: [identityHandler(() => (handlerCalls += 1))],
			});
			const invocationId = `tool_invocation_unsafe_envelope_${attackKind}`;
			const operationId = invocationId;
			const request = {
				tool_id: "tool:test.identity",
				input: { text: "safe" },
				surface: "test" as const,
				tool_invocation_id: invocationId,
				operation_id: operationId,
				provenance: toolProvenance(db),
			};
			await service.execute(request);
			const before = toolIdentityDurableCounts(db, invocationId, operationId);
			let callbacks = 0;
			let attack: unknown;
			if (attackKind === "accessor") {
				attack = { ...request };
				Object.defineProperty(attack, "input", {
					enumerable: true,
					get() {
						callbacks += 1;
						return { text: "safe" };
					},
				});
			} else {
				attack = new Proxy(request, {
					get(target, key, receiver) {
						callbacks += 1;
						return Reflect.get(target, key, receiver);
					},
					getOwnPropertyDescriptor(target, key) {
						callbacks += 1;
						return Reflect.getOwnPropertyDescriptor(target, key);
					},
					getPrototypeOf(target) {
						callbacks += 1;
						return Reflect.getPrototypeOf(target);
					},
					ownKeys(target) {
						callbacks += 1;
						return Reflect.ownKeys(target);
					},
				});
			}

			await expect(
				service.execute(attack as Parameters<typeof service.execute>[0]),
			).rejects.toThrow("Tool invocation request identity is invalid.");
			expect(callbacks).toBe(0);
			expect(handlerCalls).toBe(1);
			expect(toolIdentityDurableCounts(db, invocationId, operationId)).toEqual(
				before,
			);
		},
	);

	it("AGENT-003 A rejects a public model-call accessor with zero durable allocation", async () => {
		const db = await openTempSessionDb();
		let callbacks = 0;
		let handlerCalls = 0;
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [identityHandler(() => (handlerCalls += 1))],
		});
		const invocationId = "tool_invocation_public_invoke_accessor";
		const operationId = invocationId;
		const request = Object.create(Object.prototype, {
			tool_call: {
				enumerable: true,
				get() {
					callbacks += 1;
					throw new Error("PRIVATE invoke accessor /Users/secret");
				},
			},
			surface: { enumerable: true, value: "ai_node_tool_call" },
			provenance: { enumerable: true, value: toolProvenance(db) },
			tool_invocation_id: { enumerable: true, value: invocationId },
			operation_id: { enumerable: true, value: operationId },
		});

		await expect(
			service.invokeModelToolCall(
				request as Parameters<typeof service.invokeModelToolCall>[0],
			),
		).rejects.toThrow("Tool invocation request identity is invalid.");
		expect(callbacks).toBe(0);
		expect(handlerCalls).toBe(0);
		expect(toolIdentityDurableCounts(db, invocationId, operationId)).toEqual({
			events: 0,
			artifacts: 0,
			tool_invocations: 0,
			operations: 0,
		});
	});

	it("AGENT-003 A rejects an untrusted cancellation getter before durable start", async () => {
		const db = await openTempSessionDb();
		let callbacks = 0;
		let handlerCalls = 0;
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [identityHandler(() => (handlerCalls += 1))],
		});
		const invocationId = "tool_invocation_public_cancellation_accessor";
		const operationId = invocationId;
		const cancellation = Object.create(Object.prototype, {
			aborted: {
				enumerable: true,
				get() {
					callbacks += 1;
					throw new Error("PRIVATE cancellation getter /Users/secret");
				},
			},
		});

		await expect(
			service.execute({
				tool_id: "tool:test.identity",
				input: { text: "safe" },
				surface: "test",
				tool_invocation_id: invocationId,
				operation_id: operationId,
				provenance: toolProvenance(db),
				cancellation,
			}),
		).rejects.toThrow("Tool invocation request identity is invalid.");
		expect(callbacks).toBe(0);
		expect(handlerCalls).toBe(0);
		expect(toolIdentityDurableCounts(db, invocationId, operationId)).toEqual({
			events: 0,
			artifacts: 0,
			tool_invocations: 0,
			operations: 0,
		});
	});

	it.each(storageCancellationFacadeMutationCases())(
		"AGENT-003 aggregate P1 cancellation facade remediation rejects $name after an awaited storage boundary",
		async ({ id, install }) => {
			const db = await openTempSessionDb();
			const privateSentinel =
				"PRIVATE_STORAGE_CANCELLATION /Users/private/runtime token=secret";
			let hostileCallbacks = 0;
			let handlerCalls = 0;
			const handler = identityHandler(() => {
				handlerCalls += 1;
			});
			const baseExecute = handler.execute;
			handler.execute = (input, context) => {
				context.cancellation?.onAbort?.(() => undefined);
				return baseExecute(input, context);
			};
			const service = createRuntimeToolInvocationService({
				db,
				extraHandlers: [handler],
			});
			const invocationId = `tool_invocation_authentic_cancellation_${id}`;
			const operationId = invocationId;
			const cancellation = createToolCancellationController();
			const pending = service.execute({
				tool_id: "tool:test.identity",
				input: { text: "safe" },
				surface: "test",
				tool_invocation_id: invocationId,
				operation_id: operationId,
				provenance: toolProvenance(db),
				cancellation,
			});
			await Promise.resolve();
			const mutationAccepted = install(
				cancellation,
				() => {
					hostileCallbacks += 1;
				},
				privateSentinel,
			);
			let result: Awaited<typeof pending> | undefined;
			let thrownMessage: string | undefined;
			try {
				result = await pending;
			} catch (error) {
				thrownMessage = error instanceof Error ? error.message : "opaque throw";
			}
			const invocation = await readFreshToolInvocation(db, invocationId);
			const events = readStoredEventsSync(db);

			expect({
				mutationAccepted,
				hostileCallbacks,
				handlerCalls,
				thrownMessage,
				result: result?.result,
				eventTypes: toolInvocationEventTypes(db, invocationId),
				invocationOutcome: invocation?.outcome,
			}).toEqual({
				mutationAccepted: false,
				hostileCallbacks: 0,
				handlerCalls: 1,
				thrownMessage: undefined,
				result: { ok: true, summary: "identity executed" },
				eventTypes: TOOL_OPERATION_EVENT_TYPES,
				invocationOutcome: "success",
			});
			const serialized = JSON.stringify({ result, invocation, events });
			expect(serialized).not.toContain(privateSentinel);
			expect(serialized).not.toContain("/Users/private");
			expect(serialized).not.toContain("token=secret");
		},
	);

	it("AGENT-003 ambient cancellation listener authority remediation bypasses inherited numeric accessors after an awaited storage boundary", async () => {
		const db = await openTempSessionDb();
		const privateSentinel =
			"PRIVATE_ARRAY_PROTO /Users/private/runtime credential=secret";
		const priorDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"0",
		);
		let setterCalls = 0;
		let getterCalls = 0;
		let listenerCalls = 0;
		let listenerReason: string | undefined;
		let firstAbort: boolean | undefined;
		let repeatedAbort: boolean | undefined;
		let crossedAwaitBoundary = false;
		let bridgeIsDistinct = false;
		let cancellation!: ReturnType<typeof createToolCancellationController>;
		const handler: ToolHandler = {
			...identityHandler(() => undefined),
			async execute(ignoredInput, context) {
				await Promise.resolve();
				crossedAwaitBoundary = true;
				bridgeIsDistinct = context.cancellation !== cancellation;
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
					context.cancellation?.onAbort?.((reason) => {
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
				return { ok: true, summary: "storage listener authority preserved" };
			},
		};
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [handler],
		});
		const invocationId = "tool_invocation_ambient_listener_authority";
		const operationId = invocationId;
		cancellation = createToolCancellationController();
		const execution = await service.execute({
			tool_id: "tool:test.identity",
			input: { text: "safe" },
			surface: "test",
			tool_invocation_id: invocationId,
			operation_id: operationId,
			provenance: toolProvenance(db),
			cancellation,
		});
		const invocation = await readFreshToolInvocation(db, invocationId);
		const events = readStoredEventsSync(db);

		expect(Object.getOwnPropertyDescriptor(Array.prototype, "0")).toEqual(
			priorDescriptor,
		);
		expect({
			setterCalls,
			getterCalls,
			listenerCalls,
			listenerReason,
			firstAbort,
			repeatedAbort,
			crossedAwaitBoundary,
			bridgeIsDistinct,
			result: execution.result,
			eventTypes: toolInvocationEventTypes(db, invocationId),
			invocationOutcome: invocation?.outcome,
		}).toEqual({
			setterCalls: 0,
			getterCalls: 0,
			listenerCalls: 1,
			listenerReason: "interrupted",
			firstAbort: true,
			repeatedAbort: false,
			crossedAwaitBoundary: true,
			bridgeIsDistinct: true,
			result: { ok: true, summary: "storage listener authority preserved" },
			eventTypes: TOOL_OPERATION_EVENT_TYPES,
			invocationOutcome: "success",
		});
		const serialized = JSON.stringify({ execution, invocation, events });
		expect(serialized).not.toContain("PRIVATE_ARRAY_PROTO");
		expect(serialized).not.toContain("/Users/private");
		expect(serialized).not.toContain("credential=secret");
	});

	it("AGENT-003 cancellation listener receiver authority remediation contains receiver authority and opaque throws after an awaited storage boundary", async () => {
		const db = await openTempSessionDb();
		const privateSentinel =
			"PRIVATE_STORAGE_LISTENER /Users/private/runtime credential=secret";
		const defineOwnProperty = Object.defineProperty;
		const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
		const isArray = Array.isArray;
		const priorDescriptors = {
			Array: getOwnPropertyDescriptor(globalThis, "Array"),
			Object: getOwnPropertyDescriptor(globalThis, "Object"),
			ReflectApply: getOwnPropertyDescriptor(Reflect, "apply"),
			FunctionCall: getOwnPropertyDescriptor(Function.prototype, "call"),
			FunctionApply: getOwnPropertyDescriptor(Function.prototype, "apply"),
		};
		let cancellation!: ReturnType<typeof createToolCancellationController>;
		let crossedAwaitBoundary = false;
		let bridgeIsDistinct = false;
		let bridgeIsFrozen = false;
		let ambientCalls = 0;
		let throwInspectionReads = 0;
		let firstCalls = 0;
		let secondCalls = 0;
		let throwingCalls = 0;
		let afterThrowCalls = 0;
		let forgedCalls = 0;
		let abortThrew = false;
		let firstAbort: boolean | undefined;
		let repeatedAbort: boolean | undefined;
		const receivers: unknown[] = [];
		const retainedStores: unknown[] = [];
		const order: string[] = [];
		const hostileThrow = new Proxy(new Error(privateSentinel), {
			get() {
				throwInspectionReads += 1;
				throw new Error("Hostile storage listener throw was inspected.");
			},
			getOwnPropertyDescriptor() {
				throwInspectionReads += 1;
				throw new Error("Hostile storage listener throw was inspected.");
			},
			getPrototypeOf() {
				throwInspectionReads += 1;
				throw new Error("Hostile storage listener throw was inspected.");
			},
			ownKeys() {
				throwInspectionReads += 1;
				throw new Error("Hostile storage listener throw was inspected.");
			},
		});
		const handler: ToolHandler = {
			...identityHandler(() => undefined),
			async execute(ignoredInput, context) {
				await Promise.resolve();
				crossedAwaitBoundary = true;
				const bridge = context.cancellation;
				bridgeIsDistinct = bridge !== cancellation;
				bridgeIsFrozen = Object.isFrozen(bridge);
				try {
					defineOwnProperty(globalThis, "Array", {
						...priorDescriptors.Array,
						value: function HostileArray() {
							ambientCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					defineOwnProperty(globalThis, "Object", {
						...priorDescriptors.Object,
						value: function HostileObject() {
							ambientCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					defineOwnProperty(Reflect, "apply", {
						...priorDescriptors.ReflectApply,
						value: function hostileReflectApply() {
							ambientCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					defineOwnProperty(Function.prototype, "call", {
						...priorDescriptors.FunctionCall,
						value: function hostileFunctionCall() {
							ambientCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					defineOwnProperty(Function.prototype, "apply", {
						...priorDescriptors.FunctionApply,
						value: function hostileFunctionApply() {
							ambientCalls += 1;
							throw new Error(privateSentinel);
						},
					});
					bridge?.onAbort?.(function (this: undefined, reason) {
						firstCalls += 1;
						receivers.push(this);
						order.push(`first:${reason}`);
						if (isArray(this)) {
							retainedStores.push(this);
							defineOwnProperty(this, 1, {
								configurable: true,
								value: function (this: undefined, forgedReason: string) {
									forgedCalls += 1;
									order.push(`forged:${forgedReason}`);
								},
							});
						}
					});
					bridge?.onAbort?.(function (this: undefined, reason) {
						secondCalls += 1;
						receivers.push(this);
						order.push(`second:${reason}`);
					});
					bridge?.onAbort?.(function (this: undefined, reason) {
						throwingCalls += 1;
						receivers.push(this);
						order.push(`throw:${reason}`);
						throw hostileThrow;
					});
					bridge?.onAbort?.(function (this: undefined, reason) {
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
				} finally {
					if (priorDescriptors.FunctionApply) {
						defineOwnProperty(
							Function.prototype,
							"apply",
							priorDescriptors.FunctionApply,
						);
					}
					if (priorDescriptors.FunctionCall) {
						defineOwnProperty(
							Function.prototype,
							"call",
							priorDescriptors.FunctionCall,
						);
					}
					if (priorDescriptors.ReflectApply) {
						defineOwnProperty(Reflect, "apply", priorDescriptors.ReflectApply);
					}
					if (priorDescriptors.Object) {
						defineOwnProperty(globalThis, "Object", priorDescriptors.Object);
					}
					if (priorDescriptors.Array) {
						defineOwnProperty(globalThis, "Array", priorDescriptors.Array);
					}
				}
				return { ok: true, summary: "storage receiver authority preserved" };
			},
		};
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [handler],
		});
		const invocationId = "tool_invocation_listener_receiver_authority";
		const operationId = invocationId;
		cancellation = createToolCancellationController();
		const execution = await service.execute({
			tool_id: "tool:test.identity",
			input: { text: "safe" },
			surface: "test",
			tool_invocation_id: invocationId,
			operation_id: operationId,
			provenance: toolProvenance(db),
			cancellation,
		});
		const invocation = await readFreshToolInvocation(db, invocationId);
		const events = readStoredEventsSync(db);
		const retainedStoreLengths = retainedStores.map((value) =>
			isArray(value) ? value.length : -1,
		);
		const receiverKinds = receivers.map((value) =>
			value === undefined ? "undefined" : isArray(value) ? "array" : "other",
		);

		expect(getOwnPropertyDescriptor(globalThis, "Array")).toEqual(
			priorDescriptors.Array,
		);
		expect(getOwnPropertyDescriptor(globalThis, "Object")).toEqual(
			priorDescriptors.Object,
		);
		expect(getOwnPropertyDescriptor(Reflect, "apply")).toEqual(
			priorDescriptors.ReflectApply,
		);
		expect(getOwnPropertyDescriptor(Function.prototype, "call")).toEqual(
			priorDescriptors.FunctionCall,
		);
		expect(getOwnPropertyDescriptor(Function.prototype, "apply")).toEqual(
			priorDescriptors.FunctionApply,
		);
		expect({
			crossedAwaitBoundary,
			bridgeIsDistinct,
			bridgeIsFrozen,
			ambientCalls,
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
			throwInspectionReads,
			result: execution.result,
			eventTypes: toolInvocationEventTypes(db, invocationId),
			invocationOutcome: invocation?.outcome,
		}).toEqual({
			crossedAwaitBoundary: true,
			bridgeIsDistinct: true,
			bridgeIsFrozen: true,
			ambientCalls: 0,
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
			throwInspectionReads: 0,
			result: { ok: true, summary: "storage receiver authority preserved" },
			eventTypes: TOOL_OPERATION_EVENT_TYPES,
			invocationOutcome: "success",
		});
		const serialized = JSON.stringify({ execution, invocation, events });
		expect(serialized).not.toContain("PRIVATE_STORAGE_LISTENER");
		expect(serialized).not.toContain("/Users/private");
		expect(serialized).not.toContain("credential=secret");
	});

	it("AGENT-003 aggregate P1 cancellation facade remediation keeps storage-backed abort live, idempotent, and branded", async () => {
		const db = await openTempSessionDb();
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
		const handler: ToolHandler = {
			...identityHandler(() => undefined),
			async execute(ignoredInput, context) {
				context.cancellation?.onAbort?.((reason) => {
					listenerCalls += 1;
					listenerReason = reason;
				});
				enterHandler();
				await release;
				return {
					ok: false,
					summary: "storage-backed interruption",
					error: {
						code: context.cancellation?.reason ?? "cancelled",
						message: "Tool execution was interrupted.",
						retryable: false,
					},
				};
			},
		};
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [handler],
		});
		const cancellation = createToolCancellationController();
		const pending = service.execute({
			tool_id: "tool:test.identity",
			input: { text: "live" },
			surface: "test",
			tool_invocation_id: "tool_invocation_live_cancellation",
			operation_id: "tool_invocation_live_cancellation",
			provenance: toolProvenance(db),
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
		expect(
			toolInvocationEventTypes(db, "tool_invocation_live_cancellation"),
		).toEqual(TOOL_OPERATION_EVENT_TYPES);

		await expect(
			service.execute({
				tool_id: "tool:test.identity",
				input: { text: "forged" },
				surface: "test",
				tool_invocation_id: "tool_invocation_forged_cancellation",
				operation_id: "tool_invocation_forged_cancellation",
				provenance: toolProvenance(db),
				cancellation: { aborted: false },
			}),
		).rejects.toThrow("Tool invocation request identity is invalid.");
		expect(
			toolIdentityDurableCounts(
				db,
				"tool_invocation_forged_cancellation",
				"tool_invocation_forged_cancellation",
			),
		).toEqual({ events: 0, artifacts: 0, tool_invocations: 0, operations: 0 });
	});

	it("captures detached request identity, rejects later caller mutation, and accepts key reordering", async () => {
		const db = await openTempSessionDb();
		let handlerCalls = 0;
		const service = createRuntimeToolInvocationService({
			db,
			extraHandlers: [identityHandler(() => (handlerCalls += 1))],
		});
		const callerInput = {
			text: "before",
			nested: { alpha: 1, beta: 2 },
		};
		const request = {
			tool_id: "tool:test.identity",
			input: callerInput,
			surface: "test" as const,
			tool_invocation_id: "tool_invocation_detached_identity",
			operation_id: "tool_invocation_detached_identity",
			provenance: toolProvenance(db),
		};

		const first = await service.execute(request);
		callerInput.text = "after";
		const beforeMutationRetry = toolIdentityDurableCounts(
			db,
			request.tool_invocation_id,
			request.operation_id,
		);
		await expect(service.execute(request)).rejects.toThrow();
		expect(handlerCalls).toBe(1);
		expect(
			toolIdentityDurableCounts(
				db,
				request.tool_invocation_id,
				request.operation_id,
			),
		).toEqual(beforeMutationRetry);

		const exactRetry = await service.execute({
			...request,
			input: {
				nested: { beta: 2, alpha: 1 },
				text: "before",
			},
		});
		expect(exactRetry.result).toEqual(first.result);
		expect(handlerCalls).toBe(1);
		expect(
			toolIdentityDurableCounts(
				db,
				request.tool_invocation_id,
				request.operation_id,
			),
		).toEqual(beforeMutationRetry);
	});

	it.each([
		{ entrypoint: "execute", rejectTimer: false },
		{ entrypoint: "invokeModelToolCall", rejectTimer: true },
	] as const)(
		"AGENT-003 async marker lifecycle authority remediation closes terminal retry intrinsics for $entrypoint",
		async ({ entrypoint, rejectTimer }) => {
			const db = await openTempSessionDb();
			let handlerCalls = 0;
			const handler = identityHandler(() => (handlerCalls += 1));
			const service = createRuntimeToolInvocationService({
				db,
				extraHandlers: [handler],
			});
			if (entrypoint === "invokeModelToolCall") {
				appendNativeModelCallEvent(db, {
					event_type: "model.model_call.started",
					occurred_at: "2026-08-18T00:00:00.000Z",
					operation_id: "model_call_async_intrinsic_source",
					payload: {
						model_call_id: "model_call_async_intrinsic_source",
						operation_id: "model_call_async_intrinsic_source",
						provider_id: "fake",
						model_id: "deterministic",
						request: {
							model: { provider_id: "fake", model_id: "deterministic" },
							input: [],
							tools: [
								{
									id: handler.spec.tool_id,
									display_name: handler.spec.display_name,
									description: handler.spec.description,
									input_schema: handler.spec.input_schema,
									kind: handler.spec.kind,
									mutating: handler.spec.mutating,
								},
							],
							provenance: toolProvenance(db),
						},
						provenance: toolProvenance(db),
					},
				});
				appendNativeModelCallEvent(db, {
					event_type: "model.model_call.completed",
					occurred_at: "2026-08-18T00:00:00.001Z",
					operation_id: "model_call_async_intrinsic_source",
					payload: {
						model_call_id: "model_call_async_intrinsic_source",
						operation_id: "model_call_async_intrinsic_source",
						response: {
							status: "completed",
							tool_calls: [
								{
									tool_call_id: "model_tool_call_async_intrinsic",
									tool_id: handler.spec.tool_id,
									arguments_json: { text: "async intrinsic" },
								},
							],
						},
						operation_status: "finished",
						outcome: "success",
						provenance: toolProvenance(db),
					},
				});
			}
			const originalImmediate = db.transactionImmediate?.bind(db);
			if (!originalImmediate)
				throw new Error("Expected immediate transactions.");
			let immediateCalls = 0;
			let terminalAttempts = 0;
			db.transactionImmediate = ((fn) => {
				immediateCalls += 1;
				if (immediateCalls === 1) return originalImmediate(fn);
				terminalAttempts += 1;
				if (terminalAttempts === 1) {
					throw Object.assign(new Error("synthetic busy"), {
						code: "SQLITE_BUSY",
					});
				}
				return originalImmediate(fn);
			}) as SessionDbHandle["transactionImmediate"];

			const invocationId = `tool_invocation_async_intrinsic_${entrypoint}`;
			const operationId = invocationId;
			const originalPromise = globalThis.Promise;
			const originalTimer = globalThis.setTimeout;
			const promiseDescriptor = Object.getOwnPropertyDescriptor(
				globalThis,
				"Promise",
			);
			const timerDescriptor = Object.getOwnPropertyDescriptor(
				globalThis,
				"setTimeout",
			);
			if (!promiseDescriptor || !timerDescriptor) {
				throw new Error("Expected ambient async intrinsic descriptors.");
			}
			let promiseConstructions = 0;
			const promiseConstructionStacks: string[] = [];
			let timerCalls = 0;
			let resolverCallbacks = 0;
			class CountingPromise<T> extends originalPromise<T> {
				constructor(
					executor: (
						resolve: (value: T | PromiseLike<T>) => void,
						reject: (reason?: unknown) => void,
					) => void,
				) {
					const stack = new Error().stack ?? "missing stack";
					if (stack.includes("/src/storage/operations/toolInvocationPersistence.ts")) {
						promiseConstructions += 1;
						promiseConstructionStacks.push(stack);
					}
					super(executor);
				}
			}
			const hostileTimer = ((callback: () => void, delay?: number) => {
				timerCalls += 1;
				resolverCallbacks += 1;
				if (rejectTimer) throw new Error("hostile replacement timer");
				return originalTimer(callback, delay);
			}) as typeof setTimeout;
			let result: Awaited<ReturnType<typeof service.execute>> | undefined;
			let thrown: unknown;
			let ambientUntouched = false;
			try {
				Object.defineProperty(globalThis, "Promise", {
					...promiseDescriptor,
					value: CountingPromise,
				});
				Object.defineProperty(globalThis, "setTimeout", {
					...timerDescriptor,
					value: hostileTimer,
				});
				try {
					result =
						entrypoint === "execute"
							? await service.execute({
									tool_id: "tool:test.identity",
									input: { text: "async intrinsic" },
									surface: "test",
									tool_invocation_id: invocationId,
									operation_id: operationId,
									provenance: toolProvenance(db),
								})
							: await service.invokeModelToolCall({
									tool_call: {
										tool_call_id: "model_tool_call_async_intrinsic",
										tool_id: "tool:test.identity",
										arguments_json: { text: "async intrinsic" },
									},
									surface: "ai_node_tool_call",
									tool_invocation_id: invocationId,
									operation_id: operationId,
									provenance: {
										...toolProvenance(db),
										model_call_id: "model_call_async_intrinsic_source",
									},
								});
				} catch (error) {
					thrown = error;
				}
				ambientUntouched =
					globalThis.Promise === CountingPromise &&
					globalThis.setTimeout === hostileTimer;
			} finally {
				Object.defineProperty(globalThis, "Promise", promiseDescriptor);
				Object.defineProperty(globalThis, "setTimeout", timerDescriptor);
				db.transactionImmediate = originalImmediate;
			}

			expect(thrown).toBeUndefined();
			expect(result?.result).toEqual({
				ok: true,
				summary: "identity executed",
			});
			expect(handlerCalls).toBe(1);
			expect(terminalAttempts).toBe(2);
			expect(
				promiseConstructions,
				promiseConstructionStacks.join("\n---\n"),
			).toBe(0);
			expect(timerCalls).toBe(0);
			expect(resolverCallbacks).toBe(0);
			expect(ambientUntouched).toBe(true);
			expect(toolInvocationEventTypes(db, invocationId)).toEqual(
				TOOL_OPERATION_EVENT_TYPES,
			);
		},
	);
});

type UnsafeToolRequestIdentityCase = {
	name: string;
	initial: unknown;
	attack(): { value: unknown; callbacks(): number };
};

function unsafeToolRequestIdentityCases(): UnsafeToolRequestIdentityCase[] {
	return [
		{
			name: "accessor",
			initial: { value: "safe" },
			attack() {
				let calls = 0;
				return {
					value: Object.create(Object.prototype, {
						value: {
							enumerable: true,
							get() {
								calls += 1;
								return "safe";
							},
						},
					}),
					callbacks: () => calls,
				};
			},
		},
		{
			name: "proxy",
			initial: { value: "safe" },
			attack() {
				let calls = 0;
				const target = { value: "safe" };
				return {
					value: new Proxy(target, {
						get(targetValue, key, receiver) {
							calls += 1;
							return Reflect.get(targetValue, key, receiver);
						},
						getPrototypeOf(targetValue) {
							calls += 1;
							return Reflect.getPrototypeOf(targetValue);
						},
						ownKeys(targetValue) {
							calls += 1;
							return Reflect.ownKeys(targetValue);
						},
						getOwnPropertyDescriptor(targetValue, key) {
							calls += 1;
							return Reflect.getOwnPropertyDescriptor(targetValue, key);
						},
					}),
					callbacks: () => calls,
				};
			},
		},
		{
			name: "nested_proxy",
			initial: { nested: { value: "safe" } },
			attack() {
				let calls = 0;
				const target = { value: "safe" };
				return {
					value: {
						nested: new Proxy(target, {
							get(targetValue, key, receiver) {
								calls += 1;
								return Reflect.get(targetValue, key, receiver);
							},
							ownKeys(targetValue) {
								calls += 1;
								return Reflect.ownKeys(targetValue);
							},
						}),
					},
					callbacks: () => calls,
				};
			},
		},
		{
			name: "revoked_proxy",
			initial: {},
			attack() {
				const revoked = Proxy.revocable({}, {});
				revoked.revoke();
				return { value: revoked.proxy, callbacks: () => 0 };
			},
		},
		{
			name: "own_to_json",
			initial: { value: "safe" },
			attack() {
				let calls = 0;
				return {
					value: {
						value: "safe",
						toJSON() {
							calls += 1;
							return { value: "safe" };
						},
					},
					callbacks: () => calls,
				};
			},
		},
		{
			name: "inherited_to_json",
			initial: { value: "safe" },
			attack() {
				let calls = 0;
				const value = Object.create({
					toJSON() {
						calls += 1;
						return { value: "safe" };
					},
				}) as Record<string, unknown>;
				value.value = "safe";
				return { value, callbacks: () => calls };
			},
		},
		{
			name: "nan_collision",
			initial: { value: null },
			attack: () => ({ value: { value: Number.NaN }, callbacks: () => 0 }),
		},
		{
			name: "positive_infinity_collision",
			initial: { value: null },
			attack: () => ({
				value: { value: Number.POSITIVE_INFINITY },
				callbacks: () => 0,
			}),
		},
		{
			name: "negative_infinity_collision",
			initial: { value: null },
			attack: () => ({
				value: { value: Number.NEGATIVE_INFINITY },
				callbacks: () => 0,
			}),
		},
		{
			name: "undefined_property_collision",
			initial: {},
			attack: () => ({ value: { value: undefined }, callbacks: () => 0 }),
		},
		{
			name: "function_property_collision",
			initial: {},
			attack: () => ({ value: { value() {} }, callbacks: () => 0 }),
		},
		{
			name: "bigint",
			initial: { value: 1 },
			attack: () => ({ value: { value: 1n }, callbacks: () => 0 }),
		},
		{
			name: "sparse_array_collision",
			initial: { value: [null] },
			attack: () => ({ value: { value: new Array(1) }, callbacks: () => 0 }),
		},
		{
			name: "symbol_key_collision",
			initial: {},
			attack() {
				const value = { [Symbol("hidden")]: "secret" };
				return { value, callbacks: () => 0 };
			},
		},
		{
			name: "non_enumerable_collision",
			initial: {},
			attack() {
				const value = {};
				Object.defineProperty(value, "hidden", { value: "secret" });
				return { value, callbacks: () => 0 };
			},
		},
		{
			name: "unsupported_prototype",
			initial: { value: "safe" },
			attack() {
				const value = Object.create({ marker: true }) as Record<
					string,
					unknown
				>;
				value.value = "safe";
				return { value, callbacks: () => 0 };
			},
		},
		{
			name: "cycle",
			initial: {},
			attack() {
				const value: Record<string, unknown> = {};
				value.self = value;
				return { value, callbacks: () => 0 };
			},
		},
	];
}

type StorageCancellationFacadeMutationCase = {
	id: string;
	name: string;
	install(
		controller: ReturnType<typeof createToolCancellationController>,
		onHostileCallback: () => void,
		privateSentinel: string,
	): boolean;
};

function storageCancellationFacadeMutationCases(): StorageCancellationFacadeMutationCase[] {
	return [
		{
			id: "own_aborted_data",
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
			id: "own_aborted_accessor",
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
			id: "own_reason_data",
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
			id: "own_reason_accessor",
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
			id: "own_on_abort_data",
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
			id: "own_on_abort_accessor",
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
			id: "prototype_aborted_accessor",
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
			id: "prototype_reason_accessor",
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
			id: "prototype_on_abort_accessor",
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

function identityHandler(onExecute: () => void): ToolHandler {
	return {
		spec: {
			tool_id: "tool:test.identity",
			display_name: "Identity boundary",
			description: "Exercises exact ToolInvocation request identity.",
			input_schema: { type: "object" },
			kind: "builtin",
			mutating: false,
			spec_hash: "identity_boundary_v1",
		},
		execute() {
			onExecute();
			return { ok: true, summary: "identity executed" };
		},
	};
}

function toolIdentityDurableCounts(
	db: SessionDbHandle,
	toolInvocationId: string,
	operationId: string,
): Record<string, number> {
	const scalar = (sql: string, value?: string): number =>
		(
			db.sqlite.prepare(sql).get(...(value === undefined ? [] : [value])) as {
				count: number;
			}
		).count;
	return {
		events: scalar(
			"SELECT COUNT(*) AS count FROM events WHERE operation_id = ?",
			operationId,
		),
		artifacts: scalar("SELECT COUNT(*) AS count FROM artifacts"),
		tool_invocations: scalar(
			"SELECT COUNT(*) AS count FROM tool_invocations WHERE tool_invocation_id = ?",
			toolInvocationId,
		),
		operations: scalar(
			"SELECT COUNT(*) AS count FROM operations WHERE operation_id = ?",
			operationId,
		),
	};
}

function thrownPrivacyCases(): Array<{
	name: string;
	value: unknown;
	readCount(): number;
}> {
	const noReads = () => 0;
	const accessorReads = { count: 0 };
	const descriptorReads = { count: 0 };
	const nestedReads = { count: 0 };
	const inspectionReads = { count: 0 };
	return [
		{
			name: "plain",
			value: {
				code: "private_plain_code",
				message: "private plain /Users/secret/token=value",
				retryable: true,
			},
			readCount: noReads,
		},
		{
			name: "null_prototype",
			value: Object.assign(Object.create(null) as object, {
				code: "private_null_code",
				message: "private null prototype token=value",
			}),
			readCount: noReads,
		},
		{
			name: "fabricated_descriptor_proxy",
			value: new Proxy(
				{},
				{
					getPrototypeOf() {
						descriptorReads.count += 1;
						return Object.prototype;
					},
					ownKeys() {
						descriptorReads.count += 1;
						return ["code", "message", "retryable"];
					},
					getOwnPropertyDescriptor(ignoredTarget, property) {
						descriptorReads.count += 1;
						return {
							configurable: true,
							enumerable: true,
							writable: true,
							value:
								property === "retryable"
									? true
									: `private_${String(property)}_token=value`,
						};
					},
				},
			),
			readCount: () => descriptorReads.count,
		},
		{
			name: "nested_proxy",
			value: {
				code: "private_nested_code",
				message: "private nested token=value",
				detail_json: new Proxy(
					{},
					{
						getPrototypeOf() {
							nestedReads.count += 1;
							return Object.prototype;
						},
						ownKeys() {
							nestedReads.count += 1;
							return ["secret"];
						},
					},
				),
			},
			readCount: () => nestedReads.count,
		},
		{
			name: "accessor",
			value: Object.create(Object.prototype, {
				code: {
					enumerable: true,
					get() {
						accessorReads.count += 1;
						return "private_accessor_code";
					},
				},
				message: {
					enumerable: true,
					get() {
						accessorReads.count += 1;
						return "private accessor token=value";
					},
				},
			}),
			readCount: () => accessorReads.count,
		},
		{
			name: "throwing_inspection_proxy",
			value: new Proxy(
				{},
				{
					getPrototypeOf() {
						inspectionReads.count += 1;
						throw new Error("private inspection /Users/secret/token=value");
					},
				},
			),
			readCount: () => inspectionReads.count,
		},
	];
}

function toolInvocationEventTypes(
	db: SessionDbHandle,
	toolInvocationId: string,
): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT event_type FROM events WHERE operation_id=? ORDER BY event_seq",
			)
			.all(toolInvocationId) as Array<{ event_type: string }>
	).map((event) => event.event_type);
}

async function readFreshToolInvocation(
	db: SessionDbHandle,
	toolInvocationId: string,
) {
	const detail = await readOperationDetailFacts(db, toolInvocationId);
	if (!detail?.toolInvocation) return null;
	const artifactIds = (
		db.sqlite
			.prepare(
				"SELECT artifact_id FROM artifact_links WHERE operation_id=? ORDER BY role, ordinal",
			)
			.all(toolInvocationId) as Array<{ artifact_id: string }>
	).map((row) => row.artifact_id);
	return { ...detail.toolInvocation, artifact_ids: artifactIds };
}

function imageArtifactId(structured: unknown): string {
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured)
	) {
		throw new Error("Expected image result metadata.");
	}
	const artifactId = (structured as Record<string, unknown>).artifact_id;
	if (typeof artifactId !== "string") {
		throw new Error("Expected generated image Artifact ID.");
	}
	return artifactId;
}

async function openTempSessionDb(): Promise<SessionDbHandle> {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-runtime-tools-"));
	tempDirs.push(dir);
	const { db } = await openSessionDb({
		session_id: "session_runtime_tools",
		project_root: dir,
		state_dir: join(dir, ".nimblings", "sessions"),
	});
	handles.push(db);
	seedToolOwnerTurn(db);
	return db;
}

function seedToolOwnerTurn(db: SessionDbHandle): void {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_runtime_tools",
		conversation_id: "conversation_runtime_tools",
		created_at: "2026-05-19T02:00:00.000Z",
	});
	const admitted = submitCommand(db, {
		client_command_id: "client_runtime_tools",
		command_type: "captain.send_message",
		conversation_id: "conversation_runtime_tools",
		input: { text: "Exercise the Tool runtime." },
		server_ids: {
			command_id: "command_runtime_tools",
			input_item_id: "item_runtime_tools",
		},
		now: "2026-05-19T02:00:00.001Z",
	});
	if (admitted.kind !== "accepted") {
		throw new Error(
			`runtime_tool_owner_rejected: ${
				admitted.kind === "rejected" ? admitted.code : admitted.kind
			}`,
		);
	}
	applyQueuedCommand(
		db,
		"command_runtime_tools",
		{ turn_id: "turn_runtime_tools" },
		"2026-05-19T02:00:00.002Z",
	);
	startTurn(db, "turn_runtime_tools", "2026-05-19T02:00:00.003Z");
}

function toolProvenance(db: SessionDbHandle) {
	return {
		session_id: db.session.session_id,
		actor_id: "actor_runtime_tools",
		conversation_id: "conversation_runtime_tools",
		turn_id: "turn_runtime_tools",
	};
}

function extraReadOnlyHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:extra.read",
			display_name: "Extra Read",
			description: "Extra injected read-only tool.",
			input_schema: { type: "object", additionalProperties: false },
			kind: "builtin",
			mutating: false,
			spec_hash: "extra_read_v1",
			source: { component: "tools", ref: "extra.read" },
			annotations: { read_only: true, mutating: false },
		},
		execute() {
			return { ok: true, summary: "extra" };
		},
	};
}

function duplicateAgentSpawnHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:agent.spawn",
			display_name: "Duplicate Agent Spawn",
			description: "Duplicate test handler.",
			input_schema: { type: "object", additionalProperties: true },
			kind: "agent",
			mutating: true,
			spec_hash: "duplicate_agent_spawn_v1",
			source: { component: "agents", ref: "agent.spawn.duplicate" },
		},
		execute() {
			return { ok: true, summary: "duplicate" };
		},
	};
}

function throwingHandler(error: unknown): ToolHandler {
	return {
		spec: {
			tool_id: "tool:test.sqlite-like",
			display_name: "SQLite-like failure",
			description: "Throws a host-shaped SQLite Error.",
			input_schema: { type: "object", additionalProperties: false },
			kind: "builtin",
			mutating: false,
			spec_hash: "sqlite_like_failure_v1",
		},
		execute() {
			throw error;
		},
	};
}
