import { describe, expect, it } from "vitest";

import { deliverTeammateAgentSpawnNotices, deliverCaptainSpawnNotices } from "../../../../../execution";
import {
	cancelAgentSpawnNotifyChild,
	applyQueuedCommand,
	readTeammateBusyReasonsSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	recoverSessionStartup,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { submitTurnInterruptCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	finishTurn,
	openIdleWorld,
	spawnChild,
	spawnNotifyChild,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// A notify round that ends because a larger scope above it ended (an ancestor
// Stop, such as Send now) says so in its `turn.terminal` event (`stopped_by: {kind: "system", reason: "ancestor"}`) and reports
// nothing. Every other end of a round is reported to its caller, a restart's interruption included, whatever became of the caller.
// Facts come from the product's writers; the clock is in 2030.

const START = "2030-01-01T00:00:00.000Z";
const noHost = { heldProcessRefs: new Set<string>() };
const AFTER_RESTART = "2030-02-01T00:00:00.000Z";

const terminalPayload = (world: IdleWorld, turnId: string) =>
	JSON.parse((world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=? ORDER BY event_seq DESC").get(turnId) as { payload_json: string }).payload_json) as Record<string, unknown>;
const status = (world: IdleWorld, turnId: string) => (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;

function stopLocally(world: IdleWorld, handle: TeammateHandle, turnId: string): void {
	const result = submitCommand(world.db, { client_command_id: `interrupt_${turnId}`, command_type: "conversation.interrupt", conversation_id: handle.conversationId, expected_turn_id: turnId, now: world.tick() });
	expect(result.kind).toBe("accepted");
}

/** The round is working (a model call that has not answered), so a restart has something to interrupt. */
function startWorking(world: IdleWorld, childTurnId: string, tag: string): void {
	startTurn(world.db, childTurnId, world.tick());
	startUnansweredModelCall(world, childTurnId, tag);
}

/** The caller's Turn started a notify Nimbling (running) and is stopped on its own; the Nimbling goes on. */
async function callerStoppedNimblingRuns(handle: "captain" | "teammate") {
	const world = await openIdleWorld(START);
	const owner = handle === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
	const turn = addTurn(world, owner, "caller");
	const nimbling = spawnNotifyChild(world, owner, turn, "bg");
	startWorking(world, nimbling.childTurnId, "bg_call");
	stopLocally(world, owner, turn);
	expect(["cancelled", "interrupted"]).toContain(status(world, turn));
	expect(status(world, nimbling.childTurnId)).toBe("running");
	return { world, owner, turn, nimbling };
}

describe("a round interrupted by a host restart after its caller was stopped on its own", () => {
	it("is reported to Captain", async () => {
		const { world, nimbling } = await callerStoppedNimblingRuns("captain");
		recoverSessionStartup({ db: world.db, now: () => AFTER_RESTART });
		expect(status(world, nimbling.childTurnId)).toBe("interrupted");
		// Recovery is nobody's Stop of a larger scope: the terminal event carries the host restart mark, not the ancestor mark.
		expect(terminalPayload(world, nimbling.childTurnId)).toEqual({ status: "interrupted", stopped_by: { kind: "system", reason: "host_restart" } });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		expect(deliverCaptainSpawnNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
		expect(world.db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'agent_spawn_notice_%'").all()).toEqual([{ client_command_id: `agent_spawn_notice_${nimbling.agentSpawnId}` }]);
	});

	it("is reported to the Teammate, with its notice retained but not busy until a real input reopens it", async () => {
		const { world, owner, nimbling } = await callerStoppedNimblingRuns("teammate");
		recoverSessionStartup({ db: world.db, now: () => AFTER_RESTART });
		expect(status(world, nimbling.childTurnId)).toBe("interrupted");
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		// 1e798d22: Interrupt-held notices stay owed but do not block a Run.
		// Preserve the reporting check, then prove a real input releases the hold.
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester") ?? []).toEqual([]);
		expect(deliverTeammateAgentSpawnNotices(world.db, world.tick())).toEqual([owner.conversationId]);
		expect(world.db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'agent_spawn_notice_%'").all()).toEqual([
			{ client_command_id: `agent_spawn_notice_${nimbling.agentSpawnId}` },
		]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester") ?? []).toEqual([]);
		const message = submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: "reopen_teammate",
			conversation_id: owner.conversationId, input: { text: "Report the ended task." }, now: world.tick() });
		if (message.kind !== "accepted") throw new Error(JSON.stringify(message));
		expect(applyQueuedCommand(world.db, message.command.command_id, { turn_id: "teammate_reopened" }, world.tick()).status).toBe("applied");
		startTurn(world.db, "teammate_reopened", world.tick());
		finishTurn(world, "teammate_reopened", owner.conversationId);
		const noticeCommand = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id=?")
			.get(`agent_spawn_notice_${nimbling.agentSpawnId}`) as { command_id: string };
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester") ?? []).toContainEqual(
			expect.objectContaining({ kind: "queued_command", object_id: noticeCommand.command_id }),
		);
	});
});

describe("a round the runtime ends together with its caller's whole scope", () => {
	it("Send now writes the ancestor mark on the Nimbling's end, and Captain is told nothing about it", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_sendnow");
		const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, turn, "bg_sendnow");
		startTurn(world.db, nimbling.childTurnId, world.tick());
		const result = submitTurnInterruptCommand(world.db, {
			client_command_id: "replace_interrupt", conversation_id: "conversation_captain", expected_turn_id: turn,
			input_content: { parts: [{ type: "text" as const, text: "Replacement" }] }, now: world.tick(),
		}, { runtimeAvailable: true });
		expect(JSON.stringify(result)).toContain("accepted");
		expect(status(world, nimbling.childTurnId)).toBe("interrupted");
		expect(terminalPayload(world, nimbling.childTurnId)).toEqual({ status: "interrupted", stopped_by: { kind: "system", reason: "ancestor" } });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
		expect(deliverCaptainSpawnNotices(world.db, world.tick())).toEqual([]);
	});

	it("Send now also marks a round the Turn waits for, and a Stop of one Nimbling records who stopped it", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_waits");
		const waited = spawnChild(world, CAPTAIN_HANDLE, turn, "waited", "foreground");
		startTurn(world.db, waited.childTurnId, world.tick());
		submitTurnInterruptCommand(world.db, {
			client_command_id: "replace_waits", conversation_id: "conversation_captain", expected_turn_id: turn,
			input_content: { parts: [{ type: "text" as const, text: "Replacement" }] }, now: world.tick(),
		}, { runtimeAvailable: true });
		expect(terminalPayload(world, waited.childTurnId)).toMatchObject({ stopped_by: { kind: "system", reason: "ancestor" } });

		const tester = addTeammate(world, "tester");
		const callerTurn = addTurn(world, tester, "outer");
		const nimbling = spawnNotifyChild(world, tester, callerTurn, "mid");
		startTurn(world.db, nimbling.childTurnId, world.tick());
		expect(cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: nimbling.agentSpawnId, terminal_at: world.tick(), stopped_by: { kind: "user" } }).kind).toBe("cancelled");
		expect(terminalPayload(world, nimbling.childTurnId)).toEqual({ status: "cancelled", stopped_by: { kind: "user" } });
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, callerTurn).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("an end by the runtime without the ancestor mark is reported, even when the caller failed", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "failing_caller");
		const nimbling = spawnNotifyChild(world, tester, turn, "plain_system");
		startTurn(world.db, nimbling.childTurnId, world.tick());
		terminalizeTurn(world.db, { turn_id: turn, status: "failed", terminal_at: world.tick() });
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: nimbling.agentSpawnId, terminal_at: world.tick(), stopped_by: { kind: "system" } });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});
});
