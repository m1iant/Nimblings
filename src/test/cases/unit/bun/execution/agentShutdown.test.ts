import { beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup, recoverSessionStartup } from "../../../../../storage";
import { isExecutionIntentionalYieldError } from "../../../../../execution";
import { afterEach, describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import type { EffectiveAbilityPolicy, JsonValue } from "../../../../../core";
import {
	type TeammateTurnLane,
	createAINodeExecutionServices,
	createAgentAdmissionRegistry,
	createAgentRuntime,
	createTeammateTurnLane,
} from "../../../../../execution";
import {
	type AdapterStreamInput,
	generateDurableModel,
	wakeModelRetries,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import {
	readSessionExecutionStateSync,
	submitCommand,
	createActorConversation,
	cancelAgentChildRound,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	startTurn,
} from "../../../../../storage";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import {
	agentSpawnCall,
	assertIntegrity,
	at,
	cleanupFlowRuntimeFixtures,
	completedModelEvent,
	freshDb,
	one,
	toolCallsCompletedModelEvent,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { testTime } from "../../../../support/common/testTime";
import { type AnyToolHandler, createForegroundRealShellToolHandlers, ShellProcessSupervisor } from "../../../../../tools";
import type { ProcessSupervisorObservedChild } from "../../../../../tools/shell/processSupervisor";

afterEach(cleanupFlowRuntimeFixtures);

describe("normalized Agent shutdown", () => {
	it.each([false,true])("keeps an admitted child alive through network wait, then retries or records definite host close (stop=%s)", async (stop) => {
		const adapter = new class extends ImmediateChildAdapter {
			calls=0;
			override async *stream(input:AdapterStreamInput):AsyncIterable<ModelStreamEvent> {
				if(++this.calls===1) {yield {kind:"failed",error:{code:"provider_unavailable",message:"Temporary disconnect",retryable:true}};return;}
				yield* super.stream(input);
			}
		}();
		const fixture=await createShutdownFixture(adapter,["RECONNECT-CHILD"]);
		const child=fixture.children[0]; if(!child) throw new Error("Missing admitted child");
		const runtime=runtimeForFixture(fixture,adapter);
		const run=runtime.drainTurn(child.childTurnId).catch(error => error);
		try {
			await expect.poll(()=>readTurnModelRetryStateSync(fixture.db,child.childTurnId)?.phase).toBe("waiting");
			expect(readChildAndParentStatus(fixture.db,child.childTurnId).child_status).toBe("running");
			if(stop) { beginSessionRuntimeClose(fixture.db,fixture.now()); await runtime.stop({timeoutMs:1000}); }
			else wakeModelRetries({turn_id:child.childTurnId},"manual");
			if (stop) { expect(isExecutionIntentionalYieldError(await run)).toBe(true); recoverClosedFixture(fixture, [child.childTurnId]); }
			else expect(await run).toMatchObject({status:"completed"});
			expect(adapter.calls).toBe(stop?1:2);
			expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(child.childTurnId)).toEqual({count:stop?1:2});
			assertIntegrity(fixture.db);
		}finally{await runtime.stop({timeoutMs:1000});await run;}
	});
	it("stops after one compaction attempt when the provider keeps refusing the context", async () => {
		const adapter = new class extends ImmediateChildAdapter {
			calls = 0;
			override async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				this.calls += 1;
				yield { kind: "failed", error: { code: "provider_context_length", message: "Input exceeds the context window.", retryable: false } };
			}
		}();
		const fixture = await createShutdownFixture(adapter, ["CONTEXT-CHILD"]);
		const child = fixture.children[0]; if (!child) throw new Error("Missing admitted child");
		const runtime = runtimeForFixture(fixture, adapter);
		try {
			expect(await runtime.drainTurn(child.childTurnId)).toMatchObject({ status: "failed" });
			// Round call, one summarisation attempt, nothing more: no failure/compaction loop.
			expect(adapter.calls).toBeLessThanOrEqual(3);
			expect((fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(child.childTurnId) as { count: number }).count).toBeLessThanOrEqual(3);
			assertIntegrity(fixture.db);
		} finally { await runtime.stop({ timeoutMs: 1000 }); }
	});
	it("Session Pause excludes admitted child dependencies and permits settled handoff without dispatching queued children", async () => {
		const adapter = new ControlledChildAdapter({ releaseOnAbort: true });
		const fixture = await createShutdownFixture(adapter, ["LATE-CHILD"]);
		adapter.bindDb(fixture.db);
		const child = fixture.children[0];
		if (!child) throw new Error("child missing");
		const runtime = runtimeForFixture(fixture, adapter);
		const before = readChildAndParentStatus(fixture.db, child.childTurnId);
		expect(submitCommand(fixture.db, { command_type: "session.pause", client_command_id: "pause_before_child", expected_control_sequence: 0 }).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(fixture.db).status).toBe("paused");
		const drain = runtime.drainTurn(child.childTurnId);
		await Promise.resolve();
		expect(readChildAndParentStatus(fixture.db, child.childTurnId)).toEqual(before);
		expect(submitCommand(fixture.db, { command_type: "session.continue", client_command_id: "continue_child", expected_control_sequence: 1 }).kind).toBe("accepted");
		await adapter.entered("LATE-CHILD");
		expect(submitCommand(fixture.db, { command_type: "session.pause", client_command_id: "pause_active_child", expected_control_sequence: 2 }).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(fixture.db).status).toBe("pausing");
		adapter.release("LATE-CHILD");
		expect(await drain).toMatchObject({ status: "completed" });
		expect(readChildAndParentStatus(fixture.db, child.childTurnId)).toEqual({ child_status: "completed", parent_status: "queued" });
		expect(readSessionExecutionStateSync(fixture.db)).toMatchObject({ status: "paused", control_sequence: 3 });
		assertIntegrity(fixture.db);
	});

	it("shutdown wakes a child parked before dispatch while Session stays paused", async () => {
		const adapter = new ImmediateChildAdapter();
		const fixture = await createShutdownFixture(adapter, ["PAUSED-CHILD"]);
		const child = fixture.children[0];
		if (!child) throw new Error("child missing");
		const runtime = runtimeForFixture(fixture, adapter);
		submitCommand(fixture.db, { command_type: "session.pause", client_command_id: "pause_child", expected_control_sequence: 0 });
		const drain = runtime.drainTurn(child.childTurnId).catch(error => error);
		await Promise.resolve();
		beginSessionRuntimeClose(fixture.db, fixture.now());
		expect(await runtime.stop({ timeoutMs: 1000 })).toEqual({ status: "stopped", remainingTurnIds: [] });
		expect(isExecutionIntentionalYieldError(await drain)).toBe(true);
		expect(readChildAndParentStatus(fixture.db, child.childTurnId).child_status).toBe("cancelled");
		recoverClosedFixture(fixture, [child.childTurnId]);
		expect(adapter.turnIds).toEqual([]);
		expect(readSessionExecutionStateSync(fixture.db).status).toBe("paused");
		assertIntegrity(fixture.db);
	});
	it("commits the definite child result before provider abort and fences a response arriving after close", async () => {
		const adapter = new ControlledChildAdapter({ releaseOnAbort: true });
		const fixture = await createShutdownFixture(adapter, ["LATE-CHILD"]);
		adapter.bindDb(fixture.db);
		const child = fixture.children[0];
		if (!child) throw new Error("Expected one admitted child Turn.");
		const runtime = runtimeForFixture(fixture, adapter);

		const drain = runtime.drainTurn(child.childTurnId).catch(error => error);
		await adapter.entered("LATE-CHILD");
		beginSessionRuntimeClose(fixture.db, fixture.now());
		const stop = await runtime.stop({ timeoutMs: 2_000 });

		expect(stop).toEqual({ status: "stopped", remainingTurnIds: [] });
		expect(await drain).toEqual({ turnId: child.childTurnId, status: "cancelled" });
		await expect(runtime.waitForIdle()).resolves.toBeUndefined();
		expect(adapter.cancellationWasProvided("LATE-CHILD")).toBe(true);
		expect(adapter.factsAtAbort("LATE-CHILD")).toEqual({
			turn_status: "cancelled", model_status: "finished", model_outcome: "cancelled",
			spawn_status: "finished", spawn_outcome: "failure",
		});
		expect(fixture.db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(child.agentSpawnId)).toEqual({ result_item_id: expect.any(String) });
		recoverClosedFixture(fixture, [child.childTurnId]);
		const before = fixture.db.sqlite.prepare("SELECT event_seq,event_type,payload_json FROM events ORDER BY event_seq").all();
		await runtime.stop({ timeoutMs: 1000 });
		expect(fixture.db.sqlite.prepare("SELECT event_seq,event_type,payload_json FROM events ORDER BY event_seq").all()).toEqual(before);
		expect(
			fixture.db.sqlite
				.prepare(
					"SELECT item_kind, text_body FROM conversation_items WHERE conversation_id=? AND item_kind='assistant_output'",
				)
				.all(child.childConversationId),
		).toEqual([]);
		expect(fixture.db.sqlite.prepare("SELECT operation.operation_status,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").all(child.childTurnId)).toEqual([{ operation_status: "finished", outcome: "cancelled" }]);
		assertIntegrity(fixture.db);
	}, testTime(10_000));

	it.each([false, true])("settles a foreground child's real shell before definite handoff, including a timed-out close retry (%s)", async (holdResult) => {
		let process: ProcessSupervisorObservedChild | undefined;
		const resultGate = deferred<void>();
		if (!holdResult) resultGate.resolve(undefined);
		const supervisor = new class extends ShellProcessSupervisor {
			override async runForeground(...args: Parameters<ShellProcessSupervisor["runForeground"]>) {
				const result = await super.runForeground(...args);
				await resultGate.promise;
				return result;
			}
		}({ spawnObserver: { prepareSpawn: () => ({ environment: { PATH: "/usr/bin:/bin" }, spawned(child) { process = child; } }) } });
		const adapter = new class extends ImmediateChildAdapter {
			override async *stream(): AsyncIterable<ModelStreamEvent> {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "child_shell", tool_id: "tool:shell.exec", arguments_json: { command: "while :; do sleep 0.05; done", timeout_ms: 60_000 } } };
				yield toolCallsCompletedModelEvent();
			}
		}();
		const fixture = await createShutdownFixture(adapter, ["SHELL-CHILD"], db => createForegroundRealShellToolHandlers({ supervisor, defaultCwd: db.session.project_root }));
		const child = fixture.children[0]!;
		const runtime = runtimeForFixture(fixture, adapter);
		const drain = runtime.drainTurn(child.childTurnId).catch(error => error);
		try {
			await expect.poll(() => process?.isTreeAlive()).toBe(true);
			beginSessionRuntimeClose(fixture.db, fixture.now());
			if (holdResult) {
				expect(await runtime.stop({ timeoutMs: testTime(25) })).toEqual({ status: "timed_out", remainingTurnIds: [child.childTurnId] });
				expect(readChildAndParentStatus(fixture.db, child.childTurnId)).toEqual({ child_status: "waiting_tool", parent_status: "waiting_agent" });
				expect(fixture.db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(child.agentSpawnId)).toEqual({ result_item_id: null });
				resultGate.resolve(undefined);
				await drain;
			}
			expect(await runtime.stop({ timeoutMs: testTime(2_000) })).toEqual({ status: "stopped", remainingTurnIds: [] });
			await drain;
			expect(process!.isTreeAlive()).toBe(false);
			expect(fixture.db.sqlite.prepare("SELECT operation.operation_status,operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:shell.exec'").get()).toEqual({ operation_status: "finished", outcome: "failure" });
			recoverClosedFixture(fixture, [child.childTurnId]);
			assertIntegrity(fixture.db);
		} finally {
			resultGate.resolve(undefined);
			await process?.stop();
			await runtime.stop({ timeoutMs: testTime(2_000) });
			await drain;
		}
	}, testTime(10_000));

	it("ordinary child cancellation is not relabelled as a host-close failure", async () => {
		const adapter = new ImmediateChildAdapter();
		const fixture = await createShutdownFixture(adapter, ["CANCEL-CHILD"]);
		const child = fixture.children[0]!;
		const spawn = fixture.db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawns WHERE child_turn_id=?").get(child.childTurnId) as { agent_spawn_id: string };
		expect(cancelAgentChildRound(fixture.db, { agent_spawn_id: spawn.agent_spawn_id, child_turn_id: child.childTurnId, reason: "Ordinary cancellation." })).toEqual({ kind: "cancelled" });
		expect(fixture.db.sqlite.prepare("SELECT operation.outcome,tool.result_item_id FROM operations operation JOIN tool_invocations tool ON tool.tool_invocation_id=operation.operation_id WHERE operation.operation_id=?").get(spawn.agent_spawn_id)).toEqual({ outcome: "cancelled", result_item_id: null });
		assertIntegrity(fixture.db);
	});

	it("the host-close storage fence stores one failure result and repeated fences preserve its identity", async () => {
		const fixture = await createShutdownFixture(new ImmediateChildAdapter(), ["CLOSE-BEFORE-DISPATCH"]);
		const child = fixture.children[0]!;
		const closing = { agent_spawn_id: child.agentSpawnId, child_turn_id: child.childTurnId, host_closing: true as const };
		expect(cancelAgentChildRound(fixture.db, closing)).toEqual({ kind: "cancelled" });
		const result = fixture.db.sqlite.prepare("SELECT tool.result_item_id,item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_invocation_id=?").get(child.agentSpawnId) as { result_item_id: string; json_body: string };
		expect(result).toBeDefined();
		expect(JSON.parse(result.json_body)).toMatchObject({ tool_invocation_id: child.agentSpawnId, ok: false, error: { code: "agent_spawn_host_closing", retryable: false } });
		expect(readChildAndParentStatus(fixture.db, child.childTurnId)).toEqual({ child_status: "cancelled", parent_status: "queued" });
		expect(cancelAgentChildRound(fixture.db, closing)).toEqual({ kind: "already_terminal" });
		expect(fixture.db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(child.agentSpawnId)).toEqual({ result_item_id: result.result_item_id });
		expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE item_kind='tool_result'").get()).toEqual({ n: 1 });
		assertIntegrity(fixture.db);
	});

	it("observes every concurrent drain, reports a hanging Turn, and retains an unexpected rejection", async () => {
		const adapter = new ControlledChildAdapter({ releaseOnAbort: false });
		const fixture = await createShutdownFixture(adapter, [
			"REJECT-BEFORE-MODEL",
			"IGNORE-CANCEL-CHILD",
		]);
		adapter.bindDb(fixture.db);
		const rejectedChild = fixture.children[0];
		const hangingChild = fixture.children[1];
		if (!rejectedChild || !hangingChild) {
			throw new Error("Expected two admitted child Turns.");
		}
		const rejectedAcquire = deferred<never>();
		const rejectedAcquireEntered = deferred<void>();
		const normalLane = createTeammateTurnLane({
			db: fixture.db,
			now: fixture.now,
		});
		const lane: TeammateTurnLane = {
			async acquire(turnId) {
				if (turnId === rejectedChild.childTurnId) {
					rejectedAcquireEntered.resolve(undefined);
					return rejectedAcquire.promise;
				}
				return normalLane.acquire(turnId);
			},
			recover(turnId) {
				return normalLane.recover(turnId);
			},
			release(turnId) {
				normalLane.release(turnId);
			},
			forget(turnId) {
				normalLane.forget(turnId);
			},
		};
		const runtime = runtimeForFixture(fixture, adapter, lane);
		const rejectedDrain = runtime.drainTurn(rejectedChild.childTurnId);
		const observedRejectedDrain = rejectedDrain.catch((error) => error);
		const hangingDrain = runtime.drainTurn(hangingChild.childTurnId).catch(error => error);
		await rejectedAcquireEntered.promise;
		await adapter.entered("IGNORE-CANCEL-CHILD");

		beginSessionRuntimeClose(fixture.db, fixture.now());
		const stopping = runtime.stop({ timeoutMs: 25 });
		rejectedAcquire.reject(new Error("injected_teammate_lane_failure"));
		const stop = await stopping;
		expect(stop.status).toBe("timed_out");
		expect(stop.remainingTurnIds).toEqual([hangingChild.childTurnId]);
		expect(
			one<{ status: string }>(
				fixture.db,
				"SELECT status FROM turns WHERE turn_id=?",
				hangingChild.childTurnId,
			),
		).toEqual({ status: "cancelled" });

		adapter.release("IGNORE-CANCEL-CHILD");
		expect(await hangingDrain).toEqual({ turnId: hangingChild.childTurnId, status: "cancelled" });
		const rejection = await observedRejectedDrain;
		expect(rejection).toBeInstanceOf(Error);
		await expect(runtime.waitForIdle()).rejects.toThrow(
			"Normalized Agent drain failure after every active drain settled.",
		);
		expect(adapter.factsAtAbort("IGNORE-CANCEL-CHILD")).toMatchObject({
			turn_status: "cancelled",
			model_status: "finished",
			model_outcome: "cancelled",
		});
		recoverClosedFixture(fixture, [hangingChild.childTurnId]);
		assertIntegrity(fixture.db);
	}, testTime(10_000));

	it("drains only current-process admitted children while leaving a reopened sibling and parent unchanged", async () => {
		const adapter = new ImmediateChildAdapter();
		const fixture = await createShutdownFixture(adapter, [
			"FOREIGN-REOPENED-CHILD",
			"CURRENT-RUNTIME-CHILD",
		]);
		const foreign = fixture.children[0];
		const current = fixture.children[1];
		if (!foreign || !current) throw new Error("Expected two child Turns.");
		const runtime = runtimeForFixture(fixture, adapter, undefined, [
			current,
		]);
		const foreignBefore = readChildAndParentStatus(
			fixture.db,
			foreign.childTurnId,
		);

		expect(await runtime.drainReadyTurns()).toEqual([
			expect.objectContaining({
				turnId: current.childTurnId,
				status: "completed",
			}),
		]);
		expect(await runtime.drainTurn(foreign.childTurnId)).toEqual({
			turnId: foreign.childTurnId,
			status: "queued",
		});
		expect(readChildAndParentStatus(fixture.db, foreign.childTurnId)).toEqual(
			foreignBefore,
		);
		expect(foreignBefore).toEqual({
			child_status: "queued",
			parent_status: "waiting_agent",
		});
		expect(readChildAndParentStatus(fixture.db, current.childTurnId)).toEqual({
			child_status: "completed",
			parent_status: "queued",
		});
		expect(adapter.turnIds).toEqual([current.childTurnId]);
		assertIntegrity(fixture.db);
	});
});

type AdmittedChild = {
	agentSpawnId: string;
	childTurnId: string;
	childActorId: string;
	childConversationId: string;
};

type ShutdownFixture = {
	db: Awaited<ReturnType<typeof freshDb>>;
	now: () => string;
	services: ReturnType<typeof createAINodeExecutionServices>;
	children: AdmittedChild[];
	policy: EffectiveAbilityPolicy;
};

async function createShutdownFixture(
	adapter: ModelProviderAdapter,
	childPrompts: readonly string[],
	extraHandlers?: (db: ShutdownFixture["db"]) => readonly AnyToolHandler[],
): Promise<ShutdownFixture> {
	const db = await freshDb("phase2d_agent_shutdown");
	const clock = createDeterministicClock({ now: at(2_000), step_ms: 1 });
	const now = () => clock.tick();
	prepareSessionRuntimeStartup(db, now());
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		created_at: now(),
	});
	const services = createAINodeExecutionServices({
		db,
		extraHandlers: extraHandlers?.(db),
		ids: createDeterministicIdSource("phase2d-agent-shutdown"),
		now,
		model: { provider_id: adapter.id, model_id: "shutdown-child" },
		adapter,
	});
	const policy = createCaptainEffectivePolicy();
	const children: AdmittedChild[] = [];
	for (const [index, childPrompt] of childPrompts.entries()) {
		const actorId = `actor_parent_${index}`;
		const conversationId = `conversation_parent_${index}`;
		const turnId = `turn_parent_${index}`;
		const modelCallId = `model_parent_${index}`;
		createActorConversation(db, {
			actor_id: actorId,
			actor_kind: "teammate",
			parent_actor_id: "actor_captain",
			teammate_id: `parent_teammate_${index}`,
			conversation_id: conversationId,
			created_at: now(),
		});
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: `item_parent_${index}`,
				conversation_id: conversationId,
				item_kind: "user_input",
				text_body: `SPAWN-${index}`,
				created_at: now(),
			});
			createTurnInTx(tx, {
				turn_id: turnId,
				conversation_id: conversationId,
				input_item_id: item.item_id,
				actor_id: actorId,
				execution_teammate_id: `parent_teammate_${index}`,
				created_at: now(),
			});
		});
		startTurn(db, turnId, now());
		const parentAdapter = new SingleSpawnAdapter(index, childPrompt);
		const response = await generateDurableModel({
			request: parentSpawnRequest({
				dbSessionId: db.session.session_id,
				actorId,
				conversationId,
				turnId,
				toolSchema: services.toolInvocationService.getSpec("tool:agent.spawn")
					?.input_schema ?? { type: "object" },
			}),
			adapter: parentAdapter,
			persistence: createStorageModelCallPersistence({ db, now }),
			execution: {
				model_call_id: modelCallId,
				operation_id: modelCallId,
				owner_actor_id: actorId,
			},
		});
		const toolCall = response.tool_calls?.[0];
		if (!toolCall) throw new Error("Expected parent agent.spawn Tool call.");
		const execution = await services.toolInvocationService.invokeModelToolCall({
			tool_call: toolCall,
			surface: "agent_tool_call",
			effectivePolicy: policy,
			provenance: {
				session_id: db.session.session_id,
				actor_id: actorId,
				conversation_id: conversationId,
				turn_id: turnId,
				model_call_id: modelCallId,
			},
		});
		expect(execution.result).toMatchObject({
			ok: true,
			completion: "deferred",
		});
		const child = one<{
			agent_spawn_id: string;
			child_turn_id: string;
			actor_id: string;
			conversation_id: string;
		}>(
			db,
			`SELECT spawn.agent_spawn_id, spawn.child_turn_id, child.actor_id,
			        conversation.conversation_id
			 FROM agent_spawns spawn
			 JOIN turns child ON child.turn_id=spawn.child_turn_id
			 JOIN conversations conversation ON conversation.owner_actor_id=child.actor_id
			 WHERE spawn.agent_spawn_id=?`,
			execution.tool_invocation_id,
		);
		children.push({
			agentSpawnId: child.agent_spawn_id,
			childTurnId: child.child_turn_id,
			childActorId: child.actor_id,
			childConversationId: child.conversation_id,
		});
	}
	return { db, now, services, children, policy };
}

function runtimeForFixture(
	fixture: ShutdownFixture,
	adapter: ModelProviderAdapter,
	lane: TeammateTurnLane | undefined = undefined,
	children: readonly AdmittedChild[] = fixture.children,
) {
	const admissions = createAgentAdmissionRegistry();
	for (const child of children) {
		admissions.register({
			agentSpawnId: child.agentSpawnId,
			childActorId: child.childActorId,
			childConversationId: child.childConversationId,
			childTurnId: child.childTurnId,
			parentEffectivePolicy: fixture.policy,
		});
	}
	return createAgentRuntime({
		db: fixture.db,
		model: { provider_id: adapter.id, model_id: "shutdown-child" },
		adapter,
		modelPersistence: createStorageModelCallPersistence({
			db: fixture.db,
			now: fixture.now,
		}),
		toolInvocationService: fixture.services.toolInvocationService,
		teammateLane:
			lane ??
			createTeammateTurnLane({
				db: fixture.db,
				now: fixture.now,
			}),
		admissionRegistry: admissions,
		now: fixture.now,
	});
}

function readChildAndParentStatus(
	db: ShutdownFixture["db"],
	childTurnId: string,
): { child_status: string; parent_status: string } {
	return one(
		db,
		`SELECT child.status AS child_status, parent.status AS parent_status
		 FROM agent_spawns spawn
		 JOIN turns child ON child.turn_id=spawn.child_turn_id
		 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		 JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		 JOIN turns parent ON parent.turn_id=call.turn_id
		 WHERE child.turn_id=?`,
		childTurnId,
	);
}

function parentSpawnRequest(input: {
	dbSessionId: string;
	actorId: string;
	conversationId: string;
	turnId: string;
	toolSchema: JsonValue;
}): ModelRequest {
	return {
		model: { provider_id: "parent-spawn", model_id: "parent-spawn" },
		input: [
			{
				kind: "history",
				role_hint: "user",
				layer: "owning_actor_history",
				text: "SPAWN-CHILD",
				priority: 7,
			},
		],
		tools: [
			{
				id: "tool:agent.spawn",
				description: "Spawn a child Agent.",
				input_schema: input.toolSchema,
				kind: "agent",
			},
		],
		provenance: {
			session_id: input.dbSessionId,
			actor_id: input.actorId,
			conversation_id: input.conversationId,
			turn_id: input.turnId,
		},
	};
}

class SingleSpawnAdapter implements ModelProviderAdapter {
	readonly id = "parent-spawn";

	constructor(
		private readonly index: number,
		private readonly prompt: string,
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return modelCapabilities();
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield agentSpawnCall(`call_shutdown_${this.index}`, {
			prompt: this.prompt,
			target: { kind: "new" },
		});
		yield toolCallsCompletedModelEvent();
	}
}

type AbortFacts = {
	turn_status: string;
	model_status: string;
	model_outcome: string;
	spawn_status: string;
	spawn_outcome: string;
};

class ImmediateChildAdapter implements ModelProviderAdapter {
	readonly id = "immediate-child";
	readonly turnIds: string[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return modelCapabilities();
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const turnId = input.request.provenance.turn_id;
		if (!turnId)
			throw new Error("Immediate child request has no Turn identity.");
		this.turnIds.push(turnId);
		yield { kind: "text_delta", text: `completed-${turnId}` };
		yield completedModelEvent();
	}
}

class ControlledChildAdapter implements ModelProviderAdapter {
	readonly id = "controlled-shutdown-child";
	private readonly entries = new Map<
		string,
		ReturnType<typeof deferred<void>>
	>();
	private readonly releases = new Map<
		string,
		ReturnType<typeof deferred<void>>
	>();
	private readonly cancellationInputs = new Map<string, boolean>();
	private readonly abortFacts = new Map<string, AbortFacts>();
	private db?: ShutdownFixture["db"];

	constructor(private readonly options: { releaseOnAbort: boolean }) {}

	bindDb(db: ShutdownFixture["db"]): void {
		this.db = db;
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return modelCapabilities();
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const prompt = input.request.input
			.map((item) => item.text)
			.find((text) =>
				["LATE-CHILD", "IGNORE-CANCEL-CHILD"].some((value) =>
					text.includes(value),
				),
			);
		const label = prompt?.includes("IGNORE-CANCEL-CHILD")
			? "IGNORE-CANCEL-CHILD"
			: "LATE-CHILD";
		const entered = this.entry(label);
		const release = this.releaseGate(label);
		this.cancellationInputs.set(label, input.cancellation !== undefined);
		input.cancellation?.onAbort(() => {
			const db = this.db;
			if (!db) throw new Error("Controlled adapter DB is not bound.");
			this.abortFacts.set(
				label,
				readAbortFacts(db, input.request.provenance.turn_id),
			);
			if (this.options.releaseOnAbort) release.resolve(undefined);
		});
		entered.resolve(undefined);
		await release.promise;
		yield { kind: "text_delta", text: `late-output-${label}` };
		yield completedModelEvent();
	}

	entered(label: string): Promise<void> {
		return this.entry(label).promise;
	}

	release(label: string): void {
		this.releaseGate(label).resolve(undefined);
	}

	cancellationWasProvided(label: string): boolean {
		return this.cancellationInputs.get(label) === true;
	}

	factsAtAbort(label: string): AbortFacts | undefined {
		return this.abortFacts.get(label);
	}

	private entry(label: string): ReturnType<typeof deferred<void>> {
		let value = this.entries.get(label);
		if (!value) {
			value = deferred<void>();
			this.entries.set(label, value);
		}
		return value;
	}

	private releaseGate(label: string): ReturnType<typeof deferred<void>> {
		let value = this.releases.get(label);
		if (!value) {
			value = deferred<void>();
			this.releases.set(label, value);
		}
		return value;
	}
}

function readAbortFacts(
	db: ShutdownFixture["db"],
	turnId: string | undefined,
): AbortFacts {
	if (!turnId)
		throw new Error("Controlled child request has no Turn identity.");
	return one<AbortFacts>(
		db,
		`SELECT child.status AS turn_status,
		        model_operation.operation_status AS model_status,
		        model_operation.outcome AS model_outcome,
		        spawn_operation.operation_status AS spawn_status,
		        spawn_operation.outcome AS spawn_outcome
		 FROM turns child
		 JOIN model_calls model ON model.turn_id=child.turn_id
		 JOIN operations model_operation ON model_operation.operation_id=model.model_call_id
		 JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id
		 JOIN operations spawn_operation ON spawn_operation.operation_id=spawn.agent_spawn_id
		 WHERE child.turn_id=?`,
		turnId,
	);
}

function modelCapabilities(): ModelCapabilities {
	return {};
}

function deferred<T>(): {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
} {
	let resolvePromise!: (value: T) => void;
	let rejectPromise!: (error: unknown) => void;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		resolve: resolvePromise,
		reject: rejectPromise,
	};
}

// QUESTION-13-2: normal close settles foreground children; only their named parent awaits Resume.
function recoverClosedFixture(fixture: ShutdownFixture, children: string[]) {
	completeSessionRuntimeClose(fixture.db, fixture.now());
	prepareSessionRuntimeStartup(fixture.db, fixture.now());
	const recovered = recoverSessionStartup({ db: fixture.db, now: fixture.now });
	for (const id of children) {
		expect(one(fixture.db, "SELECT status FROM turns WHERE turn_id=?", id)).toEqual({ status: "cancelled" });
		const result = one<{ operation_status: string; outcome: string; json_body: string; parent_turn_id: string }>(fixture.db, "SELECT operation.operation_status,operation.outcome,item.json_body,child.parent_turn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE spawn.child_turn_id=?", id);
		expect(result).toMatchObject({ operation_status: "finished", outcome: "failure" });
		expect(JSON.parse(result.json_body)).toMatchObject({ ok: false, error: { code: "agent_spawn_host_closing", message: "The host stopped this child Agent while it was shutting down, before the child's task was complete. The task was not started again. You can decide whether to delegate it again.", retryable: false } });
		expect(one(fixture.db, "SELECT status FROM turns WHERE turn_id=?", result.parent_turn_id)).toEqual({ status: "interrupted" });
		expect(recovered.agentTurnIds).not.toContain(id);
	}
}
