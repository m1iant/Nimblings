import { describe, expect, it } from "vitest";

import { readNoticeWake } from "../../../../../server/captain/captainFlowRunWait";
import { readCaptainTurnProducedHistory } from "../../../../../server/captain/captainToolHistory";
import { SESSION_STOP_SUMMARY_KIND, submitCommand, type SessionDbHandle } from "../../../../../storage";
import { noticeInputItemSql } from "../../../../../storage/conversations/conversationInputBudget";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { isRuntimeNoticeCommand } from "../../../../../storage/notices/noticeCommandFacts";
import {
	CAPTAIN_HANDLE,
	addTeammate,
	addTurn,
	endChild,
	finishTurn,
	openIdleWorld,
	spawnNotifyChild,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import {
	endedFlow,
	endedShellNotice,
	insertFlowDelivery,
	insertRuntimeDelivery,
	insertSpawnDelivery,
	moreSystemItem,
} from "../../../../support/fixtures/storage/noticeCarrierFixture";

// "Is this Item a runtime notice" was written in several places (the budget, graph.run wait, captain-tool-history, the queue guard, the Stop
// plan). Before they were folded into one judgement, this test froze each OLD text below and compared it with what the code gives now,
// for the same set of Items: an ordinary user input, a notice of each of the three delivery kinds (as a Turn's system Item and as the
// input of a queued command), a Stop summary and a direct chat message. Any row where the old and the new text disagree is listed in
// KNOWN_DIFFERENCES with its reason; there are none. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";

/** The old texts, copied from the sources before the change. `item` is the Item id. */
const OLD = {
	budget: (db: SessionDbHandle, item: string) => (db.sqlite.prepare(`SELECT (EXISTS (SELECT 1 FROM agent_spawn_deliveries delivery WHERE delivery.item_id = @item)
		OR EXISTS (SELECT 1 FROM captain_runtime_notice_deliveries delivery WHERE delivery.item_id = @item)
		OR EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries delivery WHERE delivery.item_id = @item)) AS n`).get({ item }) as { n: number }).n === 1,
	sleep: (db: SessionDbHandle, item: string) => Boolean(db.sqlite.prepare(`
		SELECT 1 WHERE EXISTS (SELECT 1 FROM agent_spawn_deliveries WHERE item_id=?)
		   OR EXISTS (SELECT 1 FROM captain_runtime_notice_deliveries WHERE item_id=?)
		   OR EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries WHERE item_id=?)
	`).get(item, item, item)),
	history: (db: SessionDbHandle, item: string) => Boolean(db.sqlite.prepare(`SELECT 1 FROM conversation_items WHERE item_id=@item AND (
		    EXISTS (SELECT 1 FROM agent_spawn_deliveries delivery WHERE delivery.item_id=conversation_items.item_id)
		    OR EXISTS (SELECT 1 FROM captain_runtime_notice_deliveries notice WHERE notice.item_id=conversation_items.item_id)
		    OR EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries ending WHERE ending.item_id=conversation_items.item_id))`).get({ item })),
};

const KNOWN_DIFFERENCES: string[] = [];

type Kind = "user_input" | "plain_system" | "runtime" | "spawn" | "flow" | "stop_summary" | "direct_chat";
const EXPECTED_NOTICE: Record<Kind, boolean> = { user_input: false, plain_system: false, runtime: true, spawn: true, flow: true, stop_summary: false, direct_chat: false };

type Fixture = {
	world: IdleWorld;
	captainTurnId: string;
	/** System Items produced by the live Captain Turn. */
	systemItems: Record<"plain_system" | "runtime" | "spawn" | "flow" | "stop_summary", string>;
	/** Queued Captain commands: the input Item of each and its client command id. */
	queued: Array<{ kind: Kind; commandId: string; clientCommandId: string; itemId: string }>;
	plainInput: string;
	directChat: string;
};

async function build(): Promise<Fixture> {
	const world = await openIdleWorld(START);
	const tester = addTeammate(world, "tester");
	// Sources that have ended: a background command, a notify Nimbling, a Flow (each one by an earlier Captain Turn, which has finished).
	const shell = endedShellNotice(world, CAPTAIN_HANDLE, "eqshell");
	const spawnTurn = addTurn(world, CAPTAIN_HANDLE, "eqspawn");
	const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, spawnTurn, "eqspawn_m");
	endChild(world, nimbling.childTurnId);
	finishTurn(world, spawnTurn, CAPTAIN_HANDLE.conversationId);
	endedFlow(world, "flow_eq");
	// A second shell and spawn for the queued notice commands.
	const shell2 = endedShellNotice(world, CAPTAIN_HANDLE, "eqshell2");
	const spawn2Turn = addTurn(world, CAPTAIN_HANDLE, "eqspawn2");
	const nimbling2 = spawnNotifyChild(world, CAPTAIN_HANDLE, spawn2Turn, "eqspawn2_m");
	endChild(world, nimbling2.childTurnId);
	finishTurn(world, spawn2Turn, CAPTAIN_HANDLE.conversationId);
	endedFlow(world, "flow_eq2");

	const captainTurnId = addTurn(world, CAPTAIN_HANDLE, "eqlive", { start: true });
	const plain = moreSystemItem(world, CAPTAIN_HANDLE, captainTurnId, "eq_plain");
	const runtime = moreSystemItem(world, CAPTAIN_HANDLE, captainTurnId, "eq_runtime");
	insertRuntimeDelivery(world.db, shell.noticeId, runtime, world.tick());
	const spawn = moreSystemItem(world, CAPTAIN_HANDLE, captainTurnId, "eq_spawn");
	insertSpawnDelivery(world.db, nimbling.agentSpawnId, spawn, world.tick());
	const flowRun = moreSystemItem(world, CAPTAIN_HANDLE, captainTurnId, "eq_flow");
	insertFlowDelivery(world.db, "flow_eq", "in_turn", flowRun, world.tick());
	const stop = world.db.transaction((tx) => appendAcceptedItemInTx(tx, {
		item_id: "item_eq_stop", conversation_id: CAPTAIN_HANDLE.conversationId, item_kind: "system",
		json_body: { kind: SESSION_STOP_SUMMARY_KIND, text: "Stopped." }, producer_turn_id: captainTurnId, created_at: world.tick(),
	})).item_id;

	// Queued Captain commands while the Turn lives: a person's message, and three notice commands (each carried by a delivery on its input).
	const queued: Fixture["queued"] = [];
	const queue = (kind: Kind, clientCommandId: string, tag: string) => {
		const result = submitCommand(world.db, {
			client_command_id: clientCommandId, command_type: "captain.send_message", conversation_id: CAPTAIN_HANDLE.conversationId,
			input: { text: `Queued ${tag}` }, server_ids: { command_id: `command_${tag}`, input_item_id: `item_${tag}` }, now: world.tick(),
		});
		if (result.kind !== "accepted") throw new Error(`queued ${tag}: ${result.kind}`);
		queued.push({ kind, commandId: result.command.command_id, clientCommandId, itemId: `item_${tag}` });
	};
	queue("user_input", "client_eq_person", "eq_person");
	queue("runtime", "captain_runtime_notice_eq_q1", "eq_q1");
	queue("spawn", "agent_spawn_notice_eq_q2", "eq_q2");
	queue("flow", "captain_flow_terminal_eq_q3", "eq_q3");
	insertRuntimeDelivery(world.db, shell2.noticeId, "item_eq_q1", world.tick());
	insertSpawnDelivery(world.db, nimbling2.agentSpawnId, "item_eq_q2", world.tick());
	insertFlowDelivery(world.db, "flow_eq2", "notice_turn", "item_eq_q3", world.tick());
	// A forged one: the reserved id prefix but no delivery record on its Item (what a person typing such an id would make).
	queue("user_input", "captain_runtime_notice_forged", "eq_forged");

	const directChat = world.db.transaction((tx) => appendAcceptedItemInTx(tx, {
		item_id: "item_agent_direct_eq", conversation_id: tester.conversationId, item_kind: "user_input", text_body: "hello Tester", created_at: world.tick(),
	})).item_id;
	return { world, captainTurnId: captainTurnId, systemItems: { plain_system: plain, runtime, spawn, flow: flowRun, stop_summary: stop }, queued, plainInput: "item_eqlive", directChat };
}

describe("runtime notice recognition: the old texts and the one judgement agree", () => {
	it("gives the same answer for every Item in the set", async () => {
		const { world, systemItems, queued, plainInput, directChat } = await build();
		const db = world.db;
		const rows: Array<{ name: string; kind: Kind; item: string }> = [
			{ name: "ordinary user input", kind: "user_input", item: plainInput },
			{ name: "direct chat", kind: "direct_chat", item: directChat },
			...(Object.entries(systemItems) as Array<[keyof Fixture["systemItems"], string]>).map(([kind, item]) => ({ name: `system ${kind}`, kind, item })),
			...queued.map((entry) => ({ name: `queued ${entry.clientCommandId}`, kind: entry.kind, item: entry.itemId })),
		];
		const differences: string[] = [];
		for (const row of rows) {
			const now = (db.sqlite.prepare(`SELECT ${noticeInputItemSql("@item")} AS n`).get({ item: row.item }) as { n: number }).n === 1;
			expect(now, `${row.name}: expected notice=${EXPECTED_NOTICE[row.kind]}`).toBe(EXPECTED_NOTICE[row.kind]);
			for (const [place, old] of Object.entries(OLD)) if (old(db, row.item) !== now) differences.push(`${row.name} / ${place}`);
		}
		expect(differences.filter((entry) => !KNOWN_DIFFERENCES.includes(entry))).toEqual([]);
	});

	it("queue guard: a delivery record makes a command a notice; a plain command or a reserved id without a record is not", async () => {
		const { world, queued } = await build();
		const verdict = Object.fromEntries(queued.map((entry) => [entry.clientCommandId, world.db.transaction((tx) =>
			isRuntimeNoticeCommand(tx, { input_item_id: entry.itemId }))]));
		expect(verdict).toEqual({
			client_eq_person: false,
			captain_runtime_notice_eq_q1: true,
			agent_spawn_notice_eq_q2: true,
			captain_flow_terminal_eq_q3: true,
			// The entries now refuse a reserved id, so a command with the prefix and no delivery record is left only in an old Session;
			// such commands are not supported and the one judgement reads the delivery record alone.
			captain_runtime_notice_forged: false,
		});
	});

	it("graph.run wait does not misjudge once the notice is delivered: a queued command with the reserved id and a delivery record on its Item is a notice, a person's message (or a forged id with no record) is input", async () => {
		const { world, captainTurnId: captainTurnId, queued } = await build();
		for (const entry of queued) {
			// Each command alone: the others are marked as already told, so this one decides the wake.
			const told = new Set(queued.filter((other) => other !== entry).map((other) => other.commandId));
			const noticeWake = readNoticeWake(world.db, captainTurnId, told, new Set());
			const isNotice = entry.kind !== "user_input";
			expect(noticeWake?.reason, `graph.run wait ${entry.clientCommandId}`).toBe(isNotice ? "runtime_notice" : undefined);
		}
	});

	it("history rebuild and compaction input still include the notices (all three kinds) and the Stop summary, and leave out a plain system Item", async () => {
		const { world, captainTurnId: captainTurnId, systemItems } = await build();
		const ids = new Set(readCaptainTurnProducedHistory(world.db, captainTurnId, 1).map((item) => item.itemId));
		expect(ids.has(systemItems.runtime)).toBe(true);
		expect(ids.has(systemItems.spawn)).toBe(true);
		expect(ids.has(systemItems.flow)).toBe(true);
		expect(ids.has(systemItems.stop_summary)).toBe(true);
		expect(ids.has(systemItems.plain_system)).toBe(false);
	});
});
