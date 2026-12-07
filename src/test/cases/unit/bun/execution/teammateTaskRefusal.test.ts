import { describe, expect, it } from "vitest";
import type { ModelToolCall } from "../../../../../model";
import type { AnyToolHandler } from "../../../../../tools";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { createGraphFixtureBuilder } from "../../../../support";
import { completeVisit } from "../../../../support/fixtures/server/turnRequestEntry.support";

const PROBE = "tool:task_refusal_probe";
for (const parent of ["Captain", "node worker", "Teammate planner"] as const) {
	for (const batch of [false, true]) {
		it(`${parent}: explains a Teammate's narrowed task for ${batch ? "a whole batch" : "one call"}`, async () => {
			let delegated = false, childCalled = false, executions = 0;
			let reviewerId: string, plannerId: string;
			const handler: AnyToolHandler = { spec: { tool_id: PROBE, display_name: "Task probe", description: "Count real handler calls.", kind: "builtin", mutating: true, input_schema: { type: "object", additionalProperties: false }, source: { component: "tools", ref: PROBE } }, execute() { executions++; return { ok: true, summary: "The probe ran" }; } };
			const spawn: ModelToolCall = { tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do the narrowed task.", mode: "foreground", target: { kind: "teammate", teammate_id: "reviewer" }, requested_ability_policy: { id: "opaque-task-policy", tools: { toolIds: { deny: [PROBE] } } } } };
			const calls: ModelToolCall[] = [{ tool_call_id: "blocked", tool_id: PROBE, arguments_json: {} }, ...(batch ? [{ tool_call_id: "sibling", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Must not start", target: { kind: "new" } } }] : [])];
			await withAsyncKeepWorld({ tag: `task-refusal-${parent}-${batch}`, teammates: [teammateDefinition("reviewer", "Do your task."), teammateDefinition("planner", "Delegate the task.")],
				contextOptions: { extraCapabilities: [{ capability_id: "task-refusal-probe", display_name: "Task probe", phase: "phase2", handlers: [handler] }] },
				script: call => {
					if (call.actorId === reviewerId) {
						if (!childCalled) { childCalled = true; return { tools: calls }; }
						return { text: "I could not use the probe; task completed with the available tools." };
					}
					const isParent = parent === "Captain" ? call.actorId === "actor_captain" : parent === "Teammate planner" ? call.actorId === plannerId : !!call.request.provenance.node_run_id;
					if (isParent && !delegated) { delegated = true; return { tools: [spawn] }; }
					return call.request.provenance.node_run_id ? { tools: [completeVisit("complete")] } : { text: "Parent completed." };
				},
			}, async world => {
				reviewerId = world.teammates.get("reviewer")!.actorId; plannerId = world.teammates.get("planner")!.actorId;
				if (parent === "Captain") await world.sendCaptain("Delegate once.");
				else if (parent === "Teammate planner") await world.sendTeammate("planner", "Delegate once.");
				else {
					const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "planner" }, { teammateId: "reviewer" }] } }).start("start")
						.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate once.", teammate_ref: { teammateId: "planner" } }).end("end")
						.edge("in", "start", "worker").edge("out", "worker", "end").build();
					const saved = await world.saveGraph(graph, "task-source");
					const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "run-task-source", requestedBy: { actorId: "actor_captain" } });
					expect(started.flowRunId).toBeTruthy();
					expect((await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
				}
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const childId = world.teammates.get("reviewer")!.actorId;
				const requests = world.model.requests.filter(call => call.actorId === childId);
				expect(requests).toHaveLength(2);
				expect(requests[0]!.request.tools?.map(tool => tool.id)).toEqual(expect.arrayContaining([PROBE, "tool:agent.spawn"]));
				expect(executions).toBe(0);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
				for (const call of calls) {
					const row = world.db.sqlite.prepare("SELECT tool.error_json FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE item.producer_turn_id=? AND json_extract(item.json_body,'$.model_tool_call_id')=?").get(requests[0]!.turnId!, call.tool_call_id) as { error_json: string };
					const message = `${batch ? "No tool handlers ran. " : ""}Tool ${PROBE} is one of your tools, but this task was handed to you by ${parent} with fewer abilities, and they do not include ${PROBE}. Do the task with what it allows, or say in your reply what you could not do.`;
					expect(JSON.parse(row.error_json)).toEqual({ code: "tool_not_allowed_in_task", message, retryable: false });
					const result = requests[1]!.request.input.find(item => item.tool_result?.toolCallId === call.tool_call_id)?.tool_result;
					expect(result).toMatchObject({ ok: false, modelText: expect.stringContaining(message) });
				}
			});
		});
	}
}
