import { describe, expect, it } from "vitest";

import type { SessionStopRouteBody } from "../../../../../server";
import { createSessionStopFlowRun, releaseHeldQueues } from "../../../../../webUI/sessions/sessionStopFlow";
import { killPreview, stopAction, stopPreview } from "../../../../support/fixtures/webUI/sessionStopFixtures";

// The confirmation order. Read the preview first, ask the person, and only a confirm
// sends the command; cancel does nothing at all.

function harness(options: { preview?: ReturnType<typeof stopPreview>; post?: (kind: "stop" | "kill", clientCommandId: string) => Promise<SessionStopRouteBody> } = {}) {
	const reads: string[] = [];
	const posts: Array<{ kind: string; clientCommandId: string }> = [];
	let ids = 0;
	const answered: string[] = [];
	const flowRun = createSessionStopFlowRun({
		readPreview: async (kind) => { reads.push(kind); return options.preview ?? (kind === "kill" ? killPreview() : stopPreview()); },
		post: async (kind, clientCommandId) => {
			posts.push({ kind, clientCommandId });
			return options.post ? options.post(kind, clientCommandId) : { status: "applied", kind, action: stopAction({ kind }) };
		},
		newCommandId: () => `cmd_${++ids}`,
		onAnswered: (body) => { answered.push(body.status); },
	});
	return { flow: flowRun, reads, posts, answered };
}

describe("Stop and Kill confirmation order", () => {
	it("opens by reading the preview and sends nothing", async () => {
		const { flow: flowRun, reads, posts } = harness();
		const states: string[] = [];
		flowRun.subscribe((state) => states.push(state.phase));
		await flowRun.open("stop");
		expect(reads).toEqual(["stop"]);
		expect(posts).toEqual([]);
		expect(states).toEqual(["loading", "confirming"]);
		expect(flowRun.state).toMatchObject({ phase: "confirming", kind: "stop" });
	});

	it("cancel after the preview sends no command and the next open starts fresh", async () => {
		const { flow: flowRun, posts } = harness();
		await flowRun.open("kill");
		flowRun.cancel();
		expect(flowRun.state.phase).toBe("idle");
		expect(posts).toEqual([]);
		await flowRun.open("kill");
		await flowRun.confirm();
		expect(posts).toHaveLength(1);
	});

	it("confirm sends exactly the previewed kind with one client command id, then reports the answer", async () => {
		const { flow: flowRun, posts } = harness();
		await flowRun.open("kill");
		await flowRun.confirm();
		expect(posts).toEqual([{ kind: "kill", clientCommandId: "cmd_1" }]);
		expect(flowRun.state).toMatchObject({ phase: "done", kind: "kill", tone: "ok" });
	});

	it("does not send a second command while one is on its way", async () => {
		let release: (body: SessionStopRouteBody) => void = () => {};
		const { flow: flowRun, posts } = harness({ post: () => new Promise((resolve) => { release = resolve; }) });
		await flowRun.open("stop");
		const first = flowRun.confirm();
		const second = flowRun.confirm();
		expect(flowRun.state.phase).toBe("submitting");
		release({ status: "applied", kind: "stop", action: stopAction() });
		await Promise.all([first, second]);
		expect(posts).toHaveLength(1);
	});

	it("keeps the same client command id when the answer was lost, so a retry cannot apply twice", async () => {
		let attempts = 0;
		const { flow: flowRun, posts } = harness({ post: async (kind) => { if (++attempts === 1) throw new Error("Could not reach the Nimblings server."); return { status: "already_applied", kind, action: stopAction({ kind }) }; } });
		await flowRun.open("stop");
		await flowRun.confirm();
		expect(flowRun.state).toMatchObject({ phase: "confirming", error: "Could not reach the Nimblings server." });
		await flowRun.confirm();
		expect(posts.map((post) => post.clientCommandId)).toEqual(["cmd_1", "cmd_1"]);
		expect(flowRun.state).toMatchObject({ phase: "done", tone: "ok" });
	});

	it("a refused preview shows the error and never reaches the command", async () => {
		const reads: string[] = [];
		const posts: string[] = [];
		const flowRun = createSessionStopFlowRun({
			readPreview: async (kind) => { reads.push(kind); throw new Error("Could not read the preview."); },
			post: async () => { posts.push("x"); throw new Error("unreachable"); },
			newCommandId: () => "cmd",
		});
		await flowRun.open("stop");
		expect(flowRun.state).toMatchObject({ phase: "error", message: "Could not read the preview." });
		await flowRun.confirm();
		expect(posts).toEqual([]);
	});

	it("will not send while a Kill is still running", async () => {
		const { flow: flowRun, posts } = harness({ preview: stopPreview({ kill_in_progress: { stop_action_id: "k", client_command_id: "c", requested_at: "2030-01-01T00:00:00.000Z" } }) });
		await flowRun.open("stop");
		await flowRun.confirm();
		expect(posts).toEqual([]);
	});

	it("shows a Nothing-to-stop answer as the result, not as a failure", async () => {
		const { flow: flowRun } = harness({ post: async () => ({ status: "nothing_to_stop", code: "nothing_to_stop", message: "Nothing to stop." }) });
		await flowRun.open("stop");
		await flowRun.confirm();
		expect(flowRun.state).toMatchObject({ phase: "done", text: "Nothing to stop." });
	});

	it("dismiss clears a finished result", async () => {
		const { flow: flowRun } = harness();
		await flowRun.open("stop");
		await flowRun.confirm();
		flowRun.dismiss();
		expect(flowRun.state.phase).toBe("idle");
	});
});

describe("Cancel once the command is on its way (RV2-C)", () => {
	it("does nothing: the request is sent, so its answer must still be shown and the page read again", async () => {
		let release: (body: SessionStopRouteBody) => void = () => {};
		const { flow: flowRun, answered } = harness({ post: () => new Promise((resolve) => { release = resolve; }) });
		await flowRun.open("kill");
		const sending = flowRun.confirm();
		expect(flowRun.state.phase).toBe("submitting");
		flowRun.cancel();
		expect(flowRun.state.phase).toBe("submitting");
		release({ status: "applied", kind: "kill", action: stopAction({ kind: "kill" }), cleanup: "started" });
		await sending;
		expect(flowRun.state).toMatchObject({ phase: "done", tone: "ok", text: "Kill started. Cleanup is running." });
		expect(answered).toEqual(["applied"]);
	});

	it("a failure that arrives after Cancel was pressed is still shown, with the same command id kept for another try", async () => {
		let fail: (error: Error) => void = () => {};
		const { flow: flowRun, answered } = harness({ post: () => new Promise((ignoredResolve, reject) => { fail = reject; }) });
		await flowRun.open("stop");
		const sending = flowRun.confirm();
		flowRun.cancel();
		fail(new Error("Could not reach the Nimblings server."));
		await sending;
		expect(flowRun.state).toMatchObject({ phase: "confirming", error: "Could not reach the Nimblings server.", clientCommandId: "cmd_1" });
		expect(answered).toEqual([]);
	});

	it("an answer that says the command was refused is shown as an error, not dropped", async () => {
		let release: (body: SessionStopRouteBody) => void = () => {};
		const { flow: flowRun } = harness({ post: () => new Promise((resolve) => { release = resolve; }) });
		await flowRun.open("stop");
		const sending = flowRun.confirm();
		flowRun.cancel();
		release({ status: "failed", code: "session_stop_not_authorized", message: "Stop could not be applied." });
		await sending;
		expect(flowRun.state).toMatchObject({ phase: "done", tone: "error", text: "Stop could not be applied." });
	});
});

describe("Release all", () => {
	it("reads each queue's snapshot and releases it, going on after a failure and reporting it", async () => {
		const released: Array<[string, number]> = [];
		const result = await releaseHeldQueues({
			scopes: ["conversation:a", "session:flow", "conversation:c"],
			readSnapshotSeq: async (scope) => scope.length,
			release: async (scope, seq) => { if (scope === "session:flow") throw new Error("stale"); released.push([scope, seq]); },
		});
		expect(released).toEqual([["conversation:a", 14], ["conversation:c", 14]]);
		expect(result.released).toEqual(["conversation:a", "conversation:c"]);
		expect(result.failed).toEqual([{ scope: "session:flow", message: "stale" }]);
	});

	it("does nothing for no queues", async () => {
		const result = await releaseHeldQueues({ scopes: [], readSnapshotSeq: async () => 1, release: async () => { throw new Error("no"); } });
		expect(result).toEqual({ released: [], failed: [] });
	});
});
