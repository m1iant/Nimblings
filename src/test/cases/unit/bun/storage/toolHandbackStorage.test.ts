import { describe, expect, it } from "vitest";

import { markManagedShellRunning, recordToolDetachmentInTx, readUndeliveredRuntimeNoticesForQueueSync, startManagedShell, startTurn } from "../../../../../storage";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import { addTeammate, addTurn, endShell, finishTool, finishTurn, openIdleWorld, CAPTAIN_HANDLE, shellExitNoticeId, spawnNotifyChild, startTool, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";

// The host hands a foreground shell.exec back as a background command after the
// time the caller asked for. It writes the same durable fact as the user's "Move to background", tagged `handback`,
// for Captain and for a named Teammate outside any graph node. The clock is 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const rowCount = (world: IdleWorld) => (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocation_detachments").get() as { n: number }).n;
const handback = (world: IdleWorld, toolInvocationId: string) => world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: toolInvocationId, at: world.tick(), by: "handback" }));
const user = (world: IdleWorld, toolInvocationId: string) => world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: toolInvocationId, at: world.tick() }));
const rawInsert = (world: IdleWorld, call: string, by: string) => world.db.sqlite.prepare("INSERT INTO tool_invocation_detachments (tool_invocation_id, detached_by, detached_at) VALUES (?, ?, ?)").run(call, by, world.tick());

describe("recording a handback", () => {
	it("records a running foreground shell call of Captain and of a Teammate outside a graph node, once, tagged handback", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const captainCall = startTool(world, addTurn(world, CAPTAIN_HANDLE, "hb_captain"), "hb_captain", "tool:shell.exec", { command: "long-captain", handback_seconds: 60 });
		const teammateCall = startTool(world, addTurn(world, tester, "hb_char"), "hb_char", "tool:shell.exec", { command: "long-char", handback_seconds: 60 });
		expect(handback(world, captainCall)).toEqual({ kind: "recorded" });
		expect(handback(world, teammateCall)).toEqual({ kind: "recorded" });
		expect(handback(world, teammateCall)).toEqual({ kind: "already_detached" });
		expect(rowCount(world)).toBe(2);
		expect(world.db.sqlite.prepare("SELECT tool_invocation_id, detached_by FROM tool_invocation_detachments ORDER BY tool_invocation_id").all())
			.toEqual([{ tool_invocation_id: captainCall, detached_by: "handback" }, { tool_invocation_id: teammateCall, detached_by: "handback" }]);
	});

	it("refuses an ended call, a background call, a Nimbling's call and graph.run, and the table refuses the same inserts", async () => {
		const cases: Array<[string, (world: IdleWorld, tester: ReturnType<typeof addTeammate>) => string, "not_running" | "not_movable"]> = [
			["ended", (world, tester) => { const call = startTool(world, addTurn(world, tester, "hb_ended"), "hb_ended", "tool:shell.exec", { command: "x", handback_seconds: 60 }); finishTool(world, call); return call; }, "not_running"],
			["background", (world, tester) => startTool(world, addTurn(world, tester, "hb_bg"), "hb_bg", "tool:shell.exec", { command: "x", mode: "background" }), "not_movable"],
			["graph.run", (world, tester) => startTool(world, addTurn(world, tester, "hb_run"), "hb_run", "tool:graph.run", { graph_id: "g" }), "not_movable"],
			["nimbling", (world, tester) => {
				const spawn = spawnNotifyChild(world, tester, addTurn(world, tester, "hb_parent"), "hb_nimbling");
				startTurn(world.db, spawn.childTurnId, world.tick());
				return startTool(world, spawn.childTurnId, "hb_nimbling_call", "tool:shell.exec", { command: "x", handback_seconds: 60 });
			}, "not_movable"],
		];
		for (const [name, make, expected] of cases) {
			const world = await openIdleWorld(START);
			const call = make(world, addTeammate(world, "tester"));
			expect(handback(world, call), name).toEqual({ kind: expected });
			expect(rowCount(world), name).toBe(0);
			expect(() => rawInsert(world, call, "handback"), name).toThrow();
		}
		const world = await openIdleWorld(START);
		const other = startTool(world, addTurn(world, addTeammate(world, "tester"), "hb_other"), "hb_other", "tool:shell.exec", { command: "x" });
		expect(() => rawInsert(world, other, "somebody")).toThrow();
	});

	it("keeps the user's button to Captain: a Teammate's call is not movable by the user, and its row says nothing about a user", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const call = startTool(world, addTurn(world, tester, "hb_user"), "hb_user", "tool:shell.exec", { command: "x" });
		expect(user(world, call)).toEqual({ kind: "not_movable" });
		expect(() => rawInsert(world, call, "user")).toThrow();
		expect(rowCount(world)).toBe(0);
	});

	it("makes the handed-back Teammate command a background command whose end is told to that Teammate", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "hb_notice");
		const call = startTool(world, turnId, "hb_notice", "tool:shell.exec", { command: "long", handback_seconds: 60 });
		expect(handback(world, call)).toEqual({ kind: "recorded" });
		finishTool(world, call, { mode: "background", process_ref: "process_hb_notice", moved_to_background: true, handed_back: true });
		startManagedShell(world.db, { process_ref: "process_hb_notice", origin_tool_invocation_id: call, command: "long", created_at: world.tick() });
		markManagedShellRunning(world.db, "process_hb_notice", { started_at: world.tick() });
		endShell(world, "process_hb_notice");
		finishTurn(world, turnId, tester.conversationId);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([shellExitNoticeId(call)]);
	});

	it("refuses a handback of a call made by a Teammate Turn that belongs to a graph node, and the table refuses the same insert", async () => {
		const world = await openIdleWorld(START);
		const node = addNodeTurn(world);
		const call = startTool(world, node.turnId, "hb_node", "tool:shell.exec", { command: "x", handback_seconds: 60 });
		expect(handback(world, call)).toEqual({ kind: "not_movable" });
		expect(() => rawInsert(world, call, "handback")).toThrow();
		expect(rowCount(world)).toBe(0);
	});
});
