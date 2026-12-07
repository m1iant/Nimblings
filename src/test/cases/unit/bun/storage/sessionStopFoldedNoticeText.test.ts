import { describe, expect, it } from "vitest";

import { deliverFlowRunTerminalAsCaptainInput } from "../../../../../storage";
import { attachStopSummaryInTx, FOLDED_NOTICES_TOTAL_LIMIT, FOLDED_NOTICE_TEXT_LIMIT, submitSessionStop } from "../../../../../storage/sessions/sessionStopFactOwner";
import { addTurn, finishTurn, openIdleWorld, CAPTAIN_HANDLE, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { STOP_CLOCK } from "../../../../support/fixtures/storage/sessionStopFixture";

// The two folded-notice paths nothing covered, and one size limit for
// the whole summary Item. Clock: 2030-01-01 (the fixture clock). Every notice is a real queued Flow-end notice; only its text is chosen.

let counter = 0;
/** Queues one Flow-end notice for Captain whose text is `text` (the rendered notice Item), while Captain has no Turn. */
function queueNotice(world: IdleWorld, text: string): string {
	counter += 1;
	const flowRunId = `flow_text_${counter}`;
	endedFlow(world, flowRunId);
	expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: flowRunId, render: () => text, now: world.tick() }).kind).toBe("queued");
	return flowRunId;
}
function stopWithCaptainBusy(world: IdleWorld) {
	const open = addTurn(world, CAPTAIN_HANDLE, `captain_open_${(counter += 1)}`);
	const result = submitSessionStop(world.db, { kind: "stop", client_command_id: `stop_text_${(counter += 1)}`, requested_by: { kind: "user" }, now: world.tick() });
	if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
	expect(open).toBeTruthy();
	return result.action;
}
/** Captain's next real input: the Turn the summary rides on. Returns the text the model reads. */
function summaryText(world: IdleWorld): string {
	const turnId = addTurn(world, CAPTAIN_HANDLE, `captain_next_${(counter += 1)}`);
	const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, turnId, world.tick()));
	if (attached.kind !== "attached") throw new Error(`summary not attached: ${JSON.stringify(attached)}`);
	const row = world.db.sqlite.prepare("SELECT json_extract(json_body, '$.text') AS text FROM conversation_items WHERE item_id = ?").get(attached.item_id) as { text: string };
	finishTurn(world, turnId, CAPTAIN_HANDLE.conversationId);
	return row.text;
}
const count = (text: string, char: string) => text.split(char).length - 1;

describe("folded notice text in the summary: the paths and the one limit", () => {
	it("once the total is used up the rest are listed by name only, with the reason and their size, and the text is not silently dropped", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const flowRuns = [1, 2, 3, 4].map((index) => queueNotice(world, `${index}`.padEnd(FOLDED_NOTICE_TEXT_LIMIT, "§")));
		stopWithCaptainBusy(world);
		const text = summaryText(world);
		// 3 x 8000 = 24000 uses the whole total; the fourth is named and says why it has no text.
		expect(FOLDED_NOTICES_TOTAL_LIMIT).toBe(3 * FOLDED_NOTICE_TEXT_LIMIT);
		expect(text).toContain(`--- Flow end ${flowRuns[3]}: text left out, the summary reached its size limit (${FOLDED_NOTICE_TEXT_LIMIT} characters).`);
		for (const flowRun of flowRuns.slice(0, 3)) expect(text).toContain(`--- Flow end ${flowRun}:`);
		expect(count(text, "§")).toBe(3 * (FOLDED_NOTICE_TEXT_LIMIT - 1));
		expect(text).not.toContain("[truncated:");
	});

	it("a notice whose command stored no text is named and says so", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const flowRun = queueNotice(world, "§".repeat(50));
		// The queued command's input Item carries no text (a notice written by an older version): the summary says so instead of showing nothing.
		world.db.sqlite.prepare("DROP TRIGGER IF EXISTS conversation_items_no_update").run();
		world.db.sqlite.prepare("UPDATE conversation_items SET text_body = NULL WHERE item_id = (SELECT input_item_id FROM commands WHERE client_command_id LIKE ?)").run(`%${flowRun}%`);
		stopWithCaptainBusy(world);
		const text = summaryText(world);
		expect(text).toContain(`--- Flow end ${flowRun}: no text was stored for it.`);
	});

	it("two actions reported in one summary Item share one total: the notice text of the whole Item stays within the limit", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		for (let index = 0; index < 3; index += 1) queueNotice(world, "§".repeat(FOLDED_NOTICE_TEXT_LIMIT));
		stopWithCaptainBusy(world);
		// The first Stop's summary has not reached Captain; a second Stop folds three more notices of the same size.
		for (let index = 0; index < 3; index += 1) queueNotice(world, "§".repeat(FOLDED_NOTICE_TEXT_LIMIT));
		stopWithCaptainBusy(world);
		const text = summaryText(world);
		expect(text.match(/Session Stop requested by/g)).toHaveLength(2);
		// One Item, one total: the first action used all of it, so the second action's notices are named without text.
		expect(count(text, "§")).toBeLessThanOrEqual(FOLDED_NOTICES_TOTAL_LIMIT);
		expect(text).toContain("text left out, the summary reached its size limit");
	});
});
