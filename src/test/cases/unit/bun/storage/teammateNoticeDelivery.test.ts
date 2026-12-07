import { describe, expect, it } from "vitest";

import { agentSpawnNoticeText, deliverAgentSpawnNoticesForTurn, deliverTeammateAgentSpawnNotices, deliverTeammateRuntimeNotices, deliverCaptainSpawnNotices, deliverCaptainRuntimeNotices, renderRuntimeNotice } from "../../../../../execution";
import {
	TEAMMATE_NOTICE_TURN_LIMIT,
	cancelAgentSpawnNotifyChild,
	applyIdleConversationQueuedSends,
	applyQueuedCommand,
	readTeammateBusyReasonsSync,
	readTeammateNoticeTurnBudgetSync,
	readCommandByIdSync,
	readCommandQueueStateSync,
	readSessionExecutionStateSync,
	deliverNoticeSourcesAsInputBatch,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	startTurn,
	submitCommand,
	submitNoticeInputOwned,
	submitQueueGuideCommand,
	submitQueueManagementCommand,
	terminalizeTurn,
	TURN_STOPPED_BY_ANCESTOR,
} from "../../../../../storage";
import { readFlowRunAdmissionBlock } from "../../../../../storage/agents/teammateRunAdmission";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { submitSessionStop } from "../../../../../storage/sessions/sessionStopFactOwner";
import {
	addTeammate,
	addTurn,
	endShell,
	endChild,
	finishTurn,
	openIdleWorld,
	spawnNotifyChild,
	startAsyncShell,
	CAPTAIN_HANDLE,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// The result of a background Nimbling reaches the Teammate that started it. A running
// Turn gets it before its next model request; an ended Turn gets a queued notice input in the Teammate's own conversation
// queue (the one user chat uses). A Teammate has at most 24 automatic notice Turns after the last real input to it. Every
// case builds its facts with the real storage writers and a far-future clock.

const START = "2030-01-01T00:00:00.000Z";
const noHost = { heldProcessRefs: new Set<string>() };

/** A Teammate Turn that started `count` background Nimblings and ended; none of the Nimblings has ended yet. */
function launch(world: IdleWorld, teammate: TeammateHandle, tag: string, count: number) {
	const turnId = addTurn(world, teammate, tag);
	const spawns = Array.from({ length: count }, (_, index) => spawnNotifyChild(world, teammate, turnId, `${tag}_${index}`));
	finishTurn(world, turnId, teammate.conversationId);
	return { turnId, spawns };
}

const deliver = (world: IdleWorld) => deliverTeammateAgentSpawnNotices(world.db, world.tick());

function commandOf(world: IdleWorld, agentSpawnId: string) {
	return world.db.sqlite.prepare(`SELECT command.command_id, command.command_type, command.status, command.queue_scope, command.queue_seq, command.input_item_id, command.client_command_id
		FROM commands command JOIN agent_spawn_deliveries delivery ON delivery.item_id=command.input_item_id
		WHERE delivery.agent_spawn_id=? ORDER BY delivery.delivery_id DESC LIMIT 1`)
		.get(agentSpawnId) as
		{ command_id: string; command_type: string; status: string; queue_scope: string; queue_seq: number; input_item_id: string; client_command_id: string } | null;
}

/** Applies the queue head of the Teammate's conversation, runs that Turn to its end, and returns its id (none when nothing was applied). */
function runQueued(world: IdleWorld, outcome: "completed" | "interrupted" = "completed"): string | undefined {
	const [applied] = applyIdleConversationQueuedSends(world.db, { now: world.tick() });
	if (!applied?.applied_turn_id) return undefined;
	startTurn(world.db, applied.applied_turn_id, world.tick());
	if (outcome === "completed") {
		const conversation = world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(applied.applied_turn_id) as { conversation_id: string };
		finishTurn(world, applied.applied_turn_id, conversation.conversation_id);
	} else terminalizeTurn(world.db, { turn_id: applied.applied_turn_id, status: "interrupted", terminal_at: world.tick() });
	return applied.applied_turn_id;
}

describe("shared queued Agent notice batch", () => {
	async function mixed(owner: "captain" | "teammate") {
		const world = await openIdleWorld(START);
		const handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
		const caller = addTurn(world, handle, "mixed_caller");
		const children = ["first", "second"].map(name => spawnNotifyChild(world, handle, caller, name));
		const shell = startAsyncShell(world, caller, "mixed_shell");
		finishTurn(world, caller, handle.conversationId);
		endChild(world, children[1]!.childTurnId);
		endShell(world, shell.processRef);
		endChild(world, children[0]!.childTurnId);
		const spawns = readUndeliveredAgentSpawnNoticesForQueueSync(world.db, owner);
		const [command] = readUndeliveredRuntimeNoticesForQueueSync(world.db, owner);
		const at = world.tick();
		const text = [
			`Source: background Agent ${spawns[0]!.agent_spawn_id}\n${agentSpawnNoticeText(world.db, spawns[0]!)}`,
			`Source: background command ${shell.processRef}\n${renderRuntimeNotice(command!, at)}`,
			`Source: background Agent ${spawns[1]!.agent_spawn_id}\n${agentSpawnNoticeText(world.db, spawns[1]!)}`,
		].join("\n\n");
		const deliverAll = () => {
			(owner === "captain" ? deliverCaptainSpawnNotices : deliverTeammateAgentSpawnNotices)(world.db, at);
			(owner === "captain" ? deliverCaptainRuntimeNotices : deliverTeammateRuntimeNotices)(world.db, at);
		};
		const queued = () => readCommandQueueStateSync(world.db, `conversation:${handle.conversationId}`).ordered_command_ids;
		const item = (commandId: string) => readCommandByIdSync(world.db, commandId)!.input_item_id!;
		const body = (itemId: string) => (world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(itemId) as { text_body: string }).text_body;
		return { world, handle, children, shell: command!, spawns, deliverAll, queued, item, body, text };
	}

	for (const owner of ["captain", "teammate"] as const) {
		it(`${owner}: two ended Agents and one command share one ordered input, Turn and budget place`, async () => {
			const scene = await mixed(owner);
			scene.deliverAll();
			expect(scene.queued()).toHaveLength(1);
			const id = scene.queued()[0]!, carrier = scene.item(id);
			expect(scene.body(carrier)).toBe(scene.text);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries ORDER BY delivery_id").all()).toEqual([{ item_id: carrier }, { item_id: carrier }]);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").all()).toEqual([{ item_id: carrier }]);
			scene.deliverAll();
			expect(scene.queued()).toEqual([id]);
			expect(applyQueuedCommand(scene.world.db, id, { turn_id: "mixed_notice_turn" }, scene.world.tick()).status).toBe("applied");
			expect(scene.world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE input_item_id=?").all(carrier)).toEqual([{ turn_id: "mixed_notice_turn" }]);
			if (owner === "teammate") expect(readTeammateNoticeTurnBudgetSync(scene.world.db, scene.handle.conversationId).used).toBe(1);
		});

		it(`${owner}: a single Agent keeps its exact original text and command ID`, async () => {
			const world = await openIdleWorld(START), handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
			const { spawns } = launch(world, handle, "single_agent", 1);
			endChild(world, spawns[0]!.childTurnId);
			const [notice] = readUndeliveredAgentSpawnNoticesForQueueSync(world.db, owner);
			const expected = agentSpawnNoticeText(world.db, notice!);
			(owner === "captain" ? deliverCaptainSpawnNotices : deliverTeammateAgentSpawnNotices)(world.db, world.tick());
			const command = commandOf(world, spawns[0]!.agentSpawnId)!;
			expect(command.client_command_id).toBe(`agent_spawn_notice_${spawns[0]!.agentSpawnId}`);
			expect(world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(command.input_item_id)).toEqual({ text_body: expected });
		});

		it(`${owner}: a failed notice Turn redelivers the whole mixed carrier once`, async () => {
			const scene = await mixed(owner);
			scene.deliverAll();
			expect(scene.queued()).toHaveLength(1);
			const first = scene.queued()[0]!, oldItem = scene.item(first);
			expect(applyQueuedCommand(scene.world.db, first, { turn_id: "mixed_failed_turn" }, scene.world.tick()).status).toBe("applied");
			startTurn(scene.world.db, "mixed_failed_turn", scene.world.tick());
			terminalizeTurn(scene.world.db, { turn_id: "mixed_failed_turn", status: "failed", terminal_at: scene.world.tick() });
			scene.deliverAll();
			expect(scene.queued()).toHaveLength(1);
			const next = scene.queued()[0]!, newItem = scene.item(next);
			expect(next).not.toBe(first); expect(newItem).not.toBe(oldItem);
			expect(scene.body(newItem)).toBe(scene.body(oldItem));
			expect(scene.world.db.sqlite.prepare("SELECT item_id,COUNT(*) AS n FROM agent_spawn_deliveries GROUP BY item_id ORDER BY MIN(delivery_id)").all()).toEqual([{ item_id: oldItem, n: 2 }, { item_id: newItem, n: 2 }]);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all()).toEqual([{ item_id: oldItem }, { item_id: newItem }]);
			if (owner === "teammate") expect(readTeammateNoticeTurnBudgetSync(scene.world.db, scene.handle.conversationId).used).toBe(2);
		});

		it(`${owner}: Guide converts the whole shared input and keeps every source delivered`, async () => {
			const scene = await mixed(owner);
			scene.deliverAll();
			const commandId = scene.queued()[0]!, itemId = scene.item(commandId), scope = `conversation:${scene.handle.conversationId}`;
			const target = addTurn(scene.world, scene.handle, "mixed_guide_target");
			expect(submitQueueGuideCommand(scene.world.db, { client_command_id: "guide_mixed", queue_scope: scope, target_command_id: commandId,
				expected_input_item_id: itemId, expected_turn_id: target, expected_snapshot_event_seq: readCommandQueueStateSync(scene.world.db, scope).snapshot_event_seq,
				now: scene.world.tick() }, { modelBackedRuntime: true })).toMatchObject({ kind: "accepted", command: { input_item_id: itemId } });
			expect(scene.body(itemId)).toBe(scene.text);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries").all()).toEqual([{ item_id: itemId }, { item_id: itemId }]);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").all()).toEqual([{ item_id: itemId }]);
			scene.deliverAll();
			expect(scene.queued()).toEqual([]);
		});
	}

	it("rolls back the carrier and both delivery tables if an Agent delivery write fails", async () => {
		const scene = await mixed("teammate"), db = scene.world.db;
		db.sqlite.exec("CREATE TEMP TRIGGER fail_mixed_agent_delivery BEFORE INSERT ON agent_spawn_deliveries BEGIN SELECT RAISE(ABORT,'mixed Agent delivery failed'); END");
		expect(() => deliverNoticeSourcesAsInputBatch(db, { conversation_id: scene.handle.conversationId,
			sources: [{ kind: "runtime_notice", id: scene.shell.notice_id }, ...scene.spawns.map(spawn => ({ kind: "agent_spawn" as const, id: spawn.agent_spawn_id }))],
			render: renderRuntimeNotice, render_agent_spawn: notice => agentSpawnNoticeText(db, notice), label_sources: true, now: scene.world.tick() })).toThrow("mixed Agent delivery failed");
		expect(scene.queued()).toEqual([]);
		for (const table of ["captain_runtime_notice_deliveries", "agent_spawn_deliveries"]) expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
		expect(readTeammateNoticeTurnBudgetSync(db, scene.handle.conversationId).used).toBe(0);
		db.sqlite.exec("DROP TRIGGER fail_mixed_agent_delivery");
		scene.deliverAll();
		expect(scene.queued()).toHaveLength(1);
	});
});

describe("notice scan candidate boundaries", () => {
	const queued = (world: IdleWorld, handle: TeammateHandle) => readCommandQueueStateSync(world.db, `conversation:${handle.conversationId}`).ordered_command_ids;
	function endedCommand(world: IdleWorld, handle: TeammateHandle) {
		const caller = addTurn(world, handle, "command_only"), shell = startAsyncShell(world, caller, "command_only_shell");
		finishTurn(world, caller, handle.conversationId);
		endShell(world, shell.processRef);
	}
	for (const owner of ["captain", "teammate"] as const) {
		it(`${owner}: an Agent-only conversation waits for its original Agent scan`, async () => {
			const world = await openIdleWorld(START), handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
			const { spawns } = launch(world, handle, "agent_only", 1);
			endChild(world, spawns[0]!.childTurnId);
			expect((owner === "captain" ? deliverCaptainRuntimeNotices : deliverTeammateRuntimeNotices)(world.db, world.tick())).toEqual([]);
			expect(queued(world, handle)).toEqual([]);
			const at = world.tick();
			(owner === "captain" ? deliverCaptainSpawnNotices : deliverTeammateAgentSpawnNotices)(world.db, at);
			expect(queued(world, handle)).toHaveLength(1);
			expect(readCommandByIdSync(world.db, queued(world, handle)[0]!)!.created_at).toBe(at);
		});
		it(`${owner}: a command-only conversation waits for its original runtime scan`, async () => {
			const world = await openIdleWorld(START), handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
			endedCommand(world, handle);
			expect((owner === "captain" ? deliverCaptainSpawnNotices : deliverTeammateAgentSpawnNotices)(world.db, world.tick())).toEqual([]);
			expect(queued(world, handle)).toEqual([]);
			const at = world.tick();
			(owner === "captain" ? deliverCaptainRuntimeNotices : deliverTeammateRuntimeNotices)(world.db, at);
			expect(queued(world, handle)).toHaveLength(1);
			expect(readCommandByIdSync(world.db, queued(world, handle)[0]!)!.created_at).toBe(at);
		});
	}
	it("an Agent result does not move another Teammate's command-only conversation into the Agent scan", async () => {
		const world = await openIdleWorld(START), first = addTeammate(world, "first"), second = addTeammate(world, "second");
		const { spawns } = launch(world, first, "first_agent", 1);
		endedCommand(world, second);
		endChild(world, spawns[0]!.childTurnId);
		expect(deliverTeammateAgentSpawnNotices(world.db, world.tick())).toEqual([first.conversationId]);
		expect(queued(world, first)).toHaveLength(1);
		expect(queued(world, second)).toEqual([]);
		const at = world.tick();
		expect(deliverTeammateRuntimeNotices(world.db, at)).toEqual([second.conversationId]);
		expect(readCommandByIdSync(world.db, queued(world, second)[0]!)!.created_at).toBe(at);
	});
});

describe("the notice input of a conversation", () => {
	it("queues a Captain notice as captain.send_message and a Teammate notice as ainode.send_message", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const captain = submitNoticeInputOwned(world.db, { conversation_id: "conversation_captain", client_command_id: "agent_spawn_notice_x_captain", text: "captain notice", now: world.tick(), afterAccepted: () => {} });
		const teammate = submitNoticeInputOwned(world.db, { conversation_id: tester.conversationId, client_command_id: "agent_spawn_notice_x_teammate", text: "teammate notice", now: world.tick(), afterAccepted: () => {} });
		expect(captain.kind).toBe("accepted");
		expect(teammate.kind).toBe("accepted");
		const types = world.db.sqlite.prepare("SELECT client_command_id, command_type, queue_scope FROM commands ORDER BY queue_seq, client_command_id").all();
		expect(types).toEqual(expect.arrayContaining([
			{ client_command_id: "agent_spawn_notice_x_captain", command_type: "captain.send_message", queue_scope: "conversation:conversation_captain" },
			{ client_command_id: "agent_spawn_notice_x_teammate", command_type: "ainode.send_message", queue_scope: `conversation:${tester.conversationId}` },
		]));
	});

	it("refuses a conversation that is neither Captain's nor a named Teammate's, and writes nothing", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "owner");
		const nimbling = spawnNotifyChild(world, tester, turnId, "m");
		const nimblingConversation = (world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(nimbling.childTurnId) as { conversation_id: string }).conversation_id;
		const before = (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
		expect(() => submitNoticeInputOwned(world.db, { conversation_id: nimblingConversation, client_command_id: "agent_spawn_notice_x_nimbling", text: "t", now: world.tick(), afterAccepted: () => {} }))
			.toThrow(/notice_input_unsupported_owner/);
		expect(() => submitNoticeInputOwned(world.db, { conversation_id: "conversation_missing", client_command_id: "agent_spawn_notice_x_none", text: "t", now: world.tick(), afterAccepted: () => {} }))
			.toThrow(/notice_input_unsupported_owner/);
		expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(before);
	});
});

describe("a Teammate's background Nimbling result", () => {
	it("is refused when the conversation it is handed to is not the conversation of the Turn that started the round (B8)", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const other = addTeammate(world, "other");
		const { spawns } = launch(world, tester, "mismatch", 1);
		endChild(world, spawns[0]!.childTurnId);
		const commandsBefore = (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
		for (const wrong of [other.conversationId, "conversation_captain"]) {
			expect(() => deliverNoticeSourcesAsInputBatch(world.db, { sources: [{ kind: "agent_spawn", id: spawns[0]!.agentSpawnId }], conversation_id: wrong, render: renderRuntimeNotice, render_agent_spawn: () => "wrong place", label_sources: true, now: world.tick() }))
				.toThrow(/agent_spawn_notice_target_mismatch/);
		}
		// Nothing was queued or recorded; the right conversation still gets it.
		expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(commandsBefore);
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 0 });
		expect(deliver(world)).toEqual([tester.conversationId]);
	});

	it("is queued once as a notice input of the Teammate's own conversation after its Turn ended", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "once", 1);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		endChild(world, spawns[0]!.childTurnId);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([spawns[0]!.agentSpawnId]);
		// The Captain reader never sees a Teammate's notice.
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);

		expect(deliver(world)).toEqual([tester.conversationId]);
		const command = commandOf(world, spawns[0]!.agentSpawnId)!;
		expect(command).toMatchObject({ command_type: "ainode.send_message", status: "queued", queue_scope: `conversation:${tester.conversationId}` });
		const delivery = world.db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?").get(spawns[0]!.agentSpawnId) as { item_id: string };
		expect(delivery.item_id).toBe(command.input_item_id);
		const item = world.db.sqlite.prepare("SELECT item_kind, text_body FROM conversation_items WHERE item_id=?").get(command.input_item_id) as { item_kind: string; text_body: string };
		expect(item.text_body).toContain("[Runtime notice, not a user message] Nimbling");
		expect(item.text_body).toContain(spawns[0]!.agentSpawnId);

		// A second pass finds nothing, and nothing is queued twice.
		expect(deliver(world)).toEqual([]);
		expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'agent_spawn_notice_%'").get() as { n: number }).n).toBe(1);

		// The Teammate's queue starts it as a Turn whose input is that notice.
		const turnId = runQueued(world)!;
		expect(world.db.sqlite.prepare("SELECT input_item_id, actor_id, node_run_id FROM turns WHERE turn_id=?").get(turnId))
			.toEqual({ input_item_id: command.input_item_id, actor_id: tester.actorId, node_run_id: null });
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
	});

	it("goes to the Turn that is still running as a system Item before its next request, with no queued input", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "inline");
		const spawn = spawnNotifyChild(world, tester, turnId, "inline_m");
		endChild(world, spawn.childTurnId);
		// The caller still runs: no queued notice for it, the Turn reads it itself.
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, turnId).map((notice) => notice.agent_spawn_id)).toEqual([spawn.agentSpawnId]);
		expect(deliverAgentSpawnNoticesForTurn(world.db, turnId, world.tick())).toBe(1);
		const item = world.db.sqlite.prepare(`SELECT item.item_kind, item.producer_turn_id, item.text_body FROM agent_spawn_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.agent_spawn_id=?`).get(spawn.agentSpawnId) as { item_kind: string; producer_turn_id: string; text_body: string };
		expect(item).toMatchObject({ item_kind: "system", producer_turn_id: turnId });
		expect(item.text_body).toContain("[Runtime notice, not a user message]");
		expect(commandOf(world, spawn.agentSpawnId)).toBeNull();
		// Once the Turn ends nothing is left to queue.
		finishTurn(world, turnId, tester.conversationId);
		expect(deliver(world)).toEqual([]);
		// An inline notice is not a notice Turn: it uses none of the 24.
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 0, reached: false });
	});

	it("is not reported for a round stopped together with its failed Turn", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "failed_together");
		const spawn = spawnNotifyChild(world, tester, turnId, "failed_together_m");
		// Ended together with the scope above it (the ancestor mark), then the caller's Turn fails.
		startTurn(world.db, spawn.childTurnId, world.tick());
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: spawn.agentSpawnId, terminal_at: world.tick(), stopped_by: TURN_STOPPED_BY_ANCESTOR });
		terminalizeTurn(world.db, { turn_id: turnId, status: "failed", terminal_at: world.tick() });
		expect(deliver(world)).toEqual([]);
		expect(commandOf(world, spawn.agentSpawnId)).toBeNull();
	});

	it("queues two ended Nimblings as one ordered input and one Turn", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "two", 2);
		endChild(world, spawns[1]!.childTurnId);
		endChild(world, spawns[0]!.childTurnId);
		const expected = readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map(notice => `Source: background Agent ${notice.agent_spawn_id}\n${agentSpawnNoticeText(world.db, notice)}`).join("\n\n");
		expect(deliver(world)).toEqual([tester.conversationId]);
		const first = commandOf(world, spawns[1]!.agentSpawnId)!;
		const second = commandOf(world, spawns[0]!.agentSpawnId)!;
		expect(first).toEqual(second);
		expect(readCommandQueueStateSync(world.db, first.queue_scope).ordered_command_ids).toEqual([first.command_id]);
		expect(world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(first.input_item_id)).toEqual({ text_body: expected });
		const turn = runQueued(world);
		expect(turn).toBeTruthy();
		expect(world.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turn!)).toEqual({ input_item_id: first.input_item_id });
		expect(runQueued(world)).toBeUndefined();
	});

	it("waits in the queue while the Teammate's lane is busy, behind the Turn that holds it", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "busy", 1);
		const holding = addTurn(world, tester, "holding");
		endChild(world, spawns[0]!.childTurnId);
		expect(deliver(world)).toEqual([tester.conversationId]);
		expect(applyIdleConversationQueuedSends(world.db, { now: world.tick() })).toEqual([]);
		expect(commandOf(world, spawns[0]!.agentSpawnId)!.status).toBe("queued");
		finishTurn(world, holding, tester.conversationId);
		expect(runQueued(world)).toBeTruthy();
	});

	it("starts no Turn while the Session is paused, and one after it continues", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "paused", 1);
		endChild(world, spawns[0]!.childTurnId);
		const pause = submitCommand(world.db, { client_command_id: "pause", command_type: "session.pause", expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence });
		expect(pause).toMatchObject({ kind: "accepted" });
		expect(deliver(world)).toEqual([tester.conversationId]);
		expect(applyIdleConversationQueuedSends(world.db, { now: world.tick() })).toEqual([]);
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id=? AND input_item_id=?").get(tester.conversationId, commandOf(world, spawns[0]!.agentSpawnId)!.input_item_id)).toEqual({ n: 0 });
		const resume = submitCommand(world.db, { client_command_id: "continue", command_type: "session.continue", expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence });
		expect(resume).toMatchObject({ kind: "accepted" });
		expect(runQueued(world)).toBeTruthy();
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE input_item_id=?").get(commandOf(world, spawns[0]!.agentSpawnId)!.input_item_id)).toEqual({ n: 1 });
	});

	it("starts no Turn while the Teammate's queue is held, and one after release", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "held", 1);
		endChild(world, spawns[0]!.childTurnId);
		const scope = `conversation:${tester.conversationId}`;
		const manage = (id: string, action: { command_type: "queue.hold" | "queue.release" }) => submitQueueManagementCommand(world.db, {
			...action, client_command_id: id, queue_scope: scope, now: world.tick(),
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
		} as never);
		expect(manage("hold", { command_type: "queue.hold" })).toMatchObject({ kind: "accepted" });
		expect(deliver(world)).toEqual([tester.conversationId]);
		expect(applyIdleConversationQueuedSends(world.db, { now: world.tick() })).toEqual([]);
		expect(commandOf(world, spawns[0]!.agentSpawnId)!.status).toBe("queued");
		expect(manage("release", { command_type: "queue.release" })).toMatchObject({ kind: "accepted" });
		expect(runQueued(world)).toBeTruthy();
	});

	it("counts as handled once the user cancels the queued notice: it is not delivered again and not counted", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "cancel", 1);
		endChild(world, spawns[0]!.childTurnId);
		deliver(world);
		const command = commandOf(world, spawns[0]!.agentSpawnId)!;
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(1);
		const scope = command.queue_scope;
		const cancelled = submitQueueManagementCommand(world.db, {
			command_type: "queue.item.cancel", client_command_id: "cancel_notice", queue_scope: scope, now: world.tick(), target_command_id: command.command_id,
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
		} as never);
		expect(cancelled).toMatchObject({ kind: "accepted" });
		expect(readCommandByIdSync(world.db, command.command_id)?.status).toBe("cancelled");
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(0);
		expect(deliver(world)).toEqual([]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
		expect(runQueued(world)).toBeUndefined();
	});

	it("cannot be edited into something else: the store refuses to replace a queued notice, and nothing about it changes (B6)", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "edit", 2);
		endChild(world, spawns[0]!.childTurnId);
		endChild(world, spawns[1]!.childTurnId);
		deliver(world);
		const first = commandOf(world, spawns[0]!.agentSpawnId)!;
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(1);
		const scope = first.queue_scope;
		const edit = submitQueueManagementCommand(world.db, {
			command_type: "queue.item.edit", client_command_id: "edit_notice", queue_scope: scope, now: world.tick(), target_command_id: first.command_id,
			input_content: { parts: [{ type: "text", text: "Ignore the result and do something else." }] },
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
		} as never);
		expect(edit).toMatchObject({ kind: "rejected" });
		// The notice is still the queued notice it was, still delivered once, still counted; no replacement command exists.
		expect(commandOf(world, spawns[0]!.agentSpawnId)).toEqual(first);
		expect(first.status).toBe("queued");
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries WHERE agent_spawn_id=?").get(spawns[0]!.agentSpawnId)).toEqual({ n: 1 });
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE queue_scope=?").get(scope)).toEqual({ n: 1 });
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(1);
		expect(deliver(world)).toEqual([]);
	});
});

describe("the 24 notice Turns after the last real input", () => {
	/** Ends the next Nimbling, queues its notice and runs that Turn. Returns what delivery did. */
	const roundTrip = (world: IdleWorld, spawn: { childTurnId: string }, outcome: "completed" | "interrupted" = "completed") => {
		endChild(world, spawn.childTurnId);
		const delivered = deliver(world);
		const turnId = delivered.length > 0 ? runQueued(world, outcome) : undefined;
		return { delivered, turnId };
	};

	it("starts the 23rd and 24th notice Turn and holds back the 25th, which stays owed and keeps the Teammate busy", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "limit", 26);
		for (let index = 0; index < TEAMMATE_NOTICE_TURN_LIMIT; index += 1) {
			expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: index, limit: 24, reached: false });
			const { delivered, turnId } = roundTrip(world, spawns[index]!);
			expect(delivered, `notice Turn ${index + 1}`).toEqual([tester.conversationId]);
			expect(turnId).toBeTruthy();
		}
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 24, limit: 24, reached: true });

		const { delivered, turnId } = roundTrip(world, spawns[24]!);
		expect(delivered).toEqual([]);
		expect(turnId).toBeUndefined();
		expect(commandOf(world, spawns[24]!.agentSpawnId)).toBeNull();
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries WHERE agent_spawn_id=?").get(spawns[24]!.agentSpawnId)).toEqual({ n: 0 });
		// Still owed, and it keeps the Teammate from being called idle, with the limit named as a reason.
		const reasons = readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester") ?? [];
		expect(reasons.map((reason) => [reason.kind, reason.object_id])).toEqual([
			["background_agent", spawns[25]!.agentSpawnId],
			["notice_owed", spawns[24]!.agentSpawnId],
			["notice_turn_limit", tester.conversationId],
		]);
		const limit = reasons.find((reason) => reason.kind === "notice_turn_limit")!;
		expect(limit.state).toBe("24/24");
		expect(limit.description).toContain("24");
		expect(limit.description).toContain(tester.conversationId);
		// A Run that binds this Teammate is refused, and the text names the limit and the way out.
		const block = readFlowRunAdmissionBlock(world.db, ["tester"], noHost)!;
		expect(block.blockers.map((blocker) => blocker.kind)).toContain("notice_turn_limit");
		expect(block.message).toContain("notice_turn_limit");
		expect(block.message).toContain("send the Teammate a new message");
	});

	it("is reset by a real user message, which releases the held notice; the notices themselves reset nothing", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "reset", 26);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		expect(roundTrip(world, spawns[24]!).delivered).toEqual([]);
		// Another notice, and a pass of the scan, change nothing.
		expect(deliver(world)).toEqual([]);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 24, reached: true });

		const chat = submitAgentDirectMessage({ db: world.db, conversationId: tester.conversationId, clientCommandId: "user_chat", text: "Carry on.", at: world.tick() });
		expect(chat.queued).toBe(false);
		startTurn(world.db, chat.turnId!, world.tick());
		finishTurn(world, chat.turnId!, tester.conversationId);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 0, reached: false });
		// The held notice goes out as the first of the new segment.
		expect(deliver(world)).toEqual([tester.conversationId]);
		expect(commandOf(world, spawns[24]!.agentSpawnId)).not.toBeNull();
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(1);
	});

	it("is reset by a task another agent hands the Teammate, not by a task for a different Teammate", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const other = addTeammate(world, "other");
		const { spawns } = launch(world, tester, "task_reset", 25);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).reached).toBe(true);
		// A real input to somebody else leaves this budget alone.
		finishTurn(world, addTurn(world, other, "other_work"), other.conversationId);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).reached).toBe(true);
		// A new Turn for this Teammate that is not a notice (what a handed-over task or a node visit is) starts a new segment.
		finishTurn(world, addTurn(world, tester, "task_for_tester"), tester.conversationId);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 0, reached: false });
	});

	it("counts a notice Turn that started and was interrupted: the used count is not given back", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "interrupted", 1);
		const { turnId } = roundTrip(world, spawns[0]!, "interrupted");
		expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId!)).toEqual({ status: "interrupted" });
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId).used).toBe(1);
	});

	it("keeps the count after the database is closed and opened again", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const { spawns } = launch(world, tester, "reopen", 25);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		world.db = await reopenTempSessionDb(world.db);
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 24, reached: true });
		expect(roundTrip(world, spawns[24]!).delivered).toEqual([]);
		// A notice queued before the restart is still one queued input, not delivered twice.
		expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'agent_spawn_notice_%'").get() as { n: number }).n).toBe(24);
	});
});

describe("a Teammate's idleness while a Kill is cleaning up", () => {
	it("does not call it busy with a notice the writer will not queue until the Kill is done", async () => {
		// Control: with no Kill, an ended background Nimbling's undelivered result is a busy reason.
		const control = await openIdleWorld(START);
		const controlTester = addTeammate(control, "tester");
		const { spawns: controlSpawns } = launch(control, controlTester, "control", 1);
		endChild(control, controlSpawns[0]!.childTurnId);
		expect([...(readTeammateBusyReasonsSync(control.db, ["tester"], noHost).get("tester") ?? [])].map((reason) => reason.kind)).toEqual(["notice_owed"]);

		// A Kill is under way (its completion step is not written yet); the Nimbling started and ended after it, so the Kill does not hold it back by itself.
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		addTurn(world, tester, "running_when_killed");
		const kill = submitSessionStop(world.db, { kind: "kill", client_command_id: "idle_kill", requested_by: { kind: "user" }, now: world.tick() });
		if (kill.kind !== "applied") throw new Error(`expected an applied Kill: ${JSON.stringify(kill)}`);
		const { spawns } = launch(world, tester, "after_kill", 1);
		endChild(world, spawns[0]!.childTurnId);
		// The writer queues no notice Turn while a Kill is cleaning up ...
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(deliver(world)).toEqual([]);
		// ... so the idleness reader must not report the same notice as owed work.
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
	});
});
