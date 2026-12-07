import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentMessageComposer, AgentMessageDraftContext } from "../../../../webUI/conversations/input/agentMessageComposer";
import { commandClient } from "../../../../webUI/data/commandClient";
import { flowRunRequestedBy } from "../../../../webUI/graphs/graphRevisionCard";
import { prepareOrderedSend } from "../../../../webUI/conversations/input/conversationMessageCommand";
import { submitPreparedConversationCommand } from "../../../../webUI/conversations/input/conversationInputTransport";
import { buildCaptainPromptRequest, buildTeammateQueueRequest, buildInterruptRequest, buildFlowRunRequest, buildFlowControlRequest, buildProcessStopRequest, buildContinueFromRequest, actionRequesterMatches } from "../../../tooling/replay/engine/batch1ActionRequest";
import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

const sessionId = "session:batch1";
const conversationId = "conversation_captain";
const text = "  Preserve Unicode and whitespace exactly\nsecond line  ";
const captainOwner = { actor_id: "actor_captain", conversation_id: conversationId };
const state = { session_id: sessionId, client_command_id: "normalized_test", requested_by: captainOwner };

afterEach(() => vi.unstubAllGlobals());

function wire(request: AppServerRequest) {
	const url = new URL(request.path, "http://nimblings.invalid");
	// Compare the serialized wire body: undefined object fields are omitted by fetch clients.
	const body = JSON.parse(JSON.stringify(request.body));
	expect(body.client_command_id).toEqual(expect.any(String));
	expect(body.client_command_id.length).toBeGreaterThan(0);
	return { method: request.method, path: url.pathname, query: [...url.searchParams],
		body: { ...body, client_command_id: "<client_command_id>" } };
}

async function captureClient(send: () => Promise<unknown>) {
	const calls: AppServerRequest[] = [];
	vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
		calls.push({ method: init.method as "POST", path: url, body: JSON.parse(init.body as string) });
		// Capture the real client request without inventing an accepted/completed receipt.
		throw new Error("request captured");
	}));
	await send().catch(() => undefined);
	expect(calls).toHaveLength(1);
	return wire(calls[0]!);
}

describe("batch one requests match the real page clients", () => {
	it("Captain sends the real client's structured input without a text encoding exception", async () => {
		const captainSession = sessionId;
		const legacyOwner = { ...captainOwner, turn_id: "turn_captain-action" };
		const actual = await captureClient(() => submitPreparedConversationCommand(prepareOrderedSend({
			sessionId: captainSession, clientCommandId: "page_captain", requestedBy: captainOwner,
		}, { target: { kind: "captain", conversationId }, inputContent: { parts: [{ type: "text", text }] } })));
		const offline = wire(buildCaptainPromptRequest({ ...state, session_id: captainSession,
			conversation_id: conversationId, text }));
		expect({ method: offline.method, path: offline.path, query: offline.query }).toEqual({
			method: actual.method, path: actual.path, query: actual.query,
		});
		expect(offline).toEqual(actual);
		expect(actual.body).toEqual({ client_command_id: "<client_command_id>",
			payload: { conversation_id: conversationId, input_content: { parts: [{ type: "text", text }] }, requested_by: captainOwner } });
		expect(() => assertReplayPageActionRequest(actual, offline)).not.toThrow();
		const wrongOwner = wire(buildCaptainPromptRequest({ ...state, session_id: captainSession,
			conversation_id: conversationId, text, requested_by: legacyOwner }));
		expect(() => assertReplayPageActionRequest(actual, wrongOwner)).toThrow(/requested_by/);
	});

	it("existing Teammate text invokes the actual composer's submit handler", async () => {
		const teammateConversation = "conversation:writer";
		const owner = { actor_id: "actor_writer", conversation_id: teammateConversation };
		let submit: ((event: { preventDefault(): void }) => void) | undefined;
		let routed!: () => void;
		const finished = new Promise<void>(resolve => { routed = resolve; });
		function CaptureComposer() {
			// Run the component's real hooks under React, then retain its actual form handler.
			const form = AgentMessageComposer({ sessionId, conversationId: teammateConversation,
				placeholder: "Message", onAccepted: () => { throw new Error("capture must not accept"); }, onRouted: routed });
			submit = form.props.onSubmit;
			return form;
		}
		renderToStaticMarkup(createElement(AgentMessageDraftContext.Provider, {
			value: { message: text, onChange: () => undefined, pending: false, onPendingChange: () => undefined },
		}, createElement(CaptureComposer)));
		vi.stubGlobal("document", { activeElement: null });
		const actual = await captureClient(async () => {
			expect(submit).toBeDefined();
			submit!({ preventDefault() {} });
			await finished;
		});
		expect(wire(buildTeammateQueueRequest({ ...state, conversation_id: teammateConversation,
			requested_by: owner, text }))).toEqual(actual);
		expect(actual.body.payload).toEqual({ message: text });
	});

	it.each([
		{ actor_id: "actor_captain", conversation_id: "conversation_captain" },
		{ actor_id: "actor_writer", conversation_id: "conversation:writer" },
	])("Interrupt retains the exact resolved conversation owner $actor_id", async owner => {
		const turnId = "turn:active";
		const actual = await captureClient(() => commandClient.interruptConversation({ sessionId,
			conversationId: owner.conversation_id, expectedTurnId: turnId, requestedBy: owner }));
		expect(wire(buildInterruptRequest({ ...state, requested_by: owner,
			conversation_id: owner.conversation_id, turn_id: turnId }))).toEqual(actual);
	});

	it("independent Run uses the real graph page's creator owner and version client", async () => {
		const graphId = "graph:writer";
		const versionId = "version:published";
		const owner = flowRunRequestedBy({ created_by_actor_id: "actor_writer",
			created_by_conversation_id: "conversation:writer", created_by_turn_id: "turn_not_sent_by_page" });
		const actual = await captureClient(() => commandClient.runGraphVersion({ sessionId,
			graphId, graphVersionId: versionId, requestedBy: owner }));
		expect(wire(buildFlowRunRequest({ ...state, graph_id: graphId,
			graph_version_id: versionId, requested_by: owner }))).toEqual(actual);
	});

	it.each(["pause", "resume"] as const)("Flow %s matches the real client without extra requester context", async control => {
		const flowRunId = "flow:active";
		const command = control === "pause" ? commandClient.pauseFlowRun : commandClient.resumeFlowRun;
		const actual = await captureClient(() => command({ sessionId, flowRunId: flowRunId }));
		const offline = wire(buildFlowControlRequest({ ...state, control, flow_run_id: flowRunId,
			requested_by: { actor_id: captainOwner.actor_id } }));
		expect(actual).toEqual({ method: "POST", path: `/sessions/${encodeURIComponent(sessionId)}/flow-runs/${encodeURIComponent(flowRunId)}/${control}`,
			query: [], body: { client_command_id: "<client_command_id>", payload: { requested_by: { actor_id: "actor_captain" } } } });
		expect(offline).toEqual(actual);
	});

	it("Process Stop matches the real client with omitted signal and default owner", async () => {
		const invocationId = "tool_invocation:process";
		const actual = await captureClient(() => commandClient.stopShellProcess({ sessionId, operationId: invocationId }));
		expect(wire(buildProcessStopRequest({ ...state, tool_invocation_id: invocationId,
			requested_by: { actor_id: captainOwner.actor_id } }))).toEqual(actual);
	});

	it("Continue matches the real runGraph client without empty initial variables", async () => {
		const graphId = "graph:continue", nodeRunId = "node_run:attempt", flowRunId = "flow:ended";
		const actual = await captureClient(() => commandClient.runGraph({ sessionId, graphId,
			conversationId, continueFromNodeRunId: nodeRunId }));
		const request = buildContinueFromRequest({ ...state, graph_id: graphId,
			conversation_id: conversationId, node_run_id: nodeRunId, flow_run_id: flowRunId,
			requested_by: { actor_id: captainOwner.actor_id } });
		expect(wire(request)).toEqual(actual);
		// Presentation provenance stays internal; it is never put in the HTTP body.
		expect(request.presentation_ref).toEqual({ flow_run_id: flowRunId, node_run_id: nodeRunId });
	});
});

describe("Captain wire requests have no encoding or ownership exemptions", () => {
	const structured: AppServerRequest = { method: "POST", path: "/sessions/session%3Abatch1/captain-turns", body: {
		client_command_id: state.client_command_id,
		payload: { conversation_id: conversationId, requested_by: captainOwner,
			input_content: { parts: [{ type: "text", text }] } },
	} };
	const payload = (value: Record<string, unknown>): AppServerRequest => ({ ...structured,
		body: { client_command_id: state.client_command_id, payload: value } });
	const fields = { conversation_id: conversationId, requested_by: captainOwner };

	it("rejects legacy encoding, split parts and trimmed text", () => {
		expect(() => assertReplayPageActionRequest(structured, payload({ ...fields, message_text: text }))).toThrow();
		const parts = text.split("\n").map(text => ({ type: "text", text }));
		expect(() => assertReplayPageActionRequest(structured, payload({ ...fields, input_content: { parts } }))).toThrow();
		expect(() => assertReplayPageActionRequest(structured, payload({ ...fields,
			input_content: { parts: [{ type: "text", text: text.trim() }] } }))).toThrow();
	});

	it.each([
		{ parts: [{ type: "image", artifact_id: "image_1", upload_token: "upload_1" }] },
		{ parts: [{ type: "text", text }, { type: "image", artifact_id: "image_1", upload_token: "upload_1" }] },
		{ parts: [{ type: "restart_report", text }] },
		{ parts: [] },
		{ parts: [{ type: "text", text, extra: true }] },
		{ parts: [{ type: "text", text }], extra: true },
		{ parts: [{ type: "text", text: "   " }] },
	])("rejects attachments, malformed content and non-text metadata: %j", inputContent => {
		expect(() => assertReplayPageActionRequest(structured, payload({ ...fields, input_content: inputContent }))).toThrow();
	});

	it.each([
		{ ...fields, input_content: { parts: [{ type: "text", text }] }, message_text: text },
		{ ...fields, input_content: { parts: [{ type: "text", text }] }, extra: true },
		{ ...fields, conversation_id: "conversation_other", input_content: { parts: [{ type: "text", text }] } },
		{ ...fields, requested_by: { ...captainOwner, actor_id: "actor_other" }, input_content: { parts: [{ type: "text", text }] } },
		{ conversation_id: conversationId, input_content: { parts: [{ type: "text", text }] } },
	])("does not exempt other payload fields: %j", value => {
		expect(() => assertReplayPageActionRequest(structured, payload(value))).toThrow();
	});

	it.each([`/sessions/${sessionId}/conversations/${conversationId}/agent-messages`,
		`/sessions/${sessionId}/conversations/${conversationId}/pause`, `/sessions/${sessionId}/captain-turns?extra=true`])(
		"never applies to a different route: %s", path => {
			expect(() => assertReplayPageActionRequest(structured, { ...structured, path })).toThrow();
		});

	it("keeps method and nonempty client command identity strict", () => {
		expect(() => assertReplayPageActionRequest(structured, { ...structured, method: "GET" })).toThrow();
		expect(() => assertReplayPageActionRequest(structured, { ...structured, body: {
			...(structured.body as object), client_command_id: " " } })).toThrow();
		expect(() => assertReplayPageActionRequest(structured, structured)).not.toThrow();
	});
});

describe("requester ownership comparison for the future command gate", () => {
	it.each([
		{ actor_id: "actor_captain" },
		captainOwner,
		{ actor_id: "actor_writer", conversation_id: "conversation_writer", turn_id: "turn_writer" },
	])("accepts only the resolved page owner $actor_id", owner => {
		expect(actionRequesterMatches({ ...owner }, owner)).toBe(true);
		for (const field of Object.keys(owner)) {
			const missing = { ...owner } as Record<string, unknown>;
			delete missing[field];
			expect(actionRequesterMatches(missing, owner)).toBe(false);
			expect(actionRequesterMatches({ ...owner, [field]: "wrong-owner" }, owner)).toBe(false);
		}
		expect(actionRequesterMatches({ ...owner, extra: "identity" }, owner)).toBe(false);
	});

	it.each([undefined, null, [], "actor_captain", {}, { ...captainOwner, turn_id: "invented_turn" }])(
		"does not exempt missing, malformed or additional requester fields: %j", actual => {
			expect(actionRequesterMatches(actual, captainOwner)).toBe(false);
		});
});
