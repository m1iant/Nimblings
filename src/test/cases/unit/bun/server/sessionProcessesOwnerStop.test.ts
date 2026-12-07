import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	type AppServerContext,
	postShellProcessStopRoute,
	readOperationDetail,
} from "../../../../../server";
import { readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import {
	confirmShellProcessEndedCommand,
} from "../../../../../server/operations/operationShell";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import {
	cancelAgentSpawnNotifyChild,
	startTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import type {
	ManagedShellProcessSnapshot,
	ShellSupervisorStopResult,
} from "../../../../../tools";
import {
	addTeammate,
	addTurn,
	endChild,
	endShell,
	finishTurn,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// The Processes read says who started and who stopped every background object,
// the user can stop and settle what a Teammate started, and nothing here guesses at a process by its PID.

const CLOCK = "2030-01-01T00:00:00.000Z";

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

type Harness = {
	world: IdleWorld;
	context: AppServerContext;
	held: Set<string>;
	stopCalls: string[];
};

async function harness(start = CLOCK): Promise<Harness> {
	const world = await openIdleWorld(start);
	const held = new Set<string>();
	const stopCalls: string[] = [];
	const context: AppServerContext = {
		sessionId: world.db.session.session_id,
		db: world.db,
		shellProcessController: {
			snapshot: (processRef) => (held.has(processRef) ? snapshot(processRef) : undefined),
			heldProcessRefs: () => [...held],
			async stop({ processRef, signal }) {
				stopCalls.push(processRef);
				held.delete(processRef);
				return stopResult(processRef, signal);
			},
		},
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	};
	return { world, context, held, stopCalls };
}

function snapshot(processRef: string): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef,
		command: "run",
		status: "running",
		exit_code: null,
		signal: null,
		stdout: { text: "", bytes: 0, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: 4,
	};
}

function stopResult(processRef: string, signal: string | undefined): ShellSupervisorStopResult {
	return {
		process_ref: processRef,
		found: true,
		status: "stopped",
		stop_signal: signal ?? "SIGTERM",
		escalated: false,
		exit_code: null,
		signal: "SIGTERM",
		stdout: { text: "", bytes: 0, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: 3,
	};
}

function addCaptainTurn(world: IdleWorld, tag: string): string {
	const turnId = `turn_captain_${tag}`;
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_captain_${tag}`,
			conversation_id: "conversation_captain",
			item_kind: "user_input",
			text_body: `Captain work ${tag}.`,
			created_at: world.tick(),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: "conversation_captain",
			input_item_id: item.item_id,
			actor_id: "actor_captain",
			created_at: world.tick(),
		});
	});
	startTurn(world.db, turnId, world.tick());
	return turnId;
}

async function read(context: AppServerContext) {
	const result = await readSessionProcesses(context, 50);
	if (result.status !== "ok") throw new Error("expected ok");
	return result;
}

async function runtimeOf(context: AppServerContext, operationId: string) {
	const detail = await readOperationDetail(context, operationId);
	if (detail.status !== "ok" || detail.view.kind !== "shell" || !detail.view.process?.runtime) {
		throw new Error("expected a shell detail with a runtime block");
	}
	return detail.view.process.runtime;
}

function stopBody(id: string) {
	return {
		client_command_id: id,
		payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	};
}

function confirmInput(operationId: string, id: string) {
	return { operationId, clientCommandId: id, requestedBy: { actorId: "actor_captain" }, at: "2030-06-01T00:00:00.000Z" };
}

describe("Processes: who started it", () => {
	it("names the owner and the starting Turn of a Teammate's shell, a Captain shell and a Teammate's Nimbling", async () => {
		const { world, context, held } = await harness();
		const tester = addTeammate(world, "tester");
		const testerTurn = addTurn(world, tester, "own");
		const testerShell = startAsyncShell(world, testerTurn, "own");
		const captainTurn = addCaptainTurn(world, "own");
		const captainShell = startAsyncShell(world, captainTurn, "captainshell");
		held.add(testerShell.processRef);
		held.add(captainShell.processRef);
		const nimbling = spawnNotifyChild(world, tester, testerTurn, "mini");
		spawnChild(world, tester, testerTurn, "waiter", "foreground");

		const result = await read(context);
		const byRef = new Map(result.processes.map((process) => [process.process_ref, process]));
		expect(byRef.get(testerShell.processRef)).toMatchObject({
			owner: { kind: "teammate", teammate_id: "tester", label: "tester" },
			origin: { operation_id: testerShell.toolInvocationId, turn_id: testerTurn },
			state: "running",
			can_stop: true,
		});
		expect(byRef.get(testerShell.processRef)?.stopped_by).toBeUndefined();
		expect(byRef.get(captainShell.processRef)).toMatchObject({
			owner: { kind: "captain", label: "Captain" },
			origin: { operation_id: captainShell.toolInvocationId, turn_id: captainTurn },
		});
		// Only background spawns are background objects; the wait one is that call's own result.
		expect(result.agents).toHaveLength(1);
		expect(result.agents[0]).toMatchObject({
			agent_spawn_id: nimbling.agentSpawnId,
			child_turn_id: nimbling.childTurnId,
			kind: "nimbling",
			state: "queued",
			can_stop: true,
			owner: { kind: "teammate", teammate_id: "tester", label: "tester" },
			origin: { operation_id: nimbling.agentSpawnId, turn_id: testerTurn },
		});
		expect(result.agents[0]?.stopped_by).toBeUndefined();
	});

	it("keeps an ended Nimbling listed, without a stopped_by it never had (older data shows nothing)", async () => {
		const { world, context } = await harness();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "old");
		const finished = spawnNotifyChild(world, tester, turn, "done");
		const legacy = spawnNotifyChild(world, tester, turn, "legacy");
		endChild(world, finished.childTurnId);
		// A cancel written before stopped_by existed carries only the status.
		expect(cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: legacy.agentSpawnId, terminal_at: world.tick() })).toMatchObject({ kind: "cancelled" });

		const result = await read(context);
		const byId = new Map(result.agents.map((agent) => [agent.agent_spawn_id, agent]));
		expect(byId.get(finished.agentSpawnId)).toMatchObject({ state: "completed", can_stop: false });
		expect(byId.get(legacy.agentSpawnId)).toMatchObject({ state: "cancelled", can_stop: false });
		expect(byId.get(legacy.agentSpawnId)?.stopped_by).toBeUndefined();
		expect(byId.get(finished.agentSpawnId)?.stopped_by).toBeUndefined();
	});
});

describe("Processes: who stopped it", () => {
	it("records a page Stop of a Teammate's shell as the user's, in the list and in the detail alike", async () => {
		// The Stop route stamps with the real clock, so this world starts in the past.
		const { world, context, held } = await harness("2026-01-01T00:00:00.000Z");
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "page");
		const shell = startAsyncShell(world, turn, "page");
		held.add(shell.processRef);

		const stopped = await postShellProcessStopRoute(
			context,
			{ sessionId: context.sessionId, operationId: shell.toolInvocationId },
			stopBody("cmd_stop_teammate_shell"),
		);
		expect(stopped.body).toMatchObject({ status: "completed" });

		const [listed] = (await read(context)).processes;
		expect(listed).toMatchObject({
			process_ref: shell.processRef,
			state: "stopped",
			end_reason: "page_stop",
			owner: { kind: "teammate", teammate_id: "tester" },
			stopped_by: { kind: "user", label: "User", reason: "page_stop" },
		});
		expect(typeof listed?.stopped_by?.at).toBe("string");
		const detail = await runtimeOf(context, shell.toolInvocationId);
		expect(detail.stopped_by).toEqual(listed?.stopped_by);
	});

	it("tells a stop by the system from a stop by a person, and says nothing for a natural exit", async () => {
		const { world, context } = await harness();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "kinds");
		const closed = startAsyncShell(world, turn, "closed");
		const natural = startAsyncShell(world, turn, "natural");
		endShell(world, closed.processRef, { observation_kind: "stop_fence", cleanup_reason: "session_close" });
		endShell(world, natural.processRef);

		const byRef = new Map((await read(context)).processes.map((process) => [process.process_ref, process]));
		expect(byRef.get(closed.processRef)?.stopped_by).toMatchObject({ kind: "system", reason: "session_close" });
		expect(byRef.get(natural.processRef)?.stopped_by).toBeUndefined();
		expect(byRef.get(natural.processRef)).toMatchObject({ state: "exited" });
	});

	it("records who stopped a Nimbling: Captain through the spawn stop, the system when a larger thing ended it", async () => {
		const { world, context } = await harness();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "who");
		const bySystem = spawnNotifyChild(world, tester, turn, "bysystem");
		const byCaptain = spawnNotifyChild(world, tester, turn, "bycaptain");
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: bySystem.agentSpawnId, stopped_by: { kind: "system" }, terminal_at: world.tick() });
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: byCaptain.agentSpawnId, stopped_by: { kind: "captain" }, terminal_at: world.tick() });

		const byId = new Map((await read(context)).agents.map((agent) => [agent.agent_spawn_id, agent]));
		expect(byId.get(bySystem.agentSpawnId)).toMatchObject({ state: "cancelled", stopped_by: { kind: "system", label: "System" } });
		expect(byId.get(byCaptain.agentSpawnId)).toMatchObject({ state: "cancelled", stopped_by: { kind: "captain", label: "Captain" } });
		expect(typeof byId.get(byCaptain.agentSpawnId)?.stopped_by?.at).toBe("string");
		// The owner stays the Teammate that started it; whoever stopped it does not become the owner.
		expect(byId.get(byCaptain.agentSpawnId)?.owner).toMatchObject({ kind: "teammate", teammate_id: "tester" });
	});
});

describe("Processes: confirm that an unsettled process has ended", () => {
	async function unknownShell(h: Harness, tag: string) {
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, tag);
		const shell = startAsyncShell(h.world, turn, tag);
		finishTurn(h.world, turn, tester.conversationId);
		endShell(h.world, shell.processRef, { code: "process_loss_unknown" });
		deliverShellNotice(h.world, tester, tag, shell.toolInvocationId);
		return shell;
	}
	const busyOf = (h: Harness) => readTeammateIdleReports(h.context, ["tester"])[0];

	it("optionally confirms an unknown process: already idle, stopped by the user, no signal sent, same answer twice", async () => {
		const h = await harness();
		const shell = await unknownShell(h, "unk");
		expect((await read(h.context)).processes[0]).toMatchObject({ state: "unknown", can_stop: false, can_confirm_ended: true });
		// Unknown is information, so acknowledgement is not required to use the Teammate.
		expect(busyOf(h)).toMatchObject({ idle: true, reasons: [] });

		const first = await confirmShellProcessEndedCommand(h.context, confirmInput(shell.toolInvocationId, "cmd_confirm_1"));
		expect(first).toMatchObject({ status: "completed", command_type: "shell_process.confirm_ended" });
		const after = (await read(h.context)).processes[0];
		expect(after).toMatchObject({
			state: "stopped",
			end_reason: "user_confirmed_ended",
			can_stop: false,
			stopped_by: { kind: "user", label: "User", reason: "user_confirmed_ended" },
		});
		expect(after?.can_confirm_ended).toBeUndefined();
		expect(busyOf(h)).toMatchObject({ idle: true, reasons: [] });
		expect((await runtimeOf(h.context, shell.toolInvocationId)).stopped_by).toEqual(after?.stopped_by);

		const second = await confirmShellProcessEndedCommand(h.context, confirmInput(shell.toolInvocationId, "cmd_confirm_2"));
		expect(second).toMatchObject({ status: "already_applied" });
		const events = h.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed'").get() as { n: number };
		expect(events.n).toBe(1);
		expect(h.stopCalls).toEqual([]);
	});

	it("settles a stop_failed process the host still holds, without sending it any signal", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "sf");
		const shell = startAsyncShell(h.world, turn, "sf");
		finishTurn(h.world, turn, tester.conversationId);
		endShell(h.world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
		deliverShellNotice(h.world, tester, "sf", shell.toolInvocationId);
		h.held.add(shell.processRef);
		expect((await read(h.context)).processes[0]).toMatchObject({ state: "stop_failed", can_confirm_ended: true });
		expect(busyOf(h)?.reasons).toMatchObject([{ kind: "process_unsettled", state: "stop_failed" }]);

		const result = await confirmShellProcessEndedCommand(h.context, confirmInput(shell.toolInvocationId, "cmd_confirm_sf"));
		expect(result).toMatchObject({ status: "completed" });
		expect(busyOf(h)).toMatchObject({ idle: true });
		expect((await read(h.context)).processes[0]).toMatchObject({ state: "stopped", end_reason: "user_confirmed_ended", can_stop: false });
		expect(h.stopCalls).toEqual([]);
	});

	it("refuses every other state: running, exited, stopped, and a process that does not exist", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "other");
		const running = startAsyncShell(h.world, turn, "running");
		const exited = startAsyncShell(h.world, turn, "exited");
		const stopped = startAsyncShell(h.world, turn, "stopped");
		h.held.add(running.processRef);
		endShell(h.world, exited.processRef);
		endShell(h.world, stopped.processRef, { observation_kind: "stop_fence", cleanup_reason: "session_close" });

		for (const [name, shell] of [["running", running], ["exited", exited], ["stopped", stopped]] as const) {
			const result = await confirmShellProcessEndedCommand(h.context, confirmInput(shell.toolInvocationId, `cmd_confirm_${name}`));
			expect(result, name).toMatchObject({ status: "failed", error: { code: "shell_process_not_confirmable" } });
		}
		const missing = await confirmShellProcessEndedCommand(h.context, confirmInput("tool_invocation_missing", "cmd_confirm_missing"));
		expect(missing).toMatchObject({ status: "failed", error: { code: "shell_process_not_found" } });
		const rows = h.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed'").get() as { n: number };
		expect(rows.n).toBe(0);
		expect(h.stopCalls).toEqual([]);
		const states = new Map((await read(h.context)).processes.map((process) => [process.process_ref, process]));
		expect(states.get(running.processRef)?.can_confirm_ended).toBeUndefined();
		expect(states.get(exited.processRef)?.can_confirm_ended).toBeUndefined();
	});
});

describe("Processes: what a refused Flow Run names can be found and settled here", () => {
	it("lists every id the busy text of a Teammate names", async () => {
		const h = await harness();
		const tester = addTeammate(h.world, "tester");
		const turn = addTurn(h.world, tester, "block");
		const shell = startAsyncShell(h.world, turn, "block");
		const lost = startAsyncShell(h.world, turn, "lostblock");
		const nimbling = spawnNotifyChild(h.world, tester, turn, "block");
		finishTurn(h.world, turn, tester.conversationId);
		endShell(h.world, lost.processRef, { code: "process_loss_unknown" });
		h.held.add(shell.processRef);

		const report = readTeammateIdleReports(h.context, ["tester"])[0];
		expect(report?.idle).toBe(false);
		const result = await read(h.context);
		const processRefs = new Set(result.processes.map((process) => process.process_ref));
		const spawnIds = new Set(result.agents.map((agent) => agent.agent_spawn_id));
		for (const reason of report?.reasons ?? []) {
			if (reason.kind === "background_shell" || reason.kind === "process_unsettled") {
				expect(processRefs.has(reason.object_id), reason.object_id).toBe(true);
				expect(report?.text).toContain(reason.object_id);
			}
			if (reason.kind === "background_agent") {
				expect(spawnIds.has(reason.object_id), reason.object_id).toBe(true);
				expect(report?.text).toContain(reason.object_id);
			}
		}
		expect(report?.reasons.map((reason) => reason.object_id)).toEqual([shell.processRef, nimbling.agentSpawnId]);
		// Processes still exposes the lost process even though it no longer appears in Run blockers.
		expect(processRefs.has(lost.processRef)).toBe(true);
	});
});
