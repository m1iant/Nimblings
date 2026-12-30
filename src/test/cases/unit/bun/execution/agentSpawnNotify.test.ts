import { afterEach, describe, expect, it } from "vitest";

import { createAINodeExecutionServices } from "../../../../../execution";
import { AGENT_SPAWN_TOOL_SPEC } from "../../../../../tools";
import { validateJsonSchemaLite } from "../../../../../core";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiToolPayloads } from "../../../../../model/providers/openai/responsesRequestBody";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot, ensureTeammateConversation, ensureCaptainActorConversation } from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	assertIntegrity,
	at,
	cleanupFlowRuntimeFixtures,
	teammateDefinition,
	teammateRegistryFor,
	freshDb,
	one,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

afterEach(cleanupFlowRuntimeFixtures);

type Round = { text: string } | { toolCalls: ModelToolCall[] };

/** Answers each request from its content, so a parent and its children can interleave. */
class RoutingAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly requests: ModelRequest[] = [];
	constructor(private readonly respond: (request: ModelRequest) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(structuredClone(input.request));
		const round = await this.respond(input.request);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

function requestText(request: ModelRequest): string {
	return request.input.map((item) => item.text ?? "").join("\n");
}

function expectSharedSpawn(request: ModelRequest, onlyNimbling = false): void {
	const tools = request.tools?.filter(tool => tool.id === "tool:agent.spawn") ?? [];
	expect(tools).toHaveLength(1);
	// Every executor lists the one agent.spawn definition, mode included.
	expect(tools[0]!.description).toBe(AGENT_SPAWN_TOOL_SPEC.description);
	const payloads = openAiToolPayloads(createProviderToolMappings(tools));
	expect(payloads).toHaveLength(1);
	expect(payloads![0]).toMatchObject({
		description: `Registered tool ID: tool:agent.spawn\n${AGENT_SPAWN_TOOL_SPEC.description}`,
	});
	expect(tools[0]!.input_schema).toEqual(AGENT_SPAWN_TOOL_SPEC.input_schema);
	const schema = tools[0]!.input_schema as { properties: Record<string, { enum?: string[] }> };
	expect(schema.properties.mode?.enum).toEqual(["foreground", "background"]);
	expect(validateJsonSchemaLite({ prompt: "Read source", target: { kind: "new" }, requested_ability_policy: { id: "read_only", files: { write: { allow: [] } } } }, tools[0]!.input_schema)).toBeNull();
	const teammateFailure = validateJsonSchemaLite({ prompt: "Review", target: { kind: "teammate", teammate_id: "reviewer" } }, tools[0]!.input_schema);
	// Since AINODE-ABILITY-AT-CALL the listed schema does not change with ability_request; a Teammate target
	// on a Nimbling-only node is refused when the call is admitted (see ability-call-admission tests).
	void onlyNimbling;
	expect(teammateFailure).toBeNull();
}

// An AINode waits for its Agents. The request lists the shared definition (mode included); a notify call here
// notify call is still refused at runtime with a correctable error, without starting a child.
describe("agent.spawn mode background from an AINode", () => {
	it.each([
		{ teammate: false, onlyNimbling: false },
		{ teammate: false, onlyNimbling: true },
		{ teammate: true, onlyNimbling: false },
		{ teammate: true, onlyNimbling: true },
	])("projects the one shared agent.spawn definition in the real node request (Teammate=$teammate, onlyNimbling=$onlyNimbling), refuses notify and returns the wait result", async ({ teammate, onlyNimbling }) => {
		const db = await freshDb("notify_ainode_refused");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", title: "Captain", created_at: at(0) });
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("parent", { context_mode: "fresh", initial_prompt: "NOTIFY-AINODE-PARENT" })
			.end("end")
			.edge("edge_start_parent", "start", "parent")
			.edge("edge_parent_end", "parent", "end")
			.build();
		if (teammate) graph.contract = { ...graph.contract, teammate_refs: [{ teammateId: "reviewer" }] };
		const parent = graph.nodes.find((node) => node.graph_node_id === "parent");
		if (!parent) throw new Error("Parent fixture is missing.");
		if (parent.kind !== "AINode") throw new Error("Parent must be an AINode.");
		if (teammate) parent.teammate_ref = { teammateId: "reviewer" };
		parent.ability_request = {
			id: "policy_notify_parent",
			profile: "custom",
			tools: { toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] } },
			...(onlyNimbling ? { agents: { agentKinds: { allow: ["nimbling"] } } } : {}),
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_notify",
			graph_snapshot_id: "snapshot_notify",
			graph_json: graphSnapshotDocument(graph),
		});
		let parentCalls = 0;
		const adapter = new RoutingAdapter(async (request) => {
			const text = requestText(request);
			if (text.includes("CHILD-TASK") && !text.includes("NOTIFY-AINODE-PARENT")) return { text: "child found 42" };
			parentCalls += 1;
			if (parentCalls === 1)
				return { toolCalls: [{ tool_call_id: "spawn_notify", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-TASK", mode: "background" } }] };
			if (onlyNimbling && parentCalls === 2)
				return { toolCalls: [{ tool_call_id: "spawn_forbidden_teammate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-TASK", target: { kind: "teammate", teammate_id: "other" } } }] };
			if (parentCalls === (onlyNimbling ? 3 : 2))
				return { toolCalls: [{ tool_call_id: "spawn_wait", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-TASK" } }] };
			return { toolCalls: [{ tool_call_id: "complete_final", tool_id: "tool:ai_node.complete", arguments_json: { text: "final with 42" } }] };
		});
		const clock = createDeterministicClock({ now: at(900), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("notify-ainode-refused"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "notify-refused" },
			adapter,
			...(teammate ? { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) } : {}),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_notify",
			graphVersionId: "snapshot_notify",
			clientCommandId: "client_notify_refused",
			requestedBy: { actorId: "actor_captain" },
		});
		try {
			const result = await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(result.result).toMatchObject({ kind: "terminal", status: "succeeded" });
		} finally {
			await services.agentRuntime.stop({ timeoutMs: 5_000 });
		}
		const parentRequests = adapter.requests.filter((request) => requestText(request).includes("NOTIFY-AINODE-PARENT"));
		expect(parentRequests).toHaveLength(onlyNimbling ? 4 : 3);
		// A Teammate keeps its stable Teammate-wide tool list; narrower node policies still constrain execution.
		for (const request of parentRequests) expectSharedSpawn(request, onlyNimbling && !teammate);
		if (onlyNimbling) expect(requestText(parentRequests[2]!)).toContain("may only spawn Nimblings");
		const childRequests = adapter.requests.filter(request => !request.provenance.node_run_id);
		expect(childRequests).toHaveLength(1);
		expect(one<{ actor_kind: string }>(db, "SELECT actor_kind FROM actors WHERE actor_id=?", childRequests[0]!.provenance.actor_id!)).toEqual({ actor_kind: "nimbling" });
		// Nimblings cannot spawn further children, regardless of the parent node's policy.
		expect(childRequests[0]!.tools?.some(tool => tool.id === "tool:agent.spawn")).toBe(false);
		// The refusal names the rule and the way on.
		// Inside a graph node it is the graph-node rule (background_not_allowed_in_graph), and it points to the foreground form.
		expect(requestText(parentRequests[1]!)).toContain('agent.spawn with mode "background" is not available inside a graph node');
		expect(requestText(parentRequests[1]!)).toContain('mode "foreground"');
		expect(requestText(parentRequests[1]!)).not.toContain("child found 42");
		// Only the wait spawn started a child; its answer is that call's result, not a later notice.
		expect(one<{ mode: string }>(db, "SELECT mode FROM agent_spawns")).toEqual({ mode: "foreground" });
		expect(requestText(parentRequests.at(-1)!)).toContain("child found 42");
		expect(requestText(parentRequests.at(-1)!)).not.toContain("[Runtime notice, not a user message]");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 0 });
		expect(JSON.stringify(one<Record<string, unknown>>(db, "SELECT text_body, json_body FROM node_results"))).toContain("final with 42");
		assertIntegrity(db);
	});

	it("projects the one shared agent.spawn definition in a Teammate's real direct-chat request", async () => {
		const db = await freshDb("wait_only_teammate_chat");
		ensureCaptainActorConversation(db);
		const adapter = new RoutingAdapter(async () => ({ text: "Direct reply" }));
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db, adapter, model: { provider_id: adapter.id, model_id: "wait-only-chat" },
			ids: createDeterministicIdSource("wait-only-chat"),
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")),
		});
		try {
			const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer" });
			expect(submitAgentDirectMessage({ db, conversationId, clientCommandId: "chat_wait_only", text: "Review the task" })).toMatchObject({ queued: false });
			await services.agentRuntime.drainReadyTurns();
			await services.agentRuntime.waitForIdle();
			expect(adapter.requests).toHaveLength(1);
			expect(adapter.requests[0]!.provenance.node_run_id).toBeUndefined();
			expectSharedSpawn(adapter.requests[0]!);
		} finally {
			await services.agentRuntime.stop();
		}
		assertIntegrity(db);
	});

	it("persists optional short titles on newly spawned Nimbling conversations even when duplicated", async () => {
		const db = await freshDb("spawn_nimbling_titles");
		ensureCaptainActorConversation(db);
		let parentRound = 0;
		const adapter = new RoutingAdapter(async (request) => {
			if (requestText(request).includes("SPAWN-TITLES-PARENT")) {
				parentRound += 1;
				if (parentRound === 1) {
					return {
						toolCalls: [
							{
								tool_call_id: "spawn_titled_1",
								tool_id: "tool:agent.spawn",
								arguments_json: { prompt: "CHILD-A", title: "Review test results" },
							},
							{
								tool_call_id: "spawn_titled_2",
								tool_id: "tool:agent.spawn",
								arguments_json: { prompt: "CHILD-B", title: "Review test results" },
							},
						],
					};
				}
				return { text: "All test results reviewed" };
			}
			return { text: "Test results reviewed" };
		});
		const services = createAINodeExecutionServices({
			teammateIdleRuntime: noHostProcesses,
			db,
			adapter,
			model: { provider_id: adapter.id, model_id: "spawn-titles" },
			ids: createDeterministicIdSource("spawn-titles"),
			teammateRegistry: teammateRegistryFor(teammateDefinition("researcher", "Researcher")),
		});
		try {
			const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "researcher" });
			expect(submitAgentDirectMessage({ db, conversationId, clientCommandId: "chat_titles", text: "SPAWN-TITLES-PARENT" })).toMatchObject({ queued: false });
			await services.agentRuntime.drainReadyTurns();
			await services.agentRuntime.waitForIdle();
		} finally {
			await services.agentRuntime.stop();
		}
		const titles = db.sqlite
			.prepare(`
				SELECT c.title
				FROM conversations c
				JOIN actors a ON a.actor_id = c.owner_actor_id
				WHERE a.actor_kind = 'nimbling'
				ORDER BY c.created_at, c.conversation_id
			`)
			.all() as Array<{ title: string }>;
		expect(titles.map((row) => row.title)).toEqual(["Review test results", "Review test results"]);
		assertIntegrity(db);
	});
});
