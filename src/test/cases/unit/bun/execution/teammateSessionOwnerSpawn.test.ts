import { describe, expect, it } from "vitest";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	generateDurableModel,
	type AdapterStreamInput,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	createStorageModelCallPersistence,
	ensureTeammateConversation,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

/** Spawned Teammates answer with plain text; the source call is scripted per spawn. */
class ChildReplyAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor() {
		super({ id: "session-owner-child" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield { kind: "text_delta", text: `done ${this.requests.length}` };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

type SpawnTarget = { kind: "teammate"; teammate_id: string } | { kind: "agent"; actor_id: string } | { kind: "new" };

function spawnCall(id: string, target: SpawnTarget, mode?: "background"): ModelToolCall {
	return { tool_call_id: id, tool_id: "tool:agent.spawn",
		arguments_json: { prompt: id, ...(target.kind === "new" ? {} : { target }), ...(mode ? { mode } : {}) } };
}

class SpawnSourceAdapter extends FakeProviderAdapter {
	constructor(private readonly calls: ModelToolCall[]) {
		super({ id: "session-owner-spawn-source" });
	}
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		for (const call of this.calls) yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", tool_calls: this.calls, stop_reason: "tool_calls" } };
	}
}

/** Answers each Turn's requests in order from a script keyed by the Turn's Teammate. */
type Script = (step: { teammateId: string | null; turnId: string; ordinal: number; text: string }) => Promise<ModelToolCall[] | string> | ModelToolCall[] | string;
class ScriptedAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private readonly ordinals = new Map<string, number>();
	db!: SessionDbHandle;
	constructor(private readonly script: Script) {
		super({ id: "session-owner-scripted" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const turnId = input.request.provenance.turn_id as string;
		const ordinal = (this.ordinals.get(turnId) ?? 0) + 1;
		this.ordinals.set(turnId, ordinal);
		const owner = this.db.sqlite.prepare("SELECT actor.teammate_id FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE turn_row.turn_id=?")
			.get(turnId) as { teammate_id: string | null } | undefined;
		const answer = await this.script({ teammateId: owner?.teammate_id ?? null, turnId, ordinal, text: requestText(input.request) });
		if (typeof answer === "string") {
			yield { kind: "text_delta", text: answer };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const call of answer) yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", tool_calls: answer, stop_reason: "tool_calls" } };
	}
}

type Parent = { actorId: string; conversationId: string; turnId: string };

async function fixture(adapter: FakeProviderAdapter = new ChildReplyAdapter()) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2026-10-08T00:00:00.000Z", step_ms: 1 });
	ensureCaptainActorConversation(db, { created_at: clock.tick() });
	if (adapter instanceof ScriptedAdapter) adapter.db = db;
	const services = createAINodeExecutionServices({
		db,
		adapter,
		model: { provider_id: adapter.id, model_id: "test" },
		ids: createDeterministicIdSource("session-owner"),
		now: () => clock.tick(),
		teammateRegistry: teammateRegistryFor(
			teammateDefinition("reviewer", "Reviewer"),
			teammateDefinition("planner", "Planner"),
			teammateDefinition("critic", "Critic"),
		),
	});
	return { db, clock, services };
}

function captainParent(db: SessionDbHandle, clock: { tick(): string }, id: string): Parent {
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
	return { actorId: "actor_captain", conversationId: "conversation_captain", turnId: `turn_${id}` };
}

/** A running chat Turn of a Session Teammate, used as a second parent Actor. */
function teammateParent(db: SessionDbHandle, clock: { tick(): string }, teammateId: string, id: string): Parent {
	const owner = ensureTeammateConversation(db, { teammate_id: teammateId, created_at: clock.tick() });
	db.transaction((tx) => {
		appendAcceptedItemInTx(tx, { item_id: `item_${id}`, conversation_id: owner.conversation_id, item_kind: "user_input", text_body: `Plan ${id}`, created_at: clock.tick() });
		createTurnInTx(tx, { turn_id: `turn_${id}`, conversation_id: owner.conversation_id, input_item_id: `item_${id}`, actor_id: owner.actor_id, execution_teammate_id: teammateId, created_at: clock.tick() });
	});
	startTurn(db, `turn_${id}`, clock.tick());
	return { actorId: owner.actor_id, conversationId: owner.conversation_id, turnId: `turn_${id}` };
}

async function spawnFrom(
	db: SessionDbHandle,
	services: Awaited<ReturnType<typeof fixture>>["services"],
	clock: { tick(): string },
	parent: Parent,
	teammateId: string,
	prompt: string,
	target: SpawnTarget = { kind: "teammate", teammate_id: teammateId },
	mode?: "background",
) {
	const source = await generateDurableModel({
		request: {
			model: { provider_id: "session-owner-spawn-source", model_id: "spawn-source" },
			input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: prompt, priority: 7 }],
			tools: [{ id: "tool:agent.spawn", kind: "agent", description: "Spawn an Agent", input_schema: services.toolInvocationService.getSpec("tool:agent.spawn")?.input_schema ?? { type: "object" } }],
			provenance: { session_id: db.session.session_id, actor_id: parent.actorId, conversation_id: parent.conversationId, turn_id: parent.turnId },
		},
		adapter: new SpawnSourceAdapter([spawnCall(`call_${prompt}`, target, mode)]),
		persistence: createStorageModelCallPersistence({ db, now: () => clock.tick() }),
		execution: { model_call_id: `call_${prompt}`, operation_id: `call_${prompt}`, owner_actor_id: parent.actorId },
	});
	const toolCall = source.tool_calls?.[0];
	if (!toolCall) throw new Error("Missing spawn call");
	return services.toolInvocationService.invokeModelToolCall({
		tool_call: toolCall,
		surface: parent.actorId === "actor_captain" ? "captain_agent_tool_call" : "agent_tool_call",
		effectivePolicy: createCaptainEffectivePolicy(),
		provenance: { session_id: db.session.session_id, actor_id: parent.actorId, conversation_id: parent.conversationId, turn_id: parent.turnId, model_call_id: `call_${prompt}` },
	});
}

/** Each spawn ToolInvocation of one ModelCall, with its persisted terminal error. */
function spawnInvocations(db: SessionDbHandle, modelCallId: string) {
	return db.sqlite.prepare(`SELECT json_extract(tool.error_json, '$.code') AS code, tool.result_item_id IS NOT NULL AS has_result_item, operation.operation_status
		FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE tool.source_model_call_id=? AND tool.tool_id='tool:agent.spawn' ORDER BY operation.created_at`).all(modelCallId);
}

function spawnInvocationsByCall(db: SessionDbHandle, toolCallId: string) {
	return db.sqlite.prepare(`SELECT json_extract(tool.error_json, '$.code') AS code, tool.result_item_id IS NOT NULL AS has_result_item, operation.operation_status
		FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		WHERE tool.tool_id='tool:agent.spawn' AND json_extract(call_item.json_body, '$.model_tool_call_id')=?`).all(toolCallId);
}

function reviewerTurns(db: SessionDbHandle) {
	return db.sqlite
		.prepare(`SELECT turn_row.turn_id, turn_row.actor_id, turn_row.conversation_id, turn_row.parent_turn_id, turn_row.status, turn_row.terminal_at
			FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id
			WHERE actor.teammate_id='reviewer' ORDER BY turn_row.turn_ordinal`)
		.all() as Array<{ turn_id: string; actor_id: string; conversation_id: string; parent_turn_id: string | null; status: string; terminal_at: string | null }>;
}

describe("Session Teammate owner across parents", () => {
	it("continues one Teammate for spawns from different parent Actors in order", async () => {
		const { db, clock, services } = await fixture();
		try {
			const captainParentTurn = captainParent(db, clock, "captain_first");
			expect((await spawnFrom(db, services, clock, captainParentTurn, "reviewer", "FIRST")).result).toMatchObject({ ok: true, completion: "deferred" });
			await services.agentRuntime.drainParentDependencies(captainParentTurn.turnId);
			const planner = teammateParent(db, clock, "planner", "planner_second");
			expect((await spawnFrom(db, services, clock, planner, "reviewer", "SECOND")).result).toMatchObject({ ok: true, completion: "deferred" });
			await services.agentRuntime.drainParentDependencies(planner.turnId);
			const turns = reviewerTurns(db);
			expect(turns).toHaveLength(2);
			expect(new Set(turns.map((turn) => turn.actor_id)).size).toBe(1);
			expect(new Set(turns.map((turn) => turn.conversation_id)).size).toBe(1);
			expect(turns.map((turn) => turn.parent_turn_id)).toEqual([captainParentTurn.turnId, planner.turnId]);
			expect(turns.map((turn) => turn.status)).toEqual(["completed", "completed"]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("queues a second parent's spawn behind the Teammate's unfinished Turn and runs both in order", async () => {
		const { db, clock, services } = await fixture();
		try {
			const captainParentTurn = captainParent(db, clock, "captain_busy");
			expect((await spawnFrom(db, services, clock, captainParentTurn, "reviewer", "BUSY_FIRST")).result).toMatchObject({ ok: true });
			const planner = teammateParent(db, clock, "planner", "planner_busy");
			expect((await spawnFrom(db, services, clock, planner, "reviewer", "BUSY_SECOND")).result).toMatchObject({ ok: true, completion: "deferred" });
			expect(reviewerTurns(db).map((turn) => turn.status)).toEqual(["queued", "queued"]);
			await services.agentRuntime.drainReadyTurns();
			await services.agentRuntime.waitForIdle();
			const turns = reviewerTurns(db);
			expect(turns.map((turn) => turn.status)).toEqual(["completed", "completed"]);
			expect((turns[0]?.terminal_at ?? "") < (turns[1]?.terminal_at ?? "")).toBe(true);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("accepts AINode-page messages for a Teammate that a spawn created first", async () => {
		const { db, clock, services } = await fixture();
		try {
			const captainParentTurn = captainParent(db, clock, "captain_spawn_first");
			await spawnFrom(db, services, clock, captainParentTurn, "reviewer", "SPAWN_FIRST");
			await services.agentRuntime.drainParentDependencies(captainParentTurn.turnId);
			const conversationId = reviewerTurns(db)[0]?.conversation_id as string;
			const sent = submitCommand(db, { client_command_id: "page_message", command_type: "ainode.send_message", conversation_id: conversationId, input: { text: "Page message" }, now: clock.tick() });
			expect(sent.kind, JSON.stringify(sent)).toBe("accepted");
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it.each(["teammate", "agent"] as const)("rejects a %s-selected spawn back onto a Teammate that waits for this Turn and records the Tool call's error", async (selector) => {
		const { db, clock, services } = await fixture();
		try {
			const planner = teammateParent(db, clock, "planner", "planner_cycle");
			expect((await spawnFrom(db, services, clock, planner, "reviewer", "CYCLE_DOWN")).result).toMatchObject({ ok: true });
			const child = reviewerTurns(db)[0];
			if (!child) throw new Error("Missing reviewer child Turn");
			startTurn(db, child.turn_id, clock.tick());
			const target: SpawnTarget = selector === "agent" ? { kind: "agent", actor_id: planner.actorId } : { kind: "teammate", teammate_id: "planner" };
			const back = await spawnFrom(db, services, clock, { actorId: child.actor_id, conversationId: child.conversation_id, turnId: child.turn_id }, "planner", `CYCLE_UP_${selector}`, target);
			expect(back.result).toMatchObject({ ok: false, error: { code: "agent_spawn_teammate_cycle" } });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=?").get(child.turn_id)).toEqual({ count: 0 });
			expect(spawnInvocations(db, `call_CYCLE_UP_${selector}`)).toEqual([{ code: "agent_spawn_teammate_cycle", has_result_item: 1, operation_status: "finished" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("follows a resumed older queued Turn to the newer Turn that holds its Conversation", async () => {
		const { db, clock, services } = await fixture();
		try {
			// A1 (planner) delegates to the reviewer; that task B1 waits in the queue.
			const a1 = teammateParent(db, clock, "planner", "a1");
			expect((await spawnFrom(db, services, clock, a1, "reviewer", "A1_TO_B")).result).toMatchObject({ ok: true });
			const b1 = reviewerTurns(db)[0];
			if (!b1 || b1.status !== "queued") throw new Error("B1 should be queued");
			// After a Pause/Continue, a later reviewer Turn B2 can hold the Conversation while the older B1 is queued.
			const b2 = teammateParent(db, clock, "reviewer", "b2");
			expect(reviewerTurns(db).map((turn) => [turn.turn_id, turn.status])).toEqual([[b1.turn_id, "queued"], [b2.turnId, "running"]]);
			expect((await spawnFrom(db, services, clock, b2, "critic", "B2_TO_C")).result).toMatchObject({ ok: true });
			const c1 = db.sqlite.prepare("SELECT turn_row.turn_id, turn_row.actor_id, turn_row.conversation_id FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE actor.teammate_id='critic'")
				.get() as { turn_id: string; actor_id: string; conversation_id: string };
			startTurn(db, c1.turn_id, clock.tick());
			// C1 -> A2 would queue behind A1, which waits for B1, which waits for B2, which waits for C1.
			const back = await spawnFrom(db, services, clock, { actorId: c1.actor_id, conversationId: c1.conversation_id, turnId: c1.turn_id }, "planner", "C1_TO_A");
			expect(back.result).toMatchObject({ ok: false, error: { code: "agent_spawn_teammate_cycle" } });
			expect(spawnInvocations(db, "call_C1_TO_A")).toEqual([{ code: "agent_spawn_teammate_cycle", has_result_item: 1, operation_status: "finished" }]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=?").get(c1.turn_id)).toEqual({ count: 0 });
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("records a Teammate spawn onto itself as the Tool call's terminal error", async () => {
		const { db, clock, services } = await fixture();
		try {
			const planner = teammateParent(db, clock, "planner", "planner_self");
			const self = await spawnFrom(db, services, clock, planner, "planner", "SELF");
			expect(self.result).toMatchObject({ ok: false, error: { code: "agent_spawn_teammate_self" } });
			expect(spawnInvocations(db, "call_SELF")).toEqual([{ code: "agent_spawn_teammate_self", has_result_item: 1, operation_status: "finished" }]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM agent_spawns").get()).toEqual({ count: 0 });
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it.each(["single", "batch"] as const)("lets the model continue after a %s spawn would close a wait cycle", async (mode) => {
		const adapter = new ScriptedAdapter(({ teammateId: teammateId, ordinal, text }) => {
			if (teammateId === "planner") return ordinal === 1 ? [spawnCall("plan_to_review", { kind: "teammate", teammate_id: "reviewer" })] : "planner done";
			if (ordinal === 1) {
				const back = spawnCall("review_to_plan", { kind: "teammate", teammate_id: "planner" });
				return mode === "single" ? [back] : [back, spawnCall("review_helper", { kind: "new" })];
			}
			expect(text).toContain("agent_spawn_teammate_cycle");
			return "reviewer done";
		});
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = ensureTeammateConversation(db, { teammate_id: "planner", created_at: clock.tick() });
			expect(submitAgentDirectMessage({ db, conversationId: planner.conversation_id, clientCommandId: "plan", text: "Plan with the reviewer", at: clock.tick() })).toMatchObject({ queued: false });
			const plannerTurn = () => db.sqlite.prepare("SELECT status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal LIMIT 1").get(planner.conversation_id);
			for (let round = 0; round < 10; round += 1) {
				await services.agentRuntime.drainReadyTurns();
				await services.agentRuntime.waitForIdle();
				if ((plannerTurn() as { status: string }).status === "completed") break;
			}
			expect(plannerTurn()).toEqual({ status: "completed" });
			expect(reviewerTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			const refused = mode === "single" ? ["review_to_plan"] : ["review_to_plan", "review_helper"];
			expect(db.sqlite.prepare(`SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=?`).get(reviewerTurns(db)[0]?.turn_id)).toEqual({ count: 0 });
			for (const callId of refused)
				expect(spawnInvocationsByCall(db, callId)).toMatchObject([{ code: "agent_spawn_teammate_cycle", has_result_item: 1, operation_status: "finished" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("rejects the spawn that would make two parallel Teammates wait on each other", async () => {
		let plannerSpawned = false;
		const adapter = new ScriptedAdapter(async ({ teammateId: teammateId, ordinal, text, turnId }) => {
			if (teammateId === "planner") {
				if (ordinal > 1) return "planner done";
				plannerSpawned = true;
				return [spawnCall("planner_to_reviewer", { kind: "teammate", teammate_id: "reviewer" })];
			}
			const first = adapter.db.sqlite.prepare("SELECT turn_id FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE actor.teammate_id='reviewer' ORDER BY turn_ordinal LIMIT 1").get() as { turn_id: string };
			if (turnId !== first.turn_id) return "second reviewer task done";
			if (ordinal > 1) {
				expect(text).toContain("agent_spawn_teammate_cycle");
				return "first reviewer task done";
			}
			// Wait until the planner's task for this reviewer is queued behind this running Turn.
			for (let tries = 0; tries < 200 && !(plannerSpawned && reviewerTurns(adapter.db).length === 2); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
			return [spawnCall("reviewer_to_planner", { kind: "teammate", teammate_id: "planner" })];
		});
		const { db, clock, services } = await fixture(adapter);
		try {
			const captainParentTurn = captainParent(db, clock, "captain_parallel");
			const source = await generateDurableModel({
				request: { model: { provider_id: "session-owner-spawn-source", model_id: "spawn-source" },
					input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "parallel", priority: 7 }],
					provenance: { session_id: db.session.session_id, actor_id: captainParentTurn.actorId, conversation_id: captainParentTurn.conversationId, turn_id: captainParentTurn.turnId } },
				adapter: new SpawnSourceAdapter([spawnCall("captain_to_planner", { kind: "teammate", teammate_id: "planner" }), spawnCall("captain_to_reviewer", { kind: "teammate", teammate_id: "reviewer" })]),
				persistence: createStorageModelCallPersistence({ db, now: () => clock.tick() }),
				execution: { model_call_id: "call_captain_parallel", operation_id: "call_captain_parallel", owner_actor_id: captainParentTurn.actorId },
			});
			const admitted = await services.toolInvocationService.invokeModelToolCallBatch((source.tool_calls ?? []).map((toolCall) => ({
				tool_call: toolCall, surface: "captain_agent_tool_call" as const, effectivePolicy: createCaptainEffectivePolicy(),
				provenance: { session_id: db.session.session_id, actor_id: captainParentTurn.actorId, conversation_id: captainParentTurn.conversationId, turn_id: captainParentTurn.turnId, model_call_id: "call_captain_parallel" },
			})));
			expect(admitted.map((execution) => execution.result)).toMatchObject([{ ok: true }, { ok: true }]);
			for (let round = 0; round < 10; round += 1) {
				await services.agentRuntime.drainReadyTurns();
				await services.agentRuntime.waitForIdle();
				if (reviewerTurns(db).every((turn) => turn.status === "completed") && reviewerTurns(db).length === 2) break;
			}
			expect(spawnInvocationsByCall(db, "reviewer_to_planner")).toMatchObject([{ code: "agent_spawn_teammate_cycle", has_result_item: 1, operation_status: "finished" }]);
			expect(reviewerTurns(db).map((turn) => turn.status)).toEqual(["completed", "completed"]);
			expect(db.sqlite.prepare("SELECT turn_row.status FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE actor.teammate_id='planner'").all()).toEqual([{ status: "completed" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});
});

/** Every Turn except the planner's own parent Turns stays in its first request until released, so a child is still alive when asserted. */
function heldChildren() {
	let release!: () => void;
	const released = new Promise<void>((resolve) => { release = resolve; });
	const adapter = new ScriptedAdapter(async ({ teammateId: teammateId }) => {
		if (teammateId !== "planner") await released;
		return "done";
	});
	return { adapter, release };
}

async function untilTurn(db: SessionDbHandle, turnId: string, status: string) {
	for (let tries = 0; tries < 400; tries += 1) {
		if ((db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | undefined)?.status === status) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Turn ${turnId} never became ${status}`);
}

const agentSpawnRows = (db: SessionDbHandle) =>
	db.sqlite.prepare("SELECT mode FROM agent_spawns ORDER BY rowid").all() as Array<{ mode: string }>;

/** A named Teammate outside any Flow starts another Teammate or an existing Agent in the background (S15a). */
describe("a Teammate's background agent.spawn onto Teammates and Agents", () => {
	it("starts another Teammate in the background: the call returns at once and records mode background", async () => {
		const { adapter, release } = heldChildren();
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg");
			const started = await spawnFrom(db, services, clock, planner, "reviewer", "BG_TO_REVIEWER", undefined, "background");
			expect(started.result).toMatchObject({ ok: true, structured: { kind: "agent.spawned", mode: "background" } });
			expect((started.result as { completion?: string }).completion).toBeUndefined();
			expect(agentSpawnRows(db)).toEqual([{ mode: "background" }]);
			expect(reviewerTurns(db).map((turn) => turn.parent_turn_id)).toEqual([planner.turnId]);
		} finally {
			release();
			await services.agentRuntime.stop();
		}
	});

	it("starts an existing Agent chosen by actor_id in the background", async () => {
		const { adapter, release } = heldChildren();
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg_agent");
			const reviewer = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: clock.tick() });
			const started = await spawnFrom(db, services, clock, planner, "reviewer", "BG_TO_AGENT", { kind: "agent", actor_id: reviewer.actor_id }, "background");
			expect(started.result).toMatchObject({ ok: true, structured: { mode: "background", child_actor_id: reviewer.actor_id } });
			expect(agentSpawnRows(db)).toEqual([{ mode: "background" }]);
		} finally {
			release();
			await services.agentRuntime.stop();
		}
	});

	it.each(["teammate", "agent"] as const)("refuses a background spawn onto itself (%s selector) and starts nothing", async (selector) => {
		const { db, clock, services } = await fixture();
		try {
			const planner = teammateParent(db, clock, "planner", `planner_bg_self_${selector}`);
			const target: SpawnTarget = selector === "agent" ? { kind: "agent", actor_id: planner.actorId } : { kind: "teammate", teammate_id: "planner" };
			const self = await spawnFrom(db, services, clock, planner, "planner", `BG_SELF_${selector}`, target, "background");
			expect(self.result).toMatchObject({ ok: false, error: { code: "agent_spawn_teammate_self" } });
			expect(agentSpawnRows(db)).toEqual([]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("refuses a spawn back onto the Teammate whose Turn started this one, in the background and in the foreground", async () => {
		// A (planner) starts B (reviewer) in the background; B's Turn then runs below A's Turn and tries to start A back, twice.
		const adapter = new ScriptedAdapter(({ teammateId: teammateId, ordinal }) => {
			if (teammateId !== "reviewer") return "done";
			if (ordinal === 1) return [spawnCall("rev_up_bg", { kind: "teammate", teammate_id: "planner" }, "background")];
			if (ordinal === 2) return [spawnCall("rev_up_fg", { kind: "teammate", teammate_id: "planner" })];
			return "reviewer done";
		});
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg_cycle");
			expect((await spawnFrom(db, services, clock, planner, "reviewer", "BG_DOWN", undefined, "background")).result).toMatchObject({ ok: true });
			const child = reviewerTurns(db)[0];
			if (!child) throw new Error("Missing reviewer child Turn");
			await untilTurn(db, child.turn_id, "completed");
			for (const callId of ["rev_up_bg", "rev_up_fg"])
				expect(spawnInvocationsByCall(db, callId)).toMatchObject([{ code: "agent_spawn_teammate_cycle", has_result_item: 1, operation_status: "finished" }]);
			expect(adapter.requests.map((request) => requestText(request)).join("\n")).toContain("busy with work that is waiting for this Turn");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=?").get(child.turn_id)).toEqual({ count: 0 });
			expect(agentSpawnRows(db)).toEqual([{ mode: "background" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("lets the reviewer start the planner once the planner's Turn has ended: nobody waits then", async () => {
		let plannerEnded!: () => void;
		const ended = new Promise<void>((resolve) => { plannerEnded = resolve; });
		const adapter = new ScriptedAdapter(async ({ teammateId: teammateId, ordinal }) => {
			if (teammateId !== "reviewer") return "done";
			if (ordinal > 1) return "reviewer done";
			await ended;
			return [spawnCall("rev_up_ended", { kind: "teammate", teammate_id: "planner" }, "background")];
		});
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg_ended");
			expect((await spawnFrom(db, services, clock, planner, "reviewer", "ENDED_DOWN", undefined, "background")).result).toMatchObject({ ok: true });
			const child = reviewerTurns(db)[0];
			if (!child) throw new Error("Missing reviewer child Turn");
			terminalizeTurn(db, { turn_id: planner.turnId, status: "completed", terminal_at: clock.tick() });
			plannerEnded();
			await untilTurn(db, child.turn_id, "completed");
			expect(spawnInvocationsByCall(db, "rev_up_ended")).toMatchObject([{ code: null, has_result_item: 1, operation_status: "finished" }]);
			expect(agentSpawnRows(db)).toEqual([{ mode: "background" }, { mode: "background" }]);
			expect(db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE parent_turn_id=?").get(child.turn_id)).toEqual({ parent_turn_id: child.turn_id });
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("refuses a background spawn onto an Agent that is busy below this parent, and says why", async () => {
		const { adapter, release } = heldChildren();
		const { db, clock, services } = await fixture(adapter);
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg_busy");
			const nimbling = await spawnFrom(db, services, clock, planner, "reviewer", "BUSY_NIMBLING", { kind: "new" }, "background");
			expect(nimbling.result).toMatchObject({ ok: true });
			const nimblingActor = (nimbling.result as unknown as { structured: { child_actor_id: string } }).structured.child_actor_id;
			const again = await spawnFrom(db, services, clock, planner, "reviewer", "BUSY_AGAIN", { kind: "agent", actor_id: nimblingActor }, "background");
			expect(again.result).toMatchObject({ ok: false, error: { code: "agent_spawn_child_busy" } });
			expect(again.result.error).toEqual({ code: "agent_spawn_child_busy", message: `The requested child Actor ${nimblingActor} still has an unfinished Turn or spawn Tool. Wait for its result to come back, or start a new Nimbling (omit target).`, retryable: false });
			expect(agentSpawnRows(db)).toEqual([{ mode: "background" }]);
		} finally {
			release();
			await services.agentRuntime.stop();
		}
	});

	it("still refuses a background spawn while a Flow runs, and from a Nimbling", async () => {
		const { db, clock, services } = await fixture();
		try {
			const planner = teammateParent(db, clock, "planner", "planner_bg_flow");
			db.sqlite.exec("PRAGMA foreign_keys=OFF");
			db.sqlite.prepare("INSERT INTO flow_runs(flow_run_id, graph_snapshot_id, status, created_at, started_at) VALUES ('flow_open','snapshot_open','running',?,?)").run(clock.tick(), clock.tick());
			db.sqlite.exec("PRAGMA foreign_keys=ON");
			const during = await spawnFrom(db, services, clock, planner, "reviewer", "BG_FLOW", undefined, "background");
			expect(during.result).toMatchObject({ ok: false, error: { code: "background_not_allowed_during_flow" } });
			expect(agentSpawnRows(db)).toEqual([]);
		} finally {
			await services.agentRuntime.stop();
		}
	});
});

describe("tasks a person drives between Teammates are never refused by the automatic-Turn budget", () => {
	it("lets an author hand a task to a reviewer in 30 rounds, each started by a person, in the foreground and in the background", async () => {
		const { db, clock, services } = await fixture();
		try {
			for (let round = 0; round < 30; round += 1) {
				const author = teammateParent(db, clock, "planner", `drive_${round}`);
				const background = round % 2 === 0;
				const sent = await spawnFrom(db, services, clock, author, "reviewer", `DRIVE_${round}`, undefined, background ? "background" : undefined);
				expect(sent.result, `round ${round}`).toMatchObject({ ok: true });
				if (background) await services.agentRuntime.drainReadyTurns();
				else await services.agentRuntime.drainParentDependencies(author.turnId);
				await services.agentRuntime.waitForIdle();
			}
			expect(reviewerTurns(db)).toHaveLength(30);
			expect(reviewerTurns(db).every((turn) => turn.status === "completed")).toBe(true);
			expect(spawnInvocationsByCall(db, "call_DRIVE_29")).toMatchObject([{ code: null, operation_status: "finished" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});
});
