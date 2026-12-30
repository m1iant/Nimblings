import { describe, expect, it } from "vitest";
import { createProviderConfiguredAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	listTeammates,
	patchTeammateUpdateRoute,
	readTeammate,
	readConversationPage,
	readElementPage,
	readElementTree,
} from "../../../../../server";
import {
	resolveModelRuntimeConfig,
	type AuthoredModelRuntimeConfig,
} from "../../../../../config";
import { clearRemoteModelLimits, mergeRemoteModelLimits } from "../../../../../core";
import {
	currentModelSelection,
	readActorModelSelection,
} from "../../../../../server/settings/modelSelection";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	ensureCaptainActorConversation,
	listModelCallsSync,
	type SessionDbHandle,
} from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	admitConversationTurn,
	completeAssistantTurn,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";
import {
	createInMemoryTeammateRegistry,
	persistGraphVersion,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

function runtimeConfig(overrides: AuthoredModelRuntimeConfig = {}) {
	const result = resolveModelRuntimeConfig({
		default_provider_id: "openai",
		default_model_id: "base-model",
		providers: { openai: { model_id: "base-model", reasoning_effort: "high" } },
		captain_graph_generator: { model_id: "captain-model" },
		flow_runtime: { model_id: "flow-model" },
		...overrides,
	});
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
	return result.config;
}

async function fixture() {
	const db = await openTempSessionDb("model_selection_display");
	console.info(
		`MODEL-SELECTOR-DISPLAY-001 isolated workspace: ${db.session.project_root}`,
	);
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		title: "Captain",
	});
	const teammate = fakeTeammateDefinition(db.session.project_root, {
		id: "reviewer",
		name: "Reviewer",
		description: "Reviews code",
		prompt: "Review carefully.",
		model: "custom-review-model",
		reasoningEffort: "xhigh",
		tags: ["review"],
		maxTurns: 12,
	});
	const registry = createInMemoryTeammateRegistry([teammate]);
	const config = runtimeConfig();
	const buildContext = () =>
		createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			db,
			projectRoot: db.session.project_root,
			modelRuntimeConfig: config,
			liveProviderCalls: false,
			shellRuntime: "disabled",
			teammateRegistry: registry.registry,
		});
	return {
		db,
		config,
		teammate: teammate,
		registry,
		buildContext,
		context: buildContext(),
	};
}

function createChild(db: SessionDbHandle, teammateId?: string) {
	return createActorConversation(db, {
		actor_id: teammateId ? "actor_teammate" : "actor_child",
		actor_kind: teammateId ? "teammate" : "ordinary",
		teammate_id: teammateId,
		parent_actor_id: "actor_captain",
		conversation_id: teammateId
			? "conversation_teammate"
			: "conversation_child",
		title: teammateId ? "Review result" : "Child task",
	});
}

describe("Current model selection read projections", () => {
	it("uses Default agent for Captain and Captain-spawned children across DTO surfaces", async () => {
		const { db, context } = await fixture();
		createChild(db);
		const tree = await readElementTree(context, { navigationOnly: true });
		expect(tree.nodes[0]?.model_selection).toMatchObject({
			status: "available",
			source: "current_configuration",
			scope: "captain",
			provider_id: "openai",
			model_id: "captain-model",
			reasoning_effort: "high",
			effort_source: "provider_configuration",
		});
		expect(
			tree.nodes[0]?.children?.find((node) => node.kind === "actor")
				?.model_selection,
		).toMatchObject({
			scope: "agent",
			model_id: "captain-model",
			reasoning_effort: "high",
		});
		expect(
			await readConversationPage(context, "conversation_captain"),
		).toMatchObject({
			conversation: {
				model_selection: { model_id: "captain-model", scope: "captain" },
			},
		});
		expect(
			await readConversationPage(context, "conversation_child"),
		).toMatchObject({
			conversation: {
				model_selection: { model_id: "captain-model", scope: "agent" },
			},
		});
		expect(await readElementPage(context, "actor:actor_child")).toMatchObject({
			body: {
				actor: {
					model_selection: { model_id: "captain-model", reasoning_effort: "high" },
				},
			},
		});
		expect(await listModelCallsSync(db)).toEqual([]);
	});

	it("projects live Teammate overrides on list, tree, detail, Actor and Conversation; inherit restores Default agent defaults", async () => {
		const { db, context } = await fixture();
		createChild(db, "reviewer");
		expect((await listTeammates(context)).default_model_selection).toMatchObject({
			model_id: "captain-model", reasoning_effort: "high",
		});
		const selection = {
			model_id: "custom-review-model",
			reasoning_effort: "xhigh",
			effort_source: "teammate",
			teammate_id: "reviewer",
		};
		expect(
			(await listTeammates(context)).teammates[0]?.model_selection,
		).toMatchObject(selection);
		expect(
			(await readElementTree(context)).nodes.find(
				(node) => node.kind === "teammate",
			)?.model_selection,
		).toMatchObject(selection);
		expect(
			await readTeammate(context, { teammateId: "reviewer" }),
		).toMatchObject({ teammate: { model_selection: selection } });
		expect(
			await readElementPage(context, "actor:actor_teammate"),
		).toMatchObject({ body: { actor: { model_selection: selection } } });
		expect(
			await readConversationPage(context, "conversation_teammate"),
		).toMatchObject({ conversation: { model_selection: selection } });
		const updated = await patchTeammateUpdateRoute(
			context,
			{ sessionId: db.session.session_id, teammateId: "reviewer" },
			{
				client_command_id: "restore_inherit",
				payload: {
					model: "inherit",
					reasoning_effort: "inherit",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		expect(updated.body.status).toBe("completed");
		expect(
			await readTeammate(context, { teammateId: "reviewer" }),
		).toMatchObject({
			teammate: {
				model: "inherit",
				reasoning_effort: "inherit",
				prompt: "Review carefully.",
				tags: ["review"],
				max_turns: 12,
				model_selection: {
					model_id: "captain-model",
					reasoning_effort: "high",
					effort_source: "provider_configuration",
				},
			},
		});
		expect(
			await readConversationPage(context, "conversation_teammate"),
		).toMatchObject({
			conversation: {
				model_selection: { model_id: "captain-model", reasoning_effort: "high" },
			},
		});
	});

	it("uses normalized AINode ownership for both default and Teammate-bound Conversations", async () => {
		const { db, context } = await fixture();
		const draft = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.aiNode("plain", { context_mode: "fresh", initial_prompt: "Do work." })
			.aiNode("review", {
				context_mode: "fresh",
				initial_prompt: "Review work.",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("a", "start", "plain")
			.edge("b", "plain", "review")
			.edge("c", "review", "end")
			.build();
		await persistGraphVersion(db, "snapshot", draft, {
			teammateResolver: {
				async resolveTeammateRef(ref) {
					return { ok: true, ref };
				},
			},
		});
		createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
		markFlowRunRunning(db, "flow");
		createNodeRun(db, {
			node_run_id: "node_plain",
			flow_run_id: "flow",
			graph_node_id: "plain",
			status: "ready",
		});
		startNodeRun(db, "node_plain");
		createAINodeTurn(db, {
			node_run_id: "node_plain",
			prompt: "Do work.",
			conversation_id: "conversation_plain",
			input_item_id: "input_plain",
			turn_id: "turn_plain",
		});
		expect(
			await readConversationPage(context, "conversation_plain"),
		).toMatchObject({
			conversation: {
				owner: { kind: "default_ai_node" },
				model_selection: { model_id: "flow-model", reasoning_effort: "high" },
			},
		});
		createNodeRun(db, {
			node_run_id: "node_review",
			flow_run_id: "flow",
			graph_node_id: "review",
			status: "ready",
		});
		startNodeRun(db, "node_review");
		createAINodeTurn(db, {
			node_run_id: "node_review",
			prompt: "Review work.",
			teammate_id: "reviewer",
			actor_id: "actor_review_block",
			conversation_id: "conversation_review_block",
			input_item_id: "input_review",
			turn_id: "turn_review",
		});
		expect(
			await readConversationPage(context, "conversation_review_block"),
		).toMatchObject({
			conversation: {
				owner: { kind: "actor", teammate_id: "reviewer" },
				model_selection: {
					model_id: "custom-review-model",
					reasoning_effort: "xhigh",
				},
			},
		});
	});

	it("captures startup values, only refreshes on runtime reconstruction, and never rewrites historical calls", async () => {
		const { db, context, config, buildContext } = await fixture();
		admitConversationTurn(db, {
			commandId: "old_command",
			itemId: "old_input",
			turnId: "old_turn",
			text: "Old work",
			at: "2026-09-01T00:00:00.000Z",
		});
		completeAssistantTurn(db, {
			turnId: "old_turn",
			modelCallId: "old_model",
			itemId: "old_output",
			text: "Old result",
			startedAt: "2026-09-01T00:00:01.000Z",
			completedAt: "2026-09-01T00:00:02.000Z",
		});
		const history = await listModelCallsSync(db);
		config.selections.captain_graph_generator.model.model_id = "new-captain-model";
		if (config.providers.openai)
			config.providers.openai.reasoningEffort = "low";
		expect(
			await readConversationPage(context, "conversation_captain"),
		).toMatchObject({
			conversation: {
				model_selection: {
					source: "current_configuration",
					model_id: "captain-model",
					reasoning_effort: "high",
				},
			},
		});
		expect(
			await readConversationPage(buildContext(), "conversation_captain"),
		).toMatchObject({
			conversation: {
				model_selection: {
					source: "current_configuration",
					model_id: "new-captain-model",
					reasoning_effort: "low",
				},
			},
		});
		expect(await listModelCallsSync(db)).toEqual(history);
		expect(history[0]).toMatchObject({
			provider_id: "fixture",
			model_id: "deterministic",
		});
	});

	it.each(["openai", "anthropic"] as const)(
		"uses provider default when %s sends no effort",
		async (provider) => {
			const { db } = await fixture();
			const context = createProviderConfiguredAppServerContext({
				sessionId: db.session.session_id,
				db,
				shellRuntime: "disabled",
				liveProviderCalls: false,
				modelRuntimeConfig: runtimeConfig({
					default_provider_id: provider,
					providers: { [provider]: { model_id: "provider-model" } },
					captain_graph_generator: { provider_id: provider },
					flow_runtime: { provider_id: provider },
				}),
			});
			expect(currentModelSelection(context, "flow")).toMatchObject({
				status: "available",
				reasoning_effort: null,
				effort_source: "provider_default",
			});
		},
	);

	it("uses each runtime's provider fallback and displays Anthropic Teammate effort overrides", async () => {
		const { db, registry } = await fixture();
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			db,
			shellRuntime: "disabled",
			liveProviderCalls: false,
			teammateRegistry: registry.registry,
			modelRuntimeConfig: runtimeConfig({
				providers: {
					openai: { model_id: "captain-model", reasoning_effort: "max" },
					anthropic: { model_id: "flow-model" },
				},
				captain_graph_generator: { provider_id: "anthropic" },
				flow_runtime: { provider_id: "openai" },
			}),
		});
		expect(currentModelSelection(context, "flow")).toMatchObject({
			provider_id: "openai",
			reasoning_effort: "max",
		});
		expect(
			await readActorModelSelection(context, { teammate_id: "reviewer" }),
		).toMatchObject({
			provider_id: "anthropic",
			model_id: "custom-review-model",
			reasoning_effort: "xhigh",
			effort_source: "teammate",
		});
	});

	it("exposes unavailable Teammate and unknown adapter effort explicitly instead of guessing", async () => {
		const { db, context } = await fixture();
		createChild(db, "missing-teammate");
		expect(
			await readConversationPage(context, "conversation_teammate"),
		).toMatchObject({
			conversation: {
				model_selection: {
					status: "unavailable",
					model_id: null,
					reasoning_effort: null,
					teammate_id: "missing-teammate",
				},
			},
		});
		const withoutRuntime = { ...context, runtimeModelSelections: undefined };
		expect(currentModelSelection(withoutRuntime, "captain")).toMatchObject({
			status: "unavailable",
			effort_source: "unavailable",
		});
		expect(
			await readActorModelSelection(
				{ ...context, teammateRegistry: undefined },
				{ teammate_id: "reviewer" },
			),
		).toMatchObject({
			status: "unavailable",
			unavailable_reason: "Teammate registry is unavailable.",
		});
		const custom = createProviderConfiguredAppServerContext({
			sessionId: db.session.session_id,
			db,
			shellRuntime: "disabled",
			liveProviderCalls: false,
			modelRuntimeConfig: runtimeConfig(),
			adapter: new FakeProviderAdapter(),
			model: { provider_id: "fake", model_id: "fake-flow" },
		});
		expect(currentModelSelection(custom, "flow")).toMatchObject({
			status: "available",
			model_id: "fake-flow",
			reasoning_effort: null,
			effort_source: "unavailable",
		});
		const replaced = createProviderConfiguredAppServerContext({
			sessionId: db.session.session_id,
			db,
			shellRuntime: "disabled",
			liveProviderCalls: false,
			modelRuntimeConfig: runtimeConfig(),
			adapter: new FakeProviderAdapter({ id: "openai" }),
		});
		expect(currentModelSelection(replaced, "flow")).toMatchObject({
			provider_id: "openai",
			reasoning_effort: "high",
			effort_source: "provider_configuration",
		});
	});

	it("projects provider_default and role effort for custom openai_responses providers", async () => {
		const { db } = await fixture();
		const customDefault = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			db,
			shellRuntime: "disabled",
			liveProviderCalls: false,
			modelRuntimeConfig: runtimeConfig({
				default_provider_id: "sample-gateway",
				default_model_id: "sample/catalog/demo-gemini-pro",
				custom_providers: [
					{
						id: "sample-gateway",
						label: "Sample Gateway",
						protocol: "openai_responses",
						base_url: "https://gateway.example.com/v1",
						auth_source: "api_key_env",
						api_key_env: "SAMPLE_GATEWAY_API_KEY",
					},
				],
				captain_graph_generator: {
					provider_id: "sample-gateway",
					model_id: "sample/catalog/demo-gemini-pro",
				},
				flow_runtime: {
					provider_id: "sample-gateway",
					model_id: "sample/catalog/demo-gemini-pro",
					reasoning_effort: "high",
				},
			}),
		});
		expect(currentModelSelection(customDefault, "captain")).toMatchObject({
			status: "available",
			provider_id: "sample-gateway",
			model_id: "sample/catalog/demo-gemini-pro",
			reasoning_effort: null,
			effort_source: "provider_default",
		});
		expect(currentModelSelection(customDefault, "captain").unavailable_reason).toBeUndefined();
		expect(currentModelSelection(customDefault, "flow")).toMatchObject({
			status: "available",
			provider_id: "sample-gateway",
			model_id: "sample/catalog/demo-gemini-pro",
			reasoning_effort: "high",
			effort_source: "role_configuration",
		});

		try {
			mergeRemoteModelLimits([
				{
					model_id: "sample/catalog/demo-gemini-pro",
					supports_reasoning_effort: true,
					supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
					default_reasoning_effort: "medium",
				},
			]);
			const withCatalog = createProviderBackedCaptainGraphGeneratorAppServerContext({
				sessionId: db.session.session_id,
				db,
				shellRuntime: "disabled",
				liveProviderCalls: false,
				modelRuntimeConfig: runtimeConfig({
					default_provider_id: "sample-gateway",
					default_model_id: "sample/catalog/demo-gemini-pro",
					custom_providers: [
						{
							id: "sample-gateway",
							label: "Sample Gateway",
							protocol: "openai_responses",
							base_url: "https://gateway.example.com/v1",
							auth_source: "api_key_env",
							api_key_env: "SAMPLE_GATEWAY_API_KEY",
						},
					],
					captain_graph_generator: {
						provider_id: "sample-gateway",
						model_id: "sample/catalog/demo-gemini-pro",
					},
				}),
			});
			expect(currentModelSelection(withCatalog, "captain")).toMatchObject({
				effort_source: "provider_default",
				supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
				default_reasoning_effort: "medium",
			});
		} finally {
			clearRemoteModelLimits();
		}
	});
});
