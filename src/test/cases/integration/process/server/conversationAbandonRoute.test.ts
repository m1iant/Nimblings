import { describe, expect, it } from "vitest";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

describe("Abandon through HTTP on a real reopened Session", () => {
 for (const owner of ["captain", "teammate", "nimbling"] as const) it(`${owner}: exact owner/boundary, idempotency, conflicts and read-only projection`, async () => {
  await withRestartHost(`page_reopen_${owner}_unanswered`, async run => {
   run.startChild(); const ready = await run.waitForEvent("page_reply_in_flight");
   run.signalChild("SIGKILL"); await run.waitForChildExit();
   const host = await run.startNextHost(() => ({ text: "new reply" }));
   const conversationId = String(ready.conversation_id), turnId = String(ready.turn_id);
   const before = host.db!.sqlite.prepare("SELECT total_changes() AS n").get();
   const page = await readConversationPage(host.context!, conversationId);
   expect(page?.status).toBe("ok");
   const pending = (page as unknown as { pending_resume: { source_turn_id: string; retryable_event_seq: number; had_work: boolean } }).pending_resume;
   expect(pending).toMatchObject({ source_turn_id: turnId, had_work: true });
   expect(host.db!.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(before); expect(run.model!.requests).toHaveLength(0);
   const actorId = page?.status === "ok" && page.conversation.owner.kind === "actor" ? page.conversation.owner.actor_id : "missing_owner";
   const path = `/sessions/${host.sessionId}/conversations/${conversationId}/turns/${turnId}/abandon`;
   const post = (id: string, change: Record<string, unknown> = {}, target = path) => handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: target,
    body: JSON.stringify({ client_command_id: id, payload: { expected_retryable_event_seq: pending.retryable_event_seq, requested_by: { actor_id: actorId, conversation_id: conversationId }, ...change } }) });
   expect((await handleAppServerHttpMutationRequest(host.context!, { method: "GET", path })).statusCode).toBe(405);
   expect((await post("bad_sequence", { expected_retryable_event_seq: 0 })).statusCode).toBe(400);
   expect(JSON.parse((await post("cross_conversation", { requested_by: { actor_id: actorId, conversation_id: "conversation_other" } })).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_not_authorized" } });
   expect((await post("foreign_session", {}, path.replace(`/sessions/${host.sessionId}/`, "/sessions/other/"))).statusCode).toBe(404);
   expect(JSON.parse((await post("foreign_actor", { requested_by: { actor_id: "actor_stranger", conversation_id: conversationId } })).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_not_authorized" } });
   expect(JSON.parse((await post("stale", { expected_retryable_event_seq: pending.retryable_event_seq + 1 })).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
   const result = JSON.parse((await post("abandon_exact")).body);
   expect(result).toEqual({ status: "completed", command_id: expect.any(String), command_type: "turn.abandon_interrupted", result_ref: { kind: "conversation", session_id: host.sessionId, conversation_id: conversationId }, read_model_hint: { kind: "conversation_page", session_id: host.sessionId, conversation_id: conversationId } });
   expect(JSON.parse((await post("abandon_exact")).body)).toMatchObject({ status: "already_applied" });
   expect(JSON.parse((await post("abandon_exact", { expected_retryable_event_seq: pending.retryable_event_seq + 1 })).body)).toMatchObject({ status: "command_conflict" });
   expect(JSON.parse((await post("late_second")).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
   expect(await readConversationPage(host.context!, conversationId)).toMatchObject({ pending_resume: undefined });
   expect(run.model!.requests).toHaveLength(0);
   expect(host.db!.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='turn.interrupted_abandoned' AND subject_id=?").get(turnId)).toEqual({ n: 1 });
  });
 }, testTime(60_000));
});

for (const owner of ["captain", "teammate", "nimbling"] as const) for (const winner of ["resume", "abandon"] as const) {
 it(`${owner}: ${winner} wins the exact boundary and the other action rereads stale`, async () => {
  await withRestartHost(`page_reopen_${owner}_unanswered`, async run => {
   run.startChild(); const ready = await run.waitForEvent("page_reply_in_flight");
   run.signalChild("SIGKILL"); await run.waitForChildExit();
   const host = await run.startNextHost(() => ({ text: "resumed reply" }));
   const conversationId = String(ready.conversation_id), turnId = String(ready.turn_id);
   const page = await run.conversation(conversationId), pending = page.pending_resume!;
   const by = { actor_id: page.conversation.owner.kind === "actor" ? page.conversation.owner.actor_id : "invalid", conversation_id: conversationId };
   const request = async (action: "resume" | "abandon") => JSON.parse((await handleAppServerHttpMutationRequest(host.context!, {
    method: "POST", path: action === "abandon" ? `/sessions/${host.sessionId}/conversations/${conversationId}/turns/${turnId}/abandon`
     : `/sessions/${host.sessionId}/${owner === "captain" ? "captain-turns" : "agent-turns"}/${turnId}/resume`,
    body: JSON.stringify({ client_command_id: `race_${action}`, payload: { conversation_id: conversationId, expected_retryable_event_seq: pending.retryable_event_seq, requested_by: by } }),
   })).body);
   expect(await request(winner)).toMatchObject({ status: "completed" });
   expect(await request(winner === "resume" ? "abandon" : "resume")).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
   expect((await run.conversation(conversationId)).pending_resume).toBeUndefined();
   expect(host.db!.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='turn.interrupted_abandoned' AND subject_id=?").get(turnId)).toEqual({ n: winner === "abandon" ? 1 : 0 });
  });
 }, testTime(60_000));
}

it("Nimbling: unified pending count is independent of preview limit and resume HTTP keeps exact owner/idempotency", async () => {
 await withRestartHost("page_reopen_nimbling_unanswered", async run => {
  run.startChild(); const ready = await run.waitForEvent("page_reply_in_flight");
  run.signalChild("SIGKILL"); await run.waitForChildExit();
  const host = await run.startNextHost(() => ({ text: "NIMBLING-RESUMED" }));
  const conversationId = String(ready.conversation_id), turnId = String(ready.turn_id);
  for (let i = 0; i < 23; i++) {
   const response = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/conversations/${conversationId}/agent-messages`,
    body: JSON.stringify({ client_command_id: `nimbling_queue_${i}`, payload: { message: `NIMBLING-PENDING-${i}` } }) });
   expect(JSON.parse(response.body)).toMatchObject({ status: "queued" });
  }
  const page = await readConversationPage(host.context!, conversationId, { queueLimit: 1 });
  if (page?.status !== "ok" || page.conversation.owner.kind !== "actor") throw new Error("Missing Nimbling page");
  expect(page.queued_behind_resume_count).toBe(23);
  expect(page.queued_inputs).toHaveLength(1);
  expect(page.pending_agent_messages).toHaveLength(20);
  expect(page.pending_agent_messages?.map(row => row.text)).toEqual(Array.from({ length: 20 }, (_, i) => `NIMBLING-PENDING-${i}`));
  expect(page.reopen_state?.pending_ordinary_count).toBe(23);
  expect(run.model!.requests).toHaveLength(0);
  const path = `/sessions/${host.sessionId}/agent-turns/${turnId}/resume`;
  const payload = { conversation_id: conversationId, requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: conversationId } };
  const post = async (id: string, change: Record<string, unknown> = {}, target = path) => handleAppServerHttpMutationRequest(host.context!, {
   method: "POST", path: target, body: JSON.stringify({ client_command_id: id, payload: { ...payload, ...change } }),
  });
  expect((await handleAppServerHttpMutationRequest(host.context!, { method: "GET", path })).statusCode).toBe(405);
  expect((await post("foreign_session", {}, path.replace(`/sessions/${host.sessionId}/`, "/sessions/other/"))).statusCode).toBe(404);
  for (const by of [{ actor_id: "actor_captain", conversation_id: conversationId }, { actor_id: payload.requested_by.actor_id, conversation_id: "other_conversation" },
   { ...payload.requested_by, turn_id: "other_turn" }]) {
   expect(JSON.parse((await post("wrong_owner", { requested_by: by })).body)).toMatchObject({ status: "failed", error: { code: "agent_turn_not_authorized" } });
  }
  const ref = { kind: "conversation", session_id: host.sessionId, conversation_id: conversationId };
  const hint = { kind: "conversation_page", session_id: host.sessionId, conversation_id: conversationId };
  const response = await post("nimbling_resume_exact"); expect(response.statusCode).toBe(200);
  expect(JSON.parse(response.body)).toEqual({ status: "completed", command_id: expect.any(String), command_type: "agent_turn.resume", result_ref: ref, read_model_hint: hint });
  expect(JSON.parse((await post("nimbling_resume_exact")).body)).toEqual({ status: "already_applied", current_ref: ref, read_model_hint: hint });
  expect(JSON.parse((await post("nimbling_resume_late")).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
 });
}, testTime(60_000));
