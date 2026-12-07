import { describe, expect, it } from "vitest";
import { stageOrderedInputFixture, ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { imageEncoder } from "../../../../../model/modelInputImages";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	recordingRequestValue,
	generateDurableModel,
	type AdapterStreamInput,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	completeTurnWithAssistantOutput,
	createActorConversation,
	createGraphWithSnapshot,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	continueTurnFromPauseInTx,
	pauseTurnAtSafeBoundaryInTx,
} from "../../../../../storage/sessions/executionDependencyFactOwner";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	teammateDefinition,
	teammateRegistryFor,
	dispatchTeammateSpawn,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

class HistoryAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(
		private readonly answer: (request: ModelRequest) => string | ModelToolCall,
	) {
		super({ id: "teammate-history-fixture" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const answer = this.answer(input.request);
		const call =
			typeof answer === "string" && input.request.provenance.node_run_id
				? {
						tool_call_id: `complete_${this.requests.length}`,
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: answer },
					}
				: typeof answer === "string"
					? undefined
					: answer;
		if (call) yield { kind: "tool_call_completed", tool_call: call };
		else yield { kind: "text_delta", text: answer as string };
		yield {
			kind: "completed",
			response: call
				? { status: "completed", tool_calls: [call], stop_reason: "tool_calls" }
				: {
						status: "completed",
						assistant_text: answer as string,
						stop_reason: "stop",
					},
		};
	}
}

function graph(id: string, teammateId?: string, restricted = false) {
	const payload = createGraphFixtureBuilder({
		contract: { teammate_refs: teammateId ? [{ teammateId: teammateId }] : [] },
	})
		.start("start")
		.aiNode(id, {
			context_mode: "fresh",
			initial_prompt: `Assignment ${id}`,
			...(teammateId ? { teammate_ref: { teammateId: teammateId } } : {}),
		})
		.end("end")
		.edge("in", "start", id)
		.edge("out", id, "end")
		.build();
	if (restricted) {
		const node = payload.nodes.find((node) => node.graph_node_id === id);
		if (!node) throw new Error("Missing fixture node");
		node.ability_request = {
			id: "restricted",
			profile: "custom",
			tools: { toolIds: { allow: ["tool:ai_node.complete"] } },
		};
	}
	return payload;
}

function persist(
	db: SessionDbHandle,
	id: string,
	teammateId?: string,
	restricted = false,
) {
	createGraphWithSnapshot(db, {
		graph_id: `graph_${id}`,
		graph_snapshot_id: `snapshot_${id}`,
		graph_json: graphSnapshotDocument(graph(id, teammateId, restricted)),
	});
}

async function run(
	services: ReturnType<typeof createAINodeExecutionServices>,
	id: string,
	round = id,
) {
	const started = await services.flowRunService.startGraphVersionRun({
		graphId: `graph_${id}`,
		graphVersionId: `snapshot_${id}`,
		clientCommandId: `run_${round}`,
		requestedBy: { actorId: "actor_captain" },
	});
	await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	return started.flowRunId;
}

describe("Normalized same-Teammate history", () => {
	it("preserves an applied AINode image message in the next Teammate's fresh context after reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db);
		persist(db, "image-first", "reviewer");
		persist(db, "image-later", "reviewer");
		class ImageTeammateAdapter extends FakeProviderAdapter {
			readonly requests: ModelRequest[] = [];
			constructor() { super({ id: "teammate-image-history", imageInput: true }); }
			async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				this.requests.push(input.request);
				for (const item of input.request.input) for (const part of item.content ?? []) if (part.type === "image") {
					expect(imageEncoder(input)(part)).toBe(ORDERED_INPUT_PNG.toString("base64"));
				}
				if (this.requests.length === 1) {
					yield { kind: "text_delta", text: "Please supply the image comparison." };
					yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
				} else {
					yield { kind: "tool_call_completed", tool_call: { tool_call_id: `finish_image_${this.requests.length}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "Image comparison finished." } } };
					yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
				}
			}
		}
		const adapter = new ImageTeammateAdapter();
		const makeServices = (prefix: string) => createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, adapter,
			model: { provider_id: adapter.id, model_id: "image-capable" }, ids: createDeterministicIdSource(prefix),
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Image reviewer")),
		});
		let services = makeServices("image-before");
		const flowRunId = await run(services, "image-first");
		// The first node asked in plain text and waits for the user.
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "waiting_input" });
		const node = db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='image-first'").get(flowRunId) as { node_run_id: string };
		const queued = await services.executionControlService.submitAINodeUserMessage?.({
			nodeRunId: node.node_run_id, messageText: "", inputContent: await stageOrderedInputFixture(db),
			clientCommandId: "teammate-image-input", requestedBy: { actorId: "actor_captain" },
		});
		expect(queued?.status, JSON.stringify(queued)).toBe("retry_same");
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "succeeded" });
		expect(adapter.requests[0]?.input.some((item) => item.content)).toBe(false);
		const ownParts = adapter.requests[1]?.input.flatMap((item) => item.content ?? []);
		expect(ownParts?.map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
		await services.agentRuntime.waitForIdle();
		db = await reopenTempSessionDb(db);
		services = makeServices("image-after");
		await run(services, "image-later");
		const later = adapter.requests.at(-1);
		const remembered = later?.input.find((item) => item.content?.some((part) => part.type === "image"));
		expect(later?.input.some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
		expect(remembered?.content?.filter((part) => part.type === "image").map((part) => part.part_ordinal)).toEqual([1, 3]);
		expect(remembered?.text).not.toContain('"artifact_id"');
		expect(later?.tools?.some((tool) => tool.id.startsWith("tool:graph."))).toBe(false);
	});
	it("shares actual Graph and spawned work in one owner across reload without sharing ordinary history", async () => {
		let db = await openTempSessionDb();
		const clock = createDeterministicClock({
			now: "2026-09-10T00:00:00.000Z",
			step_ms: 1,
		});
		ensureCaptainActorConversation(db, { created_at: clock.tick() });
		persist(db, "first", "reviewer");
		persist(db, "later", "reviewer");
		persist(db, "ordinary");
		const adapter = new HistoryAdapter((request) =>
			request.provenance.graph_node_id === "first"
				? "GRAPH-RESULT-731"
				: request.provenance.node_run_id
					? "GRAPH-LATER"
					: "SPAWN-RESULT-924",
		);
		const makeServices = (prefix: string) =>
			createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
				db,
				adapter,
				model: { provider_id: adapter.id, model_id: "test" },
				ids: createDeterministicIdSource(prefix),
				now: () => clock.tick(),
				sessionProjectContextProvider: () => ({ title: "AGENTS.md", text: "PROJECT-RULE-77" }),
				teammateRegistry: teammateRegistryFor(
					teammateDefinition("reviewer", "CURRENT-PERSONA"),
				),
			});
		let services = makeServices("before-reload");
		const firstFlow = await run(services, "first");
		expect(
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(firstFlow),
		).toEqual({ status: "succeeded" });
		const command = submitCommand(db, {
			client_command_id: "spawn-parent",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Delegate next work" },
			server_ids: {
				command_id: "spawn_parent",
				input_item_id: "spawn_parent_input",
			},
			now: clock.tick(),
		});
		expect(command.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"spawn_parent",
			{ turn_id: "turn_teammate_lane_parent" },
			clock.tick(),
		);
		startTurn(db, "turn_teammate_lane_parent", clock.tick());
		await dispatchTeammateSpawn({
			db,
			services,
			clock: () => clock.tick(),
			modelCallId: "spawn_source",
			prompt: "SPAWN-ASSIGNMENT",
		});
		await services.agentRuntime.drainParentDependencies(
			"turn_teammate_lane_parent",
		);
		const childRequest = adapter.requests.find(
			(request) => !request.provenance.node_run_id,
		);
		expect(childRequest?.input.find((item) => item.layer === "session_project_context")?.text)
			.toContain(`Project root: ${db.session.project_root}\n\nProject context (AGENTS.md):\nPROJECT-RULE-77`);
		expect((recordingRequestValue(childRequest) as ModelRequest).input
			.find((item) => item.layer === "session_project_context")?.text)
			.toContain("Project root: <workspace>");
		// The earlier node result is the accepted ai_node.complete call's arguments.
		expect(JSON.stringify(childRequest?.input)).toContain("GRAPH-RESULT-731");
		startTurn(db, "turn_teammate_lane_parent", clock.tick());
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn_teammate_lane_parent",
			status: "completed",
			terminal_at: clock.tick(),
		});
		await services.agentRuntime.stop();
		db = await reopenTempSessionDb(db);
		services = makeServices("after-reload");
		const laterFlow = await run(services, "later");
		expect(
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(laterFlow),
			JSON.stringify(
				db.sqlite
					.prepare(
						"SELECT graph_node_id,error_json FROM node_runs WHERE error_json IS NOT NULL",
					)
					.all(),
			),
		).toEqual({ status: "succeeded" });
		const laterRequest = adapter.requests.find(
			(request) => request.provenance.flow_run_id === laterFlow,
		);
		const memory = JSON.stringify(laterRequest?.input);
		expect(laterRequest?.input.some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
		expect(memory).toContain("GRAPH-RESULT-731");
		expect(memory).toContain("SPAWN-RESULT-924");
		expect(
			laterRequest?.input
				.map((item) => item.text)
				.join("\n")
				.split("Assignment later"),
		// Once, in the node tasks: a visit without a message no longer repeats the task as its message.
		).toHaveLength(2);
		await run(services, "ordinary");
		expect(
			adapter.requests
				.at(-1)
				?.input.some((item) => item.title === "Earlier work by this Teammate"),
		).toBe(false);
		submitCommand(db, {
			client_command_id: "ordinary-parent",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Start an unrelated ordinary child" },
			server_ids: {
				command_id: "ordinary_parent",
				input_item_id: "ordinary_parent_input",
			},
			now: clock.tick(),
		});
		applyQueuedCommand(
			db,
			"ordinary_parent",
			{ turn_id: "ordinary_parent_turn" },
			clock.tick(),
		);
		startTurn(db, "ordinary_parent_turn", clock.tick());
		const ordinaryCall = {
			tool_call_id: "ordinary_spawn",
			tool_id: "tool:agent.spawn",
			arguments_json: {
				prompt: "ORDINARY-NEW-ASSIGNMENT",
				target: { kind: "new" },
			},
		};
		const sourceAdapter = new HistoryAdapter(() => ordinaryCall);
		const provenance = {
			session_id: db.session.session_id,
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: "ordinary_parent_turn",
		};
		const source = await generateDurableModel({
			request: {
				model: { provider_id: sourceAdapter.id, model_id: "test" },
				input: [
					{
						kind: "history",
						role_hint: "user",
						layer: "owning_actor_history",
						text: "Start an unrelated ordinary child",
						priority: 8,
					},
				],
				tools: [
					{
						id: "tool:agent.spawn",
						kind: "agent",
						description: "Spawn an Agent",
						input_schema: services.toolInvocationService.getSpec(
							"tool:agent.spawn",
						)?.input_schema ?? { type: "object" },
					},
				],
				provenance,
			},
			adapter: sourceAdapter,
			persistence: createStorageModelCallPersistence({
				db,
				now: () => clock.tick(),
			}),
			execution: {
				model_call_id: "ordinary_source",
				operation_id: "ordinary_source",
				owner_actor_id: "actor_captain",
			},
		});
		const sourceCall = source.tool_calls?.[0];
		if (!sourceCall) throw new Error("Missing ordinary source call");
		await services.toolInvocationService.invokeModelToolCall({
			tool_call: sourceCall,
			surface: "captain_agent_tool_call",
			effectivePolicy: createCaptainEffectivePolicy(),
			provenance: { ...provenance, model_call_id: "ordinary_source" },
		});
		await services.agentRuntime.drainParentDependencies(
			"ordinary_parent_turn",
		);
		const ordinaryRequest = adapter.requests.at(-1);
		expect(ordinaryRequest?.provenance.node_run_id).toBeUndefined();
		expect(ordinaryRequest?.input.find((item) => item.layer === "session_project_context")?.text)
			.toContain(`Project root: ${db.session.project_root}`);
		expect(
			ordinaryRequest?.input.some(
				(item) => item.title === "Earlier work by this Teammate",
			),
		).toBe(false);
		expect(
			ordinaryRequest?.input.map((item) => item.text).join("\n"),
		).toContain("ORDINARY-NEW-ASSIGNMENT");
		expect(
			ordinaryRequest?.input.map((item) => item.text).join("\n"),
		).not.toContain("GRAPH-RESULT-731");
		startTurn(db, "ordinary_parent_turn", clock.tick());
		completeTurnWithAssistantOutput(db, {
			turn_id: "ordinary_parent_turn",
			status: "completed",
			terminal_at: clock.tick(),
		});
		const owners = db.sqlite
			.prepare(
				"SELECT actor_id, conversation_id FROM turns WHERE execution_teammate_id='reviewer'",
			)
			.all() as Array<{ actor_id: string; conversation_id: string }>;
		expect(new Set(owners.map((row) => row.actor_id)).size).toBe(1);
		expect(new Set(owners.map((row) => row.conversation_id)).size).toBe(1);
		await services.agentRuntime.stop();
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("preserves real historical Tool results when the receiving AINode may call fewer tools", async () => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({
			now: "2026-09-10T00:00:00.000Z",
			step_ms: 1,
		});
		ensureCaptainActorConversation(db, { created_at: clock.tick() });
		persist(db, "read", "reviewer");
		persist(db, "hidden", "reviewer", true);
		persist(db, "visible", "reviewer");
		let supplied = false;
		const adapter = new HistoryAdapter((request) => {
			if (request.provenance.graph_node_id === "read" && !supplied) {
				supplied = true;
				return {
					tool_call_id: "read_fact",
					tool_id: "tool:test.memory",
					arguments_json: { key: "requested-fact" },
				};
			}
			return "DONE-WITHOUT-REPEATING-THE-FACT";
		});
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			adapter,
			model: { provider_id: adapter.id, model_id: "test" },
			ids: createDeterministicIdSource("tool-memory"),
			now: () => clock.tick(),
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "PERSONA"),
			),
			extraHandlers: [
				{
					spec: {
						tool_id: "tool:test.memory",
						display_name: "Memory fact",
						description: "Return a fixture fact.",
						kind: "builtin",
						input_schema: { type: "object" },
						mutating: false,
						source: { component: "tools", ref: "memory" },
					},
					execute: () => ({
						ok: false,
						summary: "Fixture operation failed",
						modelText: "UNREPEATED-TOOL-FACT-489",
						structured: { text_truncated: true },
					}),
				},
			],
		});
		const readFlowRun = await run(services, "read");
		expect(
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(readFlowRun),
		).toEqual({ status: "succeeded" });
		const hiddenFlow = await run(services, "hidden");
		expect(
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(hiddenFlow),
			JSON.stringify(
				db.sqlite
					.prepare(
						"SELECT graph_node_id,error_json FROM node_runs WHERE error_json IS NOT NULL",
					)
					.all(),
			),
		).toEqual({ status: "succeeded" });
		const hidden = adapter.requests.at(-1);
		// A Teammate lists the same tools in every node; the restricted node only refuses the call, and its opening
		// line says nothing about it (its task does).
		expect(hidden?.tools?.some((tool) => tool.id === "tool:test.memory")).toBe(
			true,
		);
		expect(hidden?.input.findLast((item) => item.text.startsWith("Task handed to you: "))?.text).toBe(
			"Task handed to you: hidden.",
		);
		expect(hidden?.input.map((item) => item.text).join("\n")).toContain(
			"UNREPEATED-TOOL-FACT-489",
		);
		await run(services, "visible");
		const memory = JSON.stringify(adapter.requests.at(-1)?.input);
		expect(memory).toContain("UNREPEATED-TOOL-FACT-489");
		expect(memory).toContain("requested-fact");
		expect(memory).toContain("Fixture operation failed");
		expect(memory).toContain("text_truncated");
		expect(
			db.sqlite
				.prepare(
					"SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:test.memory'",
				)
				.get(),
		).toEqual({ n: 1 });
		await services.agentRuntime.stop();
	});

});
