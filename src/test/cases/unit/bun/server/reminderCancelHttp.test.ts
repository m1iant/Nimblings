import { expect, it } from "vitest";
import { createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { readSessionPage } from "../../../../../server";
import { readSessionRemindersForPageSync, prepareSessionRuntimeStartup, recordDueRemindersFiredSync, submitSessionStop } from "../../../../../storage";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// Only model responses are fake; alarms, competing outcomes, route transport and page facts are real.
for (const owner of ["captain", "teammate"] as const) for (const winner of ["user", "timer", "model", "kill"] as const)
it(`${owner}: HTTP alarm Cancel reports ${winner}'s real outcome and never asks the model again`, async () => {
 let target: string | undefined, set = false;
 await withAsyncKeepWorld({ tag: `reminder-http-${owner}-${winner}`, teammates: [{ ...teammateDefinition("reviewer", "Review work"), name: "Reviewer" }], script: call => {
  if (call.turnRequest === 1 && target) return { tools: [{ tool_call_id: "cancel_alarm", tool_id: "tool:captain.reminder_cancel", arguments_json: { reminder_id: target } }] };
  if (call.turnRequest === 1 && !set) { set = true; return { tools: [120, 3600].map((delay, index) => ({ tool_call_id: `set_alarm_${index}`, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delay, note: `HTTP alarm ${index}` } })) }; }
  return { text: "Alarm action recorded" };
 } }, async world => {
  prepareSessionRuntimeStartup(world.db, world.now());
  const send = (text: string) => owner === "captain" ? world.sendCaptain(text) : world.sendTeammate("reviewer", text);
  await send("Set alarms"); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
  const alarms = readSessionRemindersForPageSync(world.db), alarm = alarms[0]!, untouched = alarms[1]!;
  expect(alarms).toHaveLength(2);
  expect((await readSessionPage(world.context)).background_work!.reminders[0]).toMatchObject({ can_cancel: true });
  const router = createAppServerHttpMutationRouter(world.context);
  const path = `/sessions/${world.context.sessionId}/reminders/${alarm.reminder_id}/cancel`;
  const request = (id: string, conversation = alarm.owner.conversation_id, requestPath = path) => router.handle({ method: "POST", path: requestPath,
   body: JSON.stringify({ client_command_id: id, payload: { expected_conversation_id: conversation } }) });
  expect(JSON.parse((await request("wrong_owner", "absent_conversation")).body)).toMatchObject({ status: "failed", error: { code: "not_yours" } });
  expect((await request("other_session", alarm.owner.conversation_id, path.replace(world.context.sessionId, "other_session"))).statusCode).toBe(404);
  expect((await router.handle({ method: "GET", path })).statusCode).toBe(405);
  expect((await router.handle({ method: "POST", path, body: "{" })).statusCode).toBe(400);
  expect(readSessionRemindersForPageSync(world.db)).toEqual(alarms);
  if (winner === "timer") recordDueRemindersFiredSync(world.db, alarm.due_at);
  if (winner === "model") { target = alarm.reminder_id; await send("Cancel my first alarm"); await world.waitForCaptainIdle(); await world.waitForAgentsIdle(); }
  if (winner === "kill") {
   const kill = submitSessionStop(world.db, { kind: "kill", client_command_id: "kill_first", requested_by: { kind: "user" }, now: world.now() });
   if (kill.kind !== "applied") throw new Error(JSON.stringify(kill));
   await world.context.sessionKillCleanupService!.run(kill.action.stop_action_id);
  }
  const requests = world.model.requests.length, beforeCancel = readSessionRemindersForPageSync(world.db);
  const response = await request("user_cancel_http"); expect(response.statusCode).toBe(200);
  const result = JSON.parse(response.body);
  if (winner === "user") {
   expect(result).toMatchObject({ status: "completed", command_type: "reminder.cancel" });
   expect(readSessionRemindersForPageSync(world.db).find(row => row.reminder_id === alarm.reminder_id)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "user" } });
   expect(readSessionRemindersForPageSync(world.db).find(row => row.reminder_id === untouched.reminder_id)).toEqual(untouched);
   expect(JSON.parse((await request("user_cancel_http")).body)).toMatchObject({ status: "already_applied" });
   expect(JSON.parse((await request("user_cancel_http", untouched.owner.conversation_id, path.replace(alarm.reminder_id, untouched.reminder_id))).body)).toMatchObject({ status: "command_conflict" });
  } else {
   const message = winner === "timer" ? "Already fired before Cancel." : `Already cancelled by ${winner === "kill" ? "Kill" : owner === "captain" ? "Captain" : "Reviewer"}.`;
   expect(result).toMatchObject({ status: "failed", error: { code: winner === "timer" ? "already_fired" : "already_cancelled", message } });
   expect(readSessionRemindersForPageSync(world.db)).toEqual(beforeCancel);
  }
  const projected = (await readSessionPage(world.context)).background_work!.reminders.find(row => row.reminder_id === alarm.reminder_id)!;
  expect(projected.can_cancel).toBe(false);
  if (winner === "model" && owner === "teammate") expect(projected.cancelled_by).toEqual({ kind: "teammate", teammate_id: "reviewer", name: "Reviewer" });
  expect(world.model.requests).toHaveLength(requests);
 });
});
