import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTeammateRegistry } from "../../../../../config";
import {
	applyRemoteModelLimits,
	clearRemoteModelLimits,
} from "../../../../../core";
import {
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	patchTeammateUpdateRoute,
	postTeammateCreateRoute,
	type AppServerContext,
} from "../../../../../server";
import { postFlowRunRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { configuredTeammateCapability } from "../../../../../server/operations/teammateCapability";
import {
	validateModelAndReasoningEffort,
	validateTeammateModelSelection,
} from "../../../../../server/settings/modelSelection";
import type { ModelSelectionDTO } from "../../../../../server/settings/modelSelectionContracts";
import { createWorkspaceTeammateService } from "../../../../../server/settings/workspaceTeammateService";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createInMemoryTeammateRegistry,
	createTeammateAppServerContext,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import {
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const tempDirs: string[] = [];

afterEach(() => {
	clearRemoteModelLimits();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function selection(
	scope: ModelSelectionDTO["scope"],
	providerId: string,
	modelId: string,
): Readonly<ModelSelectionDTO> {
	return {
		status: "available",
		source: "current_configuration",
		scope,
		provider_id: providerId,
		model_id: modelId,
		reasoning_effort: "medium",
		effort_source: "provider_default",
	};
}

function makeRuntimeSelections(
	providerId = "openai",
	modelId = "gpt-6.3-astra",
): Pick<AppServerContext, "runtimeModelSelections"> {
	return {
		runtimeModelSelections: {
			captain: selection("captain", providerId, modelId),
			agent: selection("agent", providerId, modelId),
			flow: selection("flow", providerId, modelId),
		},
	};
}

function registerSampleCatalog() {
	applyRemoteModelLimits([
		{
			provider_id: "openai",
			model_id: "gpt-6.3-astra",
			supports_reasoning_effort: true,
			supported_reasoning_efforts: ["low", "medium", "high", "xhigh"],
			default_reasoning_effort: "medium",
		},
		{
			provider_id: "openai",
			model_id: "gpt-4.1-mini",
			supports_reasoning_effort: false,
			supported_reasoning_efforts: [],
		},
	]);
}

describe("strict model and reasoning_effort validation", () => {
	it("rejects nonexistent models and unsupported reasoning efforts when a provider catalog is known", () => {
		registerSampleCatalog();

		expect(
			validateModelAndReasoningEffort({
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				explicitModelId: "gpt-astra-6.3",
			}),
		).toMatchObject({
			ok: false,
			code: "model_not_available",
			message: expect.stringContaining('Model "gpt-astra-6.3" is not available'),
		});

		expect(
			validateModelAndReasoningEffort({
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				explicitModelId: "gpt-6.3-astra",
				explicitReasoningEffort: "ultra",
			}),
		).toMatchObject({
			ok: false,
			code: "reasoning_effort_unsupported",
			message: expect.stringContaining('Reasoning effort "ultra" is not supported'),
		});

		expect(
			validateModelAndReasoningEffort({
				providerId: "openai",
				modelId: "gpt-4.1-mini",
				explicitModelId: "gpt-4.1-mini",
				explicitReasoningEffort: "high",
			}),
		).toMatchObject({
			ok: false,
			code: "reasoning_effort_unsupported",
			message: expect.stringContaining("does not support reasoning effort"),
		});

		expect(
			validateModelAndReasoningEffort({
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				explicitModelId: "gpt-6.3-astra",
				explicitReasoningEffort: "xhigh",
			}),
		).toEqual({ ok: true });

		expect(
			validateModelAndReasoningEffort({
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				explicitModelId: "inherit",
				explicitReasoningEffort: "inherit",
			}),
		).toEqual({ ok: true });

		// Custom provider without a discovered catalog does not reject custom model ids.
		expect(
			validateModelAndReasoningEffort({
				providerId: "custom-gateway",
				modelId: "my-custom-model",
				explicitModelId: "my-custom-model",
				explicitReasoningEffort: "high",
			}),
		).toEqual({ ok: true });
	});

	it("rejects WorkspaceTeammateService create and update with unavailable model or unsupported effort", async () => {
		registerSampleCatalog();
		const root = mkdtempSync(join(tmpdir(), "nimblings-model-val-"));
		tempDirs.push(root);
		const projectRoot = join(root, "workspace");
		const service = createWorkspaceTeammateService({
			projectRoot,
			registry: createTeammateRegistry(),
			modelSelections: () => makeRuntimeSelections(),
		});

		await expect(
			service.mutate({
				operation: "create",
				body: {
					client_command_id: "cmd_bad_model",
					teammate: {
						name: "Auditor",
						description: "Independent review.",
						prompt: "Audit the plan.",
						model: "gpt-astra-6.3",
					},
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			code: "model_not_available",
		});

		await expect(
			service.mutate({
				operation: "create",
				body: {
					client_command_id: "cmd_bad_effort",
					teammate: {
						name: "Auditor",
						description: "Independent review.",
						prompt: "Audit the plan.",
						model: "gpt-6.3-astra",
						reasoningEffort: "ultra",
					},
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			code: "reasoning_effort_unsupported",
		});
		expect(existsSync(projectRoot)).toBe(false);

		const created = await service.mutate({
			operation: "create",
			body: {
				client_command_id: "cmd_good_create",
				teammate: {
					name: "Auditor",
					description: "Independent review.",
					prompt: "Audit the plan.",
					model: "gpt-6.3-astra",
					reasoningEffort: "high",
				},
			},
		});
		expect(created.status).toBe("completed");
		if (created.status !== "completed" || !created.teammate_id) {
			throw new Error("Expected completed teammate creation with teammate_id");
		}
		const id = created.teammate_id;

		// Updating model to gpt-4.1-mini while keeping existing reasoningEffort "high" must fail.
		await expect(
			service.mutate({
				operation: "update",
				teammateId: id,
				body: {
					client_command_id: "cmd_incompatible_model",
					teammate: { model: "gpt-4.1-mini" },
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			code: "reasoning_effort_unsupported",
		});

		// Updating model to gpt-4.1-mini while clearing reasoningEffort to inherit succeeds.
		const updated = await service.mutate({
			operation: "update",
			teammateId: id,
			body: {
				client_command_id: "cmd_compatible_update",
				teammate: { model: "gpt-4.1-mini", reasoningEffort: "inherit" },
			},
		});
		expect(updated.status).toBe("completed");
	});

	it("rejects session teammate routes and Captain teammate capability when model or effort is invalid", async () => {
		registerSampleCatalog();
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry();
		const context: AppServerContext = {
			...createTeammateAppServerContext(db, fake.registry),
			...makeRuntimeSelections(),
		};
		const requestedBy = {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: "turn_setup",
		};

		const routeBad = await postTeammateCreateRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "cmd_route_bad_model",
				payload: {
					id: "auditor",
					name: "Auditor",
					description: "Audit.",
					prompt: "Audit.",
					requested_by: requestedBy,
					model: "gpt-astra-6.3",
				},
			},
		);
		expect(routeBad.http_status).toBe(200);
		expect(routeBad.body).toMatchObject({
			status: "failed",
			error: { code: "model_not_available" },
		});
		expect(fake.calls).toHaveLength(0);

		await ensureCaptainSessionFacts(
			db,
			db.session.session_id,
			() => "2026-05-16T00:00:00.000Z",
		);
		const capability = configuredTeammateCapability({
			sessionId: db.session.session_id,
			db,
			adapter: new FakeProviderAdapter({ id: "openai" }),
			model: { provider_id: "openai", model_id: "gpt-6.3-astra" },
			teammateRegistry: fake.registry,
			modelSelections: () => makeRuntimeSelections(),
		});
		const createHandler = capability.handlers?.find(
			(handler) => handler.spec.tool_id === "tool:teammate.create",
		);
		expect(createHandler).toBeDefined();
		const toolCtx = {
			provenance: {
				session_id: db.session.session_id,
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: "turn_setup",
			},
			tool_call_id: "call_bad_model",
			tool_id: "tool:teammate.create",
			signal: new AbortController().signal,
			policy: { allow: "*", deny: [] } as never,
		} as never;
		const capBadModel = await createHandler?.execute(
			{
				id: "auditor",
				name: "Auditor",
				description: "Audit.",
				prompt: "Audit.",
				model: "gpt-astra-6.3",
			},
			toolCtx,
		);
		expect(capBadModel).toMatchObject({
			ok: false,
			error: { code: "model_not_available" },
		});

		const capBadEffort = await createHandler?.execute(
			{
				id: "auditor",
				name: "Auditor",
				description: "Audit.",
				prompt: "Audit.",
				model: "gpt-6.3-astra",
				reasoning_effort: "ultra",
			},
			toolCtx,
		);
		expect(capBadEffort).toMatchObject({
			ok: false,
			error: { code: "reasoning_effort_unsupported" },
		});
		expect(fake.calls).toHaveLength(0);

		const good = await postTeammateCreateRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "cmd_route_good",
				payload: {
					id: "auditor",
					name: "Auditor",
					description: "Audit.",
					prompt: "Audit.",
					requested_by: requestedBy,
					model: "gpt-6.3-astra",
					reasoning_effort: "high",
				},
			},
		);
		expect(good.http_status).toBe(200);
		expect(good.body.status).toBe("completed");

		const badUpdate = await patchTeammateUpdateRoute(
			context,
			{ sessionId: "session_app_server", teammateId: "auditor" },
			{
				client_command_id: "cmd_route_bad_update",
				payload: {
					requested_by: requestedBy,
					model: "gpt-nonexistent",
				},
			},
		);
		expect(badUpdate.http_status).toBe(200);
		expect(badUpdate.body).toMatchObject({
			status: "failed",
			error: { code: "model_not_available" },
		});
	});

	it("rejects conversation model override to a nonexistent model on a catalog-backed provider", async () => {
		registerSampleCatalog();
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			db.session.session_id,
			() => "2026-05-16T00:00:00.000Z",
		);
		const adapter = new FakeProviderAdapter({ id: "openai" });
		const context: AppServerContext = {
			...createAppServerContextWithoutCaptain({
				sessionId: db.session.session_id,
				db,
				adapter,
				model: { provider_id: "openai", model_id: "gpt-6.3-astra" },
				ids: createDeterministicIdSource("conv-model-val"),
				now: () => "2026-05-16T00:00:00.000Z",
			}),
			...makeRuntimeSelections(),
		};

		const rejected = await handleAppServerHttpMutationRequest(context, {
			method: "PATCH",
			path: `/sessions/${context.sessionId}/conversations/conversation_captain/model-selection`,
			body: JSON.stringify({
				expected_revision: 0,
				model_id: "gpt-astra-6.3",
				reasoning_effort: null,
			}),
		});
		expect(rejected.statusCode).toBe(400);
		expect(JSON.parse(rejected.body)).toMatchObject({
			code: "model_selection_invalid",
			message: expect.stringContaining('Model "gpt-astra-6.3" is not available'),
		});
	});

	it("rejects FlowRun startup before creation when a referenced Teammate has an unavailable model", async () => {
		registerSampleCatalog();
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			db.session.session_id,
			() => "2026-05-16T00:00:00.000Z",
		);
		const adapter = new FakeProviderAdapter({ id: "openai" });
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "project_auditor",
				name: "Project Auditor",
				description: "Audit plan",
				prompt: "Audit the project plan.",
				model: "gpt-astra-6.3",
				reasoningEffort: "high",
			}),
		]);
		const context = createAppServerContextWithoutCaptain({
			sessionId: db.session.session_id,
			db,
			adapter,
			model: { provider_id: "openai", model_id: "gpt-6.3-astra" },
			ids: createDeterministicIdSource("flow-model-preflight"),
			now: () => "2026-05-16T00:00:00.000Z",
			teammateRegistry: fake.registry,
		});
		context.runtimeModelSelections =
			makeRuntimeSelections().runtimeModelSelections;

		const graph = createGraphFixtureBuilder({
			contract: {
				teammate_refs: [{ teammateId: "project_auditor" }],
			},
		})
			.start("start")
			.aiNode("audit_1", {
				teammate_ref: { teammateId: "project_auditor" },
				context_mode: "fresh",
				initial_prompt: "Audit it.",
			})
			.end("end")
			.edge("e1", "start", "audit_1")
			.edge("e2", "audit_1", "end")
			.build();

		await persistCompiledGraph(db, "gv_bad_auditor", graph, {
			teammateResolver: {
				async resolveTeammateRef(ref) {
					return { ok: true as const, ref: ref as never };
				},
			},
		});

		const response = await postFlowRunRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "cmd_run_bad_auditor",
				payload: {
					conversation_id: "conversation_captain",
					graph_id: testGraphIdForVersion("gv_bad_auditor"),
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);

		expect(response.http_status).toBe(200);
		expect(response.body).toMatchObject({
			status: "failed",
			error: {
				code: "graph_capability_unsupported",
				message: expect.stringContaining("gpt-astra-6.3"),
			},
		});
	});

	it("rejects validateTeammateModelSelection when updating model without clearing incompatible effort", () => {
		registerSampleCatalog();
		expect(
			validateTeammateModelSelection(makeRuntimeSelections(), {
				model: "gpt-4.1-mini",
				existing: { model: "gpt-6.3-astra", reasoningEffort: "high" },
			}),
		).toMatchObject({
			ok: false,
			code: "reasoning_effort_unsupported",
		});
	});
});
