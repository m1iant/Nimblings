import { describe, expect, it, vi } from "vitest";

import {
	createAppServerContextWithoutCaptain,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readSessionPage,
	type AppServerContext,
} from "../../../../../server";
import { postFlowRunRoute, restartFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import type { JsonValue } from "../../../../../core";
import { applyIdleConversationQueuedSends, applyQueuedCommand, type TeammateIdleRuntime, createFlowRun, deliverRuntimeNoticeAsInput, prepareSessionRuntimeStartup, readTeammateBusyReasonsSync, readTeammateNoticeTurnBudgetSync, recordDueRemindersFiredSync, recoverSessionStartup, readUndeliveredRuntimeNoticesForQueueSync, markFlowRunRunning, startTurn, submitCommand, type SessionDbHandle } from "../../../../../storage";
import { scheduleReminderInTx } from "../../../../../storage";
import { interruptSettledFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import {
	addTeammate,
	addTurn,
	askUser,
	endChild,
	endShell,
	finishTurn,
	finishTool,
	pauseTurn,
	queueChatMessage,
	shellExitNoticeId,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { openTempSessionDb as openAppServerDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// Every entry that creates a FlowRun checks, inside the write transaction that
// creates it, that each Teammate the graph binds is idle. A rejected entry creates no FlowRun and visits no node, and
// its answer lists the exact blockers.

const resolver = { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } };

/** TypeScript-only graph; the Teammates are bound through the contract's teammate_refs. */
function graphBinding(teammates: string[]) {
	return createGraphFixtureBuilder({ contract: { teammate_refs: teammates.map((teammateId) => ({ teammateId: teammateId })) } })
		.start("start")
		.typeScriptNode("work", { code: 'return "worked";' })
		.end("end")
		.edge("s_w", "start", "work")
		.edge("w_e", "work", "end")
		.build();
}

type Env = Awaited<ReturnType<typeof makeEnv>>;

describe("structured Teammate Run refusals", () => {
	it("clears an old refusal after a successful Run but retains it while a later Run is only queued", async () => {
		const env = await makeEnv();
		const turn = addTurn(env.world, env.tester, "failure-then-success");
		const request = (id: string) => postFlowRunRoute(env.context, { sessionId: env.context.sessionId }, {
			client_command_id: id, payload: { conversation_id: "conversation_captain", graph_id: testGraphIdForVersion("gv_one"), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		await request("failed-before-success");
		const failed = await readSessionPage(env.context);
		expect(failed.graphs.find(graph => graph.graph_id === testGraphIdForVersion("gv_one"))?.latest_failed_queued_run).toBeDefined();
		const queued = submitCommand(env.db, { client_command_id: "later-queued", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_one"), graph_snapshot_id: "gv_one", now: env.world.tick() });
		expect((await readSessionPage(env.context)).graphs.find(graph => graph.graph_id === testGraphIdForVersion("gv_one"))?.latest_failed_queued_run).toEqual(failed.graphs.find(graph => graph.graph_id === testGraphIdForVersion("gv_one"))?.latest_failed_queued_run);
		finishTurn(env.world, turn, env.tester.conversationId);
		expect(queued.kind).toBe("accepted");
		if (queued.kind !== "accepted") throw new Error("Expected a new queued Run");
		expect(applyQueuedCommand(env.db, queued.command.command_id, {}, env.world.tick(), { teammateIdleRuntime: () => ({ heldProcessRefs: env.held }) }).status).toBe("applied");
		expect((await readSessionPage(env.context)).graphs.find(graph => graph.graph_id === testGraphIdForVersion("gv_one"))?.latest_failed_queued_run).toBeUndefined();
	});
	it("keeps the Run HTTP response and its stored refusal tied to the original process", async () => {
		const env = await makeEnv();
		const turn = addTurn(env.world, env.tester, "structured");
		const shell = startAsyncShell(env.world, turn, "structured");
		finishTurn(env.world, turn, env.tester.conversationId);
		const response = await postFlowRunRoute(env.context, { sessionId: env.context.sessionId }, {
			client_command_id: "structured-run", payload: { conversation_id: "conversation_captain", graph_id: testGraphIdForVersion("gv_one"), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		const command = env.db.sqlite.prepare("SELECT command_id,failure_json FROM commands WHERE client_command_id=?").get("structured-run") as {command_id:string;failure_json:string};
		const blocker = {teammate_id:"tester",kind:"background_shell",object_id:shell.processRef,state:"running",operation_id:shell.toolInvocationId};
		expect(response.http_status).toBe(200);
		const message="The Run was not started: 1 Teammate this Graph binds is not idle (tester). No FlowRun was created.\n- Teammate tester | background_shell | process_structured | Background shell process process_structured (started by call tool_structured) is still running. To clear it: wait for the process to exit, or Stop it on the Processes page.\nWait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.";
		expect(response.body).toEqual({status:"failed",command_id:command.command_id,command_type:"graph.run",error:{code:"flow_teammates_busy",message,details:{blockers:[blocker]}},read_model_hint:{kind:"conversation_page",session_id:env.context.sessionId,conversation_id:"conversation_captain"}});
		expect(JSON.parse(command.failure_json)).toEqual({message:(response.body as {error:{message:string}}).error.message,details:{blockers:[blocker]}});
		const page=await readSessionPage(env.context);
		expect(page.status).toBe("ok");
		if(page.status==="ok") expect(page.graphs.find(graph=>graph.graph_id===testGraphIdForVersion("gv_one"))).toMatchObject({latest_failed_queued_run:{command_id:command.command_id,details:{blockers:[blocker]}}});
		endShell(env.world,shell.processRef);
		const after=await readSessionPage(env.context);
		if(after.status==="ok" && page.status==="ok") {
			expect(after.graphs.find(graph=>graph.graph_id===testGraphIdForVersion("gv_one"))?.latest_failed_queued_run).toEqual(page.graphs.find(graph=>graph.graph_id===testGraphIdForVersion("gv_one"))?.latest_failed_queued_run);
			expect(after.graphs.find(graph=>graph.graph_id===testGraphIdForVersion("gv_two"))?.latest_failed_queued_run).toBeUndefined();
		}
		expect(counts(env.db)).toEqual({flows:0,nodes:0});
	});
	it("preserves Restart's original refusal facts through the control result", async () => {
		const env = await makeEnv(); interruptedSource(env,"structured-source");
		const turn = addTurn(env.world,env.tester,"restart-details");
		const result = await restartFlowRunCommand(env.context,{flowRunId:"structured-source",clientCommandId:"restart-details",requestedBy:{actorId:"actor_captain"}});
		const message=`The Run was not started: 1 Teammate this Graph binds is not idle (tester). No FlowRun was created.\n- Teammate tester | turn_running | ${turn} | Turn ${turn} (conversation ${env.tester.conversationId}) is running. To clear it: wait for that Turn to finish, or Stop it.\nWait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.`;
		expect(result).toEqual({status:"failed",command_id:"restart-details",command_type:"flow_run.restart",error:{code:"flow_teammates_busy",message,details:{blockers:[{teammate_id:"tester",kind:"turn_running",object_id:turn,turn_id:turn,conversation_id:env.tester.conversationId,state:"running"}]}},read_model_hint:{kind:"flow_run_page",session_id:env.context.sessionId,flow_run_id:"structured-source"}});
		expect(counts(env.db)).toEqual({flows:1,nodes:0});
	});
});

async function makeEnv() {
	const db = await openTempSessionDb();
	let second = 0;
	const world: IdleWorld = { db, tick: () => new Date(Date.parse("2026-11-09T01:00:00.000Z") + ++second * 1000).toISOString() };
	await persistCompiledGraph(db, "gv_one", graphBinding(["tester"]), resolver);
	await persistCompiledGraph(db, "gv_two", graphBinding(["tester", "reviewer"]), resolver);
	await persistCompiledGraph(db, "gv_anon", graphBinding([]), resolver);
	const tester = addTeammate(world, "tester");
	const reviewer = addTeammate(world, "reviewer");
	const held = new Set<string>();
	const clock = createDeterministicClock({ now: "2030-01-01T02:00:00.000Z", step_ms: 1 });
	const teammateIdleRuntime = (): TeammateIdleRuntime => ({ heldProcessRefs: new Set(held) });
	const services = createCurrentTestFlowServices({
		db, ids: createDeterministicIdSource("admission"), now: () => clock.tick(), modelCompletion: () => "unused", teammateIdleRuntime,
	});
	const context = {
		sessionId: db.session.session_id, db,
		flowRunService: services.flowRunService, flowRuntimeService: services.flowRuntimeService, executionControlService: services.executionControlService,
	} as unknown as AppServerContext;
	let next = 0;
	const cid = (prefix: string) => `${prefix}_${++next}`;
	return { db, world, tester, reviewer, held, services, context, cid };
}

/** An ended Run of the graph to continue from, made before the Teammate gets busy. */
async function endedRun(env: Env, graph: string) {
	const started = await env.services.flowRunService.startGraphVersionRun({ graphVersionId: graph, clientCommandId: env.cid("seed"), requestedBy: { actorId: "actor_captain" } });
	await env.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	const work = env.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(started.flowRunId) as { node_run_id: string };
	return { flowRunId: started.flowRunId, workNodeRunId: work.node_run_id };
}

/** An interrupted source Flow, as a Flow stopped by recovery leaves it. */
function interruptedSource(env: Env, flowRunId: string, snapshot = "gv_one") {
	createFlowRun(env.db, { flow_run_id: flowRunId, graph_snapshot_id: snapshot, created_at: env.world.tick() });
	markFlowRunRunning(env.db, flowRunId, env.world.tick());
	interruptSettledFlowRun(env.db, { flow_run_id: flowRunId, terminal_at: env.world.tick() });
}

const counts = (db: SessionDbHandle) => ({
	flows: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get() as { n: number }).n,
	nodes: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM node_runs").get() as { n: number }).n,
});

// ---- the busy causes: one build per kind, with what the answer must name ----

type Cause = { name: string; build: (env: Env, who: TeammateHandle) => { kind: string; objectId: string; held?: string } };

const causes: Cause[] = [
	{ name: "a running Turn", build: (env, who) => ({ kind: "turn_running", objectId: addTurn(env.world, who, "run") }) },
	{
		name: "a paused Turn",
		build: (env, who) => {
			const turn = addTurn(env.world, who, "pause");
			askUser(env.world, turn, "pause");
			expect(pauseTurn(env.world, turn)).toBe("paused");
			return { kind: "turn_paused", objectId: turn };
		},
	},
	{ name: "a Turn waiting for the user's answer", build: (env, who) => { const turn = addTurn(env.world, who, "ask"); askUser(env.world, turn, "ask"); return { kind: "turn_waiting_input", objectId: turn }; } },
	{ name: "an accepted message with no Turn yet", build: (env, who) => ({ kind: "queued_command", objectId: queueChatMessage(env.world, who, "chat") }) },
	{
		name: "a background shell still running",
		build: (env, who) => {
			const turn = addTurn(env.world, who, "sh");
			const shell = startAsyncShell(env.world, turn, "sh");
			finishTurn(env.world, turn, who.conversationId);
			return { kind: "background_shell", objectId: shell.processRef };
		},
	},
	{
		name: "a background Nimbling still running",
		build: (env, who) => {
			const turn = addTurn(env.world, who, "mi");
			const spawn = spawnNotifyChild(env.world, who, turn, "mi");
			finishTurn(env.world, turn, who.conversationId);
			return { kind: "background_agent", objectId: spawn.agentSpawnId };
		},
	},
	{
		name: "a Nimbling that ended and whose result was not delivered",
		build: (env, who) => {
			const turn = addTurn(env.world, who, "owed");
			const spawn = spawnNotifyChild(env.world, who, turn, "owed");
			finishTurn(env.world, turn, who.conversationId);
			endChild(env.world, spawn.childTurnId);
			return { kind: "notice_owed", objectId: spawn.agentSpawnId };
		},
	},
	{
		name: "a process whose Stop the host still holds (stop_failed)",
		build: (env, who) => {
			const turn = addTurn(env.world, who, "sf");
			const shell = startAsyncShell(env.world, turn, "sf");
			finishTurn(env.world, turn, who.conversationId);
			endShell(env.world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
			env.held.add(shell.processRef);
			return { kind: "process_unsettled", objectId: shell.processRef };
		},
	},
];

// ---- the entries that create a FlowRun ----

type Rejection = { rejected: boolean; code?: string; message: string };
type Graph = "gv_one" | "gv_two";

/** `prepare` makes what the entry needs before the Teammate turns busy (a source Flow, an ended Run); `attempt` is the entry. */
const entries: Array<{ name: string; prepare?: (env: Env, graph: Graph) => Promise<string>; attempt: (env: Env, graph: Graph, prepared: string) => Promise<Rejection> }> = [
	{
		name: "Captain graph.run (exact version)",
		attempt: async (env, graph) => {
			const result = await env.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion(graph), graphVersionId: graph, clientCommandId: env.cid("captain_exact"), requestedBy: { actorId: "actor_captain" } });
			return { rejected: result.status === "rejected", code: result.rejection?.code, message: result.rejection?.message ?? "" };
		},
	},
	{
		name: "Captain graph.run (selected version)",
		attempt: async (env, graph) => {
			const result = await env.services.flowRunService.startSelectedFlowRun!({ graphId: testGraphIdForVersion(graph), clientCommandId: env.cid("captain_selected"), requestedBy: { actorId: "actor_captain" } });
			return { rejected: result.status === "rejected", code: result.rejection?.code, message: result.rejection?.message ?? "" };
		},
	},
	{
		name: "the user's Run button",
		attempt: async (env, graph) => {
			const response = await postFlowRunRoute(env.context, { sessionId: env.context.sessionId }, {
				client_command_id: env.cid("user_run"),
				payload: { conversation_id: "conversation_captain", graph_id: testGraphIdForVersion(graph), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			const body = response.body as { status: string; error?: { code: string; message: string } };
			return { rejected: body.status === "failed", code: body.error?.code, message: body.error?.message ?? "" };
		},
	},
	{
		name: "continue from an ended Run",
		prepare: async (env, graph) => (await endedRun(env, graph)).workNodeRunId,
		attempt: async (env, graph, workNodeRunId) => {
			const result = await env.services.flowRunService.startSelectedFlowRun!({
				graphId: testGraphIdForVersion(graph), clientCommandId: env.cid("continue"), requestedBy: { actorId: "actor_captain" }, continueFromNodeRunId: workNodeRunId,
			});
			return { rejected: result.status === "rejected", code: result.rejection?.code, message: result.rejection?.message ?? "" };
		},
	},
	{
		name: "restart (user button)",
		prepare: async (env, graph) => { const id = env.cid("src"); interruptedSource(env, id, graph); return id; },
		attempt: async (env, ignoredGraph, source) => {
			const result = await restartFlowRunCommand(env.context, { flowRunId: source, clientCommandId: env.cid("restart"), requestedBy: { actorId: "actor_captain" } });
			return result.status === "failed"
				? { rejected: true, code: result.error?.code, message: result.error?.message ?? "" }
				: { rejected: false, message: "" };
		},
	},
	{
		name: "restart from recovery (recoveryRestart)",
		prepare: async (env, graph) => { const id = env.cid("rsrc"); interruptedSource(env, id, graph); return id; },
		attempt: async (env, ignoredGraph, source) => {
			const result = await env.services.executionControlService.recoveryRestart({ flowRunId: source, recoveryId: "recovery_unused", clientCommandId: env.cid("recovery_restart"), requestedBy: { actorId: "actor_captain" } });
			const diagnostic = result.diagnostics?.[0];
			return { rejected: result.status === "failed", code: diagnostic?.code, message: diagnostic?.message ?? "" };
		},
	},
];

describe("reopen losses inform the caller without reserving its Teammate", () => {
	for (const source of ["old_stop", "shell_success", "spawn_success", "spawn_interrupted", "reminder"] as const) {
		it(`${source}: an ordinary result remains owed after reopening and a real opening`, async () => {
			const env = await makeEnv();
			prepareSessionRuntimeStartup(env.db, env.world.tick());
			const caller = addTurn(env.world, env.tester, "ordinary_source");
			if (source === "old_stop" || source === "shell_success") {
				const shell = startAsyncShell(env.world, caller, "ordinary_source");
				endShell(env.world, shell.processRef, source === "old_stop" ? { code: "shell_stop_requested" } : undefined);
			} else if (source === "reminder") {
				const tool = startTool(env.world, caller, "ordinary_source", "tool:captain.reminder_set", { delay_seconds: 10, note: "ordinary" });
				expect(env.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: env.tester.conversationId,
					turn_id: caller, note: "ordinary", delay_seconds: 10, now: env.world.tick() })).kind).toBe("scheduled");
				finishTool(env.world, tool, { reminder_id: tool });
			}
			else {
				const child = spawnNotifyChild(env.world, env.tester, caller, "ordinary_source");
				endChild(env.world, child.childTurnId, source === "spawn_interrupted" ? "interrupted" : "completed");
			}
			finishTurn(env.world, caller, env.tester.conversationId);
			prepareSessionRuntimeStartup(env.db, "2031-01-01T00:00:00.000Z");
			recoverSessionStartup({ db: env.db, now: () => "2031-01-01T00:00:00.000Z" });
			recordDueRemindersFiredSync(env.db, "2031-01-01T00:00:00.000Z");
			const clock = createDeterministicClock({ now: "2031-01-01T00:00:01.000Z", step_ms: 1 });
			env.world.tick = () => clock.tick();
			const command = queueChatMessage(env.world, env.tester, "ordinary_opening");
			expect(applyQueuedCommand(env.db, command, { turn_id: "ordinary_opening" }, env.world.tick()).status).toBe("applied");
			startTurn(env.db, "ordinary_opening", env.world.tick());
			finishTurn(env.world, "ordinary_opening", env.tester.conversationId);
			expect(readTeammateBusyReasonsSync(env.db, ["tester"], { heldProcessRefs: env.held })
				.get("tester")?.map(reason => reason.kind)).toEqual(["notice_owed"]);
			const refusal = await entries[0]!.attempt(env, "gv_one", "");
			expect(refusal).toMatchObject({ rejected: true, code: "flow_teammates_busy" });
			expect(refusal.message).toContain("wait for its result to be delivered, then Run again");
			expect(refusal.message).not.toContain("a task from you does not deliver them");
		});
	}
	for (const source of ["shell", "spawn"] as const) {
		for (const entry of entries) it(`${source}: ${entry.name} admits a Teammate that only owes its restart notice`, async () => {
			const env = await makeEnv();
			const prepared = await entry.prepare?.(env, "gv_one") ?? "";
			prepareSessionRuntimeStartup(env.db, env.world.tick());
			const caller = addTurn(env.world, env.tester, "lost_source");
			if (source === "shell") startAsyncShell(env.world, caller, "lost_source");
			else spawnNotifyChild(env.world, env.tester, caller, "lost_source");
			finishTurn(env.world, caller, env.tester.conversationId);
			prepareSessionRuntimeStartup(env.db, "2031-01-01T00:00:00.000Z");
			recoverSessionStartup({ db: env.db, now: () => "2031-01-01T00:00:00.000Z" });
			expect(await entry.attempt(env, "gv_one", prepared)).toMatchObject({ rejected: false });
		});
		it(`${source}: a real direct message opens the notice gate without making the undelivered loss a busy reason`, async () => {
			const env = await makeEnv();
			prepareSessionRuntimeStartup(env.db, env.world.tick());
			const caller = addTurn(env.world, env.tester, "opening_source");
			if (source === "shell") startAsyncShell(env.world, caller, "opening_source");
			else spawnNotifyChild(env.world, env.tester, caller, "opening_source");
			finishTurn(env.world, caller, env.tester.conversationId);
			prepareSessionRuntimeStartup(env.db, "2031-01-01T00:00:00.000Z");
			recoverSessionStartup({ db: env.db, now: () => "2031-01-01T00:00:00.000Z" });
			const accepted = submitCommand(env.db, { command_type: "ainode.send_message", client_command_id: "open_loss",
				conversation_id: env.tester.conversationId, input: { text: "Check the work" }, now: "2031-01-01T00:00:01.000Z" });
			expect(accepted.kind).toBe("accepted");
			if (accepted.kind !== "accepted") throw new Error("direct message rejected");
			const applied = applyQueuedCommand(env.db, accepted.command.command_id, { turn_id: "loss_opening" }, "2031-01-01T00:00:02.000Z");
			expect(applied.status).toBe("applied");
			startTurn(env.db, "loss_opening", "2031-01-01T00:00:03.000Z");
			const clock = createDeterministicClock({ now: "2031-01-01T00:00:04.000Z", step_ms: 1 });
			env.world.tick = () => clock.tick();
			const normal = source === "shell" ? Array.from({length: 24}, (_, n) => startAsyncShell(env.world, "loss_opening", `budget_${n}`)) : [];
			finishTurn(env.world, "loss_opening", env.tester.conversationId);
			for (const shell of normal) {
				endShell(env.world, shell.processRef);
				expect(deliverRuntimeNoticeAsInput(env.db, { notice_id: shellExitNoticeId(shell.toolInvocationId),
					conversation_id: env.tester.conversationId, render: () => "normal command ended", now: env.world.tick() }).kind).toBe("queued");
				const [applied] = applyIdleConversationQueuedSends(env.db, { now: env.world.tick() });
				expect(applied?.applied_turn_id).toBeTruthy();
				startTurn(env.db, applied!.applied_turn_id!, env.world.tick());
				finishTurn(env.world, applied!.applied_turn_id!, env.tester.conversationId);
			}
			if (source === "shell") expect(readTeammateNoticeTurnBudgetSync(env.db, env.tester.conversationId)).toMatchObject({ used: 24, reached: true });
			// Deliberately leave the result undelivered: opening and receipt are separate facts.
			expect(readTeammateBusyReasonsSync(env.db, ["tester"], { heldProcessRefs: env.held })).toEqual(new Map());
			expect(await entries[0]!.attempt(env, "gv_one", "")).toMatchObject({ rejected: false });
		});
	}
});

describe("Flow admission: every FlowRun-creating entry checks the Teammates its graph binds", () => {
	for (const entry of entries) {
		describe(entry.name, () => {
			it.each(causes)("is rejected, naming the blocker, while the bound Teammate has $name", async (cause) => {
				const env = await makeEnv();
				const prepared = await entry.prepare?.(env, "gv_one") ?? "";
				const expected = cause.build(env, env.tester);
				const before = counts(env.db);
				const result = await entry.attempt(env, "gv_one", prepared);
				expect(result.rejected).toBe(true);
				expect(result.code).toBe("flow_teammates_busy");
				expect(result.message).toContain("tester");
				expect(result.message).toContain(expected.kind);
				expect(result.message).toContain(expected.objectId);
				// Ordinary notices can be delivered without asking the user to message the Teammate.
				expect(result.message).toMatch(/wait|Stop|message this Teammate/);
				// The refused attempt made no FlowRun and no node was visited.
				expect(counts(env.db)).toEqual(before);
			});

			it("is accepted when every bound Teammate is idle, and an unbound busy Teammate does not matter", async () => {
				const env = await makeEnv();
				const prepared = await entry.prepare?.(env, "gv_one") ?? "";
				causes[0]!.build(env, env.reviewer); // reviewer is busy but gv_one does not bind it
				const result = await entry.attempt(env, "gv_one", prepared);
				expect(result, result.message).toMatchObject({ rejected: false });
			});

			it("lists every busy Teammate of a graph that binds two, and only those", async () => {
				const env = await makeEnv();
				const prepared = await entry.prepare?.(env, "gv_two") ?? "";
				const first = causes[0]!.build(env, env.tester);
				const second = causes[3]!.build(env, env.reviewer);
				const result = await entry.attempt(env, "gv_two", prepared);
				expect(result).toMatchObject({ rejected: true, code: "flow_teammates_busy" });
				for (const text of ["tester", first.objectId, "reviewer", second.objectId]) expect(result.message).toContain(text);
			});

			it("names only the busy one when the other bound Teammate is idle", async () => {
				const env = await makeEnv();
				const prepared = await entry.prepare?.(env, "gv_two") ?? "";
				const busy = causes[0]!.build(env, env.reviewer);
				const result = await entry.attempt(env, "gv_two", prepared);
				expect(result).toMatchObject({ rejected: true, code: "flow_teammates_busy" });
				expect(result.message).toContain("reviewer");
				expect(result.message).toContain(busy.objectId);
				expect(result.message).not.toContain("Teammate tester");
			});
		});
	}

	it("does not check an anonymous AINode or a graph that binds no Teammate", async () => {
		const env = await makeEnv();
		causes[0]!.build(env, env.tester);
		const result = await env.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_anon"), graphVersionId: "gv_anon", clientCommandId: env.cid("anon"), requestedBy: { actorId: "actor_captain" } });
		expect(result.status).toBe("accepted");
	});

	it("does not check Nimblings: a busy Nimbling of nobody's graph never blocks, and a Nimbling's work counts against the Teammate that launched it", async () => {
		const env = await makeEnv();
		const turn = addTurn(env.world, env.tester, "launcher");
		const spawn = spawnNotifyChild(env.world, env.tester, turn, "background");
		finishTurn(env.world, turn, env.tester.conversationId);
		const result = await env.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: env.cid("nimbling"), requestedBy: { actorId: "actor_captain" } });
		expect(result.status).toBe("rejected");
		expect(result.rejection?.message).toContain(spawn.agentSpawnId);
		expect(result.rejection?.message).not.toContain("actor_nimbling");
	});

	it("allows the Run once the blocker is gone, and a rejected Command id stays rejected on replay", async () => {
		const env = await makeEnv();
		const turn = addTurn(env.world, env.tester, "brief");
		const request = { graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", requestedBy: { actorId: "actor_captain" } };
		const first = await env.services.flowRunService.startGraphVersionRun({ ...request, clientCommandId: "attempt_1" });
		expect(first.rejection?.code).toBe("flow_teammates_busy");
		finishTurn(env.world, turn, env.tester.conversationId);
		const again = await env.services.flowRunService.startGraphVersionRun({ ...request, clientCommandId: "attempt_2" });
		expect(again.status).toBe("accepted");
		const replay = await env.services.flowRunService.startGraphVersionRun({ ...request, clientCommandId: "attempt_1" });
		expect(replay.status).toBe("rejected");
		expect(counts(env.db).flows).toBe(1);
	});

	it("tells the page the same blockers when the user's Run is refused, without a failed FlowRun or a notification", async () => {
		const env = await makeEnv();
		const turn = addTurn(env.world, env.tester, "page");
		const response = await postFlowRunRoute(env.context, { sessionId: env.context.sessionId }, {
			client_command_id: "page_run",
			payload: { conversation_id: "conversation_captain", graph_id: testGraphIdForVersion("gv_one"), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		expect(response.http_status).toBe(200);
		expect(response.body).toMatchObject({ status: "failed", command_type: "graph.run", error: { code: "flow_teammates_busy" } });
		expect(JSON.stringify(response.body)).toContain(turn);
		expect(counts(env.db).flows).toBe(0);
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type LIKE 'flow_run.%'").get()).toEqual({ n: 0 });
	});

	it("applies the same check when a Run queued behind the active Flow is applied later (no new notice, the Command fails)", async () => {
		const env = await makeEnv();
		const first = await env.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_anon"), graphVersionId: "gv_anon", clientCommandId: "active", requestedBy: { actorId: "actor_captain" } });
		expect(first.status).toBe("accepted"); // stays queued: nothing kicks it
		const queued = await env.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: "waiting", requestedBy: { actorId: "actor_captain" } });
		expect(queued.status).toBe("retry_same"); // accepted and queued; no FlowRun until the active one ends
		expect(queued.flowRunId).toBe("");
		const turn = addTurn(env.world, env.tester, "became_busy");
		await env.services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId });
		const command = env.db.sqlite.prepare("SELECT status, failure_code, failure_json FROM commands WHERE client_command_id='waiting'").get() as { status: string; failure_code: string; failure_json: string };
		expect(command).toMatchObject({ status: "failed", failure_code: "flow_teammates_busy" });
		expect(command.failure_json).toContain(turn);
		expect(JSON.parse(command.failure_json)).toMatchObject({details:{blockers:[{teammate_id:"tester",kind:"turn_running",object_id:turn,conversation_id:env.tester.conversationId,turn_id:turn}]}});
		expect(counts(env.db).flows).toBe(1);
	});
});

// ---- restart in the server layer (the gap 2a left) ----

describe("restart in the server layer", () => {
	it("hands Captain the terminal notice of an interrupted source Flow and starts the replacement when the Teammates are idle", async () => {
		const env = await makeEnv();
		interruptedSource(env, "flow_source");
		const result = await restartFlowRunCommand(env.context, { flowRunId: "flow_source", clientCommandId: "restart_ok", requestedBy: { actorId: "actor_captain" } });
		expect(result.status).toBe("completed");
		const flowRuns = env.db.sqlite.prepare("SELECT flow_run_id, status, graph_snapshot_id FROM flow_runs ORDER BY rowid").all() as Array<{ flow_run_id: string; status: string; graph_snapshot_id: string }>;
		expect(flowRuns).toHaveLength(2);
		expect(flowRuns[0]).toMatchObject({ flow_run_id: "flow_source", status: "interrupted" });
		expect(flowRuns[1]!.graph_snapshot_id).toBe("gv_one");
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='flow_run.terminal' AND subject_id='flow_source'").get()).toEqual({ n: 1 });
		expect(() => deliverCaptainFlowRunTerminalNoticesAndKick(env.context)).not.toThrow();
	});

	it("leaves no half-made replacement when restart is refused: the source stays as it was and the Command can be retried", async () => {
		const env = await makeEnv();
		interruptedSource(env, "flow_source");
		const eventsBefore = (env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
		const turn = addTurn(env.world, env.tester, "blocking");
		const eventsWithBlocker = (env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
		const refused = await restartFlowRunCommand(env.context, { flowRunId: "flow_source", clientCommandId: "restart_refused", requestedBy: { actorId: "actor_captain" } });
		expect(refused).toMatchObject({ status: "failed", error: { code: "flow_teammates_busy" } });
		expect(JSON.stringify(refused)).toContain(turn);
		expect(counts(env.db).flows).toBe(1);
		expect(env.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_source'").get()).toEqual({ status: "interrupted" });
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='restart_refused'").get()).toEqual({ n: 0 });
		expect((env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(eventsWithBlocker);
		expect(eventsWithBlocker).toBeGreaterThan(eventsBefore);
		finishTurn(env.world, turn, env.tester.conversationId);
		const retried = await restartFlowRunCommand(env.context, { flowRunId: "flow_source", clientCommandId: "restart_retry", requestedBy: { actorId: "actor_captain" } });
		expect(retried.status).toBe("completed");
		expect(counts(env.db).flows).toBe(2);
	});

	it("refuses for work of the same Teammate outside the source Flow", async () => {
		const env = await makeEnv();
		interruptedSource(env, "flow_source");
		const other = addTurn(env.world, env.tester, "outside_flow");
		const refused = await restartFlowRunCommand(env.context, { flowRunId: "flow_source", clientCommandId: "restart_outside", requestedBy: { actorId: "actor_captain" } });
		expect(refused).toMatchObject({ status: "failed", error: { code: "flow_teammates_busy" } });
		expect(JSON.stringify(refused)).toContain(other);
	});
});

// ---- two writers at once ----

describe("the check and the write are one transaction", () => {
	it("serializes a Run and the write that makes the Teammate busy: whichever commits second sees the first", async () => {
		// Both take the Session's one write lock (BEGIN IMMEDIATE) and read inside it, so there is no order in which both win.
		const runFirst = await makeEnv();
		const first = await runFirst.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: "run_first", requestedBy: { actorId: "actor_captain" } });
		expect(first.status).toBe("accepted");
		addTurn(runFirst.world, runFirst.tester, "after_run");
		expect(counts(runFirst.db).flows).toBe(1);

		const turnFirst = await makeEnv();
		addTurn(turnFirst.world, turnFirst.tester, "before_run");
		const second = await turnFirst.services.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: "turn_first", requestedBy: { actorId: "actor_captain" } });
		expect(second.status).toBe("rejected");
		expect(counts(turnFirst.db).flows).toBe(0);
	});

	it("checks inside the transaction that creates the FlowRun: a Teammate made busy after the preflight read still blocks", async () => {
		const env = await makeEnv();
		// The Command is accepted and queued first; the Teammate turns busy before the application transaction runs.
		const queued = submitCommand(env.db, { client_command_id: "queued_run", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_one"), graph_snapshot_id: "gv_one" });
		expect(queued.kind).toBe("accepted");
		const turn = addTurn(env.world, env.tester, "late");
		const applied = env.services.graphFlowRuntime.applyFlowRunCommand((queued as { command: { command_id: string } }).command.command_id);
		expect(applied).toMatchObject({ status: "failed", failure_code: "flow_teammates_busy" });
		expect(applied.failure_json).toContain(turn);
		expect(counts(env.db).flows).toBe(0);
	});
});

// ---- the host's process set reaches admission ----

describe("the app context wires the host's held processes into admission", () => {
	it("refuses a Run because of a stop_failed process that only the host's memory knows is still held", async () => {
		const db = await openAppServerDb("session_wiring");
		const world: IdleWorld = { db, tick: ((): (() => string) => { let n = 0; return () => new Date(Date.parse("2030-01-01T00:00:00.000Z") + ++n * 1000).toISOString(); })() };
		await ensureCaptainSessionFacts(db, "Wiring", undefined);
		await persistCompiledGraph(db, "gv_wire", graphBinding(["tester"]), resolver);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "wire");
		const shell = startAsyncShell(world, turn, "wire");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
		let held: string[] = [shell.processRef];
		const context = createAppServerContextWithoutCaptain({
			db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter(), shellRuntime: "disabled",
			shellProcessController: { heldProcessRefs: () => held, stop: () => { throw new Error("admission never stops a process"); } },
		});
		const blocked = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_wire"), graphVersionId: "gv_wire", clientCommandId: "wire_1", requestedBy: { actorId: "actor_captain" } });
		expect(blocked.rejection).toMatchObject({ code: "flow_teammates_busy" });
		expect(blocked.rejection?.message).toContain(shell.processRef);
		expect(blocked.rejection?.message).toContain("stop_failed");
		held = [];
		// The host let go of the process: the stop_failed reason is gone. The ended background command still owes its exit notice to the
		// Teammate that started it (not to Captain), and that alone keeps the Teammate busy until the notice is delivered.
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		const stillOwed = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_wire"), graphVersionId: "gv_wire", clientCommandId: "wire_2", requestedBy: { actorId: "actor_captain" } });
		expect(stillOwed.rejection).toMatchObject({ code: "flow_teammates_busy" });
		expect(stillOwed.rejection?.message).toContain(noticeId);
		expect(stillOwed.rejection?.message).not.toContain("stop_failed");
		expect(readUndeliveredRuntimeNoticesForQueueSync(db, "teammate").map((notice) => [notice.notice_id, notice.caller_conversation_id])).toEqual([[noticeId, tester.conversationId]]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(db, "captain")).toEqual([]);
		deliverShellNotice(world, tester, "wire", shell.toolInvocationId);
		const freed = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_wire"), graphVersionId: "gv_wire", clientCommandId: "wire_3", requestedBy: { actorId: "actor_captain" } });
		expect(freed.status).toBe("accepted");
	});
});

// S9 review C1: restart recovery cuts off a Teammate's direct chat Turn and marks it for Resume; a Run that binds the Teammate is
// refused in the transaction that would create it, naming the Teammate, the Turn and the Resume; after the Resume has run, it is accepted.
describe("a Teammate whose direct chat Turn a restart cut off", () => {
	it("keeps a Run that binds it out until the user has resumed the Turn", async () => {
		const db = await openAppServerDb("session_resume_pending");
		const world: IdleWorld = { db, tick: ((): (() => string) => { let n = 0; return () => new Date(Date.parse("2030-01-01T00:00:00.000Z") + ++n * 1000).toISOString(); })() };
		await ensureCaptainSessionFacts(db, "ResumePending", undefined);
		await persistCompiledGraph(db, "gv_resume", graphBinding(["tester"]), resolver);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "cut");
		startUnansweredModelCall(world, turn, "cut");
		recoverSessionStartup({ db, now: () => world.tick() });
		const context = createAppServerContextWithoutCaptain({
			db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter(), shellRuntime: "disabled",
		});
		const run = (clientCommandId: string) => context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_resume"), graphVersionId: "gv_resume", clientCommandId, requestedBy: { actorId: "actor_captain" } });
		const blocked = await run("resume_1");
		expect(blocked.rejection).toMatchObject({ code: "flow_teammates_busy" });
		expect(blocked.rejection?.message).toContain("tester");
		expect(blocked.rejection?.message).toContain(turn);
		expect(blocked.rejection?.message).toContain("resume_pending");
		expect(blocked.rejection?.message).toMatch(/Resume/);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
		const resumed = submitCommand(db, { client_command_id: "resume_cut", command_type: "turn.retry_interrupted", conversation_id: tester.conversationId, turn_id: turn, now: world.tick() });
		expect(resumed.kind).toBe("accepted");
		const retryTurn = (resumed as { command: { applied_turn_id: string } }).command.applied_turn_id;
		// While the retry Turn is queued or running the Teammate is busy as with any Turn; once it has ended the Run is accepted.
		expect((await run("resume_2")).rejection).toMatchObject({ code: "flow_teammates_busy" });
		startTurn(db, retryTurn, world.tick());
		finishTurn(world, retryTurn, tester.conversationId);
		expect((await run("resume_3")).status).toBe("accepted");
	});
});

// ---- Captain's graph.run tool: foreground and background answer the same, at the call ----

type Round = { text: string } | { tool: string; args: JsonValue };
class CaptainProgram implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	constructor(readonly next: (index: number) => Round) {}
	capabilities(model: ModelProviderRef) { return new FakeProviderAdapter().capabilities(model); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.requests.length;
		this.requests.push(structuredClone(input.request));
		const round = this.next(index);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		} else {
			const call = { tool_call_id: `call_${index}`, tool_id: round.tool, arguments_json: round.args };
			yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
		}
	}
}

describe("Captain graph.run tool", () => {
	it.each(["foreground", "background"] as const)("rejects at the call in %s mode with the exact blockers, creating no FlowRun and no notice", async (mode) => {
		const db = await openAppServerDb("session_captain_tool");
		const clock = createDeterministicClock({ now: "2030-01-01T04:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, "Captain tool", () => clock.tick());
		await persistCompiledGraph(db, "gv_captain", graphBinding(["tester"]), resolver);
		const world: IdleWorld = { db, tick: () => clock.tick() };
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "captain_tool");
		const program = new CaptainProgram((index) => index === 0
			? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("gv_captain"), graph_version_id: "gv_captain", mode } }
			: { text: "Understood." });
		const model = { provider_id: "fake", model_id: "captain-admission" };
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			db, sessionId: db.session.session_id, projectRoot: db.session.project_root, ids: createDeterministicIdSource("captain_tool"),
			now: () => clock.tick(), model, graphGeneratorModel: model, modelAdapters: [program], shellRuntime: "disabled",
		});
		await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
			client_command_id: "captain_tool_message",
			payload: { message_text: "Run the graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		await vi.waitFor(() => expect(program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		const toolResult = JSON.stringify(program.requests[1]);
		expect(toolResult).toContain("flow_teammates_busy");
		expect(toolResult).toContain("tester");
		expect(toolResult).toContain(turn);
		expect(toolResult).toContain("turn_running");
		expect(counts(db).flows).toBe(0);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run' AND status='queued'").get()).toEqual({ n: 0 });
	}, testTime(30_000));
});
