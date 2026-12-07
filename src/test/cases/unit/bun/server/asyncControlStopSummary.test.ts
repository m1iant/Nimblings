import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import { deliverTeammateRuntimeNotices } from "../../../../../execution";
import type { ModelToolCall } from "../../../../../model";
import { applyQueuedCommand, ensureCaptainActorConversation, listSessionStopActionsSync, startTurn, submitCommand, type SessionDbHandle } from "../../../../../storage";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { postFlowRunRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { attachStopSummaryInTx, submitSessionStop, type StopSummaryBody } from "../../../../../storage/sessions/sessionStopFactOwner";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { type AsyncKeepWorld, type KeepRequest, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { assertAsyncStoreSound } from "../../../../support/fixtures/storage/asyncInvariantAssert.support";
import { addTeammate, addTurn, finishTurn, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedShellNotice, worldOver } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

const CAPTAIN_CONVERSATION_ID = "conversation_captain";
const REVIEWER = "summary-reviewer";
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });
const shell = (id: string, command: string): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, mode: "background" },
});
const reminder = (id: string): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 3600, note: id },
});

function inputText(db: SessionDbHandle, call: KeepRequest): string {
	return (db.sqlite.prepare(`SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text
		FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?`)
		.get(call.turnId ?? "") as { text: string } | undefined)?.text ?? "";
}

/** Match one actual request Item to its stored producer and kind, rather than searching the request's combined history. */
function requestSummary(world: AsyncKeepWorld, call: KeepRequest, reminder = false) {
	const matches = call.request.input.flatMap((input) => {
		const stored = world.db.sqlite.prepare(`SELECT item_kind, producer_turn_id, json_body FROM conversation_items WHERE item_id=?`)
			.get(input.provenance?.ref ?? "") as { item_kind: string; producer_turn_id: string; json_body: string | null } | undefined;
		if (stored?.item_kind !== "system" || stored.producer_turn_id !== call.turnId || !stored.json_body) return [];
		const body = JSON.parse(stored.json_body) as StopSummaryBody;
		return body.kind === "session_stop_summary" && Boolean(body.reminder) === reminder ? [{ input, body }] : [];
	});
	expect(matches, `one ${reminder ? "reminder" : "formal summary"} Item of Turn ${call.turnId} in its actual ModelRequest`).toHaveLength(1);
	expect(matches[0]!.input.text).toBe(matches[0]!.body.text);
	return matches[0]!;
}

function backgroundRefs(world: AsyncKeepWorld, conversationId: string) {
	return (world.db.sqlite.prepare(`SELECT shell.process_ref FROM shell_processes shell
		JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id
		WHERE turn.conversation_id=? AND shell.command LIKE '%retain-%' ORDER BY shell.process_ref`)
		.all(conversationId) as Array<{ process_ref: string }>).map((row) => row.process_ref);
}

describe("recipient-owned Session Stop and Kill summaries", () => {
	it.each(["stop", "kill"] as const)("async control K19: %s keeps each recipient's own turns, folded text, commands and counts in its next real input", async (kind) => {
		let world!: AsyncKeepWorld;
		await withAsyncKeepWorld({
			tag: `control-k19-${kind}`, teammates: [teammateDefinition(REVIEWER, "Review only the assigned input.")],
			script: (call) => {
				const input = inputText(world.db, call);
				if (input !== "BOOTSTRAP" || call.turnRequest !== 1) return { text: "Acknowledged." };
				const isCaptain = call.actorId === "actor_captain";
				const owner = isCaptain ? "captain" : "teammate";
				return { tools: [
					shell(`${owner}_fold`, `while [ ! -f emit-fold-${owner} ]; do sleep 0.05; done; echo ${isCaptain ? "CAPTAIN" : "TEAMMATE"}-FOLDED-$((40+2))`),
					...Array.from({ length: isCaptain ? 1 : 2 }, (_, i) => shell(`${owner}_retain_${i}`, `# retain-${owner}-${i}\nsleep 120`)),
					...Array.from({ length: isCaptain ? 1 : 2 }, (_, i) => reminder(`${owner}_reminder_${i}`)),
				] };
			},
		}, async (opened) => {
			world = opened;
			const teammate = world.teammates.get(REVIEWER)!;
			await world.sendCaptain("BOOTSTRAP");
			await world.waitForCaptainIdle();
			await world.sendTeammate(REVIEWER, "BOOTSTRAP");
			await world.waitForAgentsIdle();
			const ownCaptainProcesses = backgroundRefs(world, CAPTAIN_CONVERSATION_ID);
			const ownTeammateProcesses = backgroundRefs(world, teammate.conversationId);
			expect(ownCaptainProcesses).toHaveLength(1);
			expect(ownTeammateProcesses).toHaveLength(2);
			expect(world.db.sqlite.prepare("SELECT conversation_id, COUNT(*) AS n FROM reminders GROUP BY conversation_id ORDER BY conversation_id").all())
				.toEqual([{ conversation_id: CAPTAIN_CONVERSATION_ID, n: 1 }, { conversation_id: teammate.conversationId, n: 2 }].sort((a, b) => a.conversation_id.localeCompare(b.conversation_id)));
			const captainHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && inputText(world.db, call) === "BUSY");
			const charHold = world.model.holdRequest((call) => call.actorId === teammate.actorId && inputText(world.db, call) === "BUSY");
			const captainMessage = world.sendCaptain("BUSY");
			await world.sendTeammate(REVIEWER, "BUSY");
			const [captainBusy, teammateBusy] = await Promise.all([captainHold.entered, charHold.entered]);
			const queuedNotices = () => world.db.sqlite.prepare(`SELECT command.command_id, command.target_conversation_id, item.text_body
				FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id
				WHERE command.status='queued' AND item.text_body LIKE '[Runtime notice,%'`).all() as Array<{ command_id: string; target_conversation_id: string; text_body: string }>;
			// Each command still exits through the real observer; prescribe the OS completion order.
			writeFileSync(join(world.db.session.project_root, "emit-fold-captain"), "");
			await until(() => queuedNotices().some(row => row.target_conversation_id === CAPTAIN_CONVERSATION_ID), "Captain folded notice is durable before Teammate exits");
			writeFileSync(join(world.db.session.project_root, "emit-fold-teammate"), "");
			await until(() => queuedNotices().length === 2, "one genuine queued shell notice for each busy recipient");
			const notices = queuedNotices();
			expect(notices.find((row) => row.target_conversation_id === CAPTAIN_CONVERSATION_ID)?.text_body).toContain("CAPTAIN-FOLDED-42");
			expect(notices.find((row) => row.target_conversation_id === teammate.conversationId)?.text_body).toContain("TEAMMATE-FOLDED-42");
			// A real admitted Flow, not dispatched yet: cancellation contributes a Flow but no unrelated node Turn to this K19 case.
			const graph = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("start_end", "start", "end").build(), `k19_${kind}`);
			const flowRun = await world.context.flowRunService.startGraphVersionRun({ ...graph, clientCommandId: `k19_${kind}_flow`, requestedBy: { actorId: "user" } });
			expect(flowRun.status).toBe("accepted");
			expect(flowRun.flowRunId).toBeTruthy();
			const response = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: kind }, killBody(`k19_${kind}`));
			expect(response.body).toMatchObject({ status: "applied" });
			if (kind === "kill") await until(() => listSessionStopActionsSync(world.db)[0]?.phase !== "recorded", "Kill cleanup complete");
			captainHold.release();
			charHold.release();
			await captainMessage;
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			const action = listSessionStopActionsSync(world.db)[0]!;
			expect(action.scope.folded_notice_commands.map((notice) => notice.command_id).sort()).toEqual(notices.map((notice) => notice.command_id).sort());
			expect(action.scope.flow_run_ids).toEqual([flowRun.flowRunId]);
			if (kind === "stop") {
				// A source newer than Stop may open a notice Turn before any real input; its reminder has the same recipient counts.
				const newer = await world.context.flowRunService.startGraphVersionRun({ ...graph, clientCommandId: "k19_newer_flow", requestedBy: { actorId: "user" } });
				expect(newer.status).toBe("accepted");
				await drainAppServerRuntime(world.context, newer.flowRunId);
				await until(() => world.model.requests.some((call) => call.actorId === "actor_captain" && call.turnRequest === 1 && inputText(world.db, call).includes(newer.flowRunId)), "Captain's post-Stop Flow notice request");
				const noticeRequest = world.model.requests.find((call) => call.actorId === "actor_captain" && call.turnRequest === 1 && inputText(world.db, call).includes(newer.flowRunId))!;
				const reminder = requestSummary(world, noticeRequest, true).input.text;
				expect.soft(reminder, "K19 Captain reminder counts only Captain's ended Turn").toContain("For your conversation: turns ended: 1; flows cancelled: 1;");
				expect.soft(reminder).toContain("background commands still running: 1;");
				expect.soft(reminder).toContain("reminders still running: 1;");
				expect.soft(reminder).toContain("1 queued notice(s) cancelled before they started");
				await world.waitForCaptainIdle();
			}
			await world.sendCaptain("NEXT REAL CAPTAIN INPUT");
			await world.sendTeammate(REVIEWER, "NEXT REAL TEAMMATE INPUT");
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			for (const [conversationId, actorId, ownTurn, otherTurn, ownMarker, otherMarker, ownProcesses, otherProcesses, ownCount] of [
				[CAPTAIN_CONVERSATION_ID, "actor_captain", captainBusy.turnId!, teammateBusy.turnId!, "CAPTAIN-FOLDED-42", "TEAMMATE-FOLDED-42", ownCaptainProcesses, ownTeammateProcesses, 1],
				[teammate.conversationId, teammate.actorId, teammateBusy.turnId!, captainBusy.turnId!, "TEAMMATE-FOLDED-42", "CAPTAIN-FOLDED-42", ownTeammateProcesses, ownCaptainProcesses, 2],
			] as const) {
				const call = world.model.requests.find((request) => request.actorId === actorId && inputText(world.db, request) === (conversationId === CAPTAIN_CONVERSATION_ID ? "NEXT REAL CAPTAIN INPUT" : "NEXT REAL TEAMMATE INPUT"))!;
				expect(call, "the next real input reached the model").toBeDefined();
				const summary = requestSummary(world, call).input.text;
				const ownNotice = notices.find((notice) => notice.target_conversation_id === conversationId)!;
				const otherNotice = notices.find((notice) => notice.target_conversation_id !== conversationId)!;
				expect.soft(summary, "the recipient's complete folded notice text is preserved").toContain(ownNotice.text_body);
				expect.soft(summary, "the other recipient's complete folded notice is excluded").not.toContain(otherNotice.text_body);
				const turnsLine = summary.split("\n").find((line) => line.startsWith("Turns ended:"));
				expect.soft(turnsLine, "K19 only the recipient's ended Turn is listed").toBe(`Turns ended: 1 (Captain ${conversationId === CAPTAIN_CONVERSATION_ID ? 1 : 0}, Teammate ${conversationId === CAPTAIN_CONVERSATION_ID ? 0 : 1}, Nimbling 0, graph node 0): ${ownTurn}.`);
				expect.soft(summary.split("\n")[1], "K19 the summary says it covers this conversation only").toBe("This report covers your conversation only.");
				expect.soft(summary).toContain(ownMarker);
				expect.soft(summary).not.toContain(otherTurn);
				expect.soft(summary).not.toContain(otherMarker);
				if (conversationId === CAPTAIN_CONVERSATION_ID) expect.soft(summary).toContain(`Flows cancelled: ${flowRun.flowRunId}.`);
				else expect.soft(summary).not.toContain("Flows cancelled:");
				if (kind === "kill") {
					for (const ref of ownProcesses) expect.soft(summary).toContain(ref);
					for (const ref of otherProcesses) expect.soft(summary).not.toContain(ref);
					expect.soft(summary).toContain(`Reminders removed: ${ownCount}.`);
				} else {
					expect.soft(summary).toContain(`Still running, because a Stop leaves them alone: ${ownCount} background command(s), ${ownCount} reminder(s).`);
				}
			}
			world.assertSound();
		});
	}, testTime(60_000));

	it("async control K19: a Teammate notice reminder counts its own stopped Turn in an isolated storage session", async () => {
		// Runtime Teammate notices after Stop are held by source time; create the allowed newer notice through storage writers.
		const db = await openTempSessionDb();
		const world = worldOver(db);
		ensureCaptainActorConversation(db, { actor_id: CAPTAIN_HANDLE.actorId, conversation_id: CAPTAIN_CONVERSATION_ID, created_at: world.tick() });
		const teammate = addTeammate(world, REVIEWER);
		addTurn(world, CAPTAIN_HANDLE, "k19_reminder_captain");
		addTurn(world, teammate, "k19_reminder_teammate");
		expect(submitSessionStop(db, { kind: "stop", client_command_id: "k19_reminder_stop", requested_by: { kind: "user" }, now: world.tick() }).kind).toBe("applied");
		endedShellNotice(world, teammate, "k19_new_teammate_notice");
		expect(deliverTeammateRuntimeNotices(db, world.tick())).toEqual([teammate.conversationId]);
		const queued = db.sqlite.prepare("SELECT command_id FROM commands WHERE command_type='ainode.send_message' AND status='queued'").get() as { command_id: string };
		const applied = applyQueuedCommand(db, queued.command_id, {}, world.tick());
		expect(applied.applied_turn_id).toBeTruthy();
		startTurn(db, applied.applied_turn_id!, world.tick());
		const attached = db.transaction((tx) => attachStopSummaryInTx(tx, applied.applied_turn_id!, world.tick()));
		expect(attached.kind).toBe("reminded");
		if (attached.kind !== "reminded") throw new Error("Expected a Teammate notice reminder");
		const row = db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string };
		const body = JSON.parse(row.json_body) as StopSummaryBody;
		expect(body).toMatchObject({ kind: "session_stop_summary", reminder: true });
		expect.soft(body.text, "K19 Teammate reminder excludes Captain's stopped Turn count").toContain("For your conversation: turns ended: 1;");
		expect.soft(body.text.toLowerCase()).not.toContain("flows cancelled");
		expect.soft(body.text).toContain("background commands still running: 0;");
		expect.soft(body.text).toContain("reminders still running: 0.");
		finishTurn(world, applied.applied_turn_id!, teammate.conversationId);
		assertAsyncStoreSound(db);
	});

	it.each([false, true])("async control K19: the held-queues line lists the recipient's own queues in its next real input (Run queued=%s)", async (withRunQueue) => {
		let world!: AsyncKeepWorld;
		await withAsyncKeepWorld({
			tag: `control-k19-held-queues-${withRunQueue}`, teammates: [teammateDefinition(REVIEWER, "Review only the assigned input.")],
			script: () => ({ text: "Acknowledged." }),
		}, async (opened) => {
			world = opened;
			const teammate = world.teammates.get(REVIEWER)!;
			const captainQueue = `conversation:${CAPTAIN_CONVERSATION_ID}`;
			const teammateQueue = `conversation:${teammate.conversationId}`;
			const captainHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && inputText(world.db, call) === "BUSY");
			const charHold = world.model.holdRequest((call) => call.actorId === teammate.actorId && inputText(world.db, call) === "BUSY");
			const captainBusy = world.sendCaptain("BUSY");
			await world.sendTeammate(REVIEWER, "BUSY");
			await Promise.all([captainHold.entered, charHold.entered]);
			// A person's input waits in each queue behind the running Turn, so the Stop holds both queues.
			const captainQueued = world.sendCaptain("QUEUED CAPTAIN INPUT");
			const queuedTeammate = submitCommand(world.db, {
				client_command_id: "k19_held_teammate_input", command_type: "ainode.send_message", conversation_id: teammate.conversationId,
				input: { text: "QUEUED TEAMMATE INPUT" }, now: world.now(),
			});
			expect(queuedTeammate.kind).toBe("accepted");
			let queuedRunCommandId: string | undefined;
			if (withRunQueue) {
				// Admit a real Flow without dispatching it, then click Run through the page route:
				// the active Flow makes the second request wait in the Run queue.
				const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("start_end", "start", "end").build(), "k19_held_run_queue");
				const active = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "k19_held_active_flow", requestedBy: { actorId: "user" } });
				expect(active.status).toBe("accepted");
				const run = await postFlowRunRoute(world.context, { sessionId: world.context.sessionId }, {
					client_command_id: "k19_held_queued_run", payload: { graph_id: saved.graphId, conversation_id: CAPTAIN_CONVERSATION_ID, requested_by: { actor_id: "actor_captain", conversation_id: CAPTAIN_CONVERSATION_ID } },
				});
				expect(run.body).toMatchObject({ status: "accepted", command_type: "graph.run" });
				const command = world.db.sqlite.prepare("SELECT command_id, status, queue_scope, applied_flow_run_id FROM commands WHERE client_command_id=?").get("k19_held_queued_run") as { command_id: string; status: string; queue_scope: string; applied_flow_run_id: string | null };
				expect(command).toMatchObject({ status: "queued", queue_scope: "session:flow", applied_flow_run_id: null });
				queuedRunCommandId = command.command_id;
			}
			await until(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM commands WHERE queue_scope=? AND status='queued'").get(captainQueue)), "Captain's message queued");
			const response = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("k19_held_queues"));
			expect(response.body).toMatchObject({ status: "applied" });
			const heldScopes = [captainQueue, teammateQueue, ...(withRunQueue ? ["session:flow"] : [])];
			expect(listSessionStopActionsSync(world.db)[0]!.scope.held_queues.map((held) => held.queue_scope).sort()).toEqual([...heldScopes].sort());
			captainHold.release();
			charHold.release();
			await captainBusy;
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			for (const scope of heldScopes) {
				const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: scope });
				if (page.body.status !== "ok") throw new Error(JSON.stringify(page.body));
				const released = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "release" }, {
					client_command_id: `k19_release_${scope}`,
					payload: { queue_scope: scope, expected_snapshot_event_seq: page.body.snapshot_event_seq, requested_by: { actor_id: "actor_captain", conversation_id: CAPTAIN_CONVERSATION_ID } },
				});
				expect(released.body).toMatchObject({ status: "completed" });
			}
			await captainQueued;
			if (queuedRunCommandId) {
				await until(() => Boolean(world.db.sqlite.prepare(`SELECT 1 FROM commands command JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
					WHERE command.command_id=? AND command.status='applied' AND flow.status='succeeded'`).get(queuedRunCommandId)), "the released queued Run completes through the Flow runtime");
			}
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			for (const [actorId, input, own, other] of [
				["actor_captain", "QUEUED CAPTAIN INPUT", captainQueue, teammateQueue],
				[teammate.actorId, "QUEUED TEAMMATE INPUT", teammateQueue, captainQueue],
			] as const) {
				const call = world.model.requests.find((request) => request.actorId === actorId && inputText(world.db, request) === input);
				expect(call, `${input} reached the model`).toBeDefined();
				const lines = requestSummary(world, call!).input.text.split("\n");
				const ownQueues = [own, ...(withRunQueue && actorId === "actor_captain" ? ["session:flow"] : [])];
				expect(lines.filter((line) => line.startsWith("Queues held until the person releases them: ")), "K19 only the recipient's own held queue is listed")
					.toEqual([`Queues held until the person releases them: ${ownQueues.join(", ")}.`]);
				expect(lines.join("\n")).not.toContain(other);
				if (actorId !== "actor_captain") expect(lines.join("\n")).not.toContain("session:flow");
			}
			world.assertSound();
		});
	});
});
