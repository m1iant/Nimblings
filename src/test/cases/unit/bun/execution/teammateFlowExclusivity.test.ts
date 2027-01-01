import { describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	generateDurableModel,
	type AdapterStreamInput,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureTeammateConversation,
	ensureCaptainActorConversation,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	applyQueuedCommand,
	createStorageModelCallPersistence,
	type SessionDbHandle,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// While a FlowRun of a graph has not ended (paused and waiting included), the
// Teammates that graph binds belong to the Flow. Someone outside the Flow (Captain, another Teammate) cannot hand them a
// task with agent.spawn (wait or notify, single or batch): the call is refused inside the admission transaction, before
// any child Turn or spawn record exists. A graph node can only hand tasks to Teammates its own graph binds.
// After a Teammate enters a node's delegation chain it cannot delegate to another Teammate.

const RESERVED = "teammate_reserved_by_flow";
const NOT_BOUND = "teammate_not_bound_to_graph";

class ChildReplyAdapter extends FakeProviderAdapter {
	constructor() {
		super({ id: "exclusivity-child" });
	}
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield { kind: "text_delta", text: "done" };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

class SpawnSourceAdapter extends FakeProviderAdapter {
	constructor(private readonly calls: ModelToolCall[]) {
		super({ id: "exclusivity-spawn-source" });
	}
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		for (const call of this.calls) yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", tool_calls: this.calls, stop_reason: "tool_calls" } };
	}
}

type Target = { kind: "teammate"; teammate_id: string } | { kind: "agent"; actor_id: string } | { kind: "new" };
type Mode = "foreground" | "background";

function spawnCall(id: string, target: Target, mode: Mode = "foreground"): ModelToolCall {
	return {
		tool_call_id: id,
		tool_id: "tool:agent.spawn",
		arguments_json: { prompt: id, ...(target.kind === "new" ? {} : { target }), ...(mode === "background" ? { mode } : {}) },
	};
}

type Parent = { actorId: string; conversationId: string; turnId: string; surface: "captain_agent_tool_call" | "agent_tool_call" | "ai_node_tool_call" };
type StatusInFlow = "queued" | "running" | "paused" | "waiting_input" | "waiting_agent" | "waiting_tool";

/** A graph that binds `bound`; one AINode "work" runs as tester or an ordinary Actor. */
function graphBinding(bound: string[], ordinary = false) {
	return createGraphFixtureBuilder({ contract: { teammate_refs: bound.map((teammateId) => ({ teammateId: teammateId })) } })
		.start("start")
		.aiNode("work", { context_mode: "fresh", initial_prompt: "work", ...(ordinary ? {} : { teammate_ref: { teammateId: "tester" } }) })
		.end("end")
		.edge("s_w", "start", "work")
		.edge("w_e", "work", "end")
		.build();
}

async function fixture(options: { beforeTeammateGet?: () => void | Promise<void>; /** Runs when the single-spawn path reads the clock between its authorization and its admission transaction. */ beforeSingleAdmission?: () => void } = {}) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T03:00:00.000Z", step_ms: 1 });
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: clock.tick() });
	const registry = teammateRegistryFor(
		teammateDefinition("tester", "Tester"),
		teammateDefinition("reviewer", "Reviewer"),
		teammateDefinition("other", "Other"),
		teammateDefinition("planner", "Planner"),
	);
	const registryWithHook = options.beforeTeammateGet
		? ({ async get(root: string, id: string) { await options.beforeTeammateGet?.(); return registry.get(root, id); } } as unknown as typeof registry)
		: registry;
	const adapter = new ChildReplyAdapter();
	const services = createAINodeExecutionServices({
		db,
		adapter,
		model: { provider_id: adapter.id, model_id: "test" },
		ids: createDeterministicIdSource("exclusivity"),
		now: () => {
			if (options.beforeSingleAdmission && /admitAgentSpawn \(/.test(new Error().stack ?? "")) options.beforeSingleAdmission();
			return clock.tick();
		},
		teammateRegistry: registryWithHook,
		teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
	});
	for (const [id, bound] of [["gv_tester", ["tester"]], ["gv_two", ["tester", "reviewer"]], ["gv_ordinary", ["tester", "reviewer"]]] as const) {
		createGraphWithSnapshot(db, {
			graph_id: `graph_${id}`,
			graph_snapshot_id: id,
			graph_json: graphSnapshotDocument(graphBinding([...bound], id === "gv_ordinary")),
		});
	}
	let flowCounter = 0;
	/** An unfinished FlowRun of `snapshot`, in the given status. */
	const openFlow = (snapshot: string, status: StatusInFlow = "running") => {
		const flowRunId = `flow_${++flowCounter}`;
		createFlowRun(db, { flow_run_id: flowRunId, graph_snapshot_id: snapshot, created_at: clock.tick() });
		if (status !== "queued") markFlowRunRunning(db, flowRunId, clock.tick());
		const set = (to: string) => db.sqlite.prepare("UPDATE flow_runs SET status=? WHERE flow_run_id=?").run(to, flowRunId);
		if (status === "paused") { set("pausing"); set("paused"); } else if (status !== "queued" && status !== "running") set(status);
		return flowRunId;
	};
	const endFlow = (flowRunId: string) => {
		db.sqlite.prepare("UPDATE flow_runs SET status='succeeded', terminal_at=? WHERE flow_run_id=?").run(clock.tick(), flowRunId);
	};
	let parentCounter = 0;
	const captainParent = (): Parent => {
		const id = `captain${++parentCounter}`;
		const accepted = submitCommand(db, {
			client_command_id: `client_${id}`,
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: `Delegate ${id}` },
			server_ids: { command_id: `command_${id}`, input_item_id: `item_${id}` },
			now: clock.tick(),
		});
		expect(accepted.kind).toBe("accepted");
		applyQueuedCommand(db, `command_${id}`, { turn_id: `turn_${id}` }, clock.tick());
		startTurn(db, `turn_${id}`, clock.tick());
		return { actorId: "actor_captain", conversationId: "conversation_captain", turnId: `turn_${id}`, surface: "captain_agent_tool_call" };
	};
	/** A running chat Turn of a Teammate, outside any Flow node, or (with nodeRunId) the Turn of a node visit. */
	const teammateParent = (teammateId: string, nodeRunId?: string): Parent => {
		const id = `${teammateId}${++parentCounter}`;
		const owner = ensureTeammateConversation(db, { teammate_id: teammateId, created_at: clock.tick() });
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, { item_id: `item_${id}`, conversation_id: owner.conversation_id, item_kind: "user_input", text_body: `Work ${id}`, created_at: clock.tick() });
			createTurnInTx(tx, { turn_id: `turn_${id}`, conversation_id: owner.conversation_id, input_item_id: `item_${id}`, actor_id: owner.actor_id, execution_teammate_id: teammateId, ...(nodeRunId ? { node_run_id: nodeRunId } : {}), created_at: clock.tick() });
		});
		startTurn(db, `turn_${id}`, clock.tick());
		return { actorId: owner.actor_id, conversationId: owner.conversation_id, turnId: `turn_${id}`, surface: nodeRunId ? "ai_node_tool_call" : "agent_tool_call" };
	};
	/** A visit of the Flow's node "work": use an unbound caller only with gv_ordinary. */
	const nodeParent = (flowRunId: string, ordinary = false): Parent => {
		const nodeRun = createNodeRun(db, { flow_run_id: flowRunId, graph_node_id: "work", status: "ready", created_at: clock.tick() });
		startNodeRun(db, nodeRun.node_run_id, clock.tick());
		if (!ordinary) return teammateParent("tester", nodeRun.node_run_id);
		const turn = createAINodeTurn(db, { node_run_id: nodeRun.node_run_id, parent_actor_id: "actor_captain", prompt: "work", created_at: clock.tick() });
		return { actorId: turn.actor_id!, conversationId: turn.conversation_id, turnId: turn.turn_id, surface: "ai_node_tool_call" };
	};
	let callCounter = 0;
	/** The Model response that holds the spawn calls, then the real ToolInvocation of each (a batch when there are several). */
	const spawn = async (parent: Parent, calls: ModelToolCall[]) => {
		const modelCallId = `call_${++callCounter}`;
		const source = await generateDurableModel({
			request: {
				model: { provider_id: "exclusivity-spawn-source", model_id: "spawn-source" },
				input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: modelCallId, priority: 7 }],
				provenance: { session_id: db.session.session_id, actor_id: parent.actorId, conversation_id: parent.conversationId, turn_id: parent.turnId },
			},
			adapter: new SpawnSourceAdapter(calls),
			persistence: createStorageModelCallPersistence({ db, now: () => clock.tick() }),
			execution: { model_call_id: modelCallId, operation_id: modelCallId, owner_actor_id: parent.actorId },
		});
		const provenance = { session_id: db.session.session_id, actor_id: parent.actorId, conversation_id: parent.conversationId, turn_id: parent.turnId, model_call_id: modelCallId };
		const invoke = (toolCall: ModelToolCall) => ({ tool_call: toolCall, surface: parent.surface, effectivePolicy: createCaptainEffectivePolicy(), provenance });
		const toolCalls = source.tool_calls ?? [];
		if (toolCalls.length > 1) {
			return (await services.toolInvocationService.invokeModelToolCallBatch(toolCalls.map(invoke))).map((execution) => execution.result);
		}
		return [(await services.toolInvocationService.invokeModelToolCall(invoke(toolCalls[0] as ModelToolCall))).result];
	};
	return { db, clock, services, openFlow, endFlow, captainParent, teammateParent: teammateParent, nodeParent, spawn, registry };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const counts = (db: SessionDbHandle) => ({
	spawns: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get() as { n: number }).n,
	turns: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n,
	actors: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM actors").get() as { n: number }).n,
});

async function stop(env: Fixture) {
	await env.services.agentRuntime.stop();
}

/** The result of a refused spawn: its code and text (single and batch use the same shapes). */
function refusal(result: unknown): { code?: string; message: string } {
	const value = result as { ok?: boolean; code?: string; message?: string; error?: { code?: string; message?: string } };
	expect(value.ok).toBe(false);
	return { code: value.code ?? value.error?.code, message: value.message ?? value.error?.message ?? "" };
}

const ACTIVE: StatusInFlow[] = ["queued", "running", "paused", "waiting_input", "waiting_agent", "waiting_tool"];

describe("Flow period: bound Teammates belong to the Flow", () => {
	describe.each(ACTIVE)("Flow status %s", (status) => {
		it.each(["foreground", "background"] as const)("Captain spawn (%s) onto a bound Teammate is refused and writes nothing", async (mode) => {
			const env = await fixture();
			try {
				const flowRunId = env.openFlow("gv_tester", status);
				const captainParentTurn = env.captainParent();
				const before = counts(env.db);
				const [result] = await env.spawn(captainParentTurn, [spawnCall(`captain_${mode}`, { kind: "teammate", teammate_id: "tester" }, mode)]);
				const refused = refusal(result);
				expect(refused.code).toBe(RESERVED);
				expect(refused.message).toContain("tester");
				expect(refused.message).toContain(flowRunId);
				expect(refused.message).toMatch(/Stop (the )?Flow/i);
				expect(counts(env.db)).toEqual(before);
			} finally {
				await stop(env);
			}
		});

		it("a batch with one spawn onto a bound Teammate is refused as a whole and writes nothing", async () => {
			const env = await fixture();
			try {
				env.openFlow("gv_tester", status);
				const captainParentTurn = env.captainParent();
				const before = counts(env.db);
				const results = await env.spawn(captainParentTurn, [
					spawnCall("batch_nimbling", { kind: "new" }),
					spawnCall("batch_tester", { kind: "teammate", teammate_id: "tester" }),
				]);
				expect(results.map((result) => (result as { ok: boolean }).ok)).toEqual([false, false]);
				expect(results.map((result) => refusal(result).code)).toContain(RESERVED);
				expect(counts(env.db)).toEqual(before);
			} finally {
				await stop(env);
			}
		});
	});

	it("names every reserved Teammate in a batch", async () => {
		const env = await fixture();
		try {
			env.openFlow("gv_two", "running");
			const captainParentTurn = env.captainParent();
			const results = await env.spawn(captainParentTurn, [
				spawnCall("both_tester", { kind: "teammate", teammate_id: "tester" }),
				spawnCall("both_reviewer", { kind: "teammate", teammate_id: "reviewer" }),
			]);
			const text = results.map((result) => refusal(result).message).join("\n");
			expect(text).toContain("tester");
			expect(text).toContain("reviewer");
			expect(counts(env.db).spawns).toBe(0);
		} finally {
			await stop(env);
		}
	});

	it("a target given as the Teammate's actor_id is the same Teammate", async () => {
		const env = await fixture();
		try {
			const owner = ensureTeammateConversation(env.db, { teammate_id: "tester", created_at: env.clock.tick() });
			env.openFlow("gv_tester", "running");
			const captainParentTurn = env.captainParent();
			const before = counts(env.db);
			const [single] = await env.spawn(captainParentTurn, [spawnCall("by_actor_single", { kind: "agent", actor_id: owner.actor_id })]);
			expect(refusal(single).code).toBe(RESERVED);
			const batch = await env.spawn(captainParentTurn, [spawnCall("by_actor_a", { kind: "agent", actor_id: owner.actor_id }), spawnCall("by_actor_b", { kind: "new" })]);
			expect(batch.map((result) => refusal(result).code)).toContain(RESERVED);
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it("another Teammate, in a chat outside the Flow, cannot hand work to a bound Teammate either", async () => {
		const env = await fixture();
		try {
			const flowRunId = env.openFlow("gv_tester", "running");
			const planner = env.teammateParent("planner");
			const before = counts(env.db);
			const [result] = await env.spawn(planner, [spawnCall("planner_to_tester", { kind: "teammate", teammate_id: "tester" })]);
			const refused = refusal(result);
			expect(refused.code).toBe(RESERVED);
			expect(refused.message).toContain(flowRunId);
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	/** One spawn in its own Session: an admitted spawn leaves the Captain Turn waiting, so each allowed case starts clean. */
	const spawnInFreshSession = async (setup: (env: Fixture) => Promise<(() => void) | void> | void, calls: ModelToolCall[], parent: "captain" | "node" = "captain") => {
		const env = await fixture();
		try {
			const flowRunId = env.openFlow("gv_two", "running");
			await setup(env);
			const caller = parent === "captain" ? env.captainParent() : env.nodeParent(flowRunId);
			return await env.spawn(caller, calls);
		} finally {
			await stop(env);
		}
	};

	it("lets the spawn through once the Flow has ended", async () => {
		const env = await fixture();
		try {
			const flowRunId = env.openFlow("gv_tester", "running");
			const captainParentTurn = env.captainParent();
			expect(refusal((await env.spawn(captainParentTurn, [spawnCall("while_running", { kind: "teammate", teammate_id: "tester" })]))[0]).code).toBe(RESERVED);
			env.endFlow(flowRunId);
			const [result] = await env.spawn(captainParentTurn, [spawnCall("after_end", { kind: "teammate", teammate_id: "tester" })]);
			expect(result).toMatchObject({ ok: true });
			expect(counts(env.db).spawns).toBe(1);
		} finally {
			await stop(env);
		}
		const flow2 = await fixture();
		try {
			flow2.endFlow(flow2.openFlow("gv_two", "running"));
			const batch = await flow2.spawn(flow2.captainParent(), [spawnCall("after_end_b1", { kind: "teammate", teammate_id: "reviewer" }), spawnCall("after_end_b2", { kind: "new" })]);
			expect(batch).toMatchObject([{ ok: true }, { ok: true }]);
		} finally {
			await stop(flow2);
		}
	});

	it.each([
		["a Teammate the graph does not bind (wait)", spawnCall("u1", { kind: "teammate", teammate_id: "other" })],
		["a Teammate the graph does not bind (background)", spawnCall("u2", { kind: "teammate", teammate_id: "planner" }, "background")],
		["a new Nimbling (wait)", spawnCall("m1", { kind: "new" })],
		["a new Nimbling (background)", spawnCall("m2", { kind: "new" }, "background")],
	])("does not touch Captain spawning %s while a Flow runs", async (ignoredName, call) => {
		const [result] = await spawnInFreshSession(() => undefined, [call]);
		expect(result).toMatchObject({ ok: true });
	});

	it("does not touch a batch of unbound Teammates and Nimblings while a Flow runs", async () => {
		const batch = await spawnInFreshSession(() => undefined, [spawnCall("ub_a", { kind: "teammate", teammate_id: "other" }), spawnCall("ub_b", { kind: "new" })]);
		expect(batch).toMatchObject([{ ok: true }, { ok: true }]);
	});

	it("does not touch spawns when no Flow runs", async () => {
		const env = await fixture();
		try {
			expect((await env.spawn(env.captainParent(), [spawnCall("no_flow", { kind: "teammate", teammate_id: "tester" })]))[0]).toMatchObject({ ok: true });
		} finally {
			await stop(env);
		}
	});

	it("leaves a user's direct chat with a bound Teammate as it was", async () => {
		const quiet = await fixture();
		const busy = await fixture();
		try {
			const talk = (env: Fixture, id: string) => {
				const owner = ensureTeammateConversation(env.db, { teammate_id: "tester", created_at: env.clock.tick() });
				return submitAgentDirectMessage({ db: env.db, conversationId: owner.conversation_id, clientCommandId: id, text: `Hello ${id}`, at: env.clock.tick() });
			};
			const shape = (result: ReturnType<typeof talk>) => ({ accepted: !result.alreadyAccepted, turn: Boolean(result.turnId), queued: result.queued });
			// Nothing running yet: the message becomes a chat Turn with or without a Flow.
			busy.openFlow("gv_tester", "running");
			expect(shape(talk(busy, "idle"))).toEqual(shape(talk(quiet, "idle")));
			// The first message's Turn is still unfinished: a second message queues behind it, with or without a Flow.
			expect(shape(talk(busy, "second"))).toEqual(shape(talk(quiet, "second")));
			expect(shape(talk(busy, "second")).accepted).toBe(false);
		} finally {
			await stop(quiet);
			await stop(busy);
		}
	});

	it.each(["single", "batch"] as const)("a graph node can only hand work to a Teammate its own graph binds (%s)", async (shape) => {
		const env = await fixture();
		try {
			const flowRunId = env.openFlow("gv_ordinary", "running");
			const node = env.nodeParent(flowRunId, true);
			const before = counts(env.db);
			const calls = shape === "single"
				? [spawnCall("node_unbound", { kind: "teammate", teammate_id: "other" })]
				: [spawnCall("node_batch_unbound", { kind: "teammate", teammate_id: "other" }), spawnCall("node_batch_nimbling", { kind: "new" })];
			const refused = (await env.spawn(node, calls)).map(refusal);
			expect(refused.map((item) => item.code)).toContain(NOT_BOUND);
			expect(refused.map((item) => item.message).join("\n")).toContain("other");
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it("lets a Teammate node start a foreground Nimbling", async () => {
		const [result] = await spawnInFreshSession(() => undefined, [spawnCall("nb2", { kind: "new" })], "node");
		expect(result).toMatchObject({ ok: true });
	});

	it.each(["teammate", "agent", "batch", "self", "self_actor"] as const)("checks named node delegation before starting any children (%s)", async (shape) => {
		const env = await fixture();
		try {
			const node = env.nodeParent(env.openFlow("gv_two"));
			const id = shape.startsWith("self") ? "tester" : "reviewer";
			const target: Target = shape === "agent" || shape === "self_actor"
				? { kind: "agent", actor_id: ensureTeammateConversation(env.db, { teammate_id: id, created_at: env.clock.tick() }).actor_id }
				: { kind: "teammate", teammate_id: id };
			const calls = [spawnCall("named", target)];
			if (shape === "batch") calls.push(spawnCall("nimbling", { kind: "new" }));
			const before = counts(env.db);
			const refused = (await env.spawn(node, calls)).map(refusal);
			expect(refused).toHaveLength(calls.length);
			expect(refused.map(r => r.code)).toContain(id === "tester" ? "agent_spawn_teammate_self" : "teammate_spawn_forbidden_in_graph");
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it("allows an ordinary node's first delegation but refuses the delegated Teammate's second hop", async () => {
		const env = await fixture();
		try {
			const node = env.nodeParent(env.openFlow("gv_ordinary"), true);
			const [first] = await env.spawn(node, [spawnCall("first", { kind: "teammate", teammate_id: "tester" })]);
			expect(first).toMatchObject({ ok: true });
			const child = env.db.sqlite.prepare("SELECT actor_id, conversation_id, turn_id, status FROM turns WHERE parent_turn_id=?").get(node.turnId) as {
				actor_id: string; conversation_id: string; turn_id: string; status: string;
			};
			if (child.status === "queued") startTurn(env.db, child.turn_id, env.clock.tick());
			const before = counts(env.db);
			const [second] = await env.spawn({ actorId: child.actor_id, conversationId: child.conversation_id, turnId: child.turn_id, surface: "agent_tool_call" },
				[spawnCall("second", { kind: "teammate", teammate_id: "reviewer" })]);
			expect(refusal(second).code).toBe("teammate_spawn_forbidden_in_graph");
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it("allows a chat Teammate to delegate to a free peer during an unrelated Flow", async () => {
		const env = await fixture();
		try {
			env.openFlow("gv_tester");
			const [result] = await env.spawn(env.teammateParent("other"), [spawnCall("peer", { kind: "teammate", teammate_id: "reviewer" })]);
			expect(result).toMatchObject({ ok: true });
		} finally {
			await stop(env);
		}
	});
});

describe("Run and spawn on the same write lock", () => {
	const startRun = (env: Fixture, snapshot: string, id: string) =>
		env.services.flowRunService.startGraphVersionRun({ graphId: `graph_${snapshot}`, graphVersionId: snapshot, clientCommandId: id, requestedBy: { actorId: "actor_captain" } });

	it("spawn commits first: the Run is refused for the Teammate that now has a Turn", async () => {
		const env = await fixture();
		try {
			const captainParentTurn = env.captainParent();
			expect((await env.spawn(captainParentTurn, [spawnCall("first_spawn", { kind: "teammate", teammate_id: "tester" }, "background")]))[0]).toMatchObject({ ok: true });
			const run = await startRun(env, "gv_tester", "run_after_spawn");
			expect(run.status).toBe("rejected");
			expect(run.rejection?.code).toBe("flow_teammates_busy");
			expect((env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get() as { n: number }).n).toBe(0);
		} finally {
			await stop(env);
		}
	});

	it("Run commits first: the spawn is refused and leaves no Turn", async () => {
		const env = await fixture();
		try {
			const captainParentTurn = env.captainParent();
			const run = await startRun(env, "gv_tester", "run_before_spawn");
			expect(run.status).not.toBe("rejected");
			const before = counts(env.db);
			const [result] = await env.spawn(captainParentTurn, [spawnCall("second_spawn", { kind: "teammate", teammate_id: "tester" })]);
			expect(refusal(result).code).toBe(RESERVED);
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it.each(["single", "batch"] as const)("a Run that commits while the spawn is resolving its Teammate still refuses the %s spawn", async (shape) => {
		let env: Fixture | undefined;
		let armed = false;
		const hold = { fired: false };
		env = await fixture({
			// The spawn has read nothing yet but the registry answer is awaited before its transaction: the Run lands in that window.
			beforeTeammateGet: () => {
				if (!armed || hold.fired) return;
				hold.fired = true;
				(env as Fixture).openFlow("gv_tester", "running");
			},
		});
		try {
			const captainParentTurn = env.captainParent();
			const before = counts(env.db);
			armed = true;
			const calls = shape === "single"
				? [spawnCall("window_single", { kind: "teammate", teammate_id: "tester" })]
				: [spawnCall("window_a", { kind: "teammate", teammate_id: "tester" }), spawnCall("window_b", { kind: "new" })];
			const results = await env.spawn(captainParentTurn, calls);
			expect(hold.fired).toBe(true);
			expect(results.map((result) => refusal(result).code)).toContain(RESERVED);
			expect(counts(env.db)).toEqual(before);
		} finally {
			await stop(env);
		}
	});

	it("the other order of the window: the Run only sees the spawn's Turn once the spawn has committed", async () => {
		const env = await fixture();
		try {
			const captainParentTurn = env.captainParent();
			const spawned = env.spawn(captainParentTurn, [spawnCall("race_spawn", { kind: "teammate", teammate_id: "tester" }, "background")]);
			const run = startRun(env, "gv_tester", "race_run");
			const [spawnResult, runResult] = await Promise.all([spawned, run]);
			const flowRuns = (env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')").get() as { n: number }).n;
			const turns = (env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE actor.teammate_id='tester'").get() as { n: number }).n;
			const spawnOk = (spawnResult[0] as { ok: boolean }).ok;
			const runOk = runResult.status !== "rejected";
			// Never both: an open Flow and a task handed to its Teammate from outside.
			expect(spawnOk && runOk).toBe(false);
			expect(flowRuns > 0 && turns > 0).toBe(false);
		} finally {
			await stop(env);
		}
	});

	// FA2 (A5): the admission transaction repeats the caller's background permission, for the whole batch.
	describe("a Flow that starts after the up-front checks but before the spawn is admitted", () => {
		const DURING_FLOW = "background_not_allowed_during_flow";

		it("refuses a whole batch (new Nimbling notify + Teammate wait) from an unbound Teammate to unbound targets, with no Actor, Turn or spawn written", async () => {
			let env: Fixture | undefined;
			let armed = false;
			const hold = { fired: false };
			env = await fixture({
				beforeTeammateGet: () => {
					if (!armed || hold.fired) return;
					hold.fired = true;
					(env as Fixture).openFlow("gv_tester", "running");
				},
			});
			try {
				const planner = env.teammateParent("planner");
				const before = counts(env.db);
				armed = true;
				const results = await env.spawn(planner, [spawnCall("window_nimbling", { kind: "new" }, "background"), spawnCall("window_other", { kind: "teammate", teammate_id: "other" }, "foreground")]);
				expect(hold.fired).toBe(true);
				expect(results.map((result) => refusal(result).code)).toEqual([DURING_FLOW, DURING_FLOW]);
				expect(counts(env.db)).toEqual(before);
			} finally {
				await stop(env);
			}
		});

		it("still admits a batch of waiting spawns: only the background member is refused during a Flow", async () => {
			let env: Fixture | undefined;
			let armed = false;
			const hold = { fired: false };
			env = await fixture({
				beforeTeammateGet: () => {
					if (!armed || hold.fired) return;
					hold.fired = true;
					(env as Fixture).openFlow("gv_tester", "running");
				},
			});
			try {
				const planner = env.teammateParent("planner");
				armed = true;
				const results = await env.spawn(planner, [spawnCall("wait_nimbling", { kind: "new" }), spawnCall("wait_other", { kind: "teammate", teammate_id: "other" })]);
				expect(hold.fired).toBe(true);
				expect(results.every((result) => (result as { ok?: boolean }).ok !== false)).toBe(true);
				expect(counts(env.db).spawns).toBe(2);
			} finally {
				await stop(env);
			}
		});

		it("without a Flow starting, the same mixed batch is admitted (control)", async () => {
			const env = await fixture();
			try {
				const planner = env.teammateParent("planner");
				const results = await env.spawn(planner, [spawnCall("ok_nimbling", { kind: "new" }, "background"), spawnCall("ok_other", { kind: "teammate", teammate_id: "other" }, "foreground")]);
				expect(results.every((result) => (result as { ok?: boolean }).ok !== false)).toBe(true);
				expect(counts(env.db).spawns).toBe(2);
			} finally {
				await stop(env);
			}
		});

		it("refuses a single notify Nimbling when the Flow starts between its authorization and its admission", async () => {
			let env: Fixture | undefined;
			let armed = false;
			const hold = { fired: false };
			env = await fixture({
				beforeSingleAdmission: () => {
					if (!armed || hold.fired) return;
					hold.fired = true;
					(env as Fixture).openFlow("gv_tester", "running");
				},
			});
			try {
				const planner = env.teammateParent("planner");
				const before = counts(env.db);
				armed = true;
				const [result] = await env.spawn(planner, [spawnCall("window_single_nimbling", { kind: "new" }, "background")]);
				expect(hold.fired).toBe(true);
				expect(refusal(result).code).toBe(DURING_FLOW);
				expect(counts(env.db)).toEqual(before);
			} finally {
				await stop(env);
			}
		});
	});
});


it("refuses duplicate siblings with a next step and starts neither", async () => {
	const env = await fixture();
	try {
		const captainParentTurn = env.captainParent(), before = counts(env.db);
		const results = await env.spawn(captainParentTurn, [spawnCall("duplicate_a", { kind: "teammate", teammate_id: "other" }), spawnCall("duplicate_b", { kind: "teammate", teammate_id: "other" })]);
		for (const result of results) expect(refusal(result)).toEqual({ code: "agent_spawn_sibling_not_distinct", message: "One Model response cannot admit the same child Actor more than once. Send one spawn per child. No Agents started in this batch." });
		expect(counts(env.db)).toEqual(before);
	} finally { await stop(env); }
});
