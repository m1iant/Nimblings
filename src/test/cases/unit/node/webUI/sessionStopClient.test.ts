import { afterEach, describe, expect, it, vi } from "vitest";

import {
	postSessionKillRetry,
	postSessionStop,
	readSessionStopPreview,
} from "../../../../../webUI/sessions/sessionStopControls";

// The Session-wide Stop/Kill client. The routes answer by `status` (not as command
// results), so the client hands the body back for every answer the server gives and only throws when there is none.

type Call = { url: string; method: string; body?: unknown };

function mockFetch(responses: Array<{ status: number; body: unknown }>): Call[] {
	const calls: Call[] = [];
	let index = 0;
	vi.stubGlobal("fetch", (async (url: string, init?: RequestInit) => {
		calls.push({ url: String(url), method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
		const next = responses[Math.min(index++, responses.length - 1)] as { status: number; body: unknown };
		return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
	}) as typeof fetch);
	return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Session Stop/Kill client", () => {
	it("reads the preview from the read-only route with the kind in the query", async () => {
		const calls = mockFetch([{ status: 200, body: { status: "ok", kind: "kill", session_id: "session x" } }]);
		const preview = await readSessionStopPreview("session x", "kill");
		expect(preview.status).toBe("ok");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ method: "GET", url: "/sessions/session%20x/stop-preview?kind=kill" });
	});

	it("turns a refused preview into an error the page can show", async () => {
		mockFetch([{ status: 404, body: { status: "not_found", session_id: "s" } }]);
		await expect(readSessionStopPreview("s", "stop")).rejects.toThrow(/preview/i);
	});

	it("posts Stop and Kill to their own routes with the envelope, the Captain requester and the given client command id", async () => {
		const calls = mockFetch([{ status: 200, body: { status: "applied", kind: "stop" } }, { status: 200, body: { status: "applied", kind: "kill", cleanup: "started" } }]);
		await postSessionStop({ sessionId: "s1", kind: "stop", clientCommandId: "cmd_stop" });
		await postSessionStop({ sessionId: "s1", kind: "kill", clientCommandId: "cmd_kill" });
		expect(calls.map((call) => [call.method, call.url])).toEqual([["POST", "/sessions/s1/stop"], ["POST", "/sessions/s1/kill"]]);
		expect(calls[0]?.body).toEqual({ client_command_id: "cmd_stop", payload: { requested_by: { actor_id: "actor_captain" } } });
		expect(calls[1]?.body).toEqual({ client_command_id: "cmd_kill", payload: { requested_by: { actor_id: "actor_captain" } } });
	});

	it("hands back every answer by status: nothing to stop, a Kill already running, refusals", async () => {
		mockFetch([
			{ status: 200, body: { status: "nothing_to_stop", code: "nothing_to_stop", message: "Nothing to stop." } },
			{ status: 200, body: { status: "session_kill_in_progress", code: "session_kill_in_progress", stop_action_id: "kill_1", message: "A Kill is running." } },
			{ status: 400, body: { status: "invalid_request", code: "bad", message: "Bad request." } },
		]);
		expect((await postSessionStop({ sessionId: "s", kind: "stop", clientCommandId: "a" })).status).toBe("nothing_to_stop");
		expect((await postSessionStop({ sessionId: "s", kind: "kill", clientCommandId: "b" })).status).toBe("session_kill_in_progress");
		expect((await postSessionStop({ sessionId: "s", kind: "kill", clientCommandId: "c" })).status).toBe("invalid_request");
	});

	it("says the server could not be reached when there is no answer, so the same command id can be tried again", async () => {
		vi.stubGlobal("fetch", (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch);
		await expect(postSessionStop({ sessionId: "s", kind: "stop", clientCommandId: "a" })).rejects.toThrow(/Could not reach the Nimblings server/);
	});

	it("posts Retry to the Kill's own route", async () => {
		const calls = mockFetch([{ status: 200, body: { status: "retry_started", stop_action_id: "kill 1", retried: 2, steps_attempted: ["process:a"], phase: "completed", unresolved: 0, outcome: "completed" } }]);
		const body = await postSessionKillRetry({ sessionId: "s1", stopActionId: "kill 1", clientCommandId: "cmd_retry" });
		expect(body).toMatchObject({ status: "retry_started", retried: 2 });
		expect(calls[0]).toMatchObject({ method: "POST", url: "/sessions/s1/kill/kill%201/retry" });
		expect(calls[0]?.body).toEqual({ client_command_id: "cmd_retry", payload: { requested_by: { actor_id: "actor_captain" } } });
	});
});
