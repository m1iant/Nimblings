import { describe, expect, it } from "vitest";
import { isAuthoringInterruptibleFlowWait } from "../../../tooling/replay/engine/runtime";

const flowRun = (status: string) => ({ kind: "flow.status", status });

describe("authoring ends a Flow-status wait early at the next missing response", () => {
	it("covers Run, queued message and the answer to a question", () => {
		for (const kind of ["graph.run.start", "flow.continue_from", "conversation.message.submit", "input.answer"]) {
			expect(isAuthoringInterruptibleFlowWait({ kind, wait_for: flowRun("succeeded") }), kind).toBe(true);
			expect(isAuthoringInterruptibleFlowWait({ kind, wait_for: flowRun("waiting_input") }), kind).toBe(true);
		}
	});

	it("leaves other actions and other waits alone", () => {
		expect(isAuthoringInterruptibleFlowWait({ kind: "captain.prompt.submit", wait_for: flowRun("succeeded") })).toBe(false);
		expect(isAuthoringInterruptibleFlowWait({ kind: "input.answer", wait_for: flowRun("failed") })).toBe(false);
		expect(isAuthoringInterruptibleFlowWait({ kind: "input.answer", wait_for: { kind: "none" } })).toBe(false);
	});
});

import { authoringActionTargetsBoundGraph } from "../../../tooling/replay/engine/replayLedger";

const node = (binding: string) => ({ type: "graph_node", scope: "named", graph_binding_id: binding, name: "ask_1" });

describe("which actions an authoring wait on a Graph's Flow may belong to", () => {
	it("accepts the answer to a question asked by a node of that Graph, only at the action wait", () => {
		const answer = { kind: "input.answer", target: { ref: { type: "pending_input", scope: "for_node", node: node("graph-a") } } };
		expect(authoringActionTargetsBoundGraph({ ...answer, binding_id: "graph-a", boundary: "action_wait" })).toBe(true);
		expect(authoringActionTargetsBoundGraph({ ...answer, binding_id: "graph-b", boundary: "action_wait" })).toBe(false);
		expect(authoringActionTargetsBoundGraph({ ...answer, binding_id: "graph-a", boundary: "timeout_grace" })).toBe(false);
	});

	it("keeps the earlier rules for Run and queued message targets", () => {
		const run = { kind: "graph.run.start", target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-a" } } };
		expect(authoringActionTargetsBoundGraph({ ...run, binding_id: "graph-a", boundary: "action_wait" })).toBe(true);
		expect(authoringActionTargetsBoundGraph({ ...run, binding_id: "graph-a", boundary: "timeout_grace" })).toBe(true);
		expect(authoringActionTargetsBoundGraph({ ...run, binding_id: "graph-b", boundary: "action_wait" })).toBe(false);
		const version = { kind: "graph.run.start", target: { ref: { type: "graph_version", scope: "current", graph_binding_id: "graph-a" } } };
		expect(authoringActionTargetsBoundGraph({ ...version, binding_id: "graph-a", boundary: "action_wait" })).toBe(true);
		expect(authoringActionTargetsBoundGraph({ ...version, binding_id: "graph-a", boundary: "timeout_grace" })).toBe(false);
		const message = { kind: "conversation.message.submit", target: { ref: { type: "conversation", scope: "for_actor", actor: { type: "actor", scope: "for_node", node: node("graph-a") } } } };
		expect(authoringActionTargetsBoundGraph({ ...message, binding_id: "graph-a", boundary: "action_wait" })).toBe(true);
		expect(authoringActionTargetsBoundGraph({ ...message, binding_id: "graph-a", boundary: "timeout_grace" })).toBe(false);
		expect(authoringActionTargetsBoundGraph({ kind: "session.create", target: { control: "new_session" }, binding_id: "graph-a", boundary: "action_wait" })).toBe(false);
	});
});


it("binds Continue authoring to the exact source Graph and preserves new async wait handoffs", () => {
  const target = { kind: "flow.continue_from", target: { ref: node("graph-a") } };
  expect(authoringActionTargetsBoundGraph({ ...target, binding_id: "graph-a", boundary: "action_wait" })).toBe(true);
  expect(authoringActionTargetsBoundGraph({ ...target, binding_id: "graph-b", boundary: "action_wait" })).toBe(false);
  expect(authoringActionTargetsBoundGraph({ ...target, binding_id: "graph-a", boundary: "timeout_grace" })).toBe(false);
  for (const kind of ["tool.result", "agent.returned"]) expect(isAuthoringInterruptibleFlowWait({ kind: "ui.wait_for", wait_for: { kind } })).toBe(true);
});
