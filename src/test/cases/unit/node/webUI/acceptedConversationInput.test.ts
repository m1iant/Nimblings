import { describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema } from "../../../../../core";
import type { ConversationItemDTO } from "../../../../../server";
import { acceptedInputMatches, acceptedInputMatchesItem } from "../../../../../webUI/conversations/input/acceptedConversationInput";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { createInputDraft } from "../../../../../webUI/conversations/input/orderedInputDraft";
import type { PendingSend } from "../../../../../webUI/conversations/input/pendingSendController";

function job(id: string): PendingSend {
 const target = { kind: "captain", conversationId: "conversation_captain" } as const;
 const requestedBy = { actor_id: "actor_captain", conversation_id: target.conversationId };
 const draft = createInputDraft("same text");
 return { id, sessionId: "session", queueScope: "conversation:conversation_captain", target, requestedBy, draft,
  prepared: prepareOrderedSend({ sessionId: "session", clientCommandId: id, requestedBy }, { target, inputContent: { parts: [{ type: "text", text: "same text" }] } }),
  createdAt: 1, phase: "sending", attemptCount: 1, unknown: true, cancelRequested: false, editRevision: 0 };
}
const receipt = (id: string) => ({ status: "accepted" as const, commandId: id, commandStatus: "queued" as const });

describe("accepted input display ownership", () => {
 it("updates a retained queued receipt to applied without requeueing or losing its draft", () => {
  const store = new ConversationInputStore(); const input = { ...job("one"), immediatePresentation: true };
  store.retainAcceptedInput(input, receipt("command_one"));
  expect(store.acceptedInputs.get().value[0]?.commandStatus).toBe("queued");
  store.retainAcceptedInput(input, { status: "accepted", commandId: "command_one", commandStatus: "applied" });
  const current = store.acceptedInputs.get();
  expect(current.value).toHaveLength(1);
  expect(current.value[0]).toMatchObject({ commandStatus: "applied", job: { immediatePresentation: true } });
  expect(current.value[0]?.job.draft).toBe(input.draft);
  expect(store.pendingSends.getSnapshot()).toEqual([]);
  store.retainAcceptedInput(input, { status: "accepted", commandId: "command_one", commandStatus: "applied" });
  expect(store.acceptedInputs.get()).toBe(current);
 });
 it("releases dispatch while retaining both identical messages until exact normalized adoption", async () => {
  const store = new ConversationInputStore();
  const send = vi.fn(async (prepared) => receipt(`server_${prepared.clientCommandId}`));
  store.pendingSends.configure({ send: async prepared => { const result = await send(prepared); return commandResultDTOSchema.parse({ status: "accepted", command_id: result.commandId, command_type: "captain.send_message" }); }, lookup: async () => ({ status: "absent" }), cancel: async () => ({ status: "cancelled" }), prepare: () => job("replacement").prepared, settled: (input, result) => store.retainAcceptedInput(input, result) });
  const first = job("one"), second = job("two");
  store.pendingSends.enqueue(first); store.pendingSends.enqueue(second);
  for (let n = 0; n < 20; n++) await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.pendingSends.getSnapshot()).toEqual([]);
  const retained = store.acceptedInputs.get().value;
  expect(retained.map(input => input.job.id)).toEqual(["one", "two"]);
  expect(retained[0]?.job.draft).toBe(first.draft);
  expect(acceptedInputMatches(retained[0]!, { clientCommandId: "two" })).toBe(false);
  store.adoptInputs(["one"]);
  expect(store.acceptedInputs.get().value.map(input => input.job.id)).toEqual(["two"]);
  store.pendingSends.wake();
  expect(send).toHaveBeenCalledTimes(2);
  store.pendingSends.dispose();
 });
 it("preserves the ordered attachment object and newer draft independently of the receipt", () => {
  const store = new ConversationInputStore(); const input = job("one");
  const file = new File([new Uint8Array([1])], "pixel.png", { type: "image/png" });
  input.draft.parts.push({ type: "image", id: "image", source: "upload", file, detail: "auto", status: "error", error: "fixture retained bytes" }, { type: "text", id: "after", text: "after image" });
  const composer = store.cell("draft", () => input.draft);
  composer.set(createInputDraft("newer unfinished message"));
  store.retainAcceptedInput(input, receipt("command_one"));
  expect(store.acceptedInputs.get().value[0]?.job.draft.parts).toBe(input.draft.parts);
  expect(composer.get().value.parts[0]).toMatchObject({ text: "newer unfinished message" });
 });
 it("ignores control receipts and never resurrects a cancelled or edited identity", () => {
  const store = new ConversationInputStore(); const input = job("one");
  store.retainAcceptedInput(input, receipt("command_one"));
  store.retainAcceptedInput(input, commandResultDTOSchema.parse({ status: "completed", command_id: "run_now_control", command_type: "queue.run_now" }));
  expect(store.acceptedInputs.get().value[0]?.commandId).toBe("command_one");
  store.retainAcceptedInput(input, { status: "cancelled", commandId: "command_one" });
  store.retainAcceptedInput({ ...input, cancelRequested: true, replacement: createInputDraft("edited") }, receipt("command_one"));
  expect(store.acceptedInputs.get().value).toEqual([]);
 });
 it("matches message or command identities only within the owning conversation", () => {
  const store = new ConversationInputStore(); const input = job("one");
  store.retainAcceptedInput(input, commandResultDTOSchema.parse({ status: "completed", command_id: "command_one", command_type: "captain.send_message", result_ref: { kind: "message", session_id: "session", conversation_id: "conversation_captain", message_id: "item_one" } }));
  const accepted = store.acceptedInputs.get().value[0]!;
  expect(acceptedInputMatches(accepted, { itemId: "item_one" })).toBe(true);
  expect(acceptedInputMatchesItem(accepted, { conversation_id: "elsewhere", item_id: "item_one" } as ConversationItemDTO)).toBe(false);
  expect(acceptedInputMatchesItem(accepted, { conversation_id: "conversation_captain", accepted_command_id: "command_one" } as ConversationItemDTO)).toBe(true);
 });
});
