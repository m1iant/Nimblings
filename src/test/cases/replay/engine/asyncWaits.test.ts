import { describe, expect, it, vi } from "vitest";
import { waitForObservation, type WaitObservation } from "../../../tooling/replay/engine/waitObserver";
import type { WebUIWaitFor } from "../../../tooling/replay/webuiActionSchema";

const source = { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "build-index" };
const observation = (available: boolean): WaitObservation => ({ available, request_path: null, fingerprint: available ? "real-notice" : null, event_seq: 15, flow_status: null, business_identity: available ? "notice_1" : null });

describe("coordinate-bound async waits", () => {
	it.each([
		{ kind: "tool.status", source, status: "terminal" },
		{ kind: "notice.delivered", source },
		{ kind: "notice.turn.completed", source },
		{ kind: "conversation.turn.status", channel_id: "editor", turn_ordinal: 1, status: "interrupted" },
	])("polls $kind until the runtime fact exists", async wait => {
		const observeRuntime = vi.fn().mockResolvedValueOnce(observation(false)).mockResolvedValueOnce(observation(true));
		const result = await waitForObservation({ action_id: "wait-notice", wait_for: wait as WebUIWaitFor, timeout_ms: 1000, state: { session_id: "session", graphs: [] }, request: vi.fn(), observe_runtime: observeRuntime, retry_delay: async () => {} });
		expect(result).toMatchObject({ wait_kind: wait.kind, status: "satisfied", attempt_count: 2, business_identity: "notice_1" });
	});

	it("times out instead of treating an absent future notification as complete", async () => {
		let now = 0;
		await expect(waitForObservation({
			action_id: "wait-never", wait_for: { kind: "notice.turn.completed", source } as WebUIWaitFor,
			timeout_ms: 100, monotonic_now: () => now, wall_clock_now: () => now,
			state: { session_id: "session", graphs: [] }, request: vi.fn(),
			observe_runtime: async () => observation(false), retry_delay: async () => { now += 101; },
		})).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});
});

vi.mock("../../../tooling/replay/engine/modelCallChannelResolver", () => ({
	resolveScenarioToolInvocation: () => native.tool,
	ModelCallChannelResolverError: class extends Error {},
}));
import { readAsyncObservation } from "../../../tooling/replay/engine/asyncObserver";
import type { SessionDbHandle } from "../../../../storage";
import type { LoadedScenarioInput } from "../../../tooling/replay/engine/scenarioInput";
const native = vi.hoisted(() => ({ tool: { tool_id: "tool:graph.run", tool_invocation_id: "tool", turn_id: "parent", conversation_id: "parent-conversation", operation_status: "finished", result_json: { ok: false, error: { code: "teammate_busy" } } } }));

describe("native async completion distinctions", () => {
	const scenario = {} as LoadedScenarioInput;
	it("matches the exact graph.run failure reason and refuses a different reason", () => {
		const wait = { kind: "tool.result" as const, source, ok: false, code: "teammate_busy" };
		expect(readAsyncObservation({} as SessionDbHandle, scenario, wait).available).toBe(true);
		expect(() => readAsyncObservation({} as SessionDbHandle, scenario, { ...wait, code: "other" })).toThrow("differs");
		expect(() => readAsyncObservation({} as SessionDbHandle, scenario, { ...wait, ok: true })).toThrow("differs");
	});
	it("does not confuse a completed background spawn dispatch with a child return", () => {
		const previous = native.tool.tool_id; native.tool.tool_id = "tool:agent.spawn";
		try {
			let status = "running";
			const db = { sqlite: { prepare: () => ({ get: () => ({ turn_id: "child", status }) }) } } as unknown as SessionDbHandle;
			expect(readAsyncObservation(db, scenario, { kind: "agent.returned", source }).available).toBe(false);
			status = "completed";
			expect(readAsyncObservation(db, scenario, { kind: "agent.returned", source })).toMatchObject({ available: true, business_identity: "child" });
		} finally { native.tool.tool_id = previous; }
	});
	it("a notice merged into the source Turn is delivered but is not a completed notification Turn", () => {
		const previous = native.tool.tool_id; native.tool.tool_id = "tool:agent.spawn";
		try {
			let turnId = "parent";
			const db = { sqlite: { prepare: () => ({ all: () => [{ item_id: "delivery", turn_id: turnId, status: "completed" }] }) } } as unknown as SessionDbHandle;
			expect(readAsyncObservation(db, scenario, { kind: "notice.delivered", source }).available).toBe(true);
			expect(readAsyncObservation(db, scenario, { kind: "notice.turn.completed", source }).available).toBe(false);
			turnId = "notice-turn";
			expect(readAsyncObservation(db, scenario, { kind: "notice.turn.completed", source }).available).toBe(true);
		} finally { native.tool.tool_id = previous; }
	});
	it("does not accept a page rejection with a different native reason", async () => {
		const state = { session_id: "session", graphs: [] };
		const run = (code: string) => waitForObservation({ action_id: "rejected-run", wait_for: { kind: "command.result", status: "rejected", code: "teammate_busy" }, command_response: { status: "rejected", code }, timeout_ms: 1, state, request: vi.fn() });
		expect(await run("teammate_busy")).toMatchObject({ status: "satisfied" });
		await expect(run("other")).rejects.toMatchObject({ code: "ACTION_WAIT_UNSATISFIED" });
	});
});
