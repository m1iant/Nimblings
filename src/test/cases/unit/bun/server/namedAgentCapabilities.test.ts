import { beforeEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { createNamedAgentShellStopCapabilities } from "../../../../../server/operations/controlCapabilities";
import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { createCaptainReminderCapabilities } from "../../../../../server/runtime/reminderCapabilities";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { deliverRuntimeNoticesForTurn } from "../../../../../execution";
import { processStatusText } from "../../../../../webUI/operations/processPresentation";
import { resetPendingEndConfirmationsForTests } from "../../../../../execution/control/shellCleanup";
import { createFlowRun, createGraphWithSnapshot, createNodeRun, markManagedShellRunning, markFlowRunRunning, startManagedShell, startNodeRun, startTurn, submitSessionStop } from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import type { ManagedShellProcessSnapshot, ShellSupervisorStopResult } from "../../../../../tools";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	addTeammate,
	addTurn,
	endShell,
	finishTool,
	openIdleWorld,
	CAPTAIN_HANDLE,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// Reminder, sleep, agent.stop and shell.stop belong to every named Agent
// outside a graph node (Captain, a Teammate). A graph node and a Nimbling are refused when they call. Whoever stops somebody else's
// background object is recorded and shown. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
beforeEach(() => {
	resetPendingEndConfirmationsForTests();
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});

const asTurn = (turnId: string | undefined) => ({ provenance: turnId ? { turn_id: turnId } : {} }) as never;

function snapshot(processRef: string): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef, command: "run", status: "running", exit_code: null, signal: null,
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 4,
	};
}
function stopResult(processRef: string): ShellSupervisorStopResult {
	return {
		process_ref: processRef, found: true, status: "stopped", stop_signal: "SIGTERM", escalated: false, exit_code: null, signal: "SIGTERM",
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 3,
	};
}

async function openEnv() {
	const world = await openIdleWorld(START);
	const held = new Set<string>();
	const stopCalls: string[] = [];
	const controller: NonNullable<AppServerContext["shellProcessController"]> = {
		snapshot: (processRef) => (held.has(processRef) ? snapshot(processRef) : undefined),
		heldProcessRefs: () => [...held],
		async stop({ processRef }) { stopCalls.push(processRef); held.delete(processRef); return stopResult(processRef); },
	};
	const context = { sessionId: world.db.session.session_id, db: world.db, now: () => world.tick(), shellProcessController: controller } as unknown as AppServerContext;
	const shellStop = createNamedAgentShellStopCapabilities({ context: () => context });
	const agentStop = createCaptainStopCapabilities({ db: () => world.db, abortFencedTurns: () => undefined, shellProcessController: () => controller, now: () => world.tick() });
	const tester = addTeammate(world, "tester");
	const other = addTeammate(world, "other");
	const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain");
	const testerTurn = addTurn(world, tester, "tester");
	const otherTurn = addTurn(world, other, "other");
	return { world, context, held, stopCalls, shellStop, agentStop, tester, other, captainTurn: captainTurn, testerTurn, otherTurn };
}

/** A Teammate Turn that belongs to a graph node visit (a Flow), as a node's AINode runs it. */
function nodeTurn(world: IdleWorld): { turnId: string; teammate: TeammateHandle } {
	const teammate = addTeammate(world, "noder");
	const graph = createGraphFixtureBuilder().start("start").shellNode("shell_node", { command: "echo node" }).end("end")
		.edge("edge_start", "start", "shell_node").edge("edge_end", "shell_node", "end").build();
	createGraphWithSnapshot(world.db, { graph_id: "graph_cap", graph_snapshot_id: "snapshot_cap", graph_json: graphSnapshotDocument(graph) });
	createFlowRun(world.db, { flow_run_id: "flow_cap", graph_snapshot_id: "snapshot_cap", created_at: world.tick() });
	markFlowRunRunning(world.db, "flow_cap", world.tick());
	createNodeRun(world.db, { node_run_id: "node_run_cap", flow_run_id: "flow_cap", graph_node_id: "shell_node", status: "ready", created_at: world.tick() });
	startNodeRun(world.db, "node_run_cap", world.tick());
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, { item_id: "item_in_node_cap", conversation_id: teammate.conversationId, item_kind: "user_input", text_body: "Node work.", created_at: world.tick() });
		createTurnInTx(tx, { turn_id: "turn_in_node_cap", conversation_id: teammate.conversationId, input_item_id: item.item_id, actor_id: teammate.actorId, execution_teammate_id: teammate.teammateId, node_run_id: "node_run_cap", created_at: world.tick() });
	});
	startTurn(world.db, "turn_in_node_cap", world.tick());
	return { turnId: "turn_in_node_cap", teammate: teammate };
}

describe("who counts as a named Agent outside a graph", () => {
	it("is Captain and a Teammate outside a node for reminder, agent.stop and shell.stop; not a graph node's Turn, a Nimbling, or a call with no Turn", async () => {
		const env = await openEnv();
		const nodeTurnId = nodeTurn(env.world).turnId;
		const nimbling = spawnNotifyChild(env.world, env.tester, env.testerTurn, "caller");
		startTurn(env.world.db, nimbling.childTurnId, env.world.tick());
		const reminder = createCaptainReminderCapabilities({ db: () => env.world.db });
		const checks = [reminder.callerIsNamedAgent, env.agentStop.callerIsNamedAgent, env.shellStop.callerIsNamedAgent];
		for (const check of checks) {
			expect(check(asTurn(env.captainTurn))).toBe(true);
			expect(check(asTurn(env.testerTurn))).toBe(true);
			expect(check(asTurn(nodeTurnId))).toBe(false);
			expect(check(asTurn(nimbling.childTurnId))).toBe(false);
			expect(check(asTurn(undefined))).toBe(false);
		}
	});
});

describe("agent.stop for every named Agent", () => {
	it("lets a Teammate stop a background Nimbling Captain started and one another Teammate started, and records which Teammate did it", async () => {
		const env = await openEnv();
		const captainNimbling = spawnNotifyChild(env.world, CAPTAIN_HANDLE, env.captainTurn, "rm");
		const otherNimbling = spawnNotifyChild(env.world, env.other, env.otherTurn, "om");
		const own = spawnNotifyChild(env.world, env.tester, env.testerTurn, "own");
		for (const spawn of [captainNimbling, otherNimbling, own]) {
			const outcome = await env.agentStop.stop({ agent_spawn_id: spawn.agentSpawnId }, asTurn(env.testerTurn));
			expect(outcome).toMatchObject({ status: "stopped", child_status: "cancelled" });
			const terminal = env.world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(spawn.childTurnId) as { payload_json: string };
			expect(JSON.parse(terminal.payload_json)).toEqual({ status: "cancelled", stopped_by: { kind: "teammate", actor_id: env.tester.actorId, teammate_id: "tester" } });
		}
		// The Processes page shows who stopped it.
		const listed = await readSessionProcesses(env.context, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		const row = listed.agents.find((agent) => agent.agent_spawn_id === captainNimbling.agentSpawnId);
		expect(row).toMatchObject({ state: "cancelled", stopped_by: { kind: "teammate" } });
		expect(row?.stopped_by?.label).toMatch(/^Teammate .*tester/u);
	});

	it("keeps Captain's record as it was, and still refuses a wait spawn, a spawn made inside a graph node, and a caller that is a Nimbling", async () => {
		const env = await openEnv();
		const node = nodeTurn(env.world);
		const inNode = spawnNotifyChild(env.world, node.teammate, node.turnId, "innode");
		const fine = spawnNotifyChild(env.world, env.tester, env.testerTurn, "fine");
		const waiting = spawnChild(env.world, env.other, env.otherTurn, "wait", "foreground");
		expect(await env.agentStop.stop({ agent_spawn_id: inNode.agentSpawnId }, asTurn(env.captainTurn))).toMatchObject({ status: "refused", code: "agent_stop_forbidden", message: `Spawn ${inNode.agentSpawnId} was not started by Captain or by a Teammate outside a graph node, so it cannot be stopped here. A foreground spawn ends when its result returns; if earlier work needs stopping from inside a graph node, report it in your result to whoever started you or the user.` });
		expect(await env.agentStop.stop({ agent_spawn_id: waiting.agentSpawnId }, asTurn(env.testerTurn))).toMatchObject({ status: "refused", code: "agent_stop_requires_background", message: `Spawn ${waiting.agentSpawnId} was started in the foreground: its result is that call's result and it cannot be stopped here. A foreground spawn ends when its result returns; if earlier work needs stopping from inside a graph node, report it in your result to whoever started you or the user.` });
		expect(await env.agentStop.stop({ agent_spawn_id: fine.agentSpawnId }, asTurn(env.captainTurn))).toMatchObject({ status: "stopped" });
		const terminal = env.world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(fine.childTurnId) as { payload_json: string };
		expect(JSON.parse(terminal.payload_json)).toEqual({ status: "cancelled", stopped_by: { kind: "captain" } });
		const nimbling = spawnNotifyChild(env.world, env.tester, env.testerTurn, "caller_nimbling");
		startTurn(env.world.db, nimbling.childTurnId, env.world.tick());
		expect(env.agentStop.callerIsNamedAgent(asTurn(nimbling.childTurnId))).toBe(false);
	});
});

describe("shell.stop: stopping a background shell command somebody else started", () => {
	it("lets a Teammate stop Captain's command and Captain stop a Teammate's, records who did it, and shows it on Processes", async () => {
		const env = await openEnv();
		const captainShell = startAsyncShell(env.world, env.captainTurn, "rbg");
		const testerShell = startAsyncShell(env.world, env.testerTurn, "tbg");
		env.held.add(captainShell.processRef).add(testerShell.processRef);

		const byTeammate = await env.shellStop.stop({ process_ref: captainShell.processRef }, asTurn(env.otherTurn));
		expect(byTeammate).toMatchObject({ status: "stopped", process_ref: captainShell.processRef });
		const byCaptain = await env.shellStop.stop({ process_ref: testerShell.processRef }, asTurn(env.captainTurn));
		expect(byCaptain).toMatchObject({ status: "stopped", process_ref: testerShell.processRef });
		expect(env.stopCalls).toEqual([captainShell.processRef, testerShell.processRef]);
		expect(env.held.size).toBe(0);
		// Captain, whose command it was, is told it was stopped, and by whom.
		expect(deliverRuntimeNoticesForTurn(env.world.db, env.captainTurn, env.world.tick())).toBe(1);
		const told = env.world.db.sqlite.prepare("SELECT item.text_body AS text FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id").get() as { text: string };
		expect(told.text).toContain("Its end after the stop was confirmed.");
		expect(told.text).toContain("Stop requested by: Teammate other");

		const listed = await readSessionProcesses(env.context, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		const captainRow = listed.processes.find((row) => row.process_ref === captainShell.processRef);
		const testerRow = listed.processes.find((row) => row.process_ref === testerShell.processRef);
		expect(captainRow).toMatchObject({ state: "stopped", owner: { kind: "captain" }, stopped_by: { kind: "teammate" } });
		expect(captainRow?.stopped_by?.label).toMatch(/^Teammate .*other/u);
		expect(testerRow).toMatchObject({ state: "stopped", owner: { kind: "teammate" }, stopped_by: { kind: "captain", label: "Captain" } });
		// The page does not call a tool's stop "Stopped from the page": the reason is its own, the words come from it.
		expect(captainRow).toMatchObject({ end_reason: "agent_stop" });
		expect(testerRow).toMatchObject({ end_reason: "agent_stop" });
		expect(processStatusText(captainRow!)).toBe("Stopped by an agent");
		expect(processStatusText(captainRow!)).not.toMatch(/page/i);
	});

	it("refuses a command a graph node started, an unknown ref and a Nimbling caller, answers an ended command plainly and stops nothing", async () => {
		const env = await openEnv();
		// A shell a graph node's Turn started: written without finishing the call (a node's Turn is not put back in the queue).
		const nodeCall = startTool(env.world, nodeTurn(env.world).turnId, "nbg", "tool:shell.exec", { command: "run-nbg", mode: "background" });
		const nodeShell = { processRef: "process_nbg" };
		// The call is completed (a process needs its launching call's success); putting the node's Turn back to work afterwards is fenced here and not needed.
		try { finishTool(env.world, nodeCall, { mode: "background", process_ref: nodeShell.processRef }); } catch (error) { if (!/turn_dispatch_fenced/u.test(String(error))) throw error; }
		startManagedShell(env.world.db, { process_ref: nodeShell.processRef, origin_tool_invocation_id: nodeCall, command: "run-nbg", created_at: env.world.tick() });
		markManagedShellRunning(env.world.db, nodeShell.processRef, { started_at: env.world.tick() });
		const ended = startAsyncShell(env.world, env.testerTurn, "ended");
		endShell(env.world, ended.processRef);
		env.held.add(nodeShell.processRef);
		expect(await env.shellStop.stop({ process_ref: nodeShell.processRef }, asTurn(env.captainTurn))).toMatchObject({ status: "refused", code: "shell_stop_forbidden" });
		expect(await env.shellStop.stop({ process_ref: "process_nobody" }, asTurn(env.captainTurn))).toMatchObject({ status: "refused", code: "shell_process_not_found" });
		expect(await env.shellStop.stop({ process_ref: ended.processRef }, asTurn(env.captainTurn))).toMatchObject({ status: "already_ended" });
		expect(env.stopCalls).toEqual([]);
		expect(env.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed'").get()).toEqual({ n: 0 });
		const nimbling = spawnNotifyChild(env.world, env.tester, env.testerTurn, "stopper");
		startTurn(env.world.db, nimbling.childTurnId, env.world.tick());
		expect(env.shellStop.callerIsNamedAgent(asTurn(nimbling.childTurnId))).toBe(false);
	});
});

describe("what a Session-wide Stop and Kill do to a Teammate's background command", () => {
	it("leaves it running after a Stop, as for Captain, and ends it only with a Kill", async () => {
		const env = await openEnv();
		const testerShell = startAsyncShell(env.world, env.testerTurn, "stay");
		const captainShell = startAsyncShell(env.world, env.captainTurn, "rstay");
		const status = (ref: string) => (env.world.db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(ref) as { operation_status: string }).operation_status;
		const stop = submitSessionStop(env.world.db, { kind: "stop", client_command_id: "cap_stop", requested_by: { kind: "user" }, now: env.world.tick() });
		expect(stop.kind).toBe("applied");
		expect(status(testerShell.processRef)).toBe("running");
		expect(status(captainShell.processRef)).toBe("running");
		const kill = submitSessionStop(env.world.db, { kind: "kill", client_command_id: "cap_kill", requested_by: { kind: "user" }, now: env.world.tick() });
		expect(kill.kind).toBe("applied");
		expect(status(testerShell.processRef)).not.toBe("running");
		expect(status(captainShell.processRef)).not.toBe("running");
	});
});
