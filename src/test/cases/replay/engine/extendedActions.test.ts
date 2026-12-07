import { describe, expect, it, vi } from "vitest";
import { parseWebUIActions } from "../../../tooling/replay/webuiActionSchema";

const turn = { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 };
const node = { type: "graph_node", scope: "named", graph_binding_id: "primary", name: "qa" };
const tool = { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "server" };
function parse(kind: string, payload: object, target: object = turn, waitFor: object = { kind: "command.result", status: "completed" }) {
	return parseWebUIActions(JSON.stringify({ action_id: "control", kind, target: { ref: target }, payload, wait_for: waitFor, timeout_ms: 30000 }));
}

describe("extension action admission", () => {
	it.each([
		["process.stop", { call_ordinal: 1, tool_call_id: "server" }, turn],
		["process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGKILL" }, turn],
		["reopen_report.send_to_captain", { note: "Check the port first.", analysis_only: true, pending_captain: "resume_with_report" }, turn],
		["reopen_report.hand_back", { note: "Keep the server stopped.", excluded_sources: [tool] }, turn],
		["flow.continue_from", { run_ordinal: 1, attempt_ordinal: 2 }, node],
	])("admits the exact source of %s", (kind, payload, target) => {
		expect(parse(kind as string, payload as object, target as object)[0]).toMatchObject({ kind, payload });
	});
	it("admits an expected page Run rejection with an exact reason", () => {
		expect(parse("graph.run.start", {}, { type: "graph_version", scope: "current", graph_binding_id: "primary" }, { kind: "command.result", status: "rejected", code: "teammate_busy" })[0]?.wait_for).toEqual({ kind: "command.result", status: "rejected", code: "teammate_busy" });
	});
	it.each([
		["process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGKILL", pid: 123 }],
		["process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "any" }],
		["reopen_report.send_to_captain", { report_ids: [7] }],
		["reopen_report.hand_back", { excluded_sources: [{ pid: 123 }] }],
		["flow.continue_from", { node_run_id: "guessed" }],
	])("rejects unowned identities in %s", (kind, payload) => {
		expect(() => parse(kind as string, payload as object, kind === "flow.continue_from" ? node : turn)).toThrow();
	});
});

const native = vi.hoisted(() => ({
	tool: { tool_invocation_id: "native-tool", tool_id: "tool:shell.exec", turn_id: "native-turn", conversation_id: "captain-conversation" },
}));
vi.mock("../../../tooling/replay/engine/modelCallChannelResolver", () => ({
	resolveScenarioToolInvocation: () => native.tool,
	resolveScenarioChannelTurn: () => ({ turn_id: "native-turn", conversation_id: "captain-conversation", status: "interrupted" }),
	resolveScenarioChannelOwner: () => ({ actor_id: "actor_captain", conversation_id: "captain-conversation" }),
	resolveScenarioGraphBinding: () => "native-graph",
}));
import { executeExtendedAction } from "../../../tooling/replay/engine/extendedActions";
import { buildExtendedAction } from "../../../tooling/replay/engine/extendedActionRequest";
import type { SessionDbHandle } from "../../../../storage";
import type { LoadedScenarioInput } from "../../../tooling/replay/engine/scenarioInput";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";
function context() {
	const item = { kind: "unknown_operation", object_id: "native-process", object_ids: { operation_id: "native-tool" } as Record<string, string>,
		boundary_ref: { epoch_id: "epoch-old", event_seq: 41 }, initiator: { source_ref: { turn_id: "native-turn", tool_invocation_id: "native-tool" } }, current: { state: "open" } };
	const report = { report_id: 42, sections: [{ conversation_id: "captain-conversation", actor: { actor_kind: "captain" }, items: [item] }] };
	const reports = [report];
	const conversation: { status: string; kind: string; session_id: string; conversation_id: string; pending_resume?: { source_turn_id: string; retryable_event_seq: number; epoch_id: string } } = {
		status: "ok", kind: "conversation", session_id: "session", conversation_id: "captain-conversation",
	};
	const request = vi.fn(async (request: AppServerRequest): Promise<unknown> => request.method === "GET" ? request.path.endsWith("/conversations/captain-conversation") ? conversation : { status: "ok", reports } : { status: "completed" });
	const signalProcess = vi.fn(async () => {});
	const db = { session: { session_id: "session" }, sqlite: { prepare: (sql: string) => ({
		get: () => sql.includes("shell_processes") ? { process_ref: "native-process" } : { node_run_id: "attempt-2" },
		all: () => [{ flow_run_id: "run-1", graph_snapshot_id: "version-1", status: "failed" }],
	}) } } as unknown as SessionDbHandle;
	return { db, scenario: {} as LoadedScenarioInput, request, signal_process: signalProcess, report, reports, conversation };
}
async function execute(kind: string, payload: object, ctx = context(), target: object = turn) {
	const action = parse(kind, payload, target)[0]!;
	return executeExtendedAction({ ...ctx, action });
}
describe("native extension command planning", () => {
	it("builds the same report request consumed by the offline executor without sending it", async () => {
		const ctx = context();
		const action = parse("reopen_report.send_to_captain", { note: "Check the external port.", analysis_only: true })[0]!;
		const plan = await buildExtendedAction({ ...ctx, action, read: ctx.request });
		expect(ctx.request).toHaveBeenCalledTimes(2);
		expect(ctx.request).toHaveBeenNthCalledWith(1, { method: "GET", path: "/sessions/session/reopen-reports?include_resolved=true" });
		expect(ctx.request).toHaveBeenNthCalledWith(2, { method: "GET", path: "/sessions/session/conversations/captain-conversation" });
		expect(ctx.signal_process).not.toHaveBeenCalled();
		if (plan.kind !== "request") throw new Error("Expected a report request plan.");
		ctx.request.mockClear();
		await executeExtendedAction({ ...ctx, action });
		expect(ctx.request).toHaveBeenLastCalledWith(plan.request);
	});
	it("uses the Processes Stop route and the source invocation, preserving product failure", async () => {
		const ctx = context(); ctx.request.mockResolvedValue({ status: "failed", error: { code: "stop_failed" } });
		expect(await execute("process.stop", { call_ordinal: 1, tool_call_id: "server" }, ctx)).toMatchObject({ status: "failed", error: { code: "stop_failed" } });
		expect(ctx.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "POST", path: "/sessions/session/operations/native-tool/shell-process/stop" }));
		expect(ctx.request.mock.calls[0]![0].body).toEqual({
			client_command_id: expect.any(String), payload: { requested_by: { actor_id: "actor_captain" } },
		});
		expect(ctx.signal_process).not.toHaveBeenCalled();
	});
	it("labels the signal an external event and resolves the owned process independently of Stop", async () => {
		const ctx = context();
		expect(await execute("process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGTERM" }, ctx)).toMatchObject({ status: "completed", event_kind: "external_event", label: "External event" });
		expect(ctx.signal_process).toHaveBeenCalledExactlyOnceWith("native-process", "SIGTERM");
		expect(ctx.request).not.toHaveBeenCalled();
	});
	it("propagates a vanished owned process without inventing a native end fact", async () => {
		const ctx = context(); ctx.signal_process.mockRejectedValue(new Error("no longer live"));
		await expect(execute("process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGKILL" }, ctx)).rejects.toThrow("no longer live");
		expect(ctx.request).not.toHaveBeenCalled();
	});
	it("attaches the exact report and note with analysis-only, using native captain input", async () => {
		const ctx = context();
		await execute("reopen_report.send_to_captain", { note: "Check the external port.", analysis_only: true }, ctx);
		expect(ctx.request).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/sessions/session/captain-turns", body: expect.objectContaining({ payload: expect.objectContaining({ conversation_id: "captain-conversation", input_content: { parts: [{ type: "text", text: "Check the external port." }, { type: "restart_report", report_ids: [42], analysis_only: true }] } }) }) }));
	});
	it.each([undefined, "", "  \n"])("uses the real draft's empty-note rule: %j", async note => {
		const ctx = context();
		await execute("reopen_report.send_to_captain", note === undefined ? {} : { note }, ctx);
		expect(ctx.request.mock.lastCall?.[0]).toHaveProperty("body.payload.input_content.parts", [
			...(note ? [{ type: "text", text: note }] : []), { type: "restart_report", report_ids: [42], analysis_only: false },
		]);
	});
	it("does not treat a historical open report as the current pending Captain", async () => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		await execute("reopen_report.send_to_captain", {}, ctx);
		expect(ctx.request.mock.lastCall?.[0]).not.toHaveProperty("body.payload.captain_pending_turn");
	});
	it.each(["abandon_and_send", "resume_with_report"])("rejects %s when the public Conversation has no pending boundary", async pendingCaptain => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		await expect(execute("reopen_report.send_to_captain", { pending_captain: pendingCaptain }, ctx)).rejects.toThrow(/pending|Pending/);
		expect(ctx.request.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
	});
	it.each(["turn", "sequence", "epoch", "conversation"])("rejects a stale current pending %s before dispatch", async change => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		ctx.conversation.pending_resume = { source_turn_id: change === "turn" ? "other-turn" : "native-turn", retryable_event_seq: change === "sequence" ? 40 : 41, epoch_id: change === "epoch" ? "another-epoch" : "epoch-old" };
		if (change === "conversation") ctx.conversation.conversation_id = "other-conversation";
		await expect(execute("reopen_report.send_to_captain", { pending_captain: "resume_with_report" }, ctx)).rejects.toThrow();
		expect(ctx.request.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
	});
	it.each(["abandon_and_send", "resume_with_report"])("passes the current pending Captain boundary with %s", async choice => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		ctx.conversation.pending_resume = { source_turn_id: "native-turn", retryable_event_seq: 41, epoch_id: "epoch-old" };
		await execute("reopen_report.send_to_captain", { pending_captain: choice }, ctx);
		expect(ctx.request).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({ payload: expect.objectContaining({ captain_pending_turn: { turn_id: "native-turn", expected_retryable_event_seq: 41, choice } }) }) }));
	});
	it.each(["abandon_and_send", "resume_with_report"])("keeps the authored report while %s uses the current boundary among old open reports", async choice => {
		const ctx = context(), old = ctx.report.sections[0]!.items[0]!;
		Object.assign(old, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		ctx.reports.push({ report_id: 43, sections: [{ ...ctx.report.sections[0]!, items: [{ ...old,
			object_id: "current-turn", object_ids: { turn_id: "current-turn" }, boundary_ref: { epoch_id: "current-epoch", event_seq: 80 },
			initiator: { source_ref: { turn_id: "current-turn", tool_invocation_id: "other-tool" } },
		}] }] });
		ctx.conversation.pending_resume = { source_turn_id: "current-turn", retryable_event_seq: 80, epoch_id: "current-epoch" };
		await execute("reopen_report.send_to_captain", { pending_captain: choice }, ctx);
		expect(ctx.request.mock.lastCall?.[0]).toHaveProperty("body.payload.input_content.parts", [{ type: "restart_report", report_ids: [42], analysis_only: false }]);
		expect(ctx.request.mock.lastCall?.[0]).toHaveProperty("body.payload.captain_pending_turn", { turn_id: "current-turn", expected_retryable_event_seq: 80, choice });
	});
	it("rejects duplicate current boundary evidence instead of choosing the latest report", async () => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "current-turn" } });
		ctx.report.sections[0]!.items.push(structuredClone(ctx.report.sections[0]!.items[0]!));
		ctx.conversation.pending_resume = { source_turn_id: "current-turn", retryable_event_seq: 41, epoch_id: "epoch-old" };
		await expect(execute("reopen_report.send_to_captain", { pending_captain: "resume_with_report" }, ctx)).rejects.toThrow(/ambiguous/);
		expect(ctx.request.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
	});
	it("requires explicit pending-Captain choice instead of abandoning implicitly", async () => {
		const ctx = context(); Object.assign(ctx.report.sections[0]!.items[0]!, { kind: "interrupted_turn", object_ids: { turn_id: "native-turn" } });
		ctx.conversation.pending_resume = { source_turn_id: "native-turn", retryable_event_seq: 41, epoch_id: "epoch-old" };
		await expect(execute("reopen_report.send_to_captain", {}, ctx)).rejects.toThrow("explicit");
		expect(ctx.request).toHaveBeenCalledTimes(2);
	});
	it("translates source deselection to the exact report member boundary", async () => {
		const ctx = context(); await execute("reopen_report.hand_back", { note: "Keep this stopped.", excluded_sources: [tool] }, ctx);
		expect(ctx.request.mock.lastCall?.[0]).toHaveProperty("body.payload.requested_by", { actor_id: "actor_captain" });
		expect(ctx.request).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/sessions/session/reopen-reports/hand-back", body: expect.objectContaining({ payload: expect.objectContaining({ note: "Keep this stopped.", report_ids: [42], excluded_items: [{ report_id: 42, kind: "unknown_operation", object_id: "native-process", boundary_ref: { epoch_id: "epoch-old", event_seq: 41 } }] }) }) }));
	});
	it("rejects duplicate deselection instead of broadening its authority", async () => {
		await expect(execute("reopen_report.hand_back", { excluded_sources: [tool, tool] })).rejects.toThrow("Duplicate");
	});
	it("continues the exact ended source attempt through the native selected-Graph route", async () => {
		const ctx = context(); await execute("flow.continue_from", { run_ordinal: 1, attempt_ordinal: 2 }, ctx, node);
		expect(ctx.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/sessions/session/graph/runs", body: expect.objectContaining({ payload: expect.objectContaining({ graph_id: "native-graph", continue_from_node_run_id: "attempt-2" }) }) }));
		expect(ctx.request.mock.calls[0]![0].body).toEqual({ client_command_id: expect.any(String), payload: {
			graph_id: "native-graph", conversation_id: "captain-conversation", requested_by: { actor_id: "actor_captain" },
			continue_from_node_run_id: "attempt-2",
		} });
	});
});

import { EventEmitter } from "node:events";
import { createProductRpc } from "../../../tooling/replay/engine/productRpc";
import { ExecutionIntentionalYieldError, isExecutionIntentionalYieldError } from "../../../../execution/types";
import { executeExtendedVisibleCommand, externalReplayEventLabel, showExternalReplayEvent } from "../../../tooling/replay/commands/replayWatchExtended";

describe("private product IPC", () => {
	function pair(handler: (method: string, value: unknown) => unknown) {
		const left = new EventEmitter(), right = new EventEmitter();
		const a = createProductRpc(Object.assign(left, { send: (message: unknown) => queueMicrotask(() => right.emit("message", structuredClone(message))) }), () => { throw new Error("unexpected reverse request"); });
		const b = createProductRpc(Object.assign(right, { send: (message: unknown) => queueMicrotask(() => left.emit("message", structuredClone(message))) }), handler);
		return { a, b };
	}
	it("correlates concurrent responses and preserves intentional authoring suspension", async () => {
		const { a } = pair((method, value) => { if (method === "missing") throw new ExecutionIntentionalYieldError("actual request needs a response"); return value; });
		expect(await Promise.all([a.call("echo", 1), a.call("echo", 2)])).toEqual([1, 2]);
		const error = await a.call("missing").catch(error => error);
		expect(isExecutionIntentionalYieldError(error)).toBe(true);
	});
	it("rejects all pending calls on host loss and refuses calls after exit", async () => {
		const { a, b } = pair(() => new Promise(() => {}));
		const first = a.call("held"); const second = a.call("held");
		a.end(new Error("SIGKILL observed")); b.end();
		await expect(first).rejects.toThrow("SIGKILL observed");
		await expect(second).rejects.toThrow("SIGKILL observed");
		await expect(a.call("later")).rejects.toThrow("SIGKILL observed");
	});
	it("keeps a source-bound external event visibly distinct", () => {
		const action = parse("process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGTERM" })[0]!;
		expect(externalReplayEventLabel(action)).toContain("External event");
		expect(externalReplayEventLabel(action)).toContain('"tool_call_id":"server"');
	});
	it("shows the external event without blocking later clicks", async () => {
		const action = parse("process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGKILL" })[0]!;
		const appended: { dataset: Record<string, string>; style: Record<string, string>; attributes: Record<string, string>; textContent: string }[] = [];
		const document = {
			querySelector: () => appended[0] ?? null,
			createElement: () => { const attributes: Record<string, string> = {}; return { dataset: {}, style: {}, attributes, textContent: "", setAttribute: (name: string, value: string) => { attributes[name] = value; } }; },
			body: { append: (element: (typeof appended)[number]) => appended.push(element) },
		};
		// The page callback runs against a minimal DOM stand-in; only the banner it builds is inspected.
		const page = { evaluate: async (callback: (text: string) => void, text: string) => {
			const previous = (globalThis as { document?: unknown }).document;
			(globalThis as { document?: unknown }).document = document;
			try { callback(text); } finally { (globalThis as { document?: unknown }).document = previous; }
		} };
		await showExternalReplayEvent(page as never, action);
		await showExternalReplayEvent(page as never, action);
		expect(appended).toHaveLength(1);
		expect(appended[0]).toMatchObject({ dataset: { replayExternalEvent: "true" }, attributes: { role: "status" }, textContent: externalReplayEventLabel(action) });
		expect(appended[0]!.style).toMatchObject({ position: "fixed", pointerEvents: "none" });
	});
});


import type { Page, Route } from "@playwright/test";
import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";

describe("page action wire comparison", () => {
  const expected: AppServerRequest = { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_report", payload: {
    requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
    input_content: { parts: [{ type: "text", text: "Check first" }, { type: "restart_report", report_ids: [42], analysis_only: false }] },
  } } };
  it("accepts only the documented nonempty browser command identity variation", () => {
    const actual = structuredClone(expected) as { body: { client_command_id: string } };
    actual.body.client_command_id = "client_command_web_actual";
    expect(() => assertReplayPageActionRequest(expected, actual as AppServerRequest)).not.toThrow();
  });
  it.each([
    ["method", "GET", "$.method"],
    ["path", "/sessions/other/captain-turns", "$.path"],
    ["body.client_command_id", "", "$.body.client_command_id"],
    ["body.payload.requested_by.actor_id", "other", "$.body.payload.requested_by.actor_id"],
    ["body.payload.input_content.parts.0.text", "Different note", "$.body.payload.input_content.parts[0].text"],
    ["body.payload.input_content.parts.1.report_ids.0", 43, "$.body.payload.input_content.parts[1].report_ids[0]"],
    ["body.payload.input_content.parts.1.analysis_only", true, "$.body.payload.input_content.parts[1].analysis_only"],
    ["body.payload.created_at", "2030-01-01", "$.body.payload.created_at"],
    ["body.payload.__proto__", {}, "$.body.payload.__proto__"],
  ])("reports the exact first difference at %s", (field, value, path) => {
    const actual = structuredClone(expected);
    const segments = field.split(".");
    let target = actual as unknown as Record<string, unknown>;
    for (const segment of segments.slice(0, -1)) target = target[segment] as Record<string, unknown>;
    Object.defineProperty(target, segments.at(-1)!, { value, enumerable: true });
    expect(() => assertReplayPageActionRequest(expected, actual)).toThrow(path);
  });
});

describe("visible extension controls", () => {
	it("requires report identity registration before opening or clicking the page", async () => {
		const openCaptain = vi.fn(async () => {}), execute = vi.fn();
		await expect(executeExtendedVisibleCommand({ page: {} as never, open_captain: openCaptain, execute,
			action: parse("reopen_report.send_to_captain", {})[0]!, request: { method: "POST", path: "/sessions/session/captain-turns", body: { client_command_id: "normalized", payload: {} } },
		})).rejects.toThrow(/registration/);
		expect(openCaptain).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
	});
  function visible(kind: string, payload: object, request: AppServerRequest, catalog: unknown = {}, beforeSlotCount = 1) {
    const operations: unknown[][] = [];
    let handler: ((route: Route) => Promise<unknown>) | undefined;
    let dispatch = async () => {};
    const receive = vi.fn();
    // A finite control catalog, with Playwright's strict cardinality on every action.
    // Unknown selectors resolve to zero; the attached report really has two text slots.
    const selectors = new Map<string, number>([
      ['.tree-title[data-tree-item-id="process:native-tool"]', 1],
      [".ordered-conversation-composer textarea", 2],
      [".ordered-conversation-composer .ordered-input-draft > textarea:first-child", beforeSlotCount],
      ['.ordered-conversation-composer button[type="submit"]', 1],
      [".reopen-handback-section", 1], ['.reopen-handback-choice input[type="checkbox"]', 1],
      ['.tree-title[data-tree-item-id="flow-run:old-run"]', 1],
      ['.flow-chart [data-node-run-id="old-attempt-2"]', 1],
      ['.flow-step-detail[data-node-run-id="old-attempt-2"]', 1],
      ['.flow-continue-panel[data-continue-from="old-attempt-2"]', 1],
    ]);
    const roles = new Set(["Attach report", "/^(?:.*Open report|Reopen reports)$/", "Hand everything back", "Confirm hand-back", "Continue from here"]);
    const labels = new Set(["Analyze only — don't act yet", "Abandon that turn and send report", "Resume that turn with report as continuation instructions", "Optional note"]);
    function lookup(name: string, args: unknown[], count: number) {
      operations.push([name, ...args]); return locator(count);
    }
    function locator(count: number): object {
      const act = async (name: string, ...args: unknown[]) => {
        if (count !== 1) throw new Error(`strict locator: expected one match, received ${count}`);
        operations.push([name, ...args]);
      };
      return {
        locator: (selector: string) => lookup("locator", [selector], count * (selectors.get(selector) ?? 0)),
        getByRole: (role: string, options: { name: string | RegExp }) => lookup("role", [role, options], role === "button" && roles.has(String(options.name)) ? count : 0),
        first: () => locator(Math.min(count, 1)), nth: (index: number) => locator(index >= 0 && index < count ? 1 : 0),
        click: async () => { await act("click"); await dispatch(); }, fill: (value: string) => act("fill", value), check: () => act("check"),
        uncheck: () => act("uncheck"), setChecked: (value: boolean) => act("setChecked", value),
      };
    }
    // This fixture response is independent of normalized request.body. Real report payloads
    // are checked against browser requests in reopen-report.e2e.ts.
    const visibleBody = { client_command_id: "visible-command", payload: kind === "flow.continue_from" ? { continue_from_node_run_id: "old-attempt-2" } : kind === "reopen_report.hand_back" ? (request.body as { payload: object }).payload : {} };
    const actual = { method: () => "POST", url: () => `http://127.0.0.1${request.path}`, postDataJSON: () => visibleBody };
    const response = { request: () => actual, json: async () => ({ status: "completed" }) };
    let armed = false;
    let responsePredicate: (res: unknown) => boolean = () => true;
    let resolveResponse: (res: unknown) => void = () => {};
    dispatch = async () => {
      if (!armed) return;
      const deliver = async () => { receive(visibleBody); expect(responsePredicate(response)).toBe(true); resolveResponse(response); };
      if (handler) await handler({ request: () => actual, continue: deliver, fallback: deliver, abort: async () => { operations.push(["abort"]); } } as unknown as Route);
      else await deliver();
    };
    const page = {
      ...locator(1),
      getByLabel: (label: string, options: object) => lookup("label", [label, options], labels.has(label) ? 1 : 0),
      getByTestId: (id: string) => lookup("testid", [id], id === "process-stop" ? 1 : 0),
      waitForRequest: async (predicate: (req: unknown) => boolean) => { expect(predicate(actual)).toBe(true); return actual; },
      waitForResponse: (predicate: (res: unknown) => boolean) => new Promise(resolve => { armed = true; responsePredicate = predicate; resolveResponse = resolve; }),
      route: vi.fn(async (ignoredPattern: string, callback: typeof handler) => { armed = true; handler = callback; }),
      unroute: vi.fn(async (ignoredPattern: string, callback: typeof handler) => { expect(callback).toBe(handler); handler = undefined; }),
    } as unknown as Page;
    const action = parse(kind, payload, kind === "flow.continue_from" ? node : turn)[0]!;
    const compare = vi.fn(), observeDispatch = vi.fn(), openCaptain = vi.fn(async () => {}), execute = vi.fn(async () => catalog);
    return { page, visibleBody, operations, action, compare, observe_dispatch: observeDispatch, receive, open_captain: openCaptain, execute, run: (options: { before_release?(request: AppServerRequest): Promise<void> } = {}) => executeExtendedVisibleCommand({ page, action, request, observe_dispatch: observeDispatch, open_captain: openCaptain, execute, ...options }) };
  }
  it("clicks the source Process and native Stop control, observing the exact native body", async () => {
    const request: AppServerRequest = { method: "POST", path: "/sessions/s/operations/native-tool/shell-process/stop", body: { client_command_id: "normalized_control", payload: {} } };
    const test = visible("process.stop", { call_ordinal: 1, tool_call_id: "server" }, request);
    test.receive.mockImplementation(() => { expect(test.observe_dispatch).toHaveBeenCalledExactlyOnceWith({ ...request, body: test.visibleBody }); });
    await test.run(); expect(test.operations).toContainEqual(["testid", "process-stop"]);
    expect(test.operations).toContainEqual(["locator", '.tree-title[data-tree-item-id="process:native-tool"]']);
    expect(test.compare).not.toHaveBeenCalled();
    expect(test.observe_dispatch).toHaveBeenCalledExactlyOnceWith({ ...request, body: test.visibleBody });
    expect(test.execute).not.toHaveBeenCalled();
  });
  it("uses report controls for note, analysis and the pending Captain choice", async () => {
    const test = visible("reopen_report.send_to_captain", { note: "Check first", analysis_only: true, pending_captain: "resume_with_report" }, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } });
    await test.run(); expect(test.open_captain).toHaveBeenCalledOnce();
    expect(test.operations).toContainEqual(["fill", "Check first"]);
    expect(test.operations).toContainEqual(["setChecked", true]);
    expect(test.operations).toContainEqual(["label", "Resume that turn with report as continuation instructions", { exact: true }]);
  });
  it("registers the browser report command before the product can create its ModelCall", async () => {
    const request: AppServerRequest = { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } };
    const test = visible("reopen_report.send_to_captain", { note: "Check first" }, request);
    test.receive.mockImplementation(body => {
      expect(test.observe_dispatch).toHaveBeenCalledExactlyOnceWith({ ...request, body });
      expect(test.compare).not.toHaveBeenCalled();
    });
    await expect(test.run()).resolves.toEqual({ status: "completed" });
    expect(test.receive).toHaveBeenCalledExactlyOnceWith(test.visibleBody);
    expect(test.page.unroute).toHaveBeenCalledExactlyOnceWith("**/*", expect.any(Function));
  });
  it("holds a registered report until Replay releases the generic gate", async () => {
    const test = visible("reopen_report.send_to_captain", { note: "Check first" }, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } });
    let release!: () => void, registered!: () => void;
    const permitted = new Promise<void>(resolve => { release = resolve; });
    const bound = new Promise<void>(resolve => { registered = resolve; });
    test.observe_dispatch.mockImplementation(registered);
    const running = test.run({ before_release: () => permitted });
    try {
      await bound;
      expect(test.receive).not.toHaveBeenCalled();
    } finally { release(); await running; }
    expect(test.receive).toHaveBeenCalledOnce();
  });
  it("reports the first mismatched browser field before registration or product dispatch", async () => {
    const test = visible("reopen_report.send_to_captain", { note: "Check first" }, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: { flag: true } } });
    Object.assign(test.visibleBody.payload, { flag: false });
    await expect(test.run()).rejects.toThrow("$.body.payload.flag: expected true; received false");
    expect(test.observe_dispatch).not.toHaveBeenCalled();
    expect(test.receive).not.toHaveBeenCalled();
    expect(test.page.unroute).toHaveBeenCalledOnce();
  });
  it("does not forward a registered report when Replay's release barrier fails", async () => {
    const test = visible("reopen_report.send_to_captain", {}, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } });
    const error = new Error("Replay release rejected");
    await expect(test.run({ before_release: async () => { throw error; } })).rejects.toBe(error);
    expect(test.observe_dispatch).toHaveBeenCalledOnce();
    expect(test.receive).not.toHaveBeenCalled();
    expect(test.page.unroute).toHaveBeenCalledOnce();
  });
  it("aborts a held report on the action deadline without releasing it", async () => {
    const controller = new AbortController();
    const test = visible("reopen_report.send_to_captain", {}, { method: "POST", path: "/sessions/s/captain-turns", signal: controller.signal, body: { client_command_id: "normalized_control", payload: {} } });
    let registered!: () => void;
    const bound = new Promise<void>(resolve => { registered = resolve; });
    test.observe_dispatch.mockImplementation(registered);
    const running = test.run({ before_release: () => new Promise(() => {}) });
    const error = new Error("Action deadline expired");
    await bound; controller.abort(error);
    await expect(running).rejects.toBe(error);
    expect(test.receive).not.toHaveBeenCalled();
    expect(test.page.unroute).toHaveBeenCalledOnce();
  });
  it.each(["registration"])("aborts the report without reaching the product on %s failure and removes its route", async failure => {
    const test = visible("reopen_report.send_to_captain", { note: "Check first" }, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } });
    const error = new Error(`${failure} failed`);
    test.observe_dispatch.mockImplementation(() => { throw error; });
    await expect(test.run()).rejects.toBe(error);
    expect(test.receive).not.toHaveBeenCalled();
    expect(test.operations).toContainEqual(["abort"]);
    expect(test.page.unroute).toHaveBeenCalledExactlyOnceWith("**/*", expect.any(Function));
  });
  it.each([0, 2])("rejects a before-report slot with %s matches before dispatch", async count => {
    const test = visible("reopen_report.send_to_captain", { note: "Check first" }, { method: "POST", path: "/sessions/s/captain-turns", body: { client_command_id: "normalized_control", payload: {} } }, {}, count);
    await expect(test.run()).rejects.toThrow(`received ${count}`);
    expect(test.compare).not.toHaveBeenCalled(); expect(test.execute).not.toHaveBeenCalled();
  });
  it("does not make an unknown locator succeed", async () => {
    const test = visible("process.stop", { call_ordinal: 1, tool_call_id: "server" }, { method: "POST", path: "/unused" });
    await expect(test.page.locator(".nonexistent-control").click()).rejects.toThrow("received 0");
  });
  it("deselects only the preview member with the authenticated source boundary", async () => {
    const member = { kind: "unknown_operation", object_id: "p", boundary_ref: { event_seq: 3 } };
    const test = visible("reopen_report.hand_back", { excluded_sources: [tool] }, { method: "POST", path: "/sessions/s/reopen-reports/hand-back", body: { client_command_id: "normalized_control", payload: { report_ids: [1], excluded_items: [{ report_id: 1, ...member }] } } }, { sections: [{ report_id: 1, items: [member] }] });
    test.receive.mockImplementation(() => expect(test.observe_dispatch).toHaveBeenCalledOnce());
    await test.run(); expect(test.operations).toContainEqual(["uncheck"]);
    expect(test.execute).toHaveBeenCalledExactlyOnceWith({ method: "GET", path: "/sessions/s/reopen-reports/hand-back-preview" });
  });
  it("selects the exact old attempt before confirming Continue", async () => {
    const test = visible("flow.continue_from", { run_ordinal: 1, attempt_ordinal: 2 }, { method: "POST", path: "/sessions/s/graph/runs", presentation_ref: { flow_run_id: "old-run", node_run_id: "old-attempt-2" }, body: { client_command_id: "normalized_control", payload: { continue_from_node_run_id: "old-attempt-2" } } });
    test.receive.mockImplementation(() => { expect(test.observe_dispatch).toHaveBeenCalledOnce(); expect(test.compare).not.toHaveBeenCalled(); });
    await test.run(); expect(test.operations).toContainEqual(["locator", '.flow-chart [data-node-run-id="old-attempt-2"]']);
    expect(test.operations).toContainEqual(["locator", '.flow-continue-panel[data-continue-from="old-attempt-2"]']);
  });
  it("identifies source-handle signals explicitly as external Replay events", () => {
    const action = parse("process.signal", { call_ordinal: 1, tool_call_id: "server", signal: "SIGTERM" })[0]!;
    expect(externalReplayEventLabel(action)).toContain("External event: process.signal");
    expect(externalReplayEventLabel(action)).toContain("server");
  });
});

describe("browser command identity for user-triggered Turns", () => {
	it("binds Captain prompts, Teammate queue and report send/hand-back sources, nothing else", async () => {
		const { browserCommandBindsUserTrigger } = await import("../../../tooling/replay/engine/runtime");
		// A pure predicate over the declared channels; the stand-in carries only the channel list it reads.
		const input = { scenario: { channels: [{ channel_id: "captain", kind: "captain" }, { channel_id: "curator", kind: "teammate_direct" }, { channel_id: "worker", kind: "spawned_agent" }] } } as never;
		const action = (kind: string, payload: object, target: object = turn) => ({ action_id: "a", kind, target: { ref: target }, payload, wait_for: { kind: "none" }, timeout_ms: 1000 }) as never;
		const conversation = (channelId: string) => ({ type: "conversation", scope: "for_channel", channel_id: channelId });
		expect(browserCommandBindsUserTrigger(action("captain.prompt.submit", {}, { type: "session", scope: "current" }), input)).toBe(true);
		expect(browserCommandBindsUserTrigger(action("reopen_report.send_to_captain", { note: "Check the port first." }), input)).toBe(true);
  expect(browserCommandBindsUserTrigger(action("reopen_report.hand_back", { note: "Leave it." }), input)).toBe(true);
		expect(browserCommandBindsUserTrigger(action("conversation.message.submit", { mode: "queue" }, conversation("curator")), input)).toBe(true);
		expect(browserCommandBindsUserTrigger(action("conversation.message.submit", { mode: "queue" }, conversation("captain")), input)).toBe(true);
		for (const negative of [
			action("conversation.message.submit", { mode: "guide" }, conversation("curator")),
			action("conversation.message.submit", { mode: "guide" }, conversation("captain")),
			action("conversation.message.submit", { mode: "queue" }, conversation("worker")),
			action("process.stop", { call_ordinal: 1, tool_call_id: "server" }),
			action("graph.run.start", {}, { type: "graph_version", scope: "current", graph_binding_id: "primary" }),
		]) expect(browserCommandBindsUserTrigger(negative, input)).toBe(false);
	});
});
