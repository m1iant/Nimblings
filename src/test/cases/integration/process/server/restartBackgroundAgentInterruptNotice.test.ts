import { readSessionReopenReportsSync } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import { readCommandByClientIdSync } from "../../../../../storage";
import { sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";
import { testTime } from "../../../../support/common/testTime";

// A background round cut by a real hard kill: startup recovery marks its interruption as a host restart, and the Agent that
// started it reads the unchanged restart wording once after its own real opening. Startup itself creates no delivery.

describe("restart: a background round cut by a hard kill", { timeout: testTime(90_000) }, () => {
	it("restart: the round's end carries the host restart mark and its caller reads the restart wording unchanged", async () => {
		await withRestartHost("background_child_cut", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("child_model_call_in_flight", 30_000);
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const host = await restart.startNextHost(() => ({ text: "noted" }));
			const db = host.db!;
			const childTurnId = String(cut.turn_id);
			const reportItems = readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(report=>report.sections.flatMap(section=>section.items));
			expect(reportItems.find(item=>item.object_id===childTurnId)).toMatchObject({kind:"interrupted_background_turn",current:{state:"informational"}});
			expect(reportItems.filter(item=>item.kind==="owed_notice")).toHaveLength(1);
			const end = db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=? ORDER BY event_seq DESC LIMIT 1").get(childTurnId) as { payload_json: string };
			expect(JSON.parse(end.payload_json)).toEqual({ status: "interrupted", stopped_by: { kind: "system", reason: "host_restart" } });
			const facts = db.sqlite.prepare("SELECT spawn.agent_spawn_id, child.actor_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id").get() as { agent_spawn_id: string; actor_id: string };
			const expected = [
				`[Runtime notice, not a user message] Nimbling (actor_id ${facts.actor_id}) was interrupted by a host restart and was not run again: the agent.spawn ${facts.agent_spawn_id} (your tool call delegate) that you started with mode "background".`,
				"Task: CHILD-CUT-JOB",
				"Its work may be partly done. Check what it changed before relying on it, and spawn it again if you still need the result.",
			].join("\n");
			expect(restart.model!.requests).toHaveLength(0);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			const source = db.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id='actor_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await restart.conversation()).retryable_interrupted_turn_id).toBe(source.turn_id);
			expect(await resumeReopenedTurn(restart, "captain", { ...cut, turn_id: source.turn_id,
				conversation_id: "conversation_captain", actor_id: "actor_captain" }, "resume_child_notice")).toMatchObject({ status: "completed" });
			await waitUntil(() => restart.model!.requests.some((call) => requestText(call).includes(expected)), "Captain told of the restart", { timeoutMs: 20_000 });
			await waitUntil(async () => (await restart.turns()).every((turn) => ["completed", "interrupted"].includes(turn.status)), "Captain idle", { timeoutMs: 20_000 });
			// Nothing reran the child; the notice was handed over once (the store check counts the deliveries that count).
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(childTurnId)).toEqual({ n: 0 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 1 });
			const oldDelivery = db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries ORDER BY delivery_id").all();
			const child = db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(childTurnId) as { conversation_id: string };
			await sendReopenedMessage(restart, "spawned-nimbling", child.conversation_id, "CHAT AFTER LOST TASK", "after_lost_nimbling");
			await host.context!.agentRuntime!.drainReadyTurns();
			await waitUntil(() => restart.model!.requests.some(call => call.actorId === facts.actor_id), "a genuine direct chat with the former background Nimbling");
			const command = readCommandByClientIdSync(db, "after_lost_nimbling");
			expect(command).toMatchObject({ command_type: "ainode.send_message", status: "applied" });
			expect(db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE input_item_id=?").get(command!.input_item_id!)).toEqual({ parent_turn_id: childTurnId });
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries ORDER BY delivery_id").all()).toEqual(oldDelivery);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(childTurnId)).toEqual({ n: 0 });

			restart.assertSound();
		});
	});
});
