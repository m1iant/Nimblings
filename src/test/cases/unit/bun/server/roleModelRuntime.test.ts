import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute, postGraphVersionRunRoute, readConversationPage } from "../../../../../server";
import { resolveModelRuntimeConfig, resolveDefaultProductModelRuntimeConfig, type AuthoredModelRuntimeConfig } from "../../../../../config";
import { currentModelSelection } from "../../../../../server/settings/modelSelection";
import { resolveRuntimeModelRefs, type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { listModelCallsSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { createInMemoryTeammateRegistry, fakeTeammateDefinition, persistGraphVersion, drainAppServerRuntime, testGraphIdForVersion } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

class RoleAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		const request = input.request;
		this.requests.push(request);
		if (
			request.provenance.actor_id === "actor_captain" &&
			!request.provenance.node_run_id &&
			!request.input.some((item) => item.kind === "tool_result")
		) {
			// A new spawn is a Nimbling; Teammates keep their own selection. No ordinary Agent is started any more.
			for (const role of ["nimbling", "custom", "inherited"]) {
				yield {
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: `spawn_${role}`,
						tool_id: "tool:agent.spawn",
						arguments_json: {
							prompt: `Complete ${role} work.`,
							target:
								role === "custom" || role === "inherited"
									? { kind: "teammate", teammate_id: role }
									: { kind: "new" },
						},
					},
				};
			}
		} else if (request.provenance.node_run_id) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `complete_${request.provenance.node_run_id}`,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "Completed." },
				},
			};
		} else {
			yield { kind: "text_delta", text: "Completed." };
		}
		yield { kind: "completed", response: { status: "completed" } };
	}
}

function configuration(crossProvider: boolean) {
	const config: AuthoredModelRuntimeConfig = {
		default_provider_id: "openai",
		providers: {
			openai: { model_id: "provider-fallback", reasoning_effort: "max" },
			anthropic: { model_id: "claude-fallback" },
		},
		captain_graph_generator: { model_id: "agent-sol", reasoning_effort: "high" },
		flow_runtime: crossProvider
			? { provider_id: "anthropic", model_id: "flow-claude" }
			: { model_id: "block-astra", reasoning_effort: "xhigh" },
		nimbling_agent: { model_id: "nimbling-luna", reasoning_effort: "low" },
	};
	const result = resolveModelRuntimeConfig(config);
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
	return result.config;
}

describe("role model runtime selections", () => {
	it("defaults every role to explicit Sol and validates role effort without changing authored legacy models", () => {
		const config = resolveDefaultProductModelRuntimeConfig();
		for (const role of Object.values(config.selections))
			expect(role.model.model_id).toBe("gpt-6.2-sol");
		const legacy = resolveModelRuntimeConfig({
			providers: { openai: { model_id: "gpt-5.6" } },
		});
		expect(legacy).toMatchObject({
			ok: true,
			config: { selections: { captain_graph_generator: { modelId: "gpt-5.6" } } },
		});
		const invalid = resolveModelRuntimeConfig({
			providers: { openai: { model_id: "test" } },
			nimbling_agent: { reasoning_effort: "wrong" },
		});
		expect(invalid).toMatchObject({
			ok: false,
			diagnostics: [{ path: "models.nimbling_agent.reasoning_effort" }],
		});
	});

	it("keeps explicit injected model refs for Nimbling when default runtime configuration is present", async () => {
		const config = resolveDefaultProductModelRuntimeConfig();
		const injected = {
			provider_id: "scenario-adapter",
			model_id: "scenario-model",
		};
		expect(
			resolveRuntimeModelRefs({
				runtimeConfig: config,
				flowRuntimeModel: injected,
				captainGraphGeneratorModel: injected,
			}),
		).toEqual({
			flowRuntimeModel: injected,
			captainGraphGeneratorModel: injected,
			nimblingModel: injected,
		});
		const db = await openTempSessionDb("role_model_injected");
		console.info(
			`SETTINGS-ROLE-DEFAULTS-001 owned fixture ${db.session.project_root}`,
		);
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const registry = createInMemoryTeammateRegistry(
			["custom", "inherited"].map((id) =>
				fakeTeammateDefinition(db.session.project_root, {
					id,
					name: id,
					description: id,
					prompt: id,
					model: "inherit",
				}),
			),
		);
		const adapter = new RoleAdapter({ id: injected.provider_id });
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			db,
			modelRuntimeConfig: config,
			model: injected,
			graphGeneratorModel: injected,
			adapter,
			liveProviderCalls: false,
			shellRuntime: "disabled",
			teammateRegistry: registry.registry,
		});
		const result = await postCaptainUserMessageRoute(
			context,
			{ sessionId: db.session.session_id },
			{
				client_command_id: "injected_roles",
				payload: {
					message_text: "Delegate all roles.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		expect(result.body.status).toBe("completed");
		expect(adapter.requests).toHaveLength(5);
		for (const request of adapter.requests)
			expect(request.model).toEqual(injected);
		expect(currentModelSelection(context, "nimbling")).toMatchObject({
			provider_id: injected.provider_id,
			model_id: injected.model_id,
		});
		expect(
			(await listModelCallsSync(db)).every(
				(call) =>
					call.provider_id === injected.provider_id &&
					call.outcome === "success",
			),
		).toBe(true);
	});

	it.each([[false, "medium"], [true, "none"], [false, "max"]] as const)(
		"emits distinct role requests and matching DTOs through real Captain/spawn/AINode paths (cross provider: %s, Teammate effort: %s)",
		async (crossProvider, teammateEffort) => {
			const db = await openTempSessionDb(`role_model_runtime_${crossProvider}`);
			console.info(
				`SETTINGS-ROLE-DEFAULTS-001 owned fixture ${db.session.project_root}`,
			);
			await ensureCaptainSessionFacts(db, undefined, undefined);
			const registry = createInMemoryTeammateRegistry([
				fakeTeammateDefinition(db.session.project_root, {
					id: "custom",
					name: "Custom",
					description: "Custom selection",
					prompt: "Custom work",
					model: "teammate-terra",
					reasoningEffort: teammateEffort,
				}),
				fakeTeammateDefinition(db.session.project_root, {
					id: "inherited",
					name: "Inherited",
					description: "Inherited selection",
					prompt: "Inherited work",
					model: "inherit",
					reasoningEffort: "inherit",
				}),
			]);
			const adapters = [
				new RoleAdapter({ id: "openai" }),
				new RoleAdapter({ id: "anthropic" }),
			];
			const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
				sessionId: db.session.session_id,
				db,
				projectRoot: db.session.project_root,
				modelRuntimeConfig: configuration(crossProvider),
				modelAdapters: adapters,
				liveProviderCalls: false,
				shellRuntime: "disabled",
				teammateRegistry: registry.registry,
			});
			const result = await postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "spawn_roles",
					payload: {
						message_text: "Delegate the four tasks.",
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			expect(result.body.status).toBe("completed");
			const children = db.sqlite
				.prepare(
					"SELECT actor_kind, teammate_id, actor_id, conversation_id FROM actors JOIN conversations ON conversations.owner_actor_id=actors.actor_id WHERE actor_kind!='captain'",
				)
				.all() as Array<{
				actor_kind: string;
				teammate_id?: string;
				actor_id: string;
				conversation_id: string;
			}>;
			expect(children).toHaveLength(3);
			for (const child of children) {
				const model =
					child.teammate_id === "custom"
						? "teammate-terra"
						: child.actor_kind === "nimbling"
							? "nimbling-luna"
							: "agent-sol";
				const effort =
					child.teammate_id === "custom"
						? teammateEffort
						: child.actor_kind === "nimbling"
							? "low"
							: "high";
				const request = adapters
					.flatMap((adapter) => adapter.requests)
					.find((request) => request.provenance.actor_id === child.actor_id);
				expect(request).toMatchObject({
					model: { provider_id: "openai", model_id: model },
					inference: { reasoning_effort: effort },
				});
				expect(
					await readConversationPage(context, child.conversation_id),
				).toMatchObject({
					conversation: {
						model_selection: { model_id: model, reasoning_effort: effort },
					},
				});
			}
			for (const request of adapters
				.flatMap((adapter) => adapter.requests)
				.filter((request) => request.provenance.actor_id === "actor_captain")) {
				expect(request).toMatchObject({
					model: { model_id: "agent-sol" },
					inference: { reasoning_effort: "high" },
				});
			}
			expect(currentModelSelection(context, "captain")).toMatchObject({
				model_id: "agent-sol",
				reasoning_effort: "high",
				effort_source: "role_configuration",
			});
			const draft = createGraphFixtureBuilder({
				contract: {
					teammate_refs: [
						{ teammateId: "custom" },
						{ teammateId: "inherited" },
					],
				},
			})
				.start("start")
				.aiNode("plain", {
					context_mode: "fresh",
					initial_prompt: "Plain work",
				})
				.aiNode("custom", {
					context_mode: "fresh",
					initial_prompt: "Custom work",
					teammate_ref: { teammateId: "custom" },
				})
				.aiNode("inherited", {
					context_mode: "fresh",
					initial_prompt: "Inherited work",
					teammate_ref: { teammateId: "inherited" },
				})
				.end("end")
				.edge("a", "start", "plain")
				.edge("b", "plain", "custom")
				.edge("c", "custom", "inherited")
				.edge("d", "inherited", "end")
				.build();
			await persistGraphVersion(db, "role_snapshot", draft, {
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return { ok: true, ref };
					},
				},
			});
			const run = await postGraphVersionRunRoute(
				context,
				{ sessionId: db.session.session_id, graphVersionId: "role_snapshot" },
				{
					client_command_id: "run_roles",
					payload: {
						graph_id: testGraphIdForVersion("role_snapshot"),
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			if (
				run.body.status !== "accepted" ||
				run.body.target_ref?.kind !== "flow_run"
			)
				throw new Error(JSON.stringify(run));
			expect(
				await drainAppServerRuntime(context, run.body.target_ref.flow_run_id),
			).toBe("succeeded");
			const blocks = adapters
				.flatMap((adapter) => adapter.requests)
				.filter((request) => request.provenance.node_run_id);
			expect(blocks).toHaveLength(3);
			for (const request of blocks) {
				const plain = request.provenance.graph_node_id === "plain";
				const custom = request.provenance.graph_node_id === "custom";
				const model = plain
					? crossProvider
						? "flow-claude"
						: "block-astra"
					: custom
						? "teammate-terra"
						: "agent-sol";
				const effort = plain
					? crossProvider
						? undefined
						: "xhigh"
					: custom
						? teammateEffort
						: "high";
				expect(request.model).toEqual({
					provider_id: plain && crossProvider ? "anthropic" : "openai",
					model_id: model,
				});
				expect(request.inference?.reasoning_effort).toBe(effort);
				expect(
					await readConversationPage(
						context,
						request.provenance.conversation_id ?? "",
					),
				).toMatchObject({
					conversation: {
						model_selection: {
							model_id: model,
							reasoning_effort: effort ?? null,
						},
					},
				});
			}
			expect(
				(await listModelCallsSync(db)).every((call) => call.outcome === "success"),
			).toBe(true);
			if (!crossProvider && teammateEffort === "medium") {
				for (const child of children) {
					const reply = await handleAppServerHttpMutationRequest(context, {
						method: "POST",
						path: `/sessions/${db.session.session_id}/conversations/${child.conversation_id}/agent-messages`,
						body: JSON.stringify({ client_command_id: `reply-${child.actor_id}`, payload: { message: `Follow up with ${child.actor_kind}` } }),
					});
					expect(reply.statusCode).toBe(200);
					await context.agentRuntime?.waitForIdle();
					const newest = db.sqlite.prepare("SELECT status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal DESC LIMIT 1")
						.get(child.conversation_id) as { status: string };
					expect(newest.status).toBe("completed");
				}
			}
		},
	);
});
