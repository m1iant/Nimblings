import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "../../../../../core";
import { makeScene, queueNotice, latestNoticeCommand } from "../../../../support/fixtures/storage/noticeRuleMatrix";

const interruptMutant = vi.hoisted(() => ({ forgetHold: false }));
vi.mock("../../../../../storage/conversations/conversationInterruptNoticePolicy", async original => {
	const actual = await original<typeof import("../../../../../storage/conversations/conversationInterruptNoticePolicy")>();
	return { ...actual,
		readNoticeCommandInterruptBlockSync: (...args: Parameters<typeof actual.readNoticeCommandInterruptBlockSync>) => interruptMutant.forgetHold ? undefined : actual.readNoticeCommandInterruptBlockSync(...args),
		readRuntimeNoticeInterruptBlockSync: (...args: Parameters<typeof actual.readRuntimeNoticeInterruptBlockSync>) => interruptMutant.forgetHold ? undefined : actual.readRuntimeNoticeInterruptBlockSync(...args),
		readNoticeSourceInterruptBlockSync: (...args: Parameters<typeof actual.readNoticeSourceInterruptBlockSync>) => interruptMutant.forgetHold ? undefined : actual.readNoticeSourceInterruptBlockSync(...args),
	};
});

import { cancelAgentSpawnNotifyChild, readTeammateBusyReasonsSync, recoverSessionStartup, startTurn, submitCommand, terminalizeTurn, TURN_STOPPED_BY_ANCESTOR, type TeammateBusyReason, type TeammateIdleRuntime } from "../../../../../storage";
import {
	addTeammate,
	addTurn,
	askUser,
	deliverNotice,
	endChild,
	endShell,
	finishTurn,
	openIdleWorld,
	pauseTurn,
	queueChatMessage,
	shellExitNoticeId,
	spawnChild,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// The one read-only "is this Teammate idle" fact. Every case builds its facts with
// the real storage writers; the table has one row per busy reason, an idle baseline, the exemptions and completeness.

const noHost: TeammateIdleRuntime = { heldProcessRefs: new Set() };

function reasonsOf(world: IdleWorld, teammate: TeammateHandle | string, runtime: TeammateIdleRuntime = noHost): TeammateBusyReason[] {
	const id = typeof teammate === "string" ? teammate : teammate.teammateId;
	return readTeammateBusyReasonsSync(world.db, [id], runtime).get(id) ?? [];
}
const kinds = (reasons: TeammateBusyReason[]) => reasons.map((reason) => reason.kind);

describe("behavior 6: Interrupt-held sources contribute no notice busy reason", () => {
	for (const state of ["stop_failed", "unknown"] as const) it(`${state}: Interrupt leaves a held process busy but a restart loss is information only`, async () => {
		const scene = await makeScene("background_shell", "teammate"), { world, owner } = scene;
		expect(submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt_unsettled",
			conversation_id: owner.conversationId, expected_turn_id: scene.caller, now: world.tick() }).kind).toBe("accepted");
		endShell(world, "process_shell", state === "stop_failed" ? { code: "shell_stop_requested", observation_kind: "stop_fence" } : { code: "process_loss_unknown" });
		expect(reasonsOf(world, owner, { heldProcessRefs: new Set(state === "stop_failed" ? ["process_shell"] : []) })).toEqual(state === "unknown" ? [] : [{
			kind: "process_unsettled", object_id: "process_shell", state,
			operation_id: (world.db.sqlite.prepare("SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?").get("process_shell") as { origin_tool_invocation_id: string }).origin_tool_invocation_id,
			description: state === "stop_failed" ? "Shell process process_shell was asked to stop but the host still holds it (stop_failed)."
				: "Shell process process_shell has an ending that was never confirmed (unknown).",
		}]);
	});
	for (const source of ["background_shell", "spawn", "reminder"] as const) it(`${source}: owed and queued notices stay held, while unrelated busy work remains exact`, async () => {
		const scene = await makeScene(source, "teammate"), { world, owner } = scene;
		expect(submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "hold_old_notice",
			conversation_id: owner.conversationId, expected_turn_id: scene.caller, now: world.tick() }).kind).toBe("accepted");
		if (source !== "reminder") expect(kinds(reasonsOf(world, owner))).toEqual([source === "spawn" ? "background_agent" : "background_shell"]);
		scene.end();
		expect.soft(reasonsOf(world, owner), "I-held owed sources must not reserve the Teammate").toEqual([]);
		interruptMutant.forgetHold = true;
		try { expect(kinds(reasonsOf(world, owner))).toEqual(["notice_owed"]); }
		finally { interruptMutant.forgetHold = false; }
		queueNotice(scene);
		const notice = latestNoticeCommand(scene);
		expect.soft(reasonsOf(world, owner), "a retained queued delivery is still not busy").toEqual([]);
		interruptMutant.forgetHold = true;
		try { expect(reasonsOf(world, owner).map(reason => [reason.kind, reason.object_id])).toEqual([["queued_command", notice.command_id]]); }
		finally { interruptMutant.forgetHold = false; }
		const user = queueChatMessage(world, owner, "real_queued_message");
		expect.soft(reasonsOf(world, owner).map(reason => [reason.kind, reason.object_id])).toEqual([["queued_command", user]]);
	});
});

type Row = {
	name: string;
	/** Builds the situation and returns what the single expected reason points at. */
	build: (world: IdleWorld, tester: TeammateHandle) => {
		kind: TeammateBusyReason["kind"]; object_id: string; state?: string; mentions?: string[]; runtime?: TeammateIdleRuntime;
		/** Reasons the same situation also has: a background command that ended owes its exit notice until it is delivered. */
		also?: Array<TeammateBusyReason["kind"]>;
	};
};

const rows: Row[] = [
	{
		name: "a Turn that is running",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "running");
			return { kind: "turn_running", object_id: turn, state: "running", mentions: [turn] };
		},
	},
	{
		name: "a Turn waiting for a tool",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "tooling");
			startTool(world, turn, "tooling", "tool:test", { x: 1 });
			return { kind: "turn_running", object_id: turn, state: "waiting_tool" };
		},
	},
	{
		name: "a Turn waiting for an agent it spawned and waits for",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "waiting_agent");
			// A wait-mode spawn: the parent Turn waits for the child round.
			spawnChild(world, tester, turn, "wait_child", "foreground");
			return { kind: "turn_running", object_id: turn, state: "waiting_agent" };
		},
	},
	{
		name: "a Turn that is pausing",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "pausing");
			startUnansweredModelCall(world, turn, "pausing_model");
			expect(pauseTurn(world, turn)).toBe("pausing");
			return { kind: "turn_running", object_id: turn, state: "pausing" };
		},
	},
	{
		name: "a Turn that is paused",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "paused");
			askUser(world, turn, "paused");
			expect(pauseTurn(world, turn)).toBe("paused");
			return { kind: "turn_paused", object_id: turn, state: "paused" };
		},
	},
	{
		name: "a Turn waiting for the user's answer",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "asking");
			askUser(world, turn, "asking");
			return { kind: "turn_waiting_input", object_id: turn, state: "waiting_input", mentions: [turn] };
		},
	},
	{
		name: "a queued Turn that has not started (a task spawned onto a busy Teammate)",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "queued", { start: false });
			return { kind: "queued_turn", object_id: turn, state: "queued" };
		},
	},
	{
		name: "an accepted chat message no Turn was made from yet",
		build: (world, tester) => {
			const command = queueChatMessage(world, tester, "chat");
			return { kind: "queued_command", object_id: command, state: "ainode.send_message", mentions: [command] };
		},
	},
	{
		name: "a background shell process that is still running, after its Turn ended",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "shell_running");
			const shell = startAsyncShell(world, turn, "shell_running");
			finishTurn(world, turn, tester.conversationId);
			return { kind: "background_shell", object_id: shell.processRef, state: "running", mentions: [shell.processRef, shell.toolInvocationId] };
		},
	},
	{
		name: "a background shell that is still running",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "shell_notify");
			const shell = startAsyncShell(world, turn, "shell_notify");
			finishTurn(world, turn, tester.conversationId);
			return { kind: "background_shell", object_id: shell.processRef, state: "running" };
		},
	},
	{
		name: "a background Nimbling round that is still running",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "nimbling_running");
			const spawn = spawnNotifyChild(world, tester, turn, "nimbling_running");
			finishTurn(world, turn, tester.conversationId);
			return { kind: "background_agent", object_id: spawn.agentSpawnId, state: "queued", mentions: [spawn.agentSpawnId, spawn.childTurnId, "Nimbling"] };
		},
	},
	{
		name: "a background Nimbling round that ended and whose result was not delivered",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "nimbling_owed");
			const spawn = spawnNotifyChild(world, tester, turn, "nimbling_owed");
			finishTurn(world, turn, tester.conversationId);
			endChild(world, spawn.childTurnId);
			return { kind: "notice_owed", object_id: spawn.agentSpawnId, state: "agent_spawn", mentions: [spawn.agentSpawnId] };
		},
	},
	{
		name: "an ended background shell whose exit notice was not delivered",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "shell_owed");
			const shell = startAsyncShell(world, turn, "shell_owed");
			finishTurn(world, turn, tester.conversationId);
			const noticeId = shellExitNoticeId(shell.toolInvocationId);
			endShell(world, shell.processRef);
			return { kind: "notice_owed", object_id: noticeId, state: "shell_exit", mentions: [shell.processRef, noticeId] };
		},
	},
	{
		name: "a process whose Stop the host still holds (stop_failed)",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "stop_failed");
			const shell = startAsyncShell(world, turn, "stop_failed");
			finishTurn(world, turn, tester.conversationId);
			endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
			return { kind: "process_unsettled", object_id: shell.processRef, state: "stop_failed", mentions: [shell.processRef], runtime: { heldProcessRefs: new Set([shell.processRef]) }, also: ["notice_owed"] };
		},
	},
	{
		name: "an old Stop notice whose unknown process no longer reserves the Teammate",
		build: (world, tester) => {
			const turn = addTurn(world, tester, "old_stop");
			const shell = startAsyncShell(world, turn, "old_stop");
			finishTurn(world, turn, tester.conversationId);
			endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
			// Only recovery-written loss notices are exempt; this original Stop notice remains owed.
			return { kind: "notice_owed", object_id: shellExitNoticeId(shell.toolInvocationId), state: "shell_exit", runtime: { heldProcessRefs: new Set() } };
		},
	},
];

describe("Teammate idle fact reader", () => {
	it.each<JsonObject>([
		{ code: "shell_stop_requested" },
		{ observation_kind: "stop_fence", cleanup_reason: "session_kill" },
		{ code: "ancestor_interrupted" },
	])("keeps a held Stop fence busy, including unfinished Kill (%j)", async diagnostics => {
		const world = await openIdleWorld(), tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "held_fence"), shell = startAsyncShell(world, turn, "held_fence");
		finishTurn(world, turn, tester.conversationId); endShell(world, shell.processRef, diagnostics);
		expect(reasonsOf(world, tester, { heldProcessRefs: new Set([shell.processRef]) })
			.filter(reason => reason.kind === "process_unsettled")).toMatchObject([{object_id:shell.processRef,state:"stop_failed"}]);
	});
	it("reports a Teammate with nothing open as idle (absent from the result)", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
		// Work that is completely over leaves it idle too: an ended Turn, a finished shell, a delivered round.
		const turn = addTurn(world, tester, "done");
		const shell = startAsyncShell(world, turn, "done");
		const spawn = spawnNotifyChild(world, tester, turn, "done");
		endShell(world, shell.processRef);
		endChild(world, spawn.childTurnId);
		deliverNotice(world, turn, spawn.agentSpawnId);
		finishTurn(world, turn, tester.conversationId);
		deliverShellNotice(world, tester, "done", shell.toolInvocationId);
		expect(reasonsOf(world, tester)).toEqual([]);
	});

	it.each(rows)("returns exactly one reason for $name", async ({ build }) => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const expected = build(world, tester);
		const reasons = reasonsOf(world, tester, expected.runtime ?? noHost);
		expect(kinds(reasons).sort()).toEqual([expected.kind, ...(expected.also ?? [])].sort());
		const main = reasons.find((reason) => reason.kind === expected.kind);
		expect(main).toMatchObject({ kind: expected.kind, object_id: expected.object_id, ...(expected.state ? { state: expected.state } : {}) });
		for (const text of expected.mentions ?? []) expect(main?.description).toContain(text);
	});

	it("does not call a stop_failed process unsettled once the host no longer holds it and the host has not restarted since", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "released");
		const shell = startAsyncShell(world, turn, "released");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
		deliverShellNotice(world, tester, "released", shell.toolInvocationId);
		expect(reasonsOf(world, tester, { heldProcessRefs: new Set() })).toEqual([]);
	});

	it.each([
		["flow_terminal"], ["turn_interrupted"], ["recovery_cancel"],
	])("does not owe a notice for a shell the runtime ended as a side effect (%s)", async (cleanupReason) => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "side_effect");
		const shell = startAsyncShell(world, turn, "side_effect");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { cleanup_reason: cleanupReason });
		expect(reasonsOf(world, tester)).toEqual([]);
	});

	it("a shell ended by a confirmed host close informs the caller without reserving its Teammate", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "host_close");
		const shell = startAsyncShell(world, turn, "host_close");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { cleanup_reason: "session_close" });
		// A host close, like restart-interrupted background agents, must not reserve the Teammate.
		expect(reasonsOf(world, tester)).toEqual([]);
	});

	it("does not owe the result of a round that was stopped together with its failed caller", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "stopped_together");
		const spawn = spawnNotifyChild(world, tester, turn, "stopped_together");
		// The runtime ends the round together with the scope above it (the ancestor mark), and the caller Turn fails: no result to report.
		startTurn(world.db, spawn.childTurnId, world.tick());
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: spawn.agentSpawnId, terminal_at: world.tick(), stopped_by: TURN_STOPPED_BY_ANCESTOR });
		terminalizeTurn(world.db, { turn_id: turn, status: "failed", terminal_at: world.tick() });
		expect(reasonsOf(world, tester)).toEqual([]);
	});

	it("does not call the Teammate busy for an ended Turn, a delivered notice or another Teammate's work", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const builder = addTeammate(world, "builder");
		const builderTurn = addTurn(world, builder, "builder_running");
		startAsyncShell(world, builderTurn, "builder_shell");
		expect(reasonsOf(world, tester)).toEqual([]);
		expect(kinds(reasonsOf(world, builder))).toEqual(["turn_running", "background_shell"]);
	});

	it("lists every reason, none cut short, ordered by kind then id", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const asking = addTurn(world, tester, "everything");
		const queuedTurn = addTurn(world, tester, "everything_next", { start: false });
		const shell = startAsyncShell(world, asking, "everything_a");
		const shellStopFailed = startAsyncShell(world, asking, "everything_b");
		const lost = startAsyncShell(world, asking, "everything_c");
		const nimbling = spawnNotifyChild(world, tester, asking, "everything_run");
		const owedNimbling = spawnNotifyChild(world, tester, asking, "everything_owed");
		endChild(world, owedNimbling.childTurnId);
		endShell(world, shellStopFailed.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
		endShell(world, lost.processRef, { code: "process_loss_unknown" });
		const command = queueChatMessage(world, tester, "everything_chat");
		const question = askUser(world, asking, "everything");
		expect(question).toBeTruthy();

		const reasons = reasonsOf(world, tester, { heldProcessRefs: new Set([shellStopFailed.processRef]) });
		expect(reasons.map((reason) => [reason.kind, reason.object_id])).toEqual([
			["turn_waiting_input", asking],
			["queued_turn", queuedTurn],
			["queued_command", command],
			["background_shell", shell.processRef],
			["background_agent", nimbling.agentSpawnId],
			["notice_owed", shellExitNoticeId(shellStopFailed.toolInvocationId)],
			["notice_owed", owedNimbling.agentSpawnId],
			["process_unsettled", shellStopFailed.processRef],
		]);
		for (const reason of reasons) expect(reason.description).toContain(reason.object_id);
	});

	it("answers several Teammates at once, reports only the busy ones and a repeated id once", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		addTeammate(world, "builder");
		const turn = addTurn(world, tester, "batch");
		const result = readTeammateBusyReasonsSync(world.db, ["tester", "builder", "tester", "nobody"], noHost);
		expect([...result.keys()]).toEqual(["tester"]);
		expect(result.get("tester")).toMatchObject([{ kind: "turn_running", object_id: turn }]);
	});

	it("does not check a Nimbling or an anonymous Teammate: only the Teammate that launched them is busy", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "launcher");
		const spawn = spawnNotifyChild(world, tester, turn, "helper");
		finishTurn(world, turn, tester.conversationId);
		// The Nimbling's own Turn is queued, yet asking about its ids (actor, conversation, Turn) finds nothing: it has no Teammate id.
		const nimblingIds = ["actor_nimbling_helper", "conversation_nimbling_helper", spawn.childTurnId];
		expect(readTeammateBusyReasonsSync(world.db, nimblingIds, noHost).size).toBe(0);
		// Its work is counted against the Teammate that launched it.
		expect(reasonsOf(world, tester)).toMatchObject([{ kind: "background_agent", object_id: spawn.agentSpawnId }]);
		// A Turn of an ordinary (anonymous) Actor, such as a graph AINode without a Teammate, is not any Teammate's.
		expect(readTeammateBusyReasonsSync(world.db, ["anonymous", "actor_captain"], noHost).size).toBe(0);
	});

	// S9 review C1: a direct chat Turn a restart cut off waits for the user's Resume; until then the Teammate is not idle.
	it("is busy with resume_pending for a direct chat Turn that a restart cut off, until the Resume's Turn has ended", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "cut_off");
		startUnansweredModelCall(world, turn, "cut_off");
		recoverSessionStartup({ db: world.db, now: () => world.tick() });
		const reasons = reasonsOf(world, tester);
		expect(reasons.map((reason) => [reason.kind, reason.object_id, reason.state])).toEqual([["resume_pending", turn, "interrupted"]]);
		expect(reasons[0]?.description).toContain(turn);
		expect(reasons[0]?.description).toContain("Resume");
		// A Turn of another Teammate is not touched, and the Resume's Turn then holds the Teammate as any Turn does.
		addTeammate(world, "other");
		expect(reasonsOf(world, "other")).toEqual([]);
		const resumed = submitCommand(world.db, { client_command_id: "resume_cut_off", command_type: "turn.retry_interrupted", conversation_id: tester.conversationId, turn_id: turn, now: world.tick() });
		expect(resumed.kind).toBe("accepted");
		expect(kinds(reasonsOf(world, tester))).toEqual(["queued_turn"]);
		const retryTurn = (resumed as { command: { applied_turn_id: string } }).command.applied_turn_id;
		startTurn(world.db, retryTurn, world.tick());
		finishTurn(world, retryTurn, tester.conversationId);
		expect(reasonsOf(world, tester)).toEqual([]);
	});

	it("is read-only: reading changes no table", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "readonly");
		startAsyncShell(world, turn, "readonly");
		const count = () => (world.db.sqlite.prepare("SELECT (SELECT COUNT(*) FROM events) + (SELECT COUNT(*) FROM turns) + (SELECT COUNT(*) FROM operations) AS n").get() as { n: number }).n;
		const before = count();
		readTeammateBusyReasonsSync(world.db, ["tester"], noHost);
		expect(count()).toBe(before);
	});
});
