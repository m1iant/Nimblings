import { describe, expect, it } from "vitest";
import { assistantTextMatchesItems } from "../../../../../core";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withRunningNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { applyQueuedCommand, completeModelCall, completeTurnWithAssistantOutput, ensureCaptainActorConversation, startModelCall, startTurn, submitCommand } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const answers = [
	{ name: "LF suffix", text: "Original response\n" },
	{ name: "leading whitespace", text: " \tOriginal response" },
	{ name: "CRLF suffix", text: "Original response\r\n" },
];

describe("assistant completion preserves model whitespace", () => {
	it("compares both boundaries while rejecting changed body text and internal newlines", () => {
		expect(assistantTextMatchesItems(" \tanswer\r\n", "answer\n")).toBe(true);
		expect(assistantTextMatchesItems("answer\n", " \tanswer\r\n")).toBe(true);
		expect(assistantTextMatchesItems("answer\n", "another answer\n")).toBe(false);
		expect(assistantTextMatchesItems("a\nb", "ab")).toBe(false);
	});
	for (const answer of answers) {
		it(`Captain writer accepts the unchanged completion with ${answer.name}`, async () => {
			const db = await openTempSessionDb();
			ensureCaptainActorConversation(db);
			const admitted = submitCommand(db, { client_command_id: "raw-captain", command_type: "captain.send_message",
				conversation_id: "conversation_captain", input: { text: "Keep the final answer unchanged" } });
			if (admitted.kind !== "accepted") throw new Error(JSON.stringify(admitted));
			const applied = applyQueuedCommand(db, admitted.command.command_id, { turn_id: "raw_captain_turn" });
			expect(applied.applied_turn_id).toBe("raw_captain_turn");
			startTurn(db, "raw_captain_turn");
			startModelCall(db, { model_call_id: "raw_captain_call", turn_id: "raw_captain_turn", provider_id: "fixture", model_id: "fixture" });
			completeModelCall(db, { model_call_id: "raw_captain_call", responses: [{ item_kind: "assistant_output", text_body: answer.text }] });
			completeTurnWithAssistantOutput(db, { turn_id: "raw_captain_turn", status: "completed",
				assistant: { conversation_id: "conversation_captain", text: answer.text, model_call_id: "raw_captain_call" } });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='raw_captain_turn'").get()).toEqual({ status: "completed" });
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_kind='assistant_output'").all()).toEqual([{ text_body: answer.text }]);
		});
	}
	for (const owner of ["Captain", "Teammate"] as const) {
		for (const answer of answers) {
			it(`${owner} completes with ${answer.name} and keeps the exact assistant Item`, async () => {
				await withAsyncKeepWorld({
					tag: `completion-${owner}-${answer.name}`,
					teammates: [teammateDefinition("reviewer", "Review")],
					script: () => ({ text: answer.text }),
				}, async world => {
					const conversationId = owner === "Captain" ? "conversation_captain" : world.teammates.get("reviewer")!.conversationId;
					if (owner === "Captain") await world.sendCaptain("Keep the final answer unchanged");
					else await world.sendTeammate("reviewer", "Keep the final answer unchanged");
					await world.waitForAgentsIdle();
					await world.waitForCaptainIdle();
					expect(await world.turns(conversationId)).toMatchObject([{ status: "completed" }]);
					expect(world.db.sqlite.prepare(`SELECT text_body FROM conversation_items
						WHERE conversation_id=? AND item_kind='assistant_output' ORDER BY item_ordinal`).all(conversationId))
						.toEqual([{ text_body: answer.text }]);
				});
			});
		}
	}
	for (const origin of ["sidebar", "foreground", "background"] as const) {
		it(`${origin} Nimbling completes without rewriting its final newline`, async () => {
			const text = " \tOriginal Nimbling text\r\n";
			await withRunningNimbling(`completion-nimbling-${origin}`, origin, async (world, owner, ignoredFirst, release) => {
				release();
				await world.waitForAgentsIdle();
				await world.waitForCaptainIdle();
				expect(await world.turns(owner.conversationId)).toMatchObject([{ status: "completed" }]);
				expect(world.db.sqlite.prepare(`SELECT text_body FROM conversation_items
					WHERE conversation_id=? AND item_kind='assistant_output' ORDER BY item_ordinal`).all(owner.conversationId))
					.toEqual([{ text_body: text }]);
			}, { script: () => ({ text }) });
		});
	}
});
