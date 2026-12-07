import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

it("captures Captain's pending spawn then shell notice at the same continuation boundary", async () => {
	let captainCalls = 0;
	await withAsyncKeepWorld({ tag: "capture-captain-notice-order", teammates: [teammateDefinition("notice-child", "Answer when released")], script: call => {
		if (call.actorId !== "actor_captain") return { text: "CHILD NOTICE READY" };
		captainCalls++;
		if (captainCalls === 1) return { tools: [{ tool_call_id: "background-child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Finish at the request gate", mode: "background", target: { kind: "teammate", teammate_id: "notice-child" } } }] };
		if (captainCalls === 2) return { tools: [{ tool_call_id: "background-shell", tool_id: "tool:shell.exec", arguments_json: { mode: "background", command: "while [ ! -f release-notice ]; do sleep 0.02; done; printf 'SHELL NOTICE READY'" } }] };
		if (captainCalls === 3) return { tools: [{ tool_call_id: "next-boundary", tool_id: "tool:file.write", arguments_json: { path: "continue.txt", content: "Reach the next real request" } }] };
		return { text: "BOTH NOTICES READ" };
	} }, async world => {
		const child = world.model.holdRequest(call => call.actorId !== "actor_captain");
		const captainRequest = world.model.holdRequest(call => call.actorId === "actor_captain" && call.turnRequest === 3);
		const running = world.sendCaptain("Start both background sources, then continue", "notice-order");
		try {
			const [childCall, captainCall] = await Promise.all([child.entered, captainRequest.entered]);
			child.release(); await world.waitForAgentsIdle();
			expect((world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(childCall.turnId!) as { status: string }).status).toBe("completed");
			writeFileSync(join(world.db.session.project_root, "release-notice"), "release");
			await expect.poll(() => world.db.sqlite.prepare("SELECT count(*) AS n FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref WHERE operation.operation_status='finished'").get()).toEqual({ n: 1 });
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 0 });
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 0 });
			captainRequest.release(); await running; await world.waitForCaptainIdle();
			const next = world.model.requests.find(call => call.turnId === captainCall.turnId && call.turnRequest === 4)!;
			const spawn = world.db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries").get() as { item_id: string };
			const shell = world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").get() as { item_id: string };
			const at = (id: string) => next.request.input.findIndex(item => item.provenance?.ref === id);
			expect(at(spawn.item_id)).toBeGreaterThanOrEqual(0);
			expect(at(shell.item_id)).toBeGreaterThan(at(spawn.item_id));
		} finally {
			child.release(); captainRequest.release();
			writeFileSync(join(world.db.session.project_root, "release-notice"), "cleanup");
			await running;
		}
	});
});
