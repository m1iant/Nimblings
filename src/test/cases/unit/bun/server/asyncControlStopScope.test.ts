import { expect, it } from "vitest";

import { getSessionStopPreviewRoute, postSessionStopRoute } from "../../../../../server";
import type { ModelToolCall } from "../../../../../model";
import { listSessionStopActionsSync, type SessionDbHandle } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { type AsyncKeepWorld, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { testTime } from "../../../../support/common/testTime";

const TEAMMATE = "scope-worker";
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });
type Turn = { turn_id: string; actor_id: string; parent_turn_id: string | null; node_run_id: string | null; status: string };
function turn(db: SessionDbHandle, turnId: string | undefined): Turn | undefined {
	return db.sqlite.prepare("SELECT turn_id, actor_id, parent_turn_id, node_run_id, status FROM turns WHERE turn_id=?")
		.get(turnId ?? "") as Turn | undefined;
}
const spawn = (id: string, prompt: string): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt, mode: "foreground" },
});

it.each(["stop", "kill"] as const)("async control K17: %s records exactly the newly ended Captain, bound node and held foreground child and aborts that child before it replies", async (kind) => {
	let world!: AsyncKeepWorld;
	let nodeChildReplied = false;
	await withAsyncKeepWorld({
		tag: `control-k17-${kind}`, teammates: [teammateDefinition(TEAMMATE, "Carry out the node task.")],
		script: (call) => {
			const current = turn(world.db, call.turnId)!;
			if (call.actorId === "actor_captain" && call.turnRequest === 1)
				return { tools: [spawn("captain_old_child", "HISTORICAL_FOREGROUND_CHILD")] };
			if (current.node_run_id && call.turnRequest === 1)
				return { tools: [spawn("node_held_child", "NODE_FOREGROUND_CHILD")] };
			if (current.parent_turn_id && turn(world.db, current.parent_turn_id)?.node_run_id) nodeChildReplied = true;
			return { text: "The child has completed its task." };
		},
	}, async (opened) => {
		world = opened;
		const captainHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 2);
		const childHold = world.model.holdRequest((call) => {
			const parentId = turn(world.db, call.turnId)?.parent_turn_id;
			return Boolean(parentId && turn(world.db, parentId)?.node_run_id);
		});
		const captainWork = world.sendCaptain("Run the earlier child, then keep working.");
		let flowWork: Promise<unknown> | undefined;
		try {
			const captainCall = await captainHold.entered;
			const captainTurnId = captainCall.turnId!;
			const historicalChildren = world.db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE parent_turn_id=?").all(captainTurnId) as Array<{ turn_id: string; status: string }>;
			expect(historicalChildren).toHaveLength(1);
			expect(historicalChildren[0]!.status).toBe("completed");
			const historicalChildId = historicalChildren[0]!.turn_id;
			expect(captainCall.request.input.some((item) => item.tool_result?.toolCallId === "captain_old_child")).toBe(true);

			const graph = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: TEAMMATE }] } })
				.start("start")
				.aiNode("work", { context_mode: "fresh", initial_prompt: "Delegate the node task to a foreground child.", teammate_ref: { teammateId: TEAMMATE } })
				.end("end").edge("start_work", "start", "work").edge("work_end", "work", "end").build(), `k17_${kind}`);
			const flowRun = await world.context.flowRunService.startGraphVersionRun({ ...graph, clientCommandId: `k17_${kind}_flow`, requestedBy: { actorId: "user" } });
			expect(flowRun.status).toBe("accepted");
			flowWork = drainAppServerRuntime(world.context, flowRun.flowRunId);
			void flowWork.catch(() => { /* Joined below, after releasing the held provider. */ });
			const childCall = await childHold.entered;
			const childTurnId = childCall.turnId!;
			const nodeTurnId = turn(world.db, childTurnId)!.parent_turn_id!;
			expect(turn(world.db, nodeTurnId)).toMatchObject({ actor_id: world.teammates.get(TEAMMATE)!.actorId });
			expect(turn(world.db, nodeTurnId)!.node_run_id).toBeTruthy();
			expect(childCall.cancellation?.aborted).toBe(false);
			expect(nodeChildReplied).toBe(false);
			const openBefore = (world.db.sqlite.prepare("SELECT turn_id, status FROM turns").all() as Array<{ turn_id: string; status: string }>)
				.filter((row) => !TERMINAL.has(row.status)).map((row) => row.turn_id).sort();
			const expected = [captainTurnId, nodeTurnId, childTurnId].sort();
			expect(openBefore, "exactly the three intended Turns are open before the action").toEqual(expected);
			const preview = await getSessionStopPreviewRoute(world.context, { sessionId: world.context.sessionId, kind });
			expect(preview.body.status).toBe("ok");
			if (preview.body.status !== "ok") throw new Error("Session Stop preview unavailable");
			expect(preview.body.turns.total).toBe(openBefore.length);
			expect(preview.body.flow_run_ids).toEqual([flowRun.flowRunId]);

			const response = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: kind }, killBody(`k17_${kind}`));
			expect(response.body.status).toBe("applied");
			if (kind === "kill") await until(() => listSessionStopActionsSync(world.db)[0]?.phase !== "recorded", "Kill complete step");
			const action = listSessionStopActionsSync(world.db)[0]!;
			const actuallyEnded = openBefore.filter((id) => TERMINAL.has(turn(world.db, id)!.status)).sort();
			expect(actuallyEnded, "the real action ends the three open Turns").toEqual(expected);
			expect.soft(action.scope.turn_ids.length, "K17 recorded count equals the preview count").toBe(preview.body.turns.total);
			expect.soft(action.scope.turn_ids.length, "K17 recorded count equals the newly ended count").toBe(actuallyEnded.length);
			expect.soft([...action.scope.turn_ids].sort(), "K17 exact newly ended Turn set").toEqual(actuallyEnded);
			expect.soft(action.scope.turn_ids).toContain(nodeTurnId);
			expect.soft(action.scope.turn_ids).toContain(childTurnId);
			expect.soft(action.scope.turn_ids).not.toContain(historicalChildId);
			expect(new Set(action.scope.turn_ids).size, "no duplicate recorded Turn").toBe(action.scope.turn_ids.length);
			expect(turn(world.db, historicalChildId)!.status).toBe("completed");
			expect.soft(action.scope.stopped_turns.map((entry) => entry.turn_id).sort(), "K17 role entries cover the same exact Turn set").toEqual(actuallyEnded);
			const roles = ["captain", "teammate", "nimbling", "node", "other"] as const;
			for (const role of roles)
				expect.soft(action.scope.stopped_turns.filter((entry) => entry.role === role).length, `K17 ${role} count agrees with preview`).toBe(preview.body.turns[role]);
			const roleTotal = roles.reduce((sum, role) => sum + action.scope.stopped_turns.filter((entry) => entry.role === role).length, 0);
			expect.soft(roleTotal, "K17 role counts sum to the recorded total").toBe(action.scope.turn_ids.length);
			expect.soft(roleTotal, "K17 role counts sum to the preview and newly ended total").toBe(actuallyEnded.length);
			// The fake provider still holds this exact request; cancellation must reach it without a model answer.
			expect(nodeChildReplied).toBe(false);
			expect.soft(childCall.cancellation?.aborted, "K17 node child cancellation arrives before its model hold is released").toBe(true);
			if (kind === "kill") {
				expect.soft(action.phase, "K17 Kill finishes without a failed abort of a historical child").toBe("completed");
				expect.soft(action.steps.find((step) => step.step_key === "complete")?.result).toBe("completed");
			}
		} finally {
			captainHold.release();
			childHold.release();
			await captainWork;
			await flowWork;
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
		}
		const report = world.assertSound();
		expect(report.violations.filter((finding) => finding.invariant === 4)).toEqual([]);
		expect(report.undecidable.filter((finding) => finding.invariant === 4)).toEqual([]);
	});
}, testTime(60_000));
