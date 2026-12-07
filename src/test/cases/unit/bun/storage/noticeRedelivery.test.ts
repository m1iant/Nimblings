import { describe, expect, it } from "vitest";

import {
	deliverTeammateAgentSpawnNotices,
	deliverTeammateRuntimeNotices,
	deliverCaptainSpawnNotices,
	deliverCaptainRuntimeNotices,
	deliverRuntimeNoticesForTurn,
	deliverAgentSpawnNoticesForTurn,
} from "../../../../../execution";
import {
	applyIdleConversationQueuedSends,
	readTeammateBusyReasonsSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	recordDueRemindersFiredSync,
	scheduleReminderInTx,
	startTurn,
	terminalizeTurn,
} from "../../../../../storage";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	endChild,
	endShell,
	finishTool,
	finishTurn,
	openIdleWorld,
	shellExitNoticeId,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import {
	cancelQueuedCommand,
	failQueuedCommand,
	insertRuntimeDelivery,
	insertSpawnDelivery,
	systemCarrier,
} from "../../../../support/fixtures/storage/noticeCarrierFixture";

// A notice is owed until a delivery STILL COUNTS (the Item that carried it still
// reaches the model), at most three deliveries. Every fact is written by the product's own functions; the delivery rows come from the
// product's delivery functions, except where a test needs a carrier that never counted (then the row is inserted, as SQL, to name
// that carrier). Clocks are in 2030 so no test depends on the real time.

const START = "2030-01-01T00:00:00.000Z";
const noHost = { heldProcessRefs: new Set<string>() };

type Scenario = {
	name: string;
	handle: TeammateHandle;
	/** The id the notice is known by in its delivery table. */
	noticeId: string;
	/** The table of its delivery rows and the column naming the notice. */
	table: "captain_runtime_notice_deliveries" | "agent_spawn_deliveries";
	column: "notice_id" | "agent_spawn_id";
	/** The client command id of the n-th queued delivery. */
	commandId(n: number): string;
	/** Runs the queueing scan of the runtime; returns the conversations that got a notice input. */
	queue(): string[];
	/** The notices the queueing scan lists as owed now. */
	owed(): string[];
};

async function captainShell(): Promise<{ world: IdleWorld; scenario: Scenario }> {
	const world = await openIdleWorld(START);
	const turn = addTurn(world, CAPTAIN_HANDLE, "rs");
	const shell = startAsyncShell(world, turn, "rs_shell");
	const noticeId = shellExitNoticeId(shell.toolInvocationId);
	endShell(world, shell.processRef);
	finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
	return { world, scenario: runtimeScenario(world, "captain shell", CAPTAIN_HANDLE, noticeId, () => deliverCaptainRuntimeNotices(world.db, world.tick()), () => readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.notice_id)) };
}

async function captainReminder(): Promise<{ world: IdleWorld; scenario: Scenario }> {
	const world = await openIdleWorld(START);
	const turn = addTurn(world, CAPTAIN_HANDLE, "rw");
	const toolId = startTool(world, turn, "rw_reminder", "tool:captain.reminder_set", { delay_seconds: 600, note: "check the build" });
	finishTool(world, toolId, { reminder_id: toolId });
	const scheduled = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: turn, note: "check the build", delay_seconds: 600, now: world.tick() }));
	if (scheduled.kind !== "scheduled") throw new Error("reminder not scheduled");
	recordDueRemindersFiredSync(world.db, scheduled.due_at);
	finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
	return { world, scenario: runtimeScenario(world, "captain reminder", CAPTAIN_HANDLE, scheduled.notice_id, () => deliverCaptainRuntimeNotices(world.db, world.tick()), () => readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.notice_id)) };
}

async function teammateShell(): Promise<{ world: IdleWorld; scenario: Scenario }> {
	const world = await openIdleWorld(START);
	const tester = addTeammate(world, "tester");
	const turn = addTurn(world, tester, "cs");
	const shell = startAsyncShell(world, turn, "cs_shell");
	const noticeId = shellExitNoticeId(shell.toolInvocationId);
	endShell(world, shell.processRef);
	finishTurn(world, turn, tester.conversationId);
	return { world, scenario: runtimeScenario(world, "teammate shell", tester, noticeId, () => deliverTeammateRuntimeNotices(world.db, world.tick()), () => readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)) };
}

function runtimeScenario(world: IdleWorld, name: string, handle: TeammateHandle, noticeId: string, queue: () => string[], owed: () => string[]): Scenario {
	void world;
	return {
		name, handle, noticeId, table: "captain_runtime_notice_deliveries", column: "notice_id", queue, owed,
		commandId: (n) => n === 1 ? `captain_runtime_notice_${noticeId}` : `captain_runtime_notice_redelivery_${n}_${noticeId}`,
	};
}

async function spawnScenario(kind: "captain" | "teammate"): Promise<{ world: IdleWorld; scenario: Scenario }> {
	const world = await openIdleWorld(START);
	const handle = kind === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "tester");
	const turn = addTurn(world, handle, `${kind}_sp`);
	const nimbling = spawnNotifyChild(world, handle, turn, `${kind}_sp_m`);
	endChild(world, nimbling.childTurnId);
	finishTurn(world, turn, handle.conversationId);
	return {
		world,
		scenario: {
			name: `${kind} spawn`, handle, noticeId: nimbling.agentSpawnId, table: "agent_spawn_deliveries", column: "agent_spawn_id",
			commandId: (n) => n === 1 ? `agent_spawn_notice_${nimbling.agentSpawnId}` : `agent_spawn_notice_redelivery_${n}_${nimbling.agentSpawnId}`,
			queue: () => kind === "captain" ? deliverCaptainSpawnNotices(world.db, world.tick()) : deliverTeammateAgentSpawnNotices(world.db, world.tick()),
			owed: () => (kind === "captain" ? readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain") : readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).map((notice) => notice.agent_spawn_id),
		},
	};
}

const rows = (world: IdleWorld, scenario: Scenario) => world.db.sqlite.prepare(`SELECT delivery_id, item_id FROM ${scenario.table} WHERE ${scenario.column}=? ORDER BY delivery_id`).all(scenario.noticeId) as Array<{ delivery_id: number; item_id: string }>;
const commandRow = (world: IdleWorld, clientCommandId: string) => world.db.sqlite.prepare("SELECT command_id, status, input_item_id FROM commands WHERE client_command_id=?").get(clientCommandId) as { command_id: string; status: string; input_item_id: string } | null;
const itemText = (world: IdleWorld, itemId: string) => (world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(itemId) as { text_body: string }).text_body;

/**
 * The notice Turn made from the queued input fails before any model answer: its input never reaches a later request. A Teammate's
 * queue is applied by the runtime's own function; Captain's own dispatcher is another component, so the Turn is made the way it does.
 */
function loseCarrierTurn(world: IdleWorld, scenario: Scenario, itemId: string): void {
	let turnId: string;
	if (scenario.handle.teammateId === "") {
		turnId = `turn_lost_${itemId}`;
		world.db.transaction((tx) => createTurnInTx(tx, { turn_id: turnId, conversation_id: scenario.handle.conversationId, input_item_id: itemId, actor_id: scenario.handle.actorId, created_at: world.tick() }));
		startTurn(world.db, turnId, world.tick());
	} else {
		const [applied] = applyIdleConversationQueuedSends(world.db, { now: world.tick() });
		if (!applied?.applied_turn_id) throw new Error("the queued notice input was not applied");
		turnId = applied.applied_turn_id;
		startTurn(world.db, turnId, world.tick());
	}
	terminalizeTurn(world.db, { turn_id: turnId, status: "failed", terminal_at: world.tick() });
}

const makers: Array<[string, () => Promise<{ world: IdleWorld; scenario: Scenario }>]> = [
	["a Captain Shell exit notice", captainShell],
	["a Captain reminder notice", captainReminder],
	["a Captain agent spawn result", () => spawnScenario("captain")],
	["a Teammate Shell exit notice", teammateShell],
	["a Teammate agent spawn result", () => spawnScenario("teammate")],
];

describe.each(makers)("%s whose notice Turn failed before any model answer", (ignoredLabel, make) => {
	it("is sent again, with the same content, and at most three times in all", async () => {
		const { world, scenario } = await make();
		expect(scenario.owed()).toEqual([scenario.noticeId]);
		expect(scenario.queue()).toEqual([scenario.handle.conversationId]);
		const first = commandRow(world, scenario.commandId(1))!;
		expect(first).not.toBeNull();
		// While the first input waits in the queue it counts: nothing more is sent.
		expect(scenario.owed()).toEqual([]);
		expect(scenario.queue()).toEqual([]);

		loseCarrierTurn(world, scenario, first.input_item_id);
		expect(scenario.owed()).toEqual([scenario.noticeId]);
		if (scenario.handle.teammateId) {
			expect(readTeammateBusyReasonsSync(world.db, [scenario.handle.teammateId], noHost).get(scenario.handle.teammateId)?.map((reason) => [reason.kind, reason.object_id]))
				.toContainEqual(["notice_owed", scenario.noticeId]);
		}
		expect(scenario.queue()).toEqual([scenario.handle.conversationId]);
		const second = commandRow(world, scenario.commandId(2))!;
		expect(second).not.toBeNull();
		expect(second.input_item_id).not.toBe(first.input_item_id);
		expect(itemText(world, second.input_item_id)).toBe(itemText(world, first.input_item_id));
		expect(rows(world, scenario).map((row) => row.item_id)).toEqual([first.input_item_id, second.input_item_id]);

		loseCarrierTurn(world, scenario, second.input_item_id);
		expect(scenario.queue()).toEqual([scenario.handle.conversationId]);
		const third = commandRow(world, scenario.commandId(3))!;
		expect(third).not.toBeNull();
		expect(itemText(world, third.input_item_id)).toBe(itemText(world, first.input_item_id));
		expect(rows(world, scenario)).toHaveLength(3);

		// Three deliveries, none read: never again, and the Teammate is not kept busy by it.
		loseCarrierTurn(world, scenario, third.input_item_id);
		expect(scenario.owed()).toEqual([]);
		expect(scenario.queue()).toEqual([]);
		expect(commandRow(world, scenario.commandId(4))).toBeNull();
		expect(rows(world, scenario)).toHaveLength(3);
		if (scenario.handle.teammateId) {
			expect(readTeammateBusyReasonsSync(world.db, [scenario.handle.teammateId], noHost).get(scenario.handle.teammateId)?.map((reason) => reason.kind) ?? []).not.toContain("notice_owed");
		}
	});

	it("is not sent again while its carrier still counts: a queued input, a cancelled one, or a Turn that read it", async () => {
		const { world, scenario } = await make();
		scenario.queue();
		const first = commandRow(world, scenario.commandId(1))!;
		// Cancelled by the user: handled.
		cancelQueuedCommand(world, first.command_id);
		expect(scenario.owed()).toEqual([]);
		expect(scenario.queue()).toEqual([]);
		expect(rows(world, scenario)).toHaveLength(1);
	});

	it("is sent again when the command that carried it failed before any Turn started", async () => {
		const { world, scenario } = await make();
		scenario.queue();
		const first = commandRow(world, scenario.commandId(1))!;
		const busyWith = () => scenario.handle.teammateId
			? (readTeammateBusyReasonsSync(world.db, [scenario.handle.teammateId], noHost).get(scenario.handle.teammateId) ?? []).filter((reason) => reason.kind === "notice_owed").map((reason) => reason.object_id)
			: [];
		// The idle reader and the scan agree at every step: queued = handed over, failed = owed again.
		expect(busyWith()).toEqual([]);
		failQueuedCommand(world, first.command_id);
		expect(scenario.owed()).toEqual([scenario.noticeId]);
		if (scenario.handle.teammateId) expect(busyWith()).toEqual([scenario.noticeId]);
		expect(scenario.queue()).toEqual([scenario.handle.conversationId]);
		expect(commandRow(world, scenario.commandId(2))).not.toBeNull();
		expect(busyWith()).toEqual([]);
	});
});

describe("a notice handed into a Turn", () => {
	it("a Captain Shell exit notice put into its own running Turn counts; one put into a Turn that failed unanswered is queued again", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "inline_captain");
		const shell = startAsyncShell(world, turn, "inline_captain_shell");
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		endShell(world, shell.processRef);
		// The product delivers it into its own running Turn: that Turn made the call (a model answer), so the Item counts.
		expect(deliverRuntimeNoticesForTurn(world.db, turn, world.tick())).toBe(1);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual([]);

		// Another notice whose only delivery is a system Item of a Turn that failed before any answer (named by a row, as SQL).
		const second = addTurn(world, CAPTAIN_HANDLE, "inline_captain_2");
		const shell2 = startAsyncShell(world, second, "inline_captain_shell_2");
		const noticeId2 = shellExitNoticeId(shell2.toolInvocationId);
		endShell(world, shell2.processRef);
		finishTurn(world, second, CAPTAIN_HANDLE.conversationId);
		const lost = systemCarrier(world, CAPTAIN_HANDLE, "lost_inline", "failed");
		insertRuntimeDelivery(world.db, noticeId2, lost.itemId, world.tick());
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.notice_id)).toEqual([noticeId2]);
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
		expect(commandRow(world, `captain_runtime_notice_redelivery_2_${noticeId2}`)).not.toBeNull();
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

	it("a spawn result put into a running Turn counts, and one put into a failed unanswered Turn does not", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "inline_spawn");
		const nimbling = spawnNotifyChild(world, tester, turn, "inline_spawn_m");
		endChild(world, nimbling.childTurnId);
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, turn).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		expect(deliverAgentSpawnNoticesForTurn(world.db, turn, world.tick())).toBe(1);
		finishTurn(world, turn, tester.conversationId);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);

		const second = addTurn(world, tester, "inline_spawn_2");
		const nimbling2 = spawnNotifyChild(world, tester, second, "inline_spawn_m2");
		endChild(world, nimbling2.childTurnId);
		finishTurn(world, second, tester.conversationId);
		const lost = systemCarrier(world, tester, "lost_spawn", "failed");
		insertSpawnDelivery(world.db, nimbling2.agentSpawnId, lost.itemId, world.tick());
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling2.agentSpawnId]);
		expect(deliverTeammateAgentSpawnNotices(world.db, world.tick())).toEqual([tester.conversationId]);
		expect(commandRow(world, `agent_spawn_notice_redelivery_2_${nimbling2.agentSpawnId}`)).not.toBeNull();
	});
});

describe("several Captain notices sent together", () => {
	it("are sent again as one batch with a new command id, and the batch id does not meet the first one", async () => {
		const world = await openIdleWorld(START);
		const noticeIds: string[] = [];
		for (const tag of ["b1", "b2"]) {
			const turn = addTurn(world, CAPTAIN_HANDLE, `batch_${tag}`);
			const shell = startAsyncShell(world, turn, `batch_${tag}_shell`);
			noticeIds.push(shellExitNoticeId(shell.toolInvocationId));
			endShell(world, shell.processRef);
			finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		}
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
		const batches = () => world.db.sqlite.prepare("SELECT command_id, client_command_id, input_item_id, status FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_batch_%' ORDER BY queue_seq").all() as Array<{ command_id: string; client_command_id: string; input_item_id: string; status: string }>;
		const [first] = batches();
		expect(first!.client_command_id).toMatch(/^captain_runtime_notice_batch_[0-9a-f]{32}$/u);
		failQueuedCommand(world, first!.command_id);
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
		const [, second] = batches();
		expect(second!.client_command_id).toMatch(/^captain_runtime_notice_batch_redelivery_[0-9a-f]{32}$/u);
		expect(second!.client_command_id).not.toBe(first!.client_command_id);
		expect(itemText(world, second!.input_item_id)).toBe(itemText(world, first!.input_item_id));
		for (const noticeId of noticeIds)
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(noticeId)).toEqual({ n: 2 });
		// It fails too: both are sent a third time, again as one batch with its own id.
		failQueuedCommand(world, second!.command_id);
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual(["conversation_captain"]);
		expect(batches()).toHaveLength(3);
	});
});
