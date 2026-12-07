import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { ModelToolCall } from "../../../../model";
import { createGraphFixtureBuilder } from "../..";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../questionnaire.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "./asyncKeepWorld.support";

export const entryGraph = () => createGraphFixtureBuilder().start("start")
	.aiNode("worker", { context_mode: "fresh", initial_prompt: "Complete this visit." }).end("end")
	.edge("in", "start", "worker").edge("out", "worker", "end").build();
export const completeVisit = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:ai_node.complete", arguments_json: { text: "VISIT COMPLETE" } });
export async function runEntryGraph(world: AsyncKeepWorld) {
	const saved = await world.saveGraph(entryGraph(), "capture");
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "run-capture", requestedBy: { actorId: "actor_captain" } });
	expect(started.flowRunId).toBeTruthy();
	const outcome = await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! });
	expect(outcome.result).toMatchObject({ kind: "terminal", status: "succeeded" });
	await world.waitForCaptainIdle();
}

export async function captureMixedEntry(owner: "captain" | "node", kind: "graph" | "spawn" | "questionnaire") {
	let emitted = false;
	const special: ModelToolCall = kind === "graph"
		? { tool_call_id: "mixed-special", tool_id: "tool:graph.create", arguments_json: { source: "name: Must never save" } }
		: kind === "spawn" ? { tool_call_id: "mixed-special", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Must never start", target: { kind: "new" } } }
		: { tool_call_id: "mixed-special", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Must never ask") };
	const write: ModelToolCall = { tool_call_id: "mixed-write", tool_id: "tool:file.write", arguments_json: { path: "must-not-exist.txt", content: "MIXED SIDE EFFECT" } };
	await withAsyncKeepWorld({ tag: `capture-mixed-${owner}-${kind}`, script: call => {
		if ((owner === "captain" ? call.actorId === "actor_captain" : !!call.request.provenance.node_run_id)) {
			if (!emitted) { emitted = true; return { tools: [special, write] }; }
			return owner === "captain" ? { text: "Refused, done." } : { tools: [completeVisit("complete")] };
		}
		return { text: "NOTICE ACK" };
	} }, async world => {
		if (owner === "captain") expect((await world.sendCaptain("Check mixed admission", "mixed-input")).body.status).toBe("completed");
		else await runEntryGraph(world);
		const requests = world.model.requests.filter(call => owner === "captain" ? call.actorId === "actor_captain" : !!call.request.provenance.node_run_id);
		expect(requests.length).toBeGreaterThanOrEqual(2);
		const results = requests[1]!.request.input.flatMap(item => item.tool_result ? [item.tool_result] : []);
		for (const id of ["mixed-special", "mixed-write"]) expect(results.find(result => result.toolCallId === id)?.ok, JSON.stringify(results)).toBe(false);
		expect(existsSync(join(world.db.session.project_root, "must-not-exist.txt"))).toBe(false);
		expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM input_requests").get()).toEqual({ n: 0 });
		expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
		// The node refuses these ordinary calls separately: Graph by role, file.write by visibility.
		if (owner === "node" && kind === "graph") {
			expect(results.find(result => result.toolCallId === "mixed-special")?.modelText).toContain("Only Captain builds and runs graphs.");
			const writeResult = results.find(result => result.toolCallId === "mixed-write")!;
			expect(writeResult.modelText).toContain("tool_not_visible");
			expect(writeResult.modelText).not.toContain("No tool handlers ran.");
		}
	});
}

/** Real Teammates, one request gate per sibling; no fabricated Actor or spawn facts. */
export async function captureSiblingOrder(order: readonly ["A" | "B", "A" | "B"]) {
	let spawned = false;
	await withAsyncKeepWorld({ tag: `capture-siblings-${order.join("")}`, teammates: [teammateDefinition("A", "Answer A"), teammateDefinition("B", "Answer B")], script: call => {
		if (call.actorId !== "actor_captain") return { text: `CHILD ${call.actorId}` };
		if (!spawned) { spawned = true; return { tools: ["A", "B"].map(id => ({ tool_call_id: `spawn-${id}`, tool_id: "tool:agent.spawn", arguments_json: { prompt: `Answer ${id}`, mode: "foreground", target: { kind: "teammate", teammate_id: id } } })) }; }
		return { text: "BOTH JOINED" };
	} }, async world => {
		const held = new Map(["A", "B"].map(id => [id, world.model.holdRequest(call => call.actorId === world.teammates.get(id)!.actorId)]));
		const running = world.sendCaptain("Join two Teammates", "siblings");
		try {
			await Promise.all([...held.values()].map(hold => hold.entered));
			for (const id of order) {
				const hold = held.get(id)!, first = await hold.entered;
				hold.release();
				await expect.poll(() => (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turnId!) as { status: string }).status).toBe("completed");
				if (id === order[0]) expect(world.model.requests.filter(call => call.actorId === "actor_captain")).toHaveLength(1);
			}
			expect((await running).body.status).toBe("completed");
			const captainRequests = world.model.requests.filter(call => call.actorId === "actor_captain");
			expect(captainRequests).toHaveLength(2);
			expect(captainRequests[1]!.request.input.flatMap(item => item.tool_result ? [item.tool_result.toolCallId] : [])).toEqual(["spawn-A", "spawn-B"]);
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM agent_spawns s JOIN turns t ON t.turn_id=s.child_turn_id WHERE t.status='completed'").get()).toEqual({ n: 2 });
		} finally { for (const hold of held.values()) hold.release(); await running; }
	});
}

/** A real default AINode creates an ordinary Actor parented to Captain; reuse it only after the Flow ends. */
export async function captureOrdinaryReuse() {
	let target: string | undefined, delegated = false;
	await withAsyncKeepWorld({ tag: "capture-ordinary-reuse", script: (call: KeepRequest) => {
		if (call.request.provenance.node_run_id) return { tools: [completeVisit("node-complete")] };
		if (call.actorId !== "actor_captain") return { text: "ORDINARY REUSED" };
		if (target && !delegated) { delegated = true; return { tools: [{ tool_call_id: "reuse-ordinary", tool_id: "tool:agent.spawn", arguments_json: { prompt: "A later ordinary task", target: { kind: "agent", actor_id: target } } }] }; }
		return { text: "CAPTAIN ACK" };
	} }, async world => {
		await runEntryGraph(world);
		const ordinary = world.db.sqlite.prepare("SELECT actor_id,parent_actor_id FROM actors WHERE actor_kind='ordinary'").get() as { actor_id: string; parent_actor_id: string };
		expect(ordinary).toMatchObject({ parent_actor_id: "actor_captain" }); target = ordinary.actor_id;
		expect((await world.sendCaptain("Reuse my existing ordinary Agent", "reuse-input")).body.status).toBe("completed");
		await world.waitForAgentsIdle();
		const spawned = world.db.sqlite.prepare("SELECT t.actor_id,t.status FROM agent_spawns s JOIN turns t ON t.turn_id=s.child_turn_id").all();
		expect(spawned).toEqual([{ actor_id: target, status: "completed" }]);
		expect(world.model.requests.some(call => call.actorId === target && !call.request.provenance.node_run_id)).toBe(true);
	});
}
