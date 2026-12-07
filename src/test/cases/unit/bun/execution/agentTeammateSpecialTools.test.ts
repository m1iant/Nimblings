import { afterEach, describe, expect, it } from "vitest";

import { DELEGATED_TASK_PROMPT } from "../../../../../prompts";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import type { AppServerContext } from "../../../../../server";
import { ExecutionIntentionalYieldError } from "../../../../../execution/types";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import type { TeammateRegistry } from "../../../../../config";
import type { EffectiveAbilityPolicy, JsonValue } from "../../../../../core";
import {
	createAINodeExecutionServices,
	readToolResultFollowups,
} from "../../../../../execution";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import {
	applyQueuedCommand,
	completeTurnWithAssistantOutput,
	createActorConversation,
	createGraphWithSnapshot,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	readOperationDetailFacts,
	startTurn,
	submitAgentDirectMessage,
	submitCommand,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import type { AnyToolHandler } from "../../../../../tools";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";
import {
	AdmissionThenMissingTeammateRegistry,
	AgentChainAdapter,
	assertIntegrity,
	at,
	TeammateGraphAdapter,
	TeammateLaneAdapter,
	TeammatePolicyAdapter,
	CrossParentAdapter,
	teammateDefinition,
	teammateRegistryFor,
	cleanupFlowRuntimeFixtures,
	count,
	dispatchTeammateSpawn,
	drainParentUntilTerminal,
	freshDb,
	LaterBusyAgentAdapter,
	MutableTeammateRegistry,
	one,
	operationEvents,
	parentRequest,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

afterEach(cleanupFlowRuntimeFixtures);

function inertModelTool(
	toolId: string,
	kind: "skill_loader" | "mcp" | "builtin",
): AnyToolHandler {
	return {
		spec: {
			tool_id: toolId,
			display_name: toolId,
			description: `Current ${kind} fixture ${toolId}.`,
			input_schema: { type: "object", additionalProperties: false },
			kind,
			mutating: false,
			source: {
				component: kind === "mcp" ? "mcp" : kind === "builtin" ? "tools" : "skills",
				ref: toolId,
			},
		},
		execute() {
			return { ok: true, summary: `${toolId} completed.` };
		},
	};
}

class NestedAtomicSiblingAdapter implements ModelProviderAdapter {
	readonly id = "nested-atomic-siblings";
	readonly requests: AdapterStreamInput["request"][] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const text = input.request.input.map((item) => item.text).join("\n");
		const agentResults = input.request.input.filter(
			(item) => item.tool_result?.toolId === "tool:agent.spawn",
		);
		if (agentResults.length === 2) {
			yield {
				kind: "text_delta",
				text:
					input.request.provenance.actor_id === "actor_captain"
						? "captain-joined-two-children"
						: "child-a-joined-two-grandchildren",
			};
			yield completedModelEvent();
			return;
		}
		if (text.includes("CAPTAIN-ATOMIC-TWO")) {
			// A Nimbling cannot spawn, so the child that delegates further is a Teammate.
			yield spawnEvent("call_captain_sibling_a", "CHILD-A-ATOMIC-TWO", "nested-lead");
			yield spawnEvent("call_captain_sibling_b", "CHILD-B-DONE");
			yield toolCallsCompletedEvent();
			return;
		}
		if (text.includes("CHILD-A-ATOMIC-TWO")) {
			yield spawnEvent("call_agent_grandchild_a", "GRANDCHILD-A-DONE");
			yield spawnEvent("call_agent_grandchild_b", "GRANDCHILD-B-DONE");
			yield toolCallsCompletedEvent();
			return;
		}
		if (
			text.includes("CHILD-B-DONE") ||
			text.includes("GRANDCHILD-A-DONE") ||
			text.includes("GRANDCHILD-B-DONE")
		) {
			yield {
				kind: "text_delta",
				text: `done:${input.request.provenance.actor_id}`,
			};
			yield completedModelEvent();
			return;
		}
		throw new Error("Unexpected nested atomic sibling request.");
	}
}

function spawnEvent(
	toolCallId: string,
	prompt: string,
	teammateId?: string,
): Extract<ModelStreamEvent, { kind: "tool_call_completed" }> {
	return {
		kind: "tool_call_completed",
		tool_call: {
			tool_call_id: toolCallId,
			tool_id: "tool:agent.spawn",
			arguments_json: {
				prompt,
				target: teammateId ? { kind: "teammate", teammate_id: teammateId } : { kind: "new" },
			},
		},
	};
}

function completedModelEvent(): Extract<
	ModelStreamEvent,
	{ kind: "completed" }
> {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "stop" },
	};
}

function toolCallsCompletedEvent(): Extract<
	ModelStreamEvent,
	{ kind: "completed" }
> {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "tool_calls" },
	};
}

describe("normalized Phase 2D Agent, Teammate, and TypeScript production vertical", () => {
	it("runs a real Captain Model tool call through Agent spawn, child Model, handoff, and parent continuation", async () => {
		const db = await freshDb("phase2d_agent_chain");
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: at(10),
		});
		const admitted = submitCommand(db, {
			client_command_id: "client_agent_chain",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "PARENT-SPAWN" },
			server_ids: {
				command_id: "command_agent_chain",
				input_item_id: "item_agent_chain",
			},
			now: at(11),
		});
		expect(admitted.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_agent_chain",
			{ turn_id: "turn_agent_chain" },
			at(12),
		);
		startTurn(db, "turn_agent_chain", at(13));

		const adapter = new AgentChainAdapter();
		const clock = createDeterministicClock({
			now: at(20),
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("phase2d-agent-chain");
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids,
			now: () => clock.tick(),
			captainEffectivePolicy: createCaptainEffectivePolicy(),
			model: { provider_id: "fake", model_id: "agent-chain" },
			adapter,
		});
		const parentPersistence = createStorageModelCallPersistence({
			db,
			now: () => clock.tick(),
		});
		const parentSpawnRequest = parentRequest({
			turnId: "turn_agent_chain",
			text: "PARENT-SPAWN",
			tools: [
				{
					id: "tool:agent.spawn",
					description: "Spawn a real child Agent.",
					input_schema: services.toolInvocationService.getSpec(
						"tool:agent.spawn",
					)?.input_schema ?? { type: "object" },
					kind: "agent",
				},
			],
		});
		const parentSpawnResponse = await generateDurableModel({
			request: parentSpawnRequest,
			adapter,
			persistence: parentPersistence,
			execution: {
				model_call_id: "model_parent_spawn",
				operation_id: "model_parent_spawn",
				owner_actor_id: "actor_captain",
			},
		});
		const spawnCall =
			parentSpawnResponse.tool_calls?.[0] ??
			parentSpawnResponse.output_parts?.find(
				(part) => part.kind === "tool_call",
			)?.tool_call;
		if (!spawnCall) {
			throw new Error(
				`Parent did not emit agent.spawn: ${JSON.stringify(parentSpawnResponse)}`,
			);
		}
		const spawnExecution =
			await services.toolInvocationService.invokeModelToolCall({
				tool_call: spawnCall,
				surface: "captain_agent_tool_call",
				effectivePolicy: createCaptainEffectivePolicy(),
				provenance: {
					session_id: db.session.session_id,
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
					turn_id: "turn_agent_chain",
					model_call_id: "model_parent_spawn",
				},
			});
		expect(spawnExecution.result).toMatchObject({
			ok: true,
			completion: "deferred",
			structured: { kind: "agent.spawned" },
		});
		expect(
			(
				await readOperationDetailFacts(db, spawnExecution.operation_id, {
					resolveToolKind: (toolId) =>
						services.toolInvocationService.getSpec(toolId)?.kind,
				})
			)?.toolInvocation,
		).toMatchObject({
			tool_invocation_id: spawnExecution.tool_invocation_id,
			tool_kind: "agent",
			invocation_surface: "captain_agent_tool_call",
		});
		expect(
			one<{ status: string }>(
				db,
				"SELECT status FROM turns WHERE turn_id='turn_agent_chain'",
			),
		).toEqual({ status: "waiting_agent" });

		const childResults =
			await services.agentRuntime.drainParentDependencies(
				"turn_agent_chain",
			);
		expect(childResults).toHaveLength(1);
		expect(childResults[0]?.status).toBe("completed");
		const child = one<{
			child_turn_id: string;
			child_status: string;
			tool_status: string;
			tool_outcome: string;
			result_item_id: string;
		}>(
			db,
			`SELECT spawn.child_turn_id, child.status AS child_status,
			        operation.operation_status AS tool_status,
			        operation.outcome AS tool_outcome, tool.result_item_id
			 FROM agent_spawns spawn
			 JOIN turns child ON child.turn_id=spawn.child_turn_id
			 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id`,
		);
		expect(child).toMatchObject({
			child_status: "completed",
			tool_status: "finished",
			tool_outcome: "success",
		});
		expect(
			one<{ status: string }>(
				db,
				"SELECT status FROM turns WHERE turn_id='turn_agent_chain'",
			),
		).toEqual({ status: "queued" });
		expect(count(db, "agent_spawns")).toBe(1);
		expect(count(db, "actors")).toBe(2);
		expect(count(db, "model_calls")).toBe(2);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM sqlite_schema WHERE name='turn_waits'",
			).total,
		).toBe(0);

		startTurn(db, "turn_agent_chain", at(30));
		const followups = readToolResultFollowups(db, "turn_agent_chain");
		expect(followups).toHaveLength(1);
		expect(followups[0]?.snapshot).toMatchObject({
			toolId: "tool:agent.spawn",
			ok: true,
			structured: { kind: "agent.result", text: "child-result" },
		});
		const continuation = await generateDurableModel({
			request: parentRequest({
				turnId: "turn_agent_chain",
				text: "PARENT-CONTINUE child-result",
				toolResult: followups[0]?.snapshot,
			}),
			adapter,
			persistence: parentPersistence,
			execution: {
				model_call_id: "model_parent_continue",
				operation_id: "model_parent_continue",
				owner_actor_id: "actor_captain",
			},
		});
		expect(continuation.assistant_text).toBe("parent-final");
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn_agent_chain",
			status: "completed",
			assistant: {
				conversation_id: "conversation_captain",
				text: "parent-final",
				model_call_id: "model_parent_continue",
			},
			terminal_at: at(31),
		});

		expect(adapter.requests).toHaveLength(3);
		expect(adapter.requests[1]?.provenance).toMatchObject({
			actor_id: expect.stringMatching(/^actor_/),
			turn_id: child.child_turn_id,
		});
		expect(
			adapter.requests[1]?.input.some((item) =>
				item.text.includes("CHILD-DELEGATION"),
			),
		).toBe(true);
		expect(
			adapter.requests[2]?.input.some(
				(item) =>
					item.kind === "tool_result" &&
					item.tool_result?.toolId === "tool:agent.spawn",
			),
		).toBe(true);
		const eventTypes = db.sqlite
			.prepare("SELECT event_type FROM events ORDER BY event_seq")
			.all() as Array<{ event_type: string }>;
		const ordered = eventTypes.map((event) => event.event_type);
		expect(ordered.indexOf("operation.starting")).toBeLessThan(
			ordered.indexOf("actor.created", 1),
		);
		const childTerminal = one<{ event_seq: number }>(
			db,
			`SELECT event_seq FROM events
			 WHERE event_type='turn.terminal' AND subject_id=?`,
			child.child_turn_id,
		);
		const spawnTerminal = one<{ event_seq: number }>(
			db,
			`SELECT event_seq FROM events
			 WHERE event_type='operation.terminal'
			   AND operation_id=(SELECT agent_spawn_id FROM agent_spawns LIMIT 1)`,
		);
		expect(childTerminal.event_seq).toBeLessThan(spawnTerminal.event_seq);
		// A new spawn is a Nimbling. After its task returned, nothing new started:
		// still one spawn, and the parent's Agent row knows the child kind (no Teammate id).
		const childConversationId = one<{conversation_id:string}>(db,
			"SELECT conversation_id FROM turns WHERE turn_id=?", child.child_turn_id).conversation_id;
		expect(count(db, "agent_spawns")).toBe(1);
		const readContext = { db, sessionId: db.session.session_id, now: () => clock.tick(), agentRuntime: services.agentRuntime } as AppServerContext;
		const childPage = await readConversationPage(readContext, childConversationId);
		if (childPage?.status !== "ok") throw new Error("child conversation page unavailable");
		expect(childPage.recent_turns[0]).toMatchObject({ delegation: { parent_actor_kind: "captain", parent_label: "Captain agent", parent_conversation_id: expect.any(String),
			spawn_operation_id: spawnExecution.operation_id, result_returned_at: expect.any(String) } });
		expect(childPage.recent_turns[0]?.delegation?.parent_node).toBeUndefined();
		const captainPage = await readConversationPage(readContext, one<{conversation_id:string}>(db, "SELECT conversation_id FROM turns WHERE turn_id=?", childPage.recent_turns[0]!.delegation!.parent_turn_id).conversation_id);
		if (captainPage?.status !== "ok") throw new Error("captain conversation page unavailable");
		const spawnItem = captainPage.recent_turns.flatMap((turn) => turn.items).find((item) => item.tool?.tool_id === "tool:agent.spawn" && item.tool.agent);
		expect(spawnItem?.tool?.agent).toMatchObject({ spawn_state: "created", child_actor_kind: "nimbling", child_conversation_id: childConversationId });
		expect(spawnItem?.tool?.agent?.child_teammate_id).toBeUndefined();
		await services.agentRuntime.waitForIdle();
		assertIntegrity(db);
	});

	it("atomically joins Captain siblings and spawned-Agent siblings through their real model surfaces", async () => {
		const db = await freshDb("phase2d_nested_atomic_siblings");
		const clock = createDeterministicClock({ now: at(70), step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const adapter = new NestedAtomicSiblingAdapter();
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("phase2d-nested-atomic-siblings"),
			now: () => clock.tick(),
			teammateRegistry: teammateRegistryFor(teammateDefinition("nested-lead", "Lead the nested work.")),
			model: { provider_id: adapter.id, model_id: "nested-atomic" },
			graphGeneratorModel: {
				provider_id: adapter.id,
				model_id: "nested-atomic",
			},
			modelAdapters: [adapter],
		});

		const response = await postCaptainUserMessageRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "client_phase2d_nested_atomic_siblings",
				payload: {
					message_text: "CAPTAIN-ATOMIC-TWO",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);

		expect(response).toMatchObject({
			http_status: 200,
			body: { status: "completed" },
		});
		expect(adapter.requests).toHaveLength(7);
		expect(count(db, "agent_spawns")).toBe(4);
		expect(count(db, "tool_invocations")).toBe(4);
		expect(
			db.sqlite
				.prepare(
					`SELECT source_model_call_id, COUNT(*) AS total
					 FROM tool_invocations GROUP BY source_model_call_id ORDER BY source_model_call_id`,
				)
				.all(),
		).toEqual([
			expect.objectContaining({ total: 2 }),
			expect.objectContaining({ total: 2 }),
		]);
		expect(
			db.sqlite
				.prepare(
					`SELECT turn_row.actor_id, COUNT(*) AS total
					 FROM model_calls call JOIN turns turn_row ON turn_row.turn_id=call.turn_id
					 GROUP BY turn_row.actor_id ORDER BY total DESC, turn_row.actor_id`,
				)
				.all()
				.map((row) => (row as { total: number }).total),
		).toEqual([2, 2, 1, 1, 1]);
		expect(
			db.sqlite
				.prepare(
					`SELECT status, COUNT(*) AS total FROM turns GROUP BY status ORDER BY status`,
				)
				.all(),
		).toEqual([{ status: "completed", total: 5 }]);
		const surfaces: string[] = [];
		for (const row of db.sqlite
			.prepare("SELECT tool_invocation_id FROM tool_invocations")
			.all() as Array<{ tool_invocation_id: string }>) {
			const detail = await readOperationDetailFacts(
				db,
				row.tool_invocation_id,
				{
					resolveToolKind: (toolId) =>
						context.toolInvocationService?.getSpec(toolId)?.kind,
				},
			);
			if (detail?.toolInvocation?.invocation_surface) {
				surfaces.push(detail.toolInvocation.invocation_surface);
			}
		}
		expect(surfaces.sort()).toEqual([
			"agent_tool_call",
			"agent_tool_call",
			"captain_agent_tool_call",
			"captain_agent_tool_call",
		]);
		assertIntegrity(db);
	});

	it("naturally drains an Agent child from the accepted ordinary Captain command entry", async () => {
		const db = await freshDb("phase2d_captain_agent_entry");
		const clock = createDeterministicClock({
			now: at(100),
			step_ms: 1,
		});
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const adapter = new AgentChainAdapter();
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("phase2d-captain-agent-entry"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "agent-chain" },
			graphGeneratorModel: {
				provider_id: adapter.id,
				model_id: "agent-chain",
			},
			modelAdapters: [adapter],
		});

		const response = await postCaptainUserMessageRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "client_phase2d_captain_agent_entry",
				payload: {
					message_text: "PARENT-SPAWN",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);

		expect(response).toMatchObject({
			http_status: 200,
			body: { status: "completed" },
		});
		expect(adapter.requests).toHaveLength(3);
		expect(
			adapter.requests[2]?.input.some(
				(item) =>
					item.kind === "tool_result" &&
					item.tool_result?.toolId === "tool:agent.spawn" &&
					item.tool_result.structured !== undefined,
			),
		).toBe(true);
		expect(
			one<{ status: string }>(
				db,
				`SELECT status FROM turns
				 WHERE actor_id='actor_captain' ORDER BY turn_ordinal DESC LIMIT 1`,
			),
		).toEqual({ status: "completed" });
		expect(
			one<{
				child_status: string;
				tool_status: string;
				tool_outcome: string;
			}>(
				db,
				`SELECT child.status AS child_status,
				        operation.operation_status AS tool_status,
				        operation.outcome AS tool_outcome
				 FROM agent_spawns spawn
				 JOIN turns child ON child.turn_id=spawn.child_turn_id
				 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id`,
			),
		).toEqual({
			child_status: "completed",
			tool_status: "finished",
			tool_outcome: "success",
		});
		expect(count(db, "model_calls")).toBe(3);
		expect(count(db, "agent_spawns")).toBe(1);
		assertIntegrity(db);
	});

	it("allows a later same-child round and records a cross-parent attempt as an invalid Tool", async () => {
		const db = await freshDb("phase2d_agent_round_rules");
		const clock = createDeterministicClock({
			now: at(200),
			step_ms: 1,
		});
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const adapter = new LaterBusyAgentAdapter();
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("phase2d-agent-round-rules"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "agent-round-rules" },
			graphGeneratorModel: {
				provider_id: adapter.id,
				model_id: "agent-round-rules",
			},
			modelAdapters: [adapter],
		});

		const response = await postCaptainUserMessageRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "client_phase2d_agent_round_rules",
				payload: {
					message_text: "LATER-BUSY",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		expect(response).toMatchObject({
			http_status: 200,
			body: { status: "completed" },
		});
		expect(adapter.requests).toHaveLength(5);
		const secondChildRequest = adapter.requests.find((request) =>
			request.input.some((item) => item.text.includes("ROUND-TWO")),
		);
		if (!secondChildRequest) {
			throw new Error("Expected the later same-child ModelRequest.");
		}
		expect(
			secondChildRequest.input.filter((item) =>
				item.text.includes("round-one-result"),
			),
		).toEqual([
			expect.objectContaining({
				kind: "history",
				role_hint: "assistant",
				text: "round-one-result",
			}),
		]);
		expect(
			secondChildRequest.input.some((item) => item.title === "result_handoff"),
		).toBe(false);
		expect(count(db, "agent_spawns")).toBe(2);
		const rounds = db.sqlite
			.prepare(`
				SELECT child.actor_id, child.turn_id, child.status,
				       operation.operation_status, operation.outcome
				FROM agent_spawns spawn
				JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
				ORDER BY child.created_at, child.turn_id
			`)
			.all() as Array<{
			actor_id: string;
			turn_id: string;
			status: string;
			operation_status: string;
			outcome: string;
		}>;
		expect(rounds).toHaveLength(2);
		expect(new Set(rounds.map((round) => round.actor_id)).size).toBe(1);
		expect(new Set(rounds.map((round) => round.turn_id)).size).toBe(2);
		expect(
			rounds.map((round) => [
				round.status,
				round.operation_status,
				round.outcome,
			]),
		).toEqual([
			["completed", "finished", "success"],
			["completed", "finished", "success"],
		]);
		const childActorId = rounds[0]?.actor_id;
		if (!childActorId) throw new Error("Expected the durable child Actor.");
		createActorConversation(db, {
			actor_id: "actor_cross_parent",
			actor_kind: "teammate",
			parent_actor_id: "actor_captain",
			teammate_id: "cross-parent-teammate",
			conversation_id: "conversation_cross_parent",
			created_at: clock.tick(),
		});
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "item_cross_parent",
				conversation_id: "conversation_cross_parent",
				item_kind: "user_input",
				text_body: "Attempt cross-parent target.",
				created_at: clock.tick(),
			});
			createTurnInTx(tx, {
				turn_id: "turn_cross_parent",
				conversation_id: "conversation_cross_parent",
				input_item_id: item.item_id,
				actor_id: "actor_cross_parent",
				execution_teammate_id: "cross-parent-teammate",
				created_at: clock.tick(),
			});
		});
		startTurn(db, "turn_cross_parent", clock.tick());
		const crossAdapter = new CrossParentAdapter(childActorId);
		const crossResponse = await generateDurableModel({
			request: {
				model: { provider_id: crossAdapter.id, model_id: "cross-parent" },
				input: [
					{
						kind: "history",
						role_hint: "user",
						layer: "owning_actor_history",
						text: "CROSS-PARENT",
						priority: 7,
					},
				],
				tools: context.toolInvocationService
					? [
							{
								id: "tool:agent.spawn",
								description: "Spawn an Agent.",
								input_schema: context.toolInvocationService.getSpec(
									"tool:agent.spawn",
								)?.input_schema ?? { type: "object" },
								kind: "agent",
							},
						]
					: [],
				provenance: {
					session_id: db.session.session_id,
					actor_id: "actor_cross_parent",
					conversation_id: "conversation_cross_parent",
					turn_id: "turn_cross_parent",
				},
			},
			adapter: crossAdapter,
			persistence: createStorageModelCallPersistence({
				db,
				now: () => clock.tick(),
			}),
			execution: {
				model_call_id: "model_cross_parent",
				operation_id: "model_cross_parent",
				owner_actor_id: "actor_cross_parent",
			},
		});
		const crossCall = crossResponse.tool_calls?.[0];
		if (!crossCall || !context.toolInvocationService) {
			throw new Error("Expected cross-parent Agent Tool call.");
		}
		const beforeCrossSpawns = count(db, "agent_spawns");
		const beforeCrossTurns = count(db, "turns");
		const crossExecution =
			await context.toolInvocationService.invokeModelToolCall({
				tool_call: crossCall,
				surface: "agent_tool_call",
				effectivePolicy: createCaptainEffectivePolicy(),
				provenance: {
					session_id: db.session.session_id,
					actor_id: "actor_cross_parent",
					conversation_id: "conversation_cross_parent",
					turn_id: "turn_cross_parent",
					model_call_id: "model_cross_parent",
				},
			});
		expect(crossExecution.result).toMatchObject({
			ok: false,
			completion: "already_terminal",
			error: {
				code: "agent_spawn_cross_parent",
				message:
					`The requested child Actor ${childActorId} belongs to a different parent Actor and cannot be reused here. Start your own Nimbling (omit target), or address a Session Teammate by teammate_id.`,
				retryable: false,
			},
		});
		expect(count(db, "agent_spawns")).toBe(beforeCrossSpawns);
		expect(count(db, "turns")).toBe(beforeCrossTurns);
		expect(
			one<{ operation_status: string; outcome: string }>(
				db,
				"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
				crossExecution.operation_id,
			),
		).toEqual({ operation_status: "finished", outcome: "invalid" });
		assertIntegrity(db);
	});

	it("runs a Teammate Graph AINode through the shared FIFO lane and real Model/Tool chain", async () => {
		const db = await freshDb("phase2d_graph_teammate_minimal");
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.aiNode("teammate_ai", {
				context_mode: "fresh",
				initial_prompt: "Review the durable input.",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("edge_start_teammate", "start", "teammate_ai")
			.edge("edge_teammate_end", "teammate_ai", "end")
			.build();
		const ai = graph.nodes.find(
			(node) => node.graph_node_id === "teammate_ai",
		);
		if (!ai) throw new Error("Teammate AINode fixture is missing.");
		ai.ability_request = {
			id: "policy_teammate_complete",
			profile: "custom",
			tools: {
				toolIds: {
					allow: [
						"tool:ai_node.complete",
						"tool:skill.load",
						"mcp:review-server.inspect",
						"mcp:blocked-server.inspect",
					],
				},
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_teammate_minimal",
			graph_snapshot_id: "snapshot_teammate_minimal",
			graph_json: graphSnapshotDocument(graph),
		});

		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(300), step_ms: 1 });
		const reviewer = {
			...teammateDefinition(
				"reviewer",
				"REVIEWER-LIVE-PROMPT",
				"reviewer-model",
			),
			reasoningEffort: "high" as const,
			maxTurns: 3,
			defaultAbilityRequest: {
				tools: {
					allow: [
						"tool:ai_node.complete",
						"tool:skill.load",
						"mcp:review-server.inspect",
						"mcp:blocked-server.inspect",
					],
				},
				skills: { allow: ["review-skill"] },
				mcpServers: { allow: ["review-server"] },
			},
		};
		const skillPolicySources: string[][] = [];
		let loadedSkillProviderCalls = 0;
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-teammate-graph"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "host-model" },
			adapter,
			teammateRegistry: teammateRegistryFor(reviewer),
			extraHandlers: [
				inertModelTool("tool:skill.load", "skill_loader"),
				inertModelTool("mcp:review-server.inspect", "mcp"),
				inertModelTool("mcp:blocked-server.inspect", "mcp"),
			],
			skillCandidateProvider({ effectivePolicy }) {
				skillPolicySources.push([...effectivePolicy.sourcePolicyIds]);
				return [
					{ name: "review-skill", summary: "Current review skill." },
					{ name: "blocked-skill", summary: "Must be filtered." },
				];
			},
			loadedSkillFragmentProvider() {
				loadedSkillProviderCalls += 1;
				return [];
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_teammate_minimal",
			graphVersionId: "snapshot_teammate_minimal",
			clientCommandId: "client_teammate_minimal",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(adapter.requests).toHaveLength(1);
		expect(adapter.requests[0]?.model).toEqual({
			provider_id: adapter.id,
			model_id: "reviewer-model",
		});
		expect(adapter.requests[0]?.inference).toEqual({
			reasoning_effort: "high",
		});
		expect(adapter.requests[0]?.output_contract).toMatchObject({
			result_text_required: true,
			completion_tools: ["tool:ai_node.complete"],
		});
		expect(adapter.requests[0]?.tools?.map((tool) => tool.id)).toEqual([
			"mcp:review-server.inspect",
			"tool:ai_node.complete",
			"tool:skill.load",
		]);
		expect(skillPolicySources).toHaveLength(1);
		expect(skillPolicySources[0]?.[0]).toMatch(
			/^policy_effective_teammate_ai_/,
		);
		expect(skillPolicySources[0]?.slice(1)).toEqual([
			"teammate_default_ability_reviewer",
		]);
		expect(loadedSkillProviderCalls).toBe(1);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("REVIEWER-LIVE-PROMPT"),
			),
		).toBe(true);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("review-skill"),
			),
		).toBe(true);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("blocked-skill"),
			),
		).toBe(false);
		expect(
			one<{
				actor_kind: string;
				teammate_id: string;
				turn_status: string;
				node_status: string;
			}>(
				db,
				`SELECT actor.actor_kind, actor.teammate_id,
				        turn_row.status AS turn_status, node.status AS node_status
				 FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id
				 JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				 WHERE node.graph_node_id='teammate_ai'`,
			),
		).toEqual({
			actor_kind: "teammate",
			teammate_id: "reviewer",
			turn_status: "completed",
			node_status: "succeeded",
		});
		expect(count(db, "model_calls")).toBe(1);
		expect(count(db, "tool_invocations")).toBe(1);
		const graphToolId = one<{ tool_invocation_id: string }>(
			db,
			"SELECT tool_invocation_id FROM tool_invocations",
		).tool_invocation_id;
		expect(
			(
				await readOperationDetailFacts(db, graphToolId, {
					resolveToolKind: (toolId) =>
						services.toolInvocationService.getSpec(toolId)?.kind,
				})
			)?.toolInvocation,
		).toMatchObject({
			tool_kind: "framework",
			invocation_surface: "ai_node_tool_call",
			graph_node_id: "teammate_ai",
		});
		expect(count(db, "node_results")).toBe(1);
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_schema WHERE name LIKE 'teammate_%revision%' OR name LIKE '%execution_capture%'",
				)
				.all(),
		).toEqual([]);
		assertIntegrity(db);
	});

	it("composes spawned Teammate config and requested policy and fences its current max-Turn limit", async () => {
		const db = await freshDb("phase2d_spawn_teammate_current_policy");
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: at(330),
		});
		const parent = submitCommand(db, {
			client_command_id: "client_spawn_teammate_current_policy",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Spawn the current policy Teammate." },
			server_ids: {
				command_id: "command_spawn_teammate_current_policy",
				input_item_id: "item_spawn_teammate_current_policy",
			},
			now: at(331),
		});
		expect(parent.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_spawn_teammate_current_policy",
			{ turn_id: "turn_spawn_teammate_current_policy" },
			at(332),
		);
		startTurn(db, "turn_spawn_teammate_current_policy", at(333));

		const adapter = new TeammatePolicyAdapter("tool:config.allowed");
		const reviewer = {
			...teammateDefinition(
				"reviewer",
				"CURRENT-SPAWNED-TEAMMATE-PROMPT",
				"current-teammate-model",
			),
			reasoningEffort: "xhigh" as const,
			maxTurns: 1,
			defaultAbilityRequest: {
				tools: {
					allow: [
						"tool:config.allowed",
						"tool:config.teammate-only",
						"mcp:review-server.inspect",
						"mcp:blocked-server.inspect",
					],
				},
				skills: { allow: ["shared-skill", "teammate-only-skill"] },
				mcpServers: { allow: ["review-server"] },
			},
		};
		let invokedPolicy: EffectiveAbilityPolicy | undefined;
		let agentSkillPolicy: EffectiveAbilityPolicy | undefined;
		let agentSkillDelegation = "";
		const policyProbe: AnyToolHandler = {
			spec: {
				tool_id: "tool:config.allowed",
				display_name: "Current config policy probe",
				description: "Capture the normalized child Tool policy.",
				input_schema: { type: "object", additionalProperties: false },
				kind: "builtin",
				mutating: false,
				source: { component: "tools", ref: "config-policy-probe" },
			},
			execute(ignoredValue, context) {
				invokedPolicy = context.effectivePolicy;
				return { ok: true, summary: "Current policy captured." };
			},
		};
		const clock = createDeterministicClock({ now: at(334), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-spawn-current-policy"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "host-model" },
			adapter,
			teammateRegistry: teammateRegistryFor(reviewer),
			extraHandlers: [
				policyProbe,
				inertModelTool("tool:config.teammate-only", "skill_loader"),
				inertModelTool("tool:config.request-only", "skill_loader"),
				inertModelTool("mcp:review-server.inspect", "mcp"),
				inertModelTool("mcp:blocked-server.inspect", "mcp"),
			],
			agentSkillCandidateProvider(input) {
				agentSkillPolicy = input.effectivePolicy;
				agentSkillDelegation = input.delegatedInput;
				return [
					{ name: "shared-skill", summary: "Allowed current candidate." },
					{
						name: "teammate-only-skill",
						summary: "Denied by the exact child policy intersection.",
					},
				];
			},
			agentLoadedSkillFragmentProvider() {
				return [
					{
						name: "shared-skill",
						content_hash: "sha256:shared-current",
						skill_revision_id: "skill_revision_shared_current",
						text: "CURRENT-SHARED-SKILL-INSTRUCTIONS",
					},
					{
						name: "teammate-only-skill",
						content_hash: "sha256:teammate-only",
						skill_revision_id: "skill_revision_teammate_only",
						text: "DENIED-TEAMMATE-ONLY-SKILL-INSTRUCTIONS",
					},
				];
			},
		});
		await dispatchTeammateSpawn({
			db,
			services,
			clock: () => clock.tick(),
			modelCallId: "model_spawn_teammate_current_policy",
			prompt: "RUN-CURRENT-POLICY",
			parentTurnId: "turn_spawn_teammate_current_policy",
			requestedAbilityPolicy: {
				id: "policy_spawn_request_current",
				profile: "custom",
				tools: {
					toolIds: {
						allow: [
							"tool:config.allowed",
							"tool:config.request-only",
							"mcp:review-server.inspect",
							"mcp:blocked-server.inspect",
						],
					},
				},
				skills: {
					skillNames: { allow: ["shared-skill", "request-only-skill"] },
				},
				mcp: { servers: { allow: ["review-server", "blocked-server"] } },
			},
		});
		const drained =
			await services.agentRuntime.drainParentDependencies(
				"turn_spawn_teammate_current_policy",
			);

		expect(drained).toEqual([expect.objectContaining({ status: "failed" })]);
		expect(adapter.requests).toHaveLength(1);
		expect(adapter.requests[0]?.model).toEqual({
			provider_id: adapter.id,
			model_id: "current-teammate-model",
		});
		expect(adapter.requests[0]?.inference).toEqual({
			reasoning_effort: "xhigh",
		});
		expect(adapter.requests[0]?.output_contract).toEqual({
			result_text_required: true,
			completion_tools: [],
			input_request_tool: "tool:user.input_request",
			result_contract_text:
				"Return concise assistant text to the parent after completing the delegated work. Tool calls may precede that final result.",
		});
		// A Teammate lists its own tools in every Turn; the spawn's narrower policy decides what this Turn may call,
		// and the delegated task's opening line says so.
		expect(adapter.requests[0]?.tools?.map((tool) => tool.id)).toEqual([
			"mcp:review-server.inspect",
			"tool:config.allowed",
			"tool:config.teammate-only",
		]);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("CURRENT-SPAWNED-TEAMMATE-PROMPT"),
			),
		).toBe(true);
		const teammateRole = adapter.requests[0]?.input.find(
			(item) => item.layer === "actor_definition",
		);
		expect(teammateRole?.text).toContain("You are the Teammate");
		expect(teammateRole?.text).toContain("CURRENT-SPAWNED-TEAMMATE-PROMPT");
		const opening = adapter.requests[0]?.input.find((item) => item.text.startsWith(DELEGATED_TASK_PROMPT));
		// What the spawn's request allows is not written into the Turn; a call outside it is refused.
		expect(opening?.text).toBe(DELEGATED_TASK_PROMPT);
		expect(agentSkillDelegation).toContain("RUN-CURRENT-POLICY");
		// Skill candidates are listed under the Teammate's own policy, as in its AINode visits; the spawn's
		// request narrows only what this Turn may call.
		expect(agentSkillPolicy?.sourcePolicyIds).toContain("teammate_default_ability_reviewer");
		expect(agentSkillPolicy?.sourcePolicyIds).not.toContain("policy_spawn_request_current");
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("Allowed current candidate."),
			),
		).toBe(true);
		// Skill candidates and loaded Skill text follow the listed tools, the same in every Turn of the Teammate;
		// loading a Skill this Turn may not use is refused.
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("Denied by the exact child policy intersection."),
			),
		).toBe(true);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("CURRENT-SHARED-SKILL-INSTRUCTIONS"),
			),
		).toBe(true);
		expect(
			adapter.requests[0]?.input.some((item) =>
				item.text.includes("DENIED-TEAMMATE-ONLY-SKILL-INSTRUCTIONS"),
			),
		).toBe(true);
		expect(invokedPolicy?.sourcePolicyIds.slice(-2)).toEqual([
			"teammate_default_ability_reviewer",
			"policy_spawn_request_current",
		]);
		expect(invokedPolicy?.skills.skillNames).toEqual({
			allow: ["shared-skill"],
		});
		expect(invokedPolicy?.mcp.servers).toEqual({
			allow: ["review-server"],
		});
		const agentToolId = one<{ tool_invocation_id: string }>(
			db,
			"SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:config.allowed'",
		).tool_invocation_id;
		expect(
			(
				await readOperationDetailFacts(db, agentToolId, {
					resolveToolKind: (toolId) =>
						services.toolInvocationService.getSpec(toolId)?.kind,
				})
			)?.toolInvocation,
		).toMatchObject({
			tool_kind: "builtin",
			invocation_surface: "agent_tool_call",
		});
		const failed = one<{
			child_status: string;
			tool_outcome: string;
			child_error: string;
		}>(
			db,
			`SELECT child.status AS child_status, operation.outcome AS tool_outcome,
			        tool.error_json AS child_error
			 FROM agent_spawns spawn JOIN turns child
			   ON child.turn_id=spawn.child_turn_id
			 JOIN tool_invocations tool
			   ON tool.tool_invocation_id=spawn.agent_spawn_id
			 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id`,
		);
		expect(failed).toMatchObject({
			child_status: "failed",
			tool_outcome: "failure",
			child_error: expect.stringContaining("agent_max_turns_exceeded"),
		});
		const teammateConversation = one<{conversation_id:string}>(db,
			"SELECT child.conversation_id FROM turns child JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id").conversation_id;
		const teammateReply = submitAgentDirectMessage({ db, conversationId: teammateConversation,
			clientCommandId: "teammate-direct-reply", text: "Review this once more", at: clock.tick() });
		expect(teammateReply.queued).toBe(false);
		expect(one<{execution_teammate_id:string; status:string}>(db,
			"SELECT execution_teammate_id,status FROM turns WHERE turn_id=?", teammateReply.turnId)).toEqual({
				execution_teammate_id: "reviewer", status: "queued",
			});
		// Only the spawned Turn is a delegation; the user's direct chat with the Teammate carries no "Task from" segment.
		const teammatePage = await readConversationPage({ db, sessionId: db.session.session_id, now: () => clock.tick(),
			agentRuntime: services.agentRuntime } as AppServerContext, teammateConversation);
		if (teammatePage?.status !== "ok") throw new Error("teammate conversation page unavailable");
		expect(teammatePage.recent_turns.find((turn) => turn.turn_id === teammateReply.turnId)?.delegation).toBeUndefined();
		expect(teammatePage.recent_turns.find((turn) => turn.turn_id !== teammateReply.turnId)?.delegation).toMatchObject({ spawn_operation_id: expect.any(String), result_returned_at: expect.any(String) });
		assertIntegrity(db);
	});

	it("applies the Teammate's authored default abilities to a spawn that carries no requested policy", async () => {
		const db = await freshDb("phase2d_spawn_teammate_default_ability");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(340) });
		submitCommand(db, { client_command_id: "client_spawn_teammate_default_ability", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "Spawn the read-only Teammate." }, server_ids: { command_id: "command_spawn_teammate_default_ability", input_item_id: "item_spawn_teammate_default_ability" }, now: at(341) });
		applyQueuedCommand(db, "command_spawn_teammate_default_ability", { turn_id: "turn_spawn_teammate_default_ability" }, at(342));
		startTurn(db, "turn_spawn_teammate_default_ability", at(343));
		const adapter = new TeammatePolicyAdapter("tool:config.allowed");
		// Authored as in a .nimblings/teammates file: only two tools, no skills restriction.
		const reviewer = { ...teammateDefinition("reviewer", "DEFAULT-ABILITY-TEAMMATE-PROMPT", "current-teammate-model"), maxTurns: 1,
			defaultAbilityRequest: { tools: { allow: ["tool:config.allowed", "tool:config.teammate-only"] } } };
		let invokedPolicy: EffectiveAbilityPolicy | undefined;
		const policyProbe: AnyToolHandler = {
			spec: { tool_id: "tool:config.allowed", display_name: "Default ability probe", description: "Capture the child Tool policy.",
				input_schema: { type: "object", additionalProperties: false }, kind: "builtin", mutating: false, source: { component: "tools", ref: "default-ability-probe" } },
			execute(ignoredValue, context) { invokedPolicy = context.effectivePolicy; return { ok: true, summary: "Policy captured." }; },
		};
		const clock = createDeterministicClock({ now: at(344), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource("phase2d-spawn-default-ability"), now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "host-model" }, adapter, teammateRegistry: teammateRegistryFor(reviewer),
			extraHandlers: [policyProbe, inertModelTool("tool:config.teammate-only", "builtin"), inertModelTool("tool:config.request-only", "builtin"), inertModelTool("mcp:review-server.inspect", "mcp")] });
		await dispatchTeammateSpawn({ db, services, clock: () => clock.tick(), modelCallId: "model_spawn_teammate_default_ability", prompt: "RUN-DEFAULT-ABILITY",
			parentTurnId: "turn_spawn_teammate_default_ability" });
		await services.agentRuntime.drainParentDependencies("turn_spawn_teammate_default_ability");
		expect(adapter.requests).toHaveLength(1);
		// Without a requested_ability_policy the Teammate's own default request is the only narrowing layer below Captain.
		expect(adapter.requests[0]?.tools?.map((tool) => tool.id).sort()).toEqual(["tool:config.allowed", "tool:config.teammate-only"]);
		expect(invokedPolicy?.sourcePolicyIds.at(-1)).toBe("teammate_default_ability_reviewer");
		expect(invokedPolicy?.tools.toolIds).toEqual({ allow: ["tool:config.allowed", "tool:config.teammate-only"] });
		assertIntegrity(db);
	});

	it("answers a message queued during the delegated task of a spawned Nimbling", async () => {
		const db = await freshDb("phase2d_agent_queued_direct_message");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(10) });
		submitCommand(db, { client_command_id: "client_agent_queue", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "PARENT-SPAWN" }, server_ids: { command_id: "command_agent_queue", input_item_id: "item_agent_queue" }, now: at(11) });
		applyQueuedCommand(db, "command_agent_queue", { turn_id: "turn_agent_queue" }, at(12));
		startTurn(db, "turn_agent_queue", at(13));
		const gate = steerGate();
		class GatedAgentChainAdapter extends AgentChainAdapter {
			childStarted = false;
			override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				const text = input.request.input.map((item) => item.text).join("\n");
				if (text.includes("Also check the tests")) {
					this.requests.push(input.request);
					yield { kind: "text_delta", text: "ack" };
					yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
					return;
				}
				if (text.includes("CHILD-DELEGATION") && !input.request.input.some((item) => item.tool_result)) { this.childStarted = true; await gate.promise; }
				yield* super.stream(input);
			}
		}
		const adapter = new GatedAgentChainAdapter();
		const clock = createDeterministicClock({ now: at(20), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource("phase2d-agent-queue"), now: () => clock.tick(),
			captainEffectivePolicy: createCaptainEffectivePolicy(), model: { provider_id: "fake", model_id: "agent-chain" }, adapter });
		const parentPersistence = createStorageModelCallPersistence({ db, now: () => clock.tick() });
		const spawnResponse = await generateDurableModel({
			request: parentRequest({ turnId: "turn_agent_queue", text: "PARENT-SPAWN", tools: [{ id: "tool:agent.spawn", description: "Spawn a real child Agent.",
				input_schema: services.toolInvocationService.getSpec("tool:agent.spawn")?.input_schema ?? { type: "object" }, kind: "agent" }] }),
			adapter, persistence: parentPersistence, execution: { model_call_id: "model_parent_spawn_queue", operation_id: "model_parent_spawn_queue", owner_actor_id: "actor_captain" },
		});
		const spawnCall = spawnResponse.tool_calls?.[0] ?? spawnResponse.output_parts?.find((part) => part.kind === "tool_call")?.tool_call;
		if (!spawnCall) throw new Error("Parent did not emit agent.spawn");
		await services.toolInvocationService.invokeModelToolCall({ tool_call: spawnCall, surface: "captain_agent_tool_call", effectivePolicy: createCaptainEffectivePolicy(),
			provenance: { session_id: db.session.session_id, actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: "turn_agent_queue", model_call_id: "model_parent_spawn_queue" } });
		const childConversationId = one<{ conversation_id: string }>(db,
			"SELECT child.conversation_id FROM turns child JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id").conversation_id;
		const running = services.agentRuntime.drainParentDependencies("turn_agent_queue");
		await expect.poll(() => adapter.childStarted, { message: "the delegated child is running" }).toBe(true);
		// The task is still running: the message is accepted and queued behind it.
		expect(submitAgentDirectMessage({ db, conversationId: childConversationId, clientCommandId: "queued-a", text: "Also check the tests", at: clock.tick() }))
			.toMatchObject({ queued: true, alreadyAccepted: false });
		const readContext = { db, sessionId: db.session.session_id, now: () => clock.tick(), agentRuntime: services.agentRuntime } as AppServerContext;
		const whileRunning = await readConversationPage(readContext, childConversationId);
		if (whileRunning?.status !== "ok") throw new Error("child page unavailable");
		expect(whileRunning.conversation.accepts_messages).not.toBe(false);
		gate.release();
		expect(await running).toEqual([expect.objectContaining({ status: "completed" })]);
		// The runtime turns the queued message into the Agent's next Turn (existing queue rule)…
		const childTurns = () => db.sqlite.prepare("SELECT turn_id, status, parent_turn_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(childConversationId) as Array<{ turn_id: string; status: string; parent_turn_id: string | null }>;
		await expect.poll(() => childTurns().length, { message: "the queued message became a Turn" }).toBe(2);
		const turns = childTurns();
		expect(turns[0]?.status).toBe("completed");
		expect(turns[1]).toMatchObject({ parent_turn_id: turns[0]?.turn_id });
		// A spawned Nimbling is not closed when its delegated Turn ended, unlike a legacy ordinary Agent.
		const afterTask = await readConversationPage(readContext, childConversationId);
		if (afterTask?.status !== "ok") throw new Error("child page unavailable");
		expect(afterTask.conversation.accepts_messages).not.toBe(false);
		// The delegated Turn carries the "Task from / Result returned" facts; the answered chat Turn does not.
		expect(afterTask.recent_turns[0]?.delegation).toMatchObject({ parent_actor_kind: "captain", result_returned_at: expect.any(String) });
		expect(afterTask.recent_turns[1]?.delegation).toBeUndefined();
		// Let the answered chat Turn settle before the fixture closes its database.
		await expect.poll(() => childTurns()[1]?.status, { message: "the queued message was answered", timeout: testTime(10_000) }).toMatch(/^(completed|failed)$/);
		assertIntegrity(db);
	});

	it("fails a missing required Teammate with exact Actor and Node identity before any ModelCall", async () => {
		const db = await freshDb("phase2d_graph_teammate_missing");
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "missing-reviewer" }] },
		})
			.start("start")
			.aiNode("missing_teammate_ai", {
				context_mode: "fresh",
				initial_prompt: "This request must not reach a model.",
				teammate_ref: { teammateId: "missing-reviewer" },
			})
			.end("end")
			.edge("edge_start_missing", "start", "missing_teammate_ai")
			.edge("edge_missing_end", "missing_teammate_ai", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_teammate_missing",
			graph_snapshot_id: "snapshot_teammate_missing",
			graph_json: graphSnapshotDocument(graph),
		});

		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(350), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-teammate-missing"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "host-model" },
			adapter,
			teammateRegistry: teammateRegistryFor(undefined),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_teammate_missing",
			graphVersionId: "snapshot_teammate_missing",
			clientCommandId: "client_teammate_missing",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "failed",
		});

		const failed = one<{
			actor_id: string;
			turn_id: string;
			turn_status: string;
			node_run_id: string;
			node_status: string;
			error_json: string;
		}>(
			db,
			`SELECT actor.actor_id, turn_row.turn_id,
			        turn_row.status AS turn_status, node.node_run_id,
			        node.status AS node_status, node.error_json
			 FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id
			 JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			 WHERE node.flow_run_id=? AND node.graph_node_id='missing_teammate_ai'`,
			started.flowRunId,
		);
		expect(failed.turn_status).toBe("failed");
		expect(failed.node_status).toBe("failed");
		expect(failed.error_json).toContain("teammate_missing");
		expect(failed.error_json).toContain(`actor_id=${failed.actor_id}`);
		expect(failed.error_json).toContain(`node_run_id=${failed.node_run_id}`);
		expect(failed.error_json).toContain("teammate_id=missing-reviewer");
		expect(adapter.requests).toHaveLength(0);
		expect(count(db, "model_calls")).toBe(0);
		expect(
			one<{ status: string }>(
				db,
				"SELECT status FROM flow_runs WHERE flow_run_id=?",
				started.flowRunId,
			),
		).toEqual({ status: "failed" });
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM events
				 WHERE event_type='node_run.recovery_eligible'`,
			),
		).toEqual({ total: 0 });
		assertIntegrity(db);
	});

	it("atomically fails a spawned Teammate child and source Tool when the Teammate disappears before lane acquire", async () => {
		const db = await freshDb("phase2d_spawn_teammate_missing_at_acquire");
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: at(370),
		});
		const parent = submitCommand(db, {
			client_command_id: "client_spawn_teammate_missing_parent",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Spawn the Teammate before it disappears." },
			server_ids: {
				command_id: "command_spawn_teammate_missing_parent",
				input_item_id: "item_spawn_teammate_missing_parent",
			},
			now: at(371),
		});
		expect(parent.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_spawn_teammate_missing_parent",
			{ turn_id: "turn_spawn_teammate_missing_parent" },
			at(372),
		);
		startTurn(db, "turn_spawn_teammate_missing_parent", at(373));

		const registry = new AdmissionThenMissingTeammateRegistry(
			teammateDefinition("reviewer", "MUST-NOT-REACH-MODEL"),
		);
		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(374), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-spawn-missing-acquire"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			teammateRegistry: registry as unknown as TeammateRegistry,
		});
		await dispatchTeammateSpawn({
			db,
			services,
			clock: () => clock.tick(),
			modelCallId: "model_spawn_teammate_missing_source",
			prompt: "TEAMMATE-DISAPPEARS-AFTER-ADMISSION",
			parentTurnId: "turn_spawn_teammate_missing_parent",
		});
		expect(registry.getCalls).toBe(1);
		const admitted = one<{
			agent_spawn_id: string;
			child_turn_id: string;
			child_actor_id: string;
			child_status: string;
			tool_status: string;
		}>(
			db,
			`SELECT spawn.agent_spawn_id, spawn.child_turn_id,
			        child.actor_id AS child_actor_id,
			        child.status AS child_status,
			        operation.operation_status AS tool_status
			 FROM agent_spawns spawn JOIN turns child
			   ON child.turn_id=spawn.child_turn_id
			 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
			 WHERE child.parent_turn_id='turn_spawn_teammate_missing_parent'`,
		);
		expect(admitted).toMatchObject({
			child_status: "queued",
			tool_status: "running",
		});

		const drained =
			await services.agentRuntime.drainParentDependencies(
				"turn_spawn_teammate_missing_parent",
			);
		expect(drained).toEqual([
			{ turnId: admitted.child_turn_id, status: "failed" },
		]);
		expect(registry.getCalls).toBe(2);
		const failed = one<{
			child_status: string;
			tool_status: string;
			tool_outcome: string;
			tool_error: string;
			result_item_id: string;
			parent_status: string;
		}>(
			db,
			`SELECT child.status AS child_status,
			        operation.operation_status AS tool_status,
			        operation.outcome AS tool_outcome,
			        tool.error_json AS tool_error, tool.result_item_id,
			        parent.status AS parent_status
			 FROM agent_spawns spawn JOIN turns child
			   ON child.turn_id=spawn.child_turn_id
			 JOIN turns parent ON parent.turn_id=child.parent_turn_id
			 JOIN tool_invocations tool
			   ON tool.tool_invocation_id=spawn.agent_spawn_id
			 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
			 WHERE spawn.agent_spawn_id=?`,
			admitted.agent_spawn_id,
		);
		expect(failed).toMatchObject({
			child_status: "failed",
			tool_status: "finished",
			tool_outcome: "failure",
			parent_status: "queued",
		});
		expect(failed.tool_error).toContain("teammate_missing");
		expect(failed.tool_error).toContain(`actor_id=${admitted.child_actor_id}`);
		expect(failed.tool_error).toContain("node_run_id=none");
		expect(failed.tool_error).toContain("teammate_id=reviewer");
		expect(
			db.sqlite
				.prepare(
					`SELECT item_kind FROM conversation_items
						 WHERE producer_turn_id IN (?, 'turn_spawn_teammate_missing_parent')
						   AND item_kind IN ('result_handoff','tool_result')
						 ORDER BY item_kind`,
				)
				.all(admitted.child_turn_id),
		).toEqual([{ item_kind: "tool_result" }]);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM conversation_items
					 WHERE conversation_id=(SELECT conversation_id FROM turns WHERE turn_id=?)
					   AND item_kind='result_handoff'`,
				admitted.child_turn_id,
			).total,
		).toBe(0);
		expect(operationEvents(db, admitted.agent_spawn_id)).toEqual([
			"operation.starting",
			"operation.running",
			"operation.terminal",
		]);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM model_calls WHERE turn_id=?",
				admitted.child_turn_id,
			).total,
		).toBe(0);
		expect(adapter.requests).toHaveLength(0);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM turns
				 WHERE execution_teammate_id='reviewer' AND status IN ('running','pausing')`,
			).total,
		).toBe(0);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM operations
				 WHERE operation_status NOT IN ('finished','crashed')`,
			).total,
		).toBe(0);
		assertIntegrity(db);
	});

	it("retains the Teammate lane while waiting for input, refuses a spawn from outside, and runs the same spawn after the Flow ends", async () => {
		const db = await freshDb("phase2d_teammate_wait_fifo");
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.aiNode("teammate_waiter", {
				context_mode: "fresh",
				initial_prompt: "A-WAIT-THEN-COMPLETE",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("edge_start_waiter", "start", "teammate_waiter")
			.edge("edge_waiter_end", "teammate_waiter", "end")
			.build();
		const waiter = graph.nodes.find(
			(node) => node.graph_node_id === "teammate_waiter",
		);
		if (!waiter) throw new Error("Teammate waiter fixture is missing.");
		waiter.ability_request = {
			id: "policy_teammate_waiter",
			profile: "custom",
			tools: {
				toolIds: {
					allow: ["tool:user.input_request", "tool:ai_node.complete"],
				},
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_teammate_wait_fifo",
			graph_snapshot_id: "snapshot_teammate_wait_fifo",
			graph_json: graphSnapshotDocument(graph),
		});

		const registry = new MutableTeammateRegistry(
			teammateDefinition("reviewer", "TEAMMATE-V1"),
		);
		const adapter = new TeammateLaneAdapter();
		const clock = createDeterministicClock({ now: at(400), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-teammate-wait-fifo"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "lane-host" },
			adapter,
			teammateRegistry: registry as unknown as TeammateRegistry,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_teammate_wait_fifo",
			graphVersionId: "snapshot_teammate_wait_fifo",
			clientCommandId: "client_teammate_wait_fifo",
			requestedBy: { actorId: "actor_captain" },
		});
		const waitingKick = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(waitingKick.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const graphTurn = one<{
			turn_id: string;
			status: string;
			ready_event_seq: number;
		}>(
			db,
			`SELECT turn_row.turn_id, turn_row.status, turn_row.ready_event_seq
			 FROM turns turn_row JOIN node_runs node
			   ON node.node_run_id=turn_row.node_run_id
			 WHERE node.flow_run_id=? AND node.graph_node_id='teammate_waiter'`,
			started.flowRunId,
		);
		expect(graphTurn.status).toBe("waiting_input");
		const modelInputRequest = one<{ input_request_id: string }>(
			db,
			`SELECT request.input_request_id FROM input_requests request
			 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			 JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			 WHERE call.turn_id=?`,
			graphTurn.turn_id,
		);
		const modelInputDetail = await readOperationDetailFacts(
			db,
			modelInputRequest.input_request_id,
			{
				resolveToolKind: (toolId) =>
					services.toolInvocationService.getSpec(toolId)?.kind,
			},
		);
		expect(modelInputDetail?.toolInvocation).toMatchObject({
			tool_kind: "framework",
			invocation_surface: "ai_node_tool_call",
			graph_node_id: "teammate_waiter",
		});
		expect(modelInputDetail?.inputRequest?.source_kind).toBe("model_tool_call");
		const concurrent = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
			reason: "test_drain",
		});
		expect(concurrent.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM node_runs WHERE flow_run_id=? AND graph_node_id='teammate_waiter'",
				started.flowRunId,
			).total,
		).toBe(1);

		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: clock.tick(),
		});
		const parentCommand = submitCommand(db, {
			client_command_id: "client_teammate_lane_parent",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Create Teammate lane work." },
			server_ids: {
				command_id: "command_teammate_lane_parent",
				input_item_id: "item_teammate_lane_parent",
			},
			now: clock.tick(),
		});
		expect(parentCommand.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_teammate_lane_parent",
			{ turn_id: "turn_teammate_lane_parent" },
			clock.tick(),
		);
		startTurn(db, "turn_teammate_lane_parent", clock.tick());
		// While the Flow is open the Teammate belongs to it: a task from Captain is refused, not queued behind the node.
		const refusedSpawn = await dispatchTeammateSpawn({
			db,
			services,
			clock: () => clock.tick(),
			modelCallId: "model_teammate_lane_b0",
			prompt: "LANE-B0",
			expectRefusal: "teammate_reserved_by_flow",
		});
		expect(refusedSpawn.result).toMatchObject({ ok: false });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM agent_spawns").get()).toEqual({ total: 0 });
		expect(adapter.order).toEqual(["graph_wait_v1"]);
		expect(await services.executionControlService.answerInputRequest({ inputRequestId: modelInputRequest.input_request_id, answer: "A-CONTINUE",
			clientCommandId: "client_teammate_lane_answer", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
		let queuedDrain: Promise<unknown> | undefined;
		const resumed = services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId),
				{ message: "answered Teammate Turn retains its lane", timeout: testTime(1500) }).toEqual({ status: "succeeded" });
			expect((await resumed).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			// The Flow has ended: the same task is now accepted and runs after the node's Turn.
			await dispatchTeammateSpawn({ db, services, clock: () => clock.tick(), modelCallId: "model_teammate_lane_b1", prompt: "LANE-B1" });
			queuedDrain = services.agentRuntime.drainReadyTurns();
			await queuedDrain;
			expect((await drainParentUntilTerminal(db, services, "turn_teammate_lane_parent")).status).toBe("completed");
			expect(adapter.order).toEqual(["graph_wait_v1", "graph_resume_v1", "child_b1_v1"]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM model_calls WHERE turn_id=?").get(graphTurn.turn_id)).toEqual({ total: 2 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM actors WHERE teammate_id='reviewer'").get()).toEqual({ total: 1 });
			assertIntegrity(db);
		} finally {
			const flowRun = db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string };
			if (!["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)) {
				await services.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "cleanup_waiting_lane", requestedBy: { actorId: "actor_captain" } });
			}
			await Promise.allSettled([resumed, queuedDrain]);
			await services.agentRuntime.stop();
		}
	});

	it("retains the normalized TypeScript shared-PK, policy, atomic publication, and cancellation fence", async () => {
		const db = await freshDb("phase2d_typescript_integrated");
		const buildGraph = (policy: "allow" | "deny") => {
			const graph = createGraphFixtureBuilder({
				contract: {
					variables: [{ name: "counter", type: "number", initial: 1 }],
				},
			})
				.start("start")
				.typeScriptNode("typescript", {
					code: [
						'const current = ctx.variables.get("counter") ?? 0;',
						'ctx.variables.set("counter", current + 1);',
						'return "counter=" + ctx.variables.get("counter");',
					].join("\n"),
					reads_variables: ["counter"],
					writes_variables: ["counter"],
				})
				.end("end")
				.edge("edge_start_typescript", "start", "typescript")
				.edge("edge_typescript_end", "typescript", "end")
				.build();
			const node = graph.nodes.find(
				(candidate) => candidate.graph_node_id === "typescript",
			);
			if (!node) throw new Error("TypeScript fixture is missing.");
			node.ability_request = {
				id: `policy_phase2d_typescript_${policy}`,
				profile: "custom",
				typescript: {
					execute: policy,
					bindings: {
						allow: ["inputs", "variables.read", "variables.write", "logs"],
					},
					maxTimeoutMs: 1_000,
				},
				variables: {
					read: { allow: ["counter"] },
					write: { allow: ["counter"] },
				},
			};
			return graph;
		};
		for (const suffix of ["success", "cancel", "denied"] as const) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_phase2d_typescript_${suffix}`,
				graph_snapshot_id: `snapshot_phase2d_typescript_${suffix}`,
				graph_json: graphSnapshotDocument(
					buildGraph(suffix === "denied" ? "deny" : "allow"),
				),
			});
		}
		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(700), step_ms: 1 });
		const successRequests: Array<{
			kind: string;
			compiled_code: string;
			variables: Record<string, JsonValue>;
		}> = [];
		const successServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-typescript-success"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			typescript: createTypeScriptExecutionService({
				runner: {
					async execute(request) {
						successRequests.push({
							kind: request.kind,
							compiled_code: request.compiled_code,
							variables: request.ctx.variables,
						});
						return {
							status: "completed",
							result: "counter=2",
							requested_variable_writes: [{ name: "counter", value: 2 }],
							logs: [{ level: "info", message: "phase2d-typescript" }],
							diagnostics: [],
						};
					},
				},
			}),
		});
		const succeeded = await successServices.flowRunService.startGraphVersionRun(
			{
				graphId: "graph_phase2d_typescript_success",
				graphVersionId: "snapshot_phase2d_typescript_success",
				clientCommandId: "client_phase2d_typescript_success",
				requestedBy: { actorId: "actor_captain" },
			},
		);
		const successKick = await successServices.flowRuntimeService.kick({
			flowRunId: succeeded.flowRunId,
		});
		expect(successKick.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(successRequests).toHaveLength(1);
		expect(successRequests[0]).toMatchObject({
			kind: "node",
			variables: { counter: 1 },
		});
		expect(successRequests[0]?.compiled_code).toContain("ctx.variables.set");
		const successExecution = one<{
			typescript_execution_id: string;
			operation_id: string;
			operation_status: string;
			outcome: string;
			result_json: string;
			node_status: string;
			node_text: string;
		}>(
			db,
			`SELECT execution.typescript_execution_id, operation.operation_id,
			        operation.operation_status, operation.outcome,
			        execution.result_json, node.status AS node_status,
			        result.text_body AS node_text
			 FROM typescript_executions execution JOIN operations operation
			   ON operation.operation_id=execution.typescript_execution_id
			 JOIN node_runs node ON node.node_run_id=execution.node_run_id
			 JOIN node_results result ON result.node_run_id=node.node_run_id
			 WHERE node.flow_run_id=? AND node.graph_node_id='typescript'`,
			succeeded.flowRunId,
		);
		expect(successExecution.typescript_execution_id).toBe(
			successExecution.operation_id,
		);
		expect(successExecution).toMatchObject({
			operation_status: "finished",
			outcome: "success",
			result_json: '"counter=2"',
			node_status: "succeeded",
			node_text: "counter=2",
		});
		expect(
			one<{ is_set: number; value_json: string }>(
				db,
				"SELECT is_set, value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='counter'",
				succeeded.flowRunId,
			),
		).toEqual({ is_set: 1, value_json: "2" });
		expect(operationEvents(db, successExecution.operation_id)).toEqual([
			"operation.starting",
			"operation.terminal",
		]);

		let enterCancellationRunner!: () => void;
		const cancellationRunnerEntered = new Promise<void>((resolve) => {
			enterCancellationRunner = resolve;
		});
		let releaseCancellationRunner!: () => void;
		const cancellationRunnerRelease = new Promise<void>((resolve) => {
			releaseCancellationRunner = resolve;
		});
		const cancelServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-typescript-cancel"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			typescript: createTypeScriptExecutionService({
				runner: {
					async execute() {
						enterCancellationRunner();
						await cancellationRunnerRelease;
						return {
							status: "completed",
							result: "MUST-NOT-PUBLISH",
							requested_variable_writes: [{ name: "counter", value: 999 }],
							logs: [],
							diagnostics: [],
						};
					},
				},
			}),
		});
		const cancelling = await cancelServices.flowRunService.startGraphVersionRun(
			{
				graphId: "graph_phase2d_typescript_cancel",
				graphVersionId: "snapshot_phase2d_typescript_cancel",
				clientCommandId: "client_phase2d_typescript_cancel_run",
				requestedBy: { actorId: "actor_captain" },
			},
		);
		const cancellingKick = cancelServices.flowRuntimeService.kick({
			flowRunId: cancelling.flowRunId,
		});
		await cancellationRunnerEntered;
		const openExecution = one<{
			typescript_execution_id: string;
			operation_status: string;
		}>(
			db,
			`SELECT execution.typescript_execution_id, operation.operation_status
			 FROM typescript_executions execution JOIN operations operation
			   ON operation.operation_id=execution.typescript_execution_id
			 JOIN node_runs node ON node.node_run_id=execution.node_run_id
			 WHERE node.flow_run_id=?`,
			cancelling.flowRunId,
		);
		expect(openExecution.operation_status).toBe("starting");
		const cancelled = await cancelServices.executionControlService.cancelFlowRun({
			flowRunId: cancelling.flowRunId,
			clientCommandId: "client_phase2d_typescript_cancel_stop",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(cancelled).toMatchObject({
			status: "completed",
			flowRunId: cancelling.flowRunId,
		});
		releaseCancellationRunner();
		expect((await cancellingKick).result).toMatchObject({
			kind: "terminal",
			status: "cancelled",
		});
		const cancelledExecution = one<{
			operation_status: string;
			outcome: string;
			result_json: string | null;
			diagnostics_json: string;
			node_status: string;
			flow_status: string;
		}>(
			db,
			`SELECT operation.operation_status, operation.outcome,
			        execution.result_json, execution.diagnostics_json,
			        node.status AS node_status, flow.status AS flow_status
			 FROM typescript_executions execution JOIN operations operation
			   ON operation.operation_id=execution.typescript_execution_id
			 JOIN node_runs node ON node.node_run_id=execution.node_run_id
			 JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			 WHERE execution.typescript_execution_id=?`,
			openExecution.typescript_execution_id,
		);
		expect(cancelledExecution).toMatchObject({
			operation_status: "finished",
			outcome: "cancelled",
			result_json: null,
			node_status: "cancelled",
			flow_status: "cancelled",
		});
		expect(cancelledExecution.diagnostics_json).toContain("ancestor_cancelled");
		expect(
			one<{ is_set: number; value_json: string }>(
				db,
				"SELECT is_set, value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='counter'",
				cancelling.flowRunId,
			),
		).toEqual({ is_set: 1, value_json: "1" });
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM node_results result JOIN node_runs node
				   ON node.node_run_id=result.node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='typescript'`,
				cancelling.flowRunId,
			).total,
		).toBe(0);
		expect(operationEvents(db, openExecution.typescript_execution_id)).toEqual([
			"operation.starting",
			"operation.terminal",
		]);

		const deniedRunnerCalls: string[] = [];
		const deniedServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-typescript-denied"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			typescript: createTypeScriptExecutionService({
				runner: {
					async execute() {
						deniedRunnerCalls.push("called");
						return {
							status: "completed",
							result: "MUST-NOT-RUN",
							logs: [],
							diagnostics: [],
						};
					},
				},
			}),
		});
		const denied = await deniedServices.flowRunService.startGraphVersionRun({
			graphId: "graph_phase2d_typescript_denied",
			graphVersionId: "snapshot_phase2d_typescript_denied",
			clientCommandId: "client_phase2d_typescript_denied",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			(
				await deniedServices.flowRuntimeService.kick({
					flowRunId: denied.flowRunId,
				})
			).result,
		).toMatchObject({ kind: "terminal", status: "failed" });
		expect(deniedRunnerCalls).toEqual([]);
		expect(
			one<{ outcome: string }>(
				db,
				`SELECT decision.outcome FROM guard_policy_decisions decision
				 JOIN node_runs node ON node.node_run_id=decision.node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='typescript'`,
				denied.flowRunId,
			),
		).toEqual({ outcome: "denied" });
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM typescript_executions execution
				 JOIN node_runs node ON node.node_run_id=execution.node_run_id
				 WHERE node.flow_run_id=?`,
				denied.flowRunId,
			).total,
		).toBe(0);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM operations
				 WHERE operation_status NOT IN ('finished','crashed')`,
			).total,
		).toBe(0);
		assertIntegrity(db);
	});
});

function directTeammateFrontierGraph(withAgentChild = false) {
	const graph = createGraphFixtureBuilder({
		// A node can only hand work to Teammates its own graph binds, so the child Teammate is bound too.
		contract: { teammate_refs: [{ teammateId: "reviewer" }, ...(withAgentChild ? [{ teammateId: "qa-child" }] : [])] },
	})
		.start("start")
		.aiNode("left", {
			context_mode: "fresh",
			initial_prompt: "LEFT",
			teammate_ref: { teammateId: "reviewer" },
		})
		.aiNode("right", {
			context_mode: "fresh",
			initial_prompt: "RIGHT",
			teammate_ref: { teammateId: "reviewer" },
		})
		.typeScriptNode("join", {
			code: 'return ctx.handoffText ?? ""',
		})
		.end("end")
		.edge("start_left", "start", "left")
		.edge("left_right", "left", "right")
		.edge("right_join", "right", "join", { input_name: "right" })
		.edge("join_end", "join", "end")
		.build();
	for (const node of graph.nodes.filter((node) => node.kind === "AINode")) {
		node.ability_request = {
			id: `policy_${node.graph_node_id}`,
			profile: "custom",
			tools: {
				toolIds: {
					allow: [
						"tool:frontier.inspect",
						"tool:ai_node.complete",
						...(withAgentChild ? ["tool:agent.spawn"] : []),
					],
				},
			},
		};
	}
	return graph;
}

describe("direct Graph Teammate frontier", () => {
	it.each(["tool", "agent_child"] as const)(
		"runs sequential same-Teammate nodes through a waiting %s boundary and publishes the final result",
		async (boundary) => {
			const withAgentChild = boundary === "agent_child";
			const db = await freshDb(`gallery_direct_teammate_frontier_${boundary}`);
			const graph = directTeammateFrontierGraph(withAgentChild);
			createGraphWithSnapshot(db, {
				graph_id: "frontier",
				graph_snapshot_id: "frontier_snapshot",
				graph_json: graphSnapshotDocument(graph),
			});
			let releaseLeft!: () => void;
			const leftTool = new Promise<void>((resolve) => {
				releaseLeft = resolve;
			});
			const calls = new Map<string, number>();
			const order: string[] = [];
			const adapter = new TeammateGraphAdapter();
			adapter.stream = async function* (
				input,
			): AsyncIterable<ModelStreamEvent> {
				this.requests.push(input.request);
				const actor = one<{ parent_actor_id: string | null }>(
					db,
					"SELECT parent_actor_id FROM actors WHERE actor_id=?",
					input.request.provenance.actor_id ?? "",
				);
				if (actor.parent_actor_id) {
					const ordinal = (calls.get("child") ?? 0) + 1;
					calls.set("child", ordinal);
					if (ordinal === 1) {
						yield {
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "child_inspect",
								tool_id: "tool:frontier.inspect",
								arguments_json: { side: "right" },
							},
						};
						yield toolCallsCompletedEvent();
					} else {
						yield { kind: "text_delta", text: "child-review-result" };
						yield completedModelEvent();
					}
					return;
				}
				const node = input.request.provenance.graph_node_id!;
				const ordinal = (calls.get(node) ?? 0) + 1;
				calls.set(node, ordinal);
				order.push(`${node}/${ordinal}`);
				if (node === "left" && ordinal === 1) {
					// The sibling on the same Teammate starts only after this node's Turn ends.
					expect(count(db, "turns")).toBe(1);
					expect(
						one<{ total: number }>(
							db,
							"SELECT COUNT(*) AS total FROM node_runs WHERE graph_node_id='right'",
						).total,
					).toBe(0);
					expect(count(db, "node_results")).toBe(0);
				}
				if (node === "right" && ordinal === 1) {
					expect(one<{ status: string }>(db, "SELECT t.status FROM turns t JOIN node_runs n ON n.node_run_id=t.node_run_id WHERE n.graph_node_id='left'").status).toBe("completed");
				}

				if (withAgentChild && node === "right" && ordinal === 1) {
					yield {
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "right_spawn",
							tool_id: "tool:agent.spawn",
							arguments_json: {
								prompt: "CHILD-REVIEW",
								target: { kind: "teammate", teammate_id: "qa-child" },
							},
						},
					};
					yield toolCallsCompletedEvent();
					return;
				}
				if (withAgentChild && node === "right" && ordinal === 2) {
					expect(
						input.request.input.some(
							(item) =>
								item.tool_result?.toolId === "tool:agent.spawn" &&
								item.text.includes("child-review-result"),
						),
					).toBe(true);
				}
				const inspect =
					ordinal === 1 || (withAgentChild && node === "left" && ordinal === 2);
				yield {
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: `call_${node}_${ordinal}`,
						tool_id: inspect
							? "tool:frontier.inspect"
							: "tool:ai_node.complete",
						arguments_json: inspect
							? { side: node }
							: { text: `${node}-result` },
					},
				};
				yield toolCallsCompletedEvent();
			};
			const tool: AnyToolHandler = {
				spec: {
					tool_id: "tool:frontier.inspect",
					description: "Read the assigned frontier side.",
					kind: "builtin",
					mutating: false,
					input_schema: {
						type: "object",
						properties: { side: { type: "string", enum: ["left", "right"] } },
						required: ["side"],
						additionalProperties: false,
					},
				},
				execute: async (value) => {
					if (value.side === "left") {
						expect(calls.has("right")).toBe(false);
						releaseLeft();
						await leftTool;
					}
					return { ok: true, summary: `Read by ${value.side}` };
				},
			};
			const boundaries: string[] = [];
			const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
				db,
				ids: createDeterministicIdSource("direct-frontier"),
				model: { provider_id: adapter.id, model_id: "frontier-fixture" },
				adapter,
				teammateRegistry: {
					async get(ignoredProjectRoot: string, id: string) {
						return id === "reviewer" || id === "qa-child"
							? teammateDefinition(
									id,
									id === "reviewer" ? "SHARED-REVIEWER" : "CHILD-REVIEWER",
								)
							: null;
					},
				} as TeammateRegistry,
				extraHandlers: [tool],
				afterFlowExecutionStart: (boundary) => {
					boundaries.push(boundary.kind);
				},
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: "frontier",
				graphVersionId: "frontier_snapshot",
				clientCommandId: "start_frontier",
				requestedBy: { actorId: "actor_captain" },
			});
			try {
				const terminal = await services.flowRuntimeService.kick({
					flowRunId: started.flowRunId,
				});
				expect(terminal.result).toMatchObject({
					kind: "terminal",
					status: "succeeded",
				});
				expect(order).toEqual(withAgentChild ? ["left/1", "left/2", "left/3", "right/1", "right/2"] : ["left/1", "left/2", "right/1", "right/2"]);

				expect(
					boundaries.filter((kind) => kind === "tool_invocation"),
				).toHaveLength(withAgentChild ? 5 : 4);
				expect(count(db, "tool_invocations")).toBe(withAgentChild ? 6 : 4);
				expect(
					one<{ text_body: string }>(
						db,
						"SELECT result.text_body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.graph_node_id='join'",
					).text_body,
				).toBe("right-result");
				const events = db.sqlite
					.prepare(
						"SELECT event_seq,event_type,subject_id FROM events WHERE subject_kind='turn' AND subject_id IN (SELECT turn_id FROM turns WHERE execution_teammate_id='reviewer') ORDER BY event_seq",
					)
					.all() as Array<{
					event_seq: number;
					event_type: string;
					subject_id: string;
				}>;
				const first = events.find((event) => event.event_type === "turn.running")!.subject_id;
				const siblingReady = events.find(
					(event) => event.event_type === "turn.ready" && event.subject_id !== first,
				)!;
				const firstTerminal = events.find(
					(event) => event.event_type === "turn.terminal" && event.subject_id === first,
				)!;
				expect(siblingReady.event_seq).toBeGreaterThan(firstTerminal.event_seq);
				const ready = new Map<string, number>();
				let busy: string | undefined;
				for (const event of events) {
					if (event.event_type === "turn.ready")
						ready.set(event.subject_id, event.event_seq);
					if (event.event_type === "turn.running") {
						if (busy) expect(busy).toBe(event.subject_id);
						if (!busy) expect(ready.get(event.subject_id)).toBe(Math.min(...ready.values()));
						ready.delete(event.subject_id);
						busy = event.subject_id;
					}
					if (
						["turn.terminal", "turn.paused"].includes(
							event.event_type,
						)
					) {
						ready.delete(event.subject_id);
						if (busy === event.subject_id) busy = undefined;
					}
				}
				expect(busy).toBeUndefined();
				expect(count(db, "agent_spawns")).toBe(withAgentChild ? 1 : 0);
				if (withAgentChild) {
					expect(calls.get("child")).toBe(2);
					expect(
						one<{ status: string }>(
							db,
							"SELECT child.status FROM turns child JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id",
						).status,
					).toBe("completed");
				}
				assertIntegrity(db);
			} finally {
				releaseLeft();
			}
		},
	);
	it.each(["failure", "intentional_yield", "stop"] as const)(
		"settles the first review at its %s boundary without starting the same-Teammate sibling or the join",
		async (mode) => {
			const db = await freshDb(`frontier_${mode}`);
			createGraphWithSnapshot(db, {
				graph_id: "frontier",
				graph_snapshot_id: "frontier_snapshot",
				graph_json: graphSnapshotDocument(directTeammateFrontierGraph()),
			});
			const adapter = new TeammateGraphAdapter();
			const missingResponse = new ExecutionIntentionalYieldError(
				"focused missing actual response",
			);
			adapter.stream = async function* (
				input,
			): AsyncIterable<ModelStreamEvent> {
				this.requests.push(input.request);
				expect(input.request.provenance.graph_node_id).toBe("left");
				expect(count(db, "turns")).toBe(1);
				yield {
					kind: "failed",
					error: {
						code: "provider_bad_request",
						message: "Focused terminal provider failure",
						retryable: false,
					},
				};
			};
			let services!: ReturnType<typeof createAINodeExecutionServices>;
			services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
				db,
				ids: createDeterministicIdSource(`frontier-${mode}`),
				model: { provider_id: adapter.id, model_id: "frontier-boundary" },
				adapter,
				teammateRegistry: teammateRegistryFor(
					teammateDefinition("reviewer", "SHARED-REVIEWER"),
				),
				afterFlowExecutionStart: (boundary) => {
					if (mode === "intentional_yield" && boundary.kind === "model_call")
						throw missingResponse;
				},
				beforeFlowExecutionStart: async (boundary) => {
					if (mode === "stop" && boundary.kind === "model_call") {
						await services.executionControlService.cancelFlowRun({
							flowRunId: boundary.flowRunId,
							clientCommandId: "stop_frontier",
							requestedBy: { actorId: "actor_captain" },
						});
					}
				},
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: "frontier",
				graphVersionId: "frontier_snapshot",
				clientCommandId: "start_frontier",
				requestedBy: { actorId: "actor_captain" },
			});
			const execution = services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			if (mode === "intentional_yield") {
				await expect(execution).rejects.toBe(missingResponse);
				expect(adapter.requests).toHaveLength(0);
				// The sibling on the same Teammate was never started behind the yielded Turn.
				expect(
					one<{ total: number }>(
						db,
						"SELECT COUNT(*) AS total FROM node_runs WHERE graph_node_id='right'",
					).total,
				).toBe(0);
				expect(
					one<{ total: number }>(
						db,
						"SELECT COUNT(*) AS total FROM operations WHERE operation_status='running'",
					).total,
				).toBe(1);
			} else if (mode === "failure") {
				expect((await execution).result).toMatchObject({
					kind: "terminal",
					status: "failed",
				});
				expect(adapter.requests).toHaveLength(1);
				expect(
					one<{ total: number }>(
						db,
						"SELECT COUNT(*) AS total FROM turns WHERE status='queued'",
					).total,
				).toBe(0);
				expect(
					one<{ total: number }>(
						db,
						"SELECT COUNT(*) AS total FROM operations WHERE operation_status IN ('running','starting')",
					).total,
				).toBe(0);
			} else {
				expect((await execution).result).toMatchObject({
					kind: "terminal",
					status: "cancelled",
				});
				expect(adapter.requests).toHaveLength(0);
				expect(
					one<{ total: number }>(
						db,
						"SELECT COUNT(*) AS total FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')",
					).total,
				).toBe(0);
			}
			expect(
				one<{ total: number }>(
					db,
					"SELECT COUNT(*) AS total FROM node_runs WHERE graph_node_id IN ('join','end')",
				).total,
			).toBe(0);
			expect(count(db, "node_results")).toBe(0);
			assertIntegrity(db);
		},
	);
});
