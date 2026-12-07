import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Suspense, useDeferredValue, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { AINodeHarnessPanel } from "../../../../../webUI/graphs/pageAINode";
import type { FlowRunPageDTO } from "../../../../../server";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { InputStoreContext } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { createInputDraft } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { commandResultDTOSchema } from "../../../../../core";
import { qk } from "../../../../../webUI/data/queryKeys";
import { buildFreshConversationPageFixture } from "./conversationPageFixture";

/** Real React components; the sibling suspends only the deferred render, never the urgent read. */
export function mountInputAdoption(options: { history: boolean; composer: boolean; filtered?: boolean; aiNode?: boolean }) {
 const sessionId = `adoption-${crypto.randomUUID()}`, conversationId = options.aiNode ? "conversation_ai" : "conversation_captain";
 const text = "Keep this exact accepted input visible";
 const requestedBy = { actor_id: "actor_captain", conversation_id: conversationId };
 const target = options.aiNode ? { kind: "ainode" as const, conversationId, nodeRunId: "node" } : { kind: "captain" as const, conversationId };
 const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
 const store = new ConversationInputStore();
 const before = buildFreshConversationPageFixture({ sessionId, conversationId, title: "Adoption component", status: "open",
  owner: options.aiNode ? { kind: "actor", actor_id: "actor_ai", actor_kind: "ordinary", parent_actor_id: "actor_captain", lifecycle: "active" }
   : { kind: "actor", actor_id: "actor_captain", actor_kind: "captain", lifecycle: "active" }, now: new Date().toISOString(),
  messages: options.history ? Array.from({ length: 3 }, (_, i) => [
   { message_id: `old-user-${i}`, kind: "user_input", content_preview: { text: `Prior input ${i}` } },
   { message_id: `old-reply-${i}`, kind: "assistant_output", content_preview: { text: `Prior reply ${i}` } },
  ]).flat() : [] });
 let jobId = "accepted-first";
 const after = buildFreshConversationPageFixture({ sessionId, conversationId, title: before.title, status: "open",
  owner: before.conversation.owner, now: new Date().toISOString(), messages: [],
  currentTurn: { turnId: "new-turn", itemId: "new-input", status: "running", text } });
 after.recent_turns = [...before.recent_turns, ...after.recent_turns.map(turn => ({ ...turn, turn_ordinal: before.recent_turns.length + 1 }))];
 const item = after.recent_turns.at(-1)!.input_item!;
 const receipt = commandResultDTOSchema.parse({ status: options.aiNode ? "completed" : "accepted", command_id: "accepted-command",
  command_type: options.aiNode ? "ainode.send_message" : "captain_turn.submit" });
 client.setQueryData(qk.session(sessionId), { status: "ok", session_id: sessionId, graphs: [], held_queues: [],
  execution_control: { status: "running", control_sequence: 1 } });
 client.setQueryData(qk.queuePage({ sessionId, queueScope: `conversation:${conversationId}` }), {
  status: "ok", kind: "queue", session_id: sessionId, queue_scope: `conversation:${conversationId}`, snapshot_event_seq: 1,
  held: false, pending_count: 0, items: [], page: { limit: 30, has_more: false },
 });
 client.setQueryData(qk.steerPage({ sessionId, conversationId }), { status: "ok", kind: "turn_steers", session_id: sessionId,
  conversation_id: conversationId, snapshot_event_seq: 1, total_count: 0, items: [], page: { limit: 50, has_more: false } });
 if (options.aiNode) {
  const flowRun: FlowRunPageDTO = { status: "ok", kind: "flow_run", session_id: sessionId, flow_run_id: "flow", graph_id: "graph",
   graph_version_id: "snapshot", flow_status: "running", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
   graph: { view: "flow_run", graph_version_id: "snapshot", flow_run_id: "flow", nodes: [{ graph_node_id: "work", node_kind: "AINode",
    label: "Exact AINode", shape: "rectangle", target_ref: { kind: "graph_node", session_id: sessionId, graph_version_id: "snapshot", graph_node_id: "work" }, scope_refs: [] }],
    edges: [], variables: [], layout: { engine: "deterministic_layered", direction: "right", graph_hash: "a".repeat(64),
     cache_key: "adoption", nodes: [{ graph_node_id: "work", x: 0, y: 0, width: 180, height: 100 }], edges: [] } },
   nodes: [{ node_run_id: "node", graph_node_id: "work", attempt: 1, status: "running", execution_state: "ran", has_error: false,
    created_at: new Date().toISOString(), pending_ai_node_user_message_count: 0,
    ai_node_runtime: { actor_id: "actor_ai", conversation_id: conversationId, turn_id: "new-turn" } }],
   outputs: [], pending_ai_node_user_messages: [], actions: [], variables: [], guard_checks: [], guard_policy_decisions: [],
   active_operations: [], recent_operations: [], active_search_exhausted: true, recent_search_exhausted: true, node_results: [], output_node_emissions: [] };
  client.setQueryData(qk.flowRun(sessionId, "flow"), flowRun);
  client.setQueryData(qk.graphVersion(sessionId, "snapshot"), { status: "not_found", session_id: sessionId, graph_version_id: "snapshot" });
  before.room = { flow_run_id: "flow", node_run_id: "node", graph_node_id: "work", node_label: "Exact AINode",
   graph_id: "graph", graph_version_id: "snapshot", state: "waiting_reply" };
  after.room = { ...before.room, state: "working" };
  client.setQueryData(qk.conversation(sessionId, conversationId), before);
  client.setQueryData(qk.conversation(sessionId, conversationId, "window:all"), before);
 }
 store.pendingSends.configure({ send: async prepared => { jobId = prepared.clientCommandId; return receipt; },
  lookup: async () => ({ status: "absent" }), cancel: async () => ({ status: "cancelled" }),
  prepare: () => { throw new Error("No replacement expected"); },
  settled: (job, result) => store.retainAcceptedInput(job, result) });
 if (!options.history) {
  store.retainAcceptedInput({ id: jobId, sessionId, queueScope: `conversation:${conversationId}`, target, requestedBy,
   draft: createInputDraft(text), createdAt: Date.now(), immediatePresentation: true, phase: "sending", attemptCount: 1,
   unknown: false, cancelRequested: false, editRevision: 0,
   prepared: prepareOrderedSend({ sessionId, clientCommandId: jobId, requestedBy }, { target, inputContent: { parts: [{ type: "text", text }] } }),
  }, options.filtered ? commandResultDTOSchema.parse({ status: "completed", command_id: "accepted-command", command_type: "captain_turn.submit" }) : receipt);
 }
 const container = document.createElement("div");
 container.dataset.testid = "adoption-component";
 container.style.cssText = "position:fixed;inset:0;z-index:9999;background:white;overflow:auto";
 document.body.append(container);
 const root = createRoot(container);
 let update!: (page: typeof before) => void;
 let released = false, release!: () => void, deferredBlocked = false;
 const gate = new Promise<void>(done => { release = done; });
 function DeferredGate({ page }: { page: typeof before }) {
  const drawn = useDeferredValue(page);
  if (drawn === after && !released) { deferredBlocked = true; throw gate; }
  return null;
 }
 function Surface() {
  const [page, setPage] = useState(before); update = setPage;
  return <QueryClientProvider client={client}><InputStoreContext.Provider value={store}>
   <Suspense fallback={<p>Unexpected urgent fallback</p>}>
    {options.aiNode ? <AINodeHarnessPanel sessionId={sessionId} graphId="graph" graphNodeId="work" flowRunId="flow" nodeRunId="node" openTab={() => {}} />
     : <ConversationView sessionId={sessionId} conversation={page} showComposer={options.composer}
      transcriptFilter={options.filtered ? { turnId: "another-turn" } : undefined} openTab={() => {}} />}
    <DeferredGate page={page} />
   </Suspense>
  </InputStoreContext.Provider></QueryClientProvider>;
 }
 flushSync(() => root.render(<Surface />));
 return {
  readBack() {
   item.accepted_client_command_id = jobId; item.accepted_command_id = "accepted-command";
   flushSync(() => {
    if (options.aiNode) {
     client.setQueryData(qk.conversation(sessionId, conversationId), after);
     client.setQueryData(qk.conversation(sessionId, conversationId, "window:all"), after);
    }
    update(after);
   });
  },
  release() { released = true; release(); },
  snapshot: () => ({ deferredBlocked, accepted: store.acceptedInputs.get().value.length,
   pending: store.pendingSends.getSnapshot().length, latestHasInput: item.accepted_client_command_id === jobId,
   normalized: container.querySelector('[data-item-id="new-input"]') !== null }),
  close() { released = true; release(); flushSync(() => root.unmount()); store.pendingSends.dispose(); client.clear(); container.remove(); },
 };
}
