import { expect, it } from "vitest";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import type { ModelToolCall } from "../../../../../model";
import type { AnyToolHandler } from "../../../../../tools";
import { withAsyncKeepWorld, type KeepReply } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

const PROBE = "tool:direct_task_probe", INVENTED = "fabricated_name_zzz";
for (const [kind, batch, invented] of [
 ["teammate", false, false], ["teammate", true, false], ["nimbling", false, false],
 ["teammate", false, true], ["teammate", true, true],
] as const) it(`${kind} direct conversation: ${invented ? "unlisted name" : "listed but forbidden"} ${batch ? "atomic batch" : "single call"}`, async () => {
 let actorId = "", executions = 0;
 const denied = invented ? INVENTED : PROBE;
 const calls: ModelToolCall[] = [{ tool_call_id: "denied", tool_id: denied, arguments_json: {} }, ...(batch ? [{ tool_call_id: "sibling", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Must not start", mode: "foreground", target: { kind: "new" } } }] : [])];
 const handler: AnyToolHandler = { spec: { tool_id: PROBE, description: "Count real executions", input_schema: { type: "object", additionalProperties: false }, kind: "builtin", mutating: true, source: { component: "tools", ref: PROBE } }, execute() { executions++; return { ok: true, summary: "Executed" }; } };
 await withAsyncKeepWorld({ tag: `direct-task-${kind}-${batch}-${invented}`, teammates: [teammateDefinition("reviewer", "Finish the task")],
  contextOptions: { captainEffectivePolicy: createCaptainEffectivePolicy({ id: "opaque-session-settings", tools: { toolIds: { deny: [PROBE] } } }), extraCapabilities: [{ capability_id: "direct-task-probe", display_name: "Probe", phase: "phase2", handlers: [handler] }] },
  script: (call): KeepReply => { actorId = call.actorId!; return call.turnRequest === 1 ? { tools: calls } : { text: "Finished with the tools allowed here" }; },
 }, async world => {
  if (kind === "teammate") await world.sendTeammate("reviewer", "Try the tool");
  else {
   const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`, body: JSON.stringify({ client_command_id: "create-nimbling", payload: {} }) });
   const owner = JSON.parse(created.body) as { status: string; conversation_id: string }; expect(owner.status).toBe("created");
   await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/conversations/${owner.conversation_id}/agent-messages`, body: JSON.stringify({ client_command_id: "message-nimbling", payload: { message: "Try the tool" } }) });
  }
  await world.waitForAgentsIdle();
  const requests = world.model.requests.filter(call => call.actorId === actorId); expect(requests).toHaveLength(2);
  expect(requests[0]!.request.tools?.some(tool => tool.id === denied)).toBe(!invented);
  expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(requests[0]!.turnId!)).toMatchObject({ parent_turn_id: null });
  expect(executions).toBe(0); expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
  const message = `${batch ? "No tool handlers ran. " : ""}${invented ? "Tool fabricated_name_zzz is not one of your tools. Call only the tools listed in this request." : "Tool tool:direct_task_probe is in your tool list, but this conversation's current settings do not allow it. Use the tools allowed here, or tell the user what you could not do."}`;
  const code = invented ? "tool_not_visible" : "tool_not_allowed_in_task";
  for (const call of calls) {
   const row = world.db.sqlite.prepare("SELECT tool.error_json FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE item.producer_turn_id=? AND json_extract(item.json_body,'$.model_tool_call_id')=?").get(requests[0]!.turnId!, call.tool_call_id) as { error_json: string };
   expect(JSON.parse(row.error_json)).toEqual({ code, message, retryable: false });
   const result = requests[1]!.request.input.find(item => item.tool_result?.toolCallId === call.tool_call_id)!.tool_result!;
   expect(result.ok).toBe(false); expect(result.modelText).toContain(message); expect(result.modelText).toContain(code);
  }
  world.assertSound();
 });
});
