import { expect } from "vitest";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../config";
import { wakeModelRetries } from "../../../../model";
import { postTurnSteerRoute } from "../../../../server/conversations/steerCommandHandlers";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type KeepRequest } from "./asyncKeepWorld.support";
import { completeVisit, runEntryGraph } from "./turnRequestEntry.support";
import { createGraphFixtureBuilder } from "../..";

const checkpoint = (call: KeepRequest) => call.request.input.some(item => item.provenance?.ref === "context-compaction-request");
export async function captureCompactionRetry(owner: "captain" | "teammate" | "node") {
	let normal = 0, compactions = 0;
	await withAsyncKeepWorld({ tag: `capture-compaction-retry-${owner}`, teammates: [teammateDefinition("reviewer", "Review the result")],
		contextOptions: { modelRuntimeConfig: { ...resolveDefaultProductModelRuntimeConfig(), providers: {}, retry: { policy: { base_delay_ms: 60_000, max_delay_ms: 60_000 } } } },
		script: call => {
			const matches = owner === "captain" ? call.actorId === "actor_captain" : owner === "node" ? !!call.request.provenance.node_run_id : call.actorId !== "actor_captain";
			if (!matches) return { text: "NOTICE ACK" };
			if (checkpoint(call)) {
				compactions++;
				return compactions === 1 ? { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "Retry the same checkpoint sample", retryable: true } }] } : { text: "Earlier work wrote seed.txt. Keep the assignment." };
			}
			normal++;
			if (normal <= 2) return { tools: [{ tool_call_id: `seed-${normal}`, tool_id: "tool:file.write", arguments_json: { path: `seed-${normal}.txt`, content: "Real earlier work" } }] };
			if (normal === 3) return { fail: { code: "provider_context_length", message: "Compact this real work request" } };
			return owner === "node" ? { tools: [completeVisit("finish")] } : { text: "DONE WITH LATER GUIDE" };
		},
	}, async world => {
		const firstCheckpoint = world.model.holdRequest(checkpoint);
		const running = owner === "node" ? runEntryGraph(world) : owner === "captain" ? world.sendCaptain("Do one real step", "start") : world.sendTeammate("reviewer", "Do one real step", "start");
		try {
			const first = await firstCheckpoint.entered;
			firstCheckpoint.release();
			await expect.poll(() => !!world.db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.model_retry_updated' AND subject_id=? AND json_extract(payload_json,'$.phase')='waiting'").get(first.turnId!)).toBe(true);
			const guided = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: first.request.provenance.conversation_id! }, {
				client_command_id: "during-checkpoint-retry", payload: { expected_turn_id: first.turnId, input_content: { parts: [{ type: "text", text: "GUIDE ARRIVED DURING CHECKPOINT RETRY" }] }, requested_by: { actor_id: "actor_captain" } },
			});
			expect(guided.body.status).toBe("accepted");
			wakeModelRetries({ turn_id: first.turnId! }, "manual");
			await running; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			const sameTurn = world.model.requests.filter(call => call.turnId === first.turnId);
			const checkpoints = sameTurn.filter(checkpoint);
			expect(checkpoints.length).toBeGreaterThanOrEqual(2);
			expect(checkpoints[1]!.request.input).toEqual(checkpoints[0]!.request.input);
			expect(JSON.stringify(checkpoints[1]!.request.input)).not.toContain("GUIDE ARRIVED DURING CHECKPOINT RETRY");
			const after = sameTurn.slice(sameTurn.indexOf(checkpoints[1]!) + 1).filter(call => !checkpoint(call));
			expect(after.some(call => JSON.stringify(call.request.input).includes("GUIDE ARRIVED DURING CHECKPOINT RETRY"))).toBe(true);
		} finally { firstCheckpoint.release(); wakeModelRetries({}, "manual"); await running; }
	});
}

export async function captureNoAnswerBudget() {
	await withAsyncKeepWorld({ tag: "capture-no-answer-budget", teammates: [{ ...teammateDefinition("reviewer", "Do one step"), maxTurns: 1 }],
		script: () => ({ tools: [{ tool_call_id: "work", tool_id: "tool:file.write", arguments_json: { path: "one.txt", content: "One step, no final answer" } }] }),
	}, async world => {
		await world.sendTeammate("reviewer", "Work without a final answer", "no-answer"); await world.waitForAgentsIdle();
		expect(world.model.requests).toHaveLength(1);
		expect((await world.turns(world.teammates.get("reviewer")!.conversationId))[0]?.status).toBe("failed");
	});
}

export async function captureNodeNoAnswerBudget() {
	await withAsyncKeepWorld({ tag: "capture-node-no-answer-budget", teammates: [{ ...teammateDefinition("reviewer", "Do one step"), maxTurns: 1 }], script: call =>
		call.request.provenance.node_run_id ? { tools: [{ tool_call_id: "node-work", tool_id: "tool:file.write", arguments_json: { path: "one-node.txt", content: "No completion" } }] } : { text: "FLOW END ACK" },
	}, async world => {
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "One real tool step", teammate_ref: { teammateId: "reviewer" } })
			.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
		const saved = await world.saveGraph(graph, "node-budget");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "node-budget-run", requestedBy: { actorId: "actor_captain" } });
		const outcome = await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! });
		expect(outcome.result).toMatchObject({ kind: "terminal", status: "failed" });
		expect(world.model.requests.filter(call => call.request.provenance.node_run_id)).toHaveLength(1);
		await world.waitForCaptainIdle();
	});
}
