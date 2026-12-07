import { describe, expect, it } from "vitest";
import { readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { runGraphVersionCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { readCommandByIdSync, readConversationInterruptNoticeFactsSync, submitCommand } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { heldQueueControl, heldQueuePage, heldSessionControl, withInterruptHeldNotice } from "../../../../support/fixtures/server/interruptHeldNotice.support";

describe("behavior 6: Interrupt-held notices do not reserve an otherwise idle Teammate", () => {
	for (const source of ["reminder", "shell", "spawn"] as const) it(`${source}: the retained delivery is idle and the page Run really enters its Teammate node`, async () => {
		await withInterruptHeldNotice({ source }, async ({ world, owner }) => {
			const before = heldQueuePage(world, owner.conversationId);
			expect(readTeammateIdleReports(world.context, ["reviewer"])).toEqual([{ teammate_id: "reviewer", idle: true, reasons: [], text: "" }]);
			const saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start()
				.aiNode("work", { context_mode: "fresh", initial_prompt: "GRAPH_WITH_HELD_TEAMMATE", teammate_ref: { teammateId: "reviewer" } })
				.end().edge("in", "start", "work").edge("out", "work", "end").build());
			const node = world.model.holdRequest(call => call.request.input.some(item => item.text.includes("GRAPH_WITH_HELD_TEAMMATE")));
			let starting: ReturnType<typeof runGraphVersionCommand> | undefined;
			try {
				starting = runGraphVersionCommand(world.context, { ...saved, clientCommandId: world.ids.next("page_run"), requestedBy: { actorId: "user" } });
				const call = await node.entered;
				const deliveryItem = readCommandByIdSync(world.db, before.items[0]!.command_id)!.input_item_id;
				// The original tool arguments legitimately mention the marker in retained history; the held delivery itself must not enter.
				expect(deliveryItem).toBeTruthy();
				expect(call.request.input.some(item => item.provenance?.ref === deliveryItem)).toBe(false);
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
				expect(heldQueuePage(world, owner.conversationId).items.map(item => item.command_id)).toEqual(before.items.map(item => item.command_id));
				node.release();
				const started = await starting;
				expect(started.status, JSON.stringify(started)).toBe("accepted");
				await waitUntil(() => !world.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')").get(), "the admitted Teammate graph actually finishes");
				await world.waitForAgentsIdle();
				expect((await world.turns(owner.conversationId)).filter(turn => turn.input_item_id === readCommandByIdSync(world.db, before.items[0]!.command_id)?.input_item_id)).toEqual([]);
				for (const row of before.items) expect(readCommandByIdSync(world.db, row.command_id)?.status).toBe("queued");
				world.assertSound();
			} finally { node.release(); await starting; await world.waitForCaptainIdle(); }
		});
	});

	it("Captain graph.run passes call-time admission with only a held notice, and its node actually runs", async () => {
		let saved: { graphId: string; graphVersionId: string };
		let called = false;
		await withInterruptHeldNotice({ reply: call => {
			if (call.actorId !== "actor_captain" || called) return;
			called = true;
			return { tools: [{
			tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { graph_id: saved.graphId, graph_version_id: saved.graphVersionId, mode: "foreground" },
		}] };
		} }, async ({ world, owner }) => {
			saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start()
				.aiNode("work", { context_mode: "fresh", initial_prompt: "CAPTAIN_GRAPH_HELD_TEAMMATE", teammate_ref: { teammateId: "reviewer" } })
				.end().edge("in", "start", "work").edge("out", "work", "end").build());
			await world.sendCaptain("Run the graph"); await world.waitForCaptainIdle();
			expect(world.model.requests.some(call => call.request.input.some(item => item.text.includes("CAPTAIN_GRAPH_HELD_TEAMMATE")))).toBe(true);
			expect(world.db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
			expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
			world.assertSound();
		});
	});

	for (const receiver of ["captain", "teammate"] as const) for (const source of receiver === "captain" ? ["reminder", "flow"] as const : ["reminder"] as const) {
		it(`${receiver}/${source}: the page reports the whole queue's effective head, preserves rows and positions, and respects Hold`, async () => {
			await withInterruptHeldNotice({ receiver, source }, async ({ world, owner }) => {
				const only = heldQueuePage(world, owner.conversationId, 1);
				expect.soft(only).not.toHaveProperty("head_command_id");
				expect.soft(only).not.toHaveProperty("automatic_head_command_id");
				expect(only.pending_count).toBe(1);
				await heldSessionControl(world, "pause");
				const result = submitCommand(world.db, { command_type: receiver === "captain" ? "captain.send_message" : "ainode.send_message",
					client_command_id: world.ids.next("behind"), conversation_id: owner.conversationId, input: { text: "USER_BEHIND_HELD_NOTICE" }, now: world.now() });
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				for (const held of [false, true]) {
					if (held) await heldQueueControl(world, owner.conversationId, "hold");
					const first = heldQueuePage(world, owner.conversationId, 1);
					expect.soft(first).toMatchObject({ pending_count: 2, held, head_command_id: result.command.command_id });
					if (held) expect.soft(first).not.toHaveProperty("automatic_head_command_id");
					else expect.soft(first.automatic_head_command_id).toBe(result.command.command_id);
					expect(first.items.map(item => [item.command_id, item.effective_position])).toEqual([[only.items[0]!.command_id, 1]]);
					const second = heldQueuePage(world, owner.conversationId, 1, first.page.next_cursor);
					expect.soft(second.head_command_id).toBe(result.command.command_id);
					expect(second.items.map(item => [item.command_id, item.effective_position])).toEqual([[result.command.command_id, 2]]);
				}
				await heldQueueControl(world, owner.conversationId, "release");
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toHaveLength(1);
				await heldSessionControl(world, "continue");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversationId)).toEqual([]);
				world.assertSound();
			});
		});
	}
});
