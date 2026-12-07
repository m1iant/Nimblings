import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	describeTeammateBusy,
	graphBoundTeammateIds,
	readTeammateIdleReports,
	type BoundTeammateGraph,
} from "../../../../../server/settings/teammateIdle";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import { readUndeliveredRuntimeNoticesForQueueSync } from "../../../../../storage";
import { ShellProcessSupervisor } from "../../../../../tools";
import {
	addTeammate,
	addTurn,
	endShell,
	finishTurn,
	openIdleWorld,
	queueChatMessage,
	shellExitNoticeId,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// App layer: the wrapper adds what only the host's memory knows (held processes,
// when the host started), the text the page and Captain will read, and the batch read for the Teammates a graph binds.

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

function contextOf(world: IdleWorld, held?: readonly string[]): Pick<AppServerContext, "db" | "shellProcessController"> {
	return {
		db: world.db,
		...(held ? {
			shellProcessController: {
				snapshot: () => undefined,
				heldProcessRefs: () => [...held],
				stop: () => { throw new Error("The idle reader never stops a process."); },
			},
		} : {}),
	};
}

const graphOf = (teammates: string[], nodeRefs: Array<string | null>): BoundTeammateGraph => ({
	contract: { teammate_refs: teammates.map((teammateId) => ({ teammateId: teammateId })) },
	nodes: [
		{ graph_node_id: "start", kind: "StartNode" },
		...nodeRefs.map((ref, index) => ({ graph_node_id: `ai_${index}`, kind: "AINode", ...(ref ? { teammate_ref: { teammateId: ref } } : {}) })),
		{ graph_node_id: "shell", kind: "ShellNode" },
	] as unknown as BoundTeammateGraph["nodes"],
});

describe("server Teammate idle report", () => {
	it("says idle with no text for a Teammate with nothing open", async () => {
		const world = await openIdleWorld();
		addTeammate(world, "tester");
		expect(readTeammateIdleReports(contextOf(world), ["tester"])).toEqual([
			{ teammate_id: "tester", idle: true, reasons: [], text: "" },
		]);
	});

	it("pins the text: one English sentence per reason, each with the id to look at or stop", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "texty");
		const shell = startAsyncShell(world, turn, "texty");
		const command = queueChatMessage(world, tester, "texty");
		const [report] = readTeammateIdleReports(contextOf(world), ["tester"]);
		expect(report?.idle).toBe(false);
		expect(report?.text).toBe([
			`Teammate tester is busy: Turn ${turn} (conversation ${tester.conversationId}) is running.`,
			`Command ${command} (ainode.send_message) is accepted and queued; no Turn has been made from it yet.`,
			`Background shell process ${shell.processRef} (started by call ${shell.toolInvocationId}) is still running.`,
		].join(" "));
		expect(report?.text).toBe(describeTeammateBusy("tester", report?.reasons ?? []));
		expect(describeTeammateBusy("tester", [])).toBe("");
	});

	it("takes the held processes from the host: a Stop it still holds is stop_failed, one it released is not busy", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "held");
		const shell = startAsyncShell(world, turn, "held");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });

		// A Stop of a background command (shell_stop_requested) is an ordinary end: the Teammate that started it is owed the exit notice
		// (runtime-design.md: "the command initiator receives its stopped-completion notice"), not Captain.
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => [notice.notice_id, notice.caller_conversation_id])).toEqual([[noticeId, tester.conversationId]]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);

		const [held] = readTeammateIdleReports(contextOf(world, [shell.processRef]), ["tester"]);
		expect(held?.reasons).toMatchObject([
			{ kind: "notice_owed", object_id: noticeId, state: "shell_exit" },
			{ kind: "process_unsettled", object_id: shell.processRef, state: "stop_failed" },
		]);
		expect(held?.text).toContain(`Shell process ${shell.processRef} was asked to stop but the host still holds it`);

		// Released by the host: the process is not busy any more; only the owed notice keeps the Teammate busy until it is delivered.
		const [released] = readTeammateIdleReports(contextOf(world, []), ["tester"]);
		expect(released).toMatchObject({ idle: false, reasons: [{ kind: "notice_owed", object_id: noticeId }] });
		// A controller that cannot list what it holds (older or absent) holds nothing as far as this read can tell.
		expect(readTeammateIdleReports(contextOf(world), ["tester"])[0]?.reasons).toMatchObject([{ kind: "notice_owed", object_id: noticeId }]);
		deliverShellNotice(world, tester, "held", shell.toolInvocationId);
		expect(readTeammateIdleReports(contextOf(world, []), ["tester"])[0]).toMatchObject({ idle: true, reasons: [] });
		expect(readTeammateIdleReports(contextOf(world), ["tester"])[0]?.idle).toBe(true);
	});

	it("does not reserve a Teammate for an old unknown Stop, but preserves its original owed notice", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "restart");
		const shell = startAsyncShell(world, turn, "restart");
		finishTurn(world, turn, tester.conversationId);
		endShell(world, shell.processRef, { code: "shell_stop_requested", observation_kind: "stop_fence" });
		setShellProcessHostStartedAtForTests(Date.now() + 3_600_000);
		const [report] = readTeammateIdleReports(contextOf(world, []), ["tester"]);
		expect(report?.reasons).toMatchObject([
			{ kind: "notice_owed", object_id: shellExitNoticeId(shell.toolInvocationId), state: "shell_exit" },
		]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => [notice.notice_id, notice.caller_conversation_id]))
			.toEqual([[shellExitNoticeId(shell.toolInvocationId), tester.conversationId]]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

	it("reads the Teammates a graph binds: every one once, busy or not, anonymous AINodes left out", async () => {
		const world = await openIdleWorld();
		const tester = addTeammate(world, "tester");
		addTeammate(world, "builder");
		const turn = addTurn(world, tester, "graph");
		const graph = graphOf(["tester", "reviewer"], ["tester", "builder", null, "tester"]);
		expect(graphBoundTeammateIds(graph)).toEqual(["tester", "builder", "reviewer"]);

		const reports = readTeammateIdleReports(contextOf(world), graphBoundTeammateIds(graph));
		expect(reports.map((report) => [report.teammate_id, report.idle])).toEqual([["tester", false], ["builder", true], ["reviewer", true]]);
		expect(reports[0]?.reasons).toMatchObject([{ kind: "turn_running", object_id: turn }]);
		// A graph with no Teammate at all binds nothing.
		expect(readTeammateIdleReports(contextOf(world), graphBoundTeammateIds(graphOf([], [null])))).toEqual([]);
	});

	it("lets the host's supervisor list what it still holds", () => {
		expect(new ShellProcessSupervisor().listHeldProcessRefs()).toEqual([]);
	});
});
