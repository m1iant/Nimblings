import { describe, expect, it } from "vitest";
import { postSessionStopRoute } from "../../../../../server";
import { attachStopSummaryInTx, cancelSessionKillRemindersInTx, deliverRuntimeNoticeAsInput, submitCommand, completeModelCall, deliverNoticeSourcesAsInputBatch, startModelCall, terminalizeTurn, completeSessionKillInTx, completeToolInvocation, recordDueRemindersFiredSync, recordSessionStopStepInTx, deliverFlowRunTerminalAsCaptainInput, markManagedShellRunning, readFlowRunTerminalDeliveryStatusSync, startManagedShell, startToolInvocation, startTurn, submitSessionStop } from "../../../../../storage";
import { checkAsyncInvariants, type AsyncInvariantFinding } from "../../../../../storage/sessions/asyncInvariantCheck";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { assertAsyncStoreSound } from "../../../../support/fixtures/storage/asyncInvariantAssert.support";
import {
	backgroundOwnedByOrdinaryAgent, backgroundStartedInsideGraph, duplicateFlowDelivery, flowDeliveryWhileHeld, independentSideEffectDelivery, noticeResumeStop, parentEndedWithLiveModel,
	resumedNoticeDuplicatesRedelivery, stoppedTurnReopened, withoutInvariantTrigger,
} from "../../../../support/fixtures/storage/asyncInvariantViolations.support";
import { addTeammate, addTurn, deliverNotice, endShell, finishTurn, openIdleWorld, CAPTAIN_HANDLE, spawnChild, startAsyncShell, startTool, startUnansweredModelCall, type TeammateHandle, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow, endedShellNotice, insertRuntimeDelivery } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { scheduleReminder, startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";
import { REMINDER_NOTICE_ID_PREFIX, SHELL_EXIT_NOTICE_ID_PREFIX } from "../../../../../core";
import { isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { killBody, openKillHarness } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { createAINodeTurn, createFlowRun, createGraphWithSnapshot, createNodeRun, spawnAgentChild, markFlowRunRunning, startNodeRun } from "../../../../../storage";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";

function assertFindingShape(finding: AsyncInvariantFinding): void {
	expect(Object.keys(finding).sort()).toEqual([
		"invariant", "code", "subject_kind", "subject_id", "recipient_conversation_id", "stop_action_id",
		"command_id", "client_command_id", "event_seqs", "reason", "evidence",
	].sort());
	expect(finding.reason.length).toBeGreaterThan(0);
	expect(finding.evidence).toEqual(expect.any(Object));
	expect(finding.event_seqs).toEqual([...new Set(finding.event_seqs)].sort((a, b) => a - b));
	for (const key of ["recipient_conversation_id", "stop_action_id", "command_id", "client_command_id"] as const) {
		expect(finding[key] === null || typeof finding[key] === "string").toBe(true);
	}
}

describe("async invariant check: isolated negative databases", () => {
	it.each(["ordinary assignment", "legacy commandless Teammate chat"] as const)("async invariant check: %s does not allow an automatic notice after user Interrupt", async (opening) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z"), { db } = world;
		const receiver = addTeammate(world, "interrupted_reader"), interrupted = addTurn(world, receiver, "interrupted_reader");
		const shell = startAsyncShell(world, interrupted, "before_interrupt");
		const interrupt = submitCommand(db, { command_type: "conversation.interrupt", client_command_id: "user_interrupt",
			conversation_id: receiver.conversationId, expected_turn_id: interrupted, now: world.tick() });
		expect(interrupt.kind).toBe("accepted");
		if (interrupt.kind !== "accepted") throw new Error(JSON.stringify(interrupt));
		let candidate: string;
		if (opening === "ordinary assignment") {
			const graph = createGraphFixtureBuilder().start("start").aiNode("delegate", {
				context_mode: "fresh", initial_prompt: "Delegate work to the Teammate.",
			}).end("end").edge("begin", "start", "delegate").edge("finish", "delegate", "end").build();
			createGraphWithSnapshot(db, { graph_id: "sender_graph", graph_snapshot_id: "sender_snapshot",
				graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
			createFlowRun(db, { flow_run_id: "sender_flow", graph_snapshot_id: "sender_snapshot", created_at: world.tick() });
			markFlowRunRunning(db, "sender_flow", world.tick());
			createNodeRun(db, { node_run_id: "sender_node", flow_run_id: "sender_flow", graph_node_id: "delegate", status: "ready", created_at: world.tick() });
			startNodeRun(db, "sender_node", world.tick());
			const parent = createAINodeTurn(db, { node_run_id: "sender_node", prompt: "Delegate work",
				parent_actor_id: CAPTAIN_HANDLE.actorId, created_at: world.tick() });
			expect(db.sqlite.prepare("SELECT actor.actor_kind FROM turns parent JOIN actors actor ON actor.actor_id=parent.actor_id WHERE parent.turn_id=?")
				.get(parent.turn_id)).toEqual({ actor_kind: "ordinary" });
			const tool = startTool(world, parent.turn_id, "ordinary_assignment", "tool:agent.spawn", {
				prompt: "Assigned work", mode: "foreground", target: { kind: "teammate", teammate_id: receiver.teammateId },
			});
			const child = spawnAgentChild(db, { agent_spawn_id: tool, child_actor_id: receiver.actorId,
				child_turn_id: "turn_assigned", child_input_item_id: "item_assigned", input: { task: "Assigned work" }, mode: "foreground", created_at: world.tick() });
			expect(child.kind).toBe("spawned");
			if (child.kind !== "spawned") throw new Error(JSON.stringify(child));
			candidate = child.child_turn_id;
		} else {
			// The Teammate Item producer was deleted. Recreate only its old input/Turn shape
			// with the low-level writers in this isolated negative database, without a Command.
			candidate = "turn_legacy_chat";
			db.transaction((tx) => {
				const item = appendAcceptedItemInTx(tx, { item_id: "item_agent_direct_legacy_chat", conversation_id: receiver.conversationId,
					item_kind: "user_input", text_body: "Legacy direct chat", created_at: world.tick() });
				createTurnInTx(tx, { turn_id: candidate, conversation_id: receiver.conversationId, input_item_id: item.item_id,
					actor_id: receiver.actorId, execution_teammate_id: receiver.teammateId, created_at: world.tick() });
			});
		}
		startTurn(db, candidate, world.tick());
		finishTurn(world, candidate, receiver.conversationId);
		endShell(world, shell.processRef);
		expect(deliverRuntimeNoticeAsInput(db, { notice_id: `${SHELL_EXIT_NOTICE_ID_PREFIX}${shell.toolInvocationId}`,
			conversation_id: receiver.conversationId, render: () => "Old background command ended", now: world.tick() }).kind).toBe("queued");
		const delivery = db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").get() as { item_id: string };
		expect(db.sqlite.prepare("SELECT command_id FROM commands WHERE applied_turn_id=?").all(candidate)).toEqual([]);
		assertAsyncStoreSound(db, { checkpoint: "non-opening candidate; notice still queued" });
		// Deliberately bypass the application gate: the invariant checker must detect this wrong automatic start.
		const carrier = "turn_illegal_automatic_notice";
		db.transaction((tx) => createTurnInTx(tx, { turn_id: carrier, conversation_id: receiver.conversationId,
			input_item_id: delivery.item_id, actor_id: receiver.actorId, execution_teammate_id: receiver.teammateId, created_at: world.tick() }));
		const before = db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get();
		const report = assertAsyncStoreSound(db, { violations: [{ invariant: 3, code: "automatic_notice_started_after_user_interrupt",
			subject_id: carrier, recipient_conversation_id: receiver.conversationId }] });
		expect(report.violations[0]).toMatchObject({ command_id: interrupt.command.command_id,
			evidence: { source_kind: "shell_process", source_id: shell.processRef, item_id: delivery.item_id, interrupted_turn_id: interrupted } });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before);
	});

	it.each([
		["1 child operation survives its parent", parentEndedWithLiveModel],
		["2 recovery redelivery becomes duplicate on Resume (K34)", resumedNoticeDuplicatesRedelivery],
		["2 isolated duplicate effective Flow delivery", duplicateFlowDelivery],
		["2 independent delivery of a scope-cleanup result", independentSideEffectDelivery],
		["3 new delivery during a summary hold", flowDeliveryWhileHeld],
		["4 stopped Turn becomes live again", stoppedTurnReopened],
		["5 background work belongs to an ordinary Agent", backgroundOwnedByOrdinaryAgent],
		["5 background work starts inside a graph", backgroundStartedInsideGraph],
	] as const)("async invariant check: reports invariant %s", async (ignoredName, build) => {
		const scene = await build();
		assertAsyncStoreSound(scene.world.db, { checkpoint: "legal baseline before one isolated corruption" });
		const expected = scene.corrupt();
		const report = assertAsyncStoreSound(scene.world.db, { violations: expected, checkpoint: "isolated negative input" });
		expect(report.checkpoint).toBe("isolated negative input");
		report.violations.forEach(assertFindingShape);
		expect(checkAsyncInvariants(scene.world.db)).toEqual({ ...report, checkpoint: null });
	});

	it("async invariant check: direct background input permits an ended launcher Turn with a running process", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const turn = addTurn(world, CAPTAIN_HANDLE, "invariant_direct_background");
		// The direct-input shape is already used by appendManagedAsyncShellProcessRow; bind it to a standalone Captain Turn here.
		const tool = "tool_invariant_direct_background";
		const process = "process_invariant_direct_background";
		startToolInvocation(world.db, { tool_invocation_id: tool, tool_id: "tool:shell.exec", direct: { turn_id: turn, input: { command: "direct-background", mode: "background" } }, created_at: world.tick() });
		completeToolInvocation(world.db, { tool_invocation_id: tool, outcome: "success", result: { process_ref: process }, terminal_at: world.tick() });
		startManagedShell(world.db, { process_ref: process, origin_tool_invocation_id: tool, command: "direct-background", created_at: world.tick() });
		markManagedShellRunning(world.db, process, { started_at: world.tick() });
		startTurn(world.db, turn, world.tick());
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		expect(world.db.sqlite.prepare(`SELECT source_tool_call_item_id,json_extract(direct_input_json,'$.mode') AS mode FROM tool_invocations WHERE tool_invocation_id=?`).get(tool))
			.toEqual({ source_tool_call_item_id: null, mode: "background" });
		expect(world.db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(process)).toEqual({ operation_status: "running" });
		assertAsyncStoreSound(world.db, { checkpoint: "direct background launcher ended; process still runs" });
		endShell(world, process);
		assertAsyncStoreSound(world.db, { checkpoint: "direct background process ended" });
		// Production notice scans and delivery triggers require a source ModelCall/call Item, so they cannot deliver this direct source.
		// Do not bypass that trigger to manufacture a supposedly legal once-delivered control (reported to the squad lead).
	});

	it.each([false, true])("async invariant check: Stop with only a Hold anchor sees an old notice Resume (ordinary answer before Stop=%s)", async (answered) => {
		const scene = await noticeResumeStop(answered);
		const { db } = scene.world;
		if (scene.stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(scene.stopped)}`);
		const action = scene.stopped.action;
		expect(action.scope).toMatchObject({ turn_ids: [], flow_run_ids: [], recovery_flow_run_ids: [], folded_notice_commands: [] });
		expect(action.scope.held_queues).toHaveLength(1);
		expect(action.receivers.map((receiver) => receiver.conversation_id)).toContain(CAPTAIN_HANDLE.conversationId);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_summary_deliveries").get()).toEqual({ n: 0 });
		expect(isConversationDeferredSync(db, CAPTAIN_HANDLE.conversationId)).toBe(true);
		expect(readFlowRunTerminalDeliveryStatusSync(db, scene.flowId)).toEqual({ attempts: 1, counted: answered, exhausted: false });
		assertAsyncStoreSound(db, { checkpoint: "Stop with Hold anchor; original carrier interrupted before Resume" });
		expect(scene.resume().kind).toBe("accepted");
		expect(readFlowRunTerminalDeliveryStatusSync(db, scene.flowId)).toEqual({ attempts: 1, counted: true, exhausted: false });
		const timeline = db.sqlite.prepare(`SELECT event_type,occurred_at,event_seq FROM events WHERE
			(event_type='conversation_item.published' AND subject_id=?) OR (event_type='turn.ready' AND subject_id='turn_invariant_anchorless_retry') ORDER BY event_seq`)
			.all(scene.delivery.item_id) as Array<{ event_type: string; occurred_at: string; event_seq: number }>;
		expect(timeline.map((event) => event.event_type)).toEqual(["conversation_item.published", "turn.ready"]);
		expect(timeline[0]!.occurred_at < action.requested_at).toBe(true);
		expect(timeline[1]!.occurred_at > action.requested_at).toBe(true);
		const expected = answered ? [] : [{ invariant: 3 as const, code: "counting_delivery_while_held", subject_id: `captain_flow_terminal_deliveries:${scene.delivery.delivery_id}`, recipient_conversation_id: CAPTAIN_HANDLE.conversationId, stop_action_id: action.stop_action_id }];
		const report = assertAsyncStoreSound(db, { violations: expected });
		if (!answered) {
			expect(report.violations[0]!.event_seqs).toContain(timeline[1]!.event_seq);
			expect(report.violations[0]!.evidence).toMatchObject({ source_kind: "flow_run", source_id: scene.flowId, item_id: scene.delivery.item_id });
		}
	});

	it("async invariant check: an interrupted old notice alone cannot create an anchorless Stop action", async () => {
		const scene = await noticeResumeStop(false, false);
		expect(scene.stopped).toEqual({ kind: "nothing_to_stop", code: "nothing_to_stop" });
		expect(scene.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_actions").get()).toEqual({ n: 0 });
		expect(readFlowRunTerminalDeliveryStatusSync(scene.world.db, scene.flowId)).toEqual({ attempts: 1, counted: false, exhausted: false });
		assertAsyncStoreSound(scene.world.db);
		expect(scene.resume().kind).toBe("accepted");
		expect(readFlowRunTerminalDeliveryStatusSync(scene.world.db, scene.flowId)).toEqual({ attempts: 1, counted: true, exhausted: false });
		assertAsyncStoreSound(scene.world.db);
	});

	it.each(["same_retry", "other_turn", "after_request", "failed_unanswered", "no_request"] as const)("async invariant check: explicit notice Resume needs its own pre-request full summary (%s)", async (summaryAt) => {
		const scene = await noticeResumeStop(false);
		expect(scene.resume().kind).toBe("accepted");
		const { db } = scene.world;
		const retry = "turn_invariant_anchorless_retry";
		const summaryTurn = summaryAt === "other_turn" ? addTurn(scene.world, CAPTAIN_HANDLE, "summary_for_other_input") : retry;
		if (summaryAt === "after_request") {
			startTurn(db, retry, scene.world.tick());
			startUnansweredModelCall(scene.world, retry, "request_before_summary");
		}
		const attached = db.transaction((tx) => attachStopSummaryInTx(tx, summaryTurn, scene.world.tick()));
		expect(attached.kind).toBe("attached");
		if (summaryAt === "same_retry" || summaryAt === "failed_unanswered") {
			startTurn(db, retry, scene.world.tick());
			startUnansweredModelCall(scene.world, retry, "request_after_summary");
		}
		if (summaryAt === "failed_unanswered") {
			completeModelCall(db, { model_call_id: "model_request_after_summary", outcome: "failure", terminal_at: scene.world.tick() });
			terminalizeTurn(db, { turn_id: retry, status: "failed", terminal_at: scene.world.tick() });
			expect(isConversationDeferredSync(db, CAPTAIN_HANDLE.conversationId)).toBe(true);
		}
		// Resume consents to the restored old input only. A different Turn's summary, or one written after the first
		// request, or one with no model call at all, cannot excuse it. Later unanswered failure invalidates the new summary
		// but does not erase the consent established with that first call.
		const legal = summaryAt === "same_retry" || summaryAt === "failed_unanswered";
		assertAsyncStoreSound(db, { violations: legal ? [] : [{ invariant: 3, code: "counting_delivery_while_held", subject_id: `captain_flow_terminal_deliveries:${scene.delivery.delivery_id}` }] });
	});

	it.each([
		["40 plain", "x".repeat(40), false],
		["9000 plain", "x".repeat(9000), true],
		["short with a separator line", "lead\n--- ordinary heading\nshort", false],
		["9000 with a separator line", `lead\n--- ordinary heading\n${"x".repeat(9000)}`, true],
	] as const)("async invariant check: real Stop summary carries a folded notice, %s", async (label, text, cut) => {
		const length = label.replace(/\W+/g, "_");
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const flowRun = `flow_invariant_folded_${length}`;
		endedFlow(world, flowRun);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: flowRun, render: () => text, now: world.tick() }).kind).toBe("queued");
		const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: `folded_${length}`, requested_by: { kind: "user" }, now: world.tick() });
		if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
		expect(stopped.action.scope.folded_notice_commands).toEqual([expect.objectContaining({ kind: "flow_terminal", source_id: flowRun })]);
		const carrier = addTurn(world, CAPTAIN_HANDLE, `folded_summary_${length}`);
		const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
		if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
		const row = world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string };
		const body = JSON.parse(row.json_body).text as string;
		if (cut) expect(body).toContain("[truncated:");
		else { expect(body).toContain(text); expect(body).not.toContain("[truncated:"); }
		const report = assertAsyncStoreSound(world.db, { undecidable: cut ? [{ invariant: 2, code: "summary_truncated", subject_id: flowRun, stop_action_id: stopped.action.stop_action_id, recipient_conversation_id: CAPTAIN_HANDLE.conversationId }] : [] });
		if (cut) expect(report.undecidable[0]!.subject_kind).toBe("flow_run");
	});

	it("async invariant check: a folded notice left out of a shared summary is not covered by an identical text of another action", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const body = "z".repeat(8000);
		const queue = (index: number) => {
			const flowRun = `flow_invariant_same_text_${index}`;
			endedFlow(world, flowRun);
			expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: flowRun, render: () => body, now: world.tick() }).kind).toBe("queued");
			return flowRun;
		};
		const stopNow = (id: string) => {
			const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: id, requested_by: { kind: "user" }, now: world.tick() });
			if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
			return stopped.action.stop_action_id;
		};
		[1, 2, 3].forEach(queue);
		stopNow("same_text_first");
		const later = [4, 5, 6].map(queue);
		const second = stopNow("same_text_second");
		const carrier = addTurn(world, CAPTAIN_HANDLE, "same_text_summary");
		const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
		if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
		const text = JSON.parse((world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string }).json_body).text as string;
		// The first action's three texts use the whole total; the second action's three are named and left out.
		for (const flowRun of later) expect(text).toContain(`${flowRun}: text left out`);
		assertAsyncStoreSound(world.db, { undecidable: later.map((flowRun) => ({ invariant: 2 as const, code: "summary_truncated", subject_id: flowRun, stop_action_id: second, recipient_conversation_id: CAPTAIN_HANDLE.conversationId })) });
	});

	// rework-invariants-3 item 3: one notice command that carries two notices is written once, under one heading naming both.
	it.each([
		["short", 100, false],
		["over the per-notice limit", 5000, true],
	] as const)("async invariant check: one folded command carrying two notices is placed as one entry: %s", async (ignoredLabel, size, cut) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const turn = addTurn(world, CAPTAIN_HANDLE, "invariant_two_notices");
		const first = startAsyncShell(world, turn, "invariant_two_notices_a");
		const second = startAsyncShell(world, turn, "invariant_two_notices_b");
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		endShell(world, first.processRef);
		endShell(world, second.processRef);
		const ids = [first.toolInvocationId, second.toolInvocationId].map((id) => `${SHELL_EXIT_NOTICE_ID_PREFIX}${id}`);
		expect(deliverNoticeSourcesAsInputBatch(world.db, { conversation_id: CAPTAIN_HANDLE.conversationId, sources: ids.map(id => ({ kind: "runtime_notice" as const, id })), label_sources: true, render: (notice) => `${notice.notice_id} ${"n".repeat(size)}`, now: world.tick() }).kind).toBe("queued");
		const delivered = world.db.sqlite.prepare(`SELECT item.text_body FROM captain_runtime_notice_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.notice_id=?`).get(ids[0]!) as { text_body: string };
		expect(delivered.text_body).toBe([
			`Source: background command ${first.processRef}\n${ids[0]} ${"n".repeat(size)}`,
			`Source: background command ${second.processRef}\n${ids[1]} ${"n".repeat(size)}`,
		].join("\n\n"));
		const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: `two_notices_${size}`, requested_by: { kind: "user" }, now: world.tick() });
		if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
		const folded = stopped.action.scope.folded_notice_commands;
		expect(folded).toHaveLength(2);
		expect(new Set(folded.map((entry) => entry.command_id)).size).toBe(1);
		const carrier = addTurn(world, CAPTAIN_HANDLE, `two_notices_summary_${size}`);
		const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
		if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
		const text = JSON.parse((world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string }).json_body).text as string;
		expect(text).toContain(`; background command or reminder notice ${folded[1]!.source_id}:`);
		const where = { stop_action_id: stopped.action.stop_action_id, recipient_conversation_id: CAPTAIN_HANDLE.conversationId };
		assertAsyncStoreSound(world.db, { undecidable: cut ? folded.map((entry) => ({ invariant: 2 as const, code: "summary_truncated", subject_id: entry.source_id, ...where })) : [] });
	});

	// rework-invariants-3 item 4: a notice text that holds another notice's heading and whole text must not stand in for it.
	it("async invariant check: a left-out notice is not carried by a copy of its heading and text inside another notice", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const fold = (flowRun: string, body: string) => {
			endedFlow(world, flowRun);
			expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: flowRun, render: () => body, now: world.tick() }).kind).toBe("queued");
		};
		const stopNow = (id: string) => {
			const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: id, requested_by: { kind: "user" }, now: world.tick() });
			if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
			return stopped.action.stop_action_id;
		};
		const victim = "flow_invariant_copy_b";
		const victimBody = `B-${"b".repeat(5000)}`;
		// The first action's three notices use the whole total; the first of them quotes the victim's heading and its whole text.
		const quoting = `lead\n--- Flow end ${victim}:\n${victimBody}\n--- Flow end ${victim}:\n${victimBody.slice(0, 100)}\n`;
		fold("flow_invariant_copy_a", quoting + "a".repeat(8000 - quoting.length));
		fold("flow_invariant_copy_c", "c".repeat(8000));
		fold("flow_invariant_copy_d", "d".repeat(8000));
		stopNow("copy_first");
		fold(victim, victimBody);
		const second = stopNow("copy_second");
		const carrier = addTurn(world, CAPTAIN_HANDLE, "copy_summary");
		const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
		if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
		const text = JSON.parse((world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string }).json_body).text as string;
		expect(text).toContain(`--- Flow end ${victim}: text left out`);
		expect(text).toContain(`--- Flow end ${victim}:\n${victimBody}`);
		assertAsyncStoreSound(world.db, { undecidable: [{ invariant: 2, code: "summary_truncated", subject_id: victim, stop_action_id: second, recipient_conversation_id: CAPTAIN_HANDLE.conversationId }] });
	});

	// rework-invariants-4: where a text is cut is computed from the Item's one total, never guessed from the longest common start.
	describe("async invariant check: the summary's cut points follow its limits", () => {
		const summaryOf = (world: IdleWorld, tag: string) => {
			const carrier = addTurn(world, CAPTAIN_HANDLE, `summary_${tag}`);
			const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
			if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
			return JSON.parse((world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string }).json_body).text as string;
		};
		const fold = (world: IdleWorld, flowRun: string, body: string) => {
			endedFlow(world, flowRun);
			expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: flowRun, render: () => body, now: world.tick() }).kind).toBe("queued");
		};
		const stopNow = (world: IdleWorld, id: string) => {
			const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: id, requested_by: { kind: "user" }, now: world.tick() });
			if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
			return stopped.action.stop_action_id;
		};
		const truncated = (flowRun: string, stopActionId: string) => ({ invariant: 2 as const, code: "summary_truncated", subject_id: flowRun, stop_action_id: stopActionId, recipient_conversation_id: CAPTAIN_HANDLE.conversationId });
		/** A tail that starts like the summary's own cut marker and names its own length, so it matches the true marker in full. */
		const markerLikeTail = () => {
			let tail = "";
			for (let guess = 70; ; guess += 1) {
				tail = `\n[truncated: ${guess} more characters of this notice are not shown]` + "t".repeat(Math.max(0, guess - `\n[truncated: ${guess} more characters of this notice are not shown]`.length));
				if (tail.length === guess) return tail;
			}
		};

		it.each([
			["a text that begins like the cut marker", `${"x".repeat(8000)}\n[truncated: original explanation]`, 8000],
			["a text that shares the whole cut marker", `${"x".repeat(8000)}${markerLikeTail()}`, 8000],
			["a surrogate pair at the cut point", `${"x".repeat(7999)}😀${"y".repeat(50)}`, 7999],
		] as const)("async invariant check: a folded notice cut at its limit, %s, is the only one reported", async (ignoredLabel, body, kept) => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			fold(world, "flow_invariant_cut_long", body);
			fold(world, "flow_invariant_cut_short", "short after it");
			const first = stopNow(world, "cut_first");
			fold(world, "flow_invariant_cut_second", "short in the second action");
			stopNow(world, "cut_second");
			const text = summaryOf(world, "cut");
			expect(text).toContain(`--- Flow end flow_invariant_cut_long:\n${body.slice(0, kept)}\n[truncated: ${body.length - kept} more characters of this notice are not shown]`);
			assertAsyncStoreSound(world.db, { undecidable: [truncated("flow_invariant_cut_long", first)] });
		});

		it("async invariant check: a folded notice cut by what is left of the total, not by its own limit", async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			fold(world, "flow_invariant_left_a", "a".repeat(8000));
			fold(world, "flow_invariant_left_b", "b".repeat(8000));
			fold(world, "flow_invariant_left_c", "c".repeat(4000));
			fold(world, "flow_invariant_left_d", "d".repeat(6000));
			const action = stopNow(world, "left_total");
			const text = summaryOf(world, "left_total");
			expect(text).toContain(`--- Flow end flow_invariant_left_d:\n${"d".repeat(4000)}\n[truncated: 2000 more characters of this notice are not shown]`);
			assertAsyncStoreSound(world.db, { undecidable: [truncated("flow_invariant_left_d", action)] });
		});
	});

	// rework-invariants-4: the background rounds the summary must list are worked out from the facts, not taken from its text.
	describe("async invariant check: the summary's background rounds follow the facts", () => {
		/** The round answers `text` in one answer Item, then ends completed. */
		const answer = (world: IdleWorld, childTurnId: string, tag: string, text: string | null) => {
			startTurn(world.db, childTurnId, world.tick());
			if (text !== null) {
				startModelCall(world.db, { model_call_id: `model_answer_${tag}`, turn_id: childTurnId, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
				completeModelCall(world.db, { model_call_id: `model_answer_${tag}`, responses: [{ item_id: `item_answer_${tag}`, item_kind: "assistant_output", text_body: text }], terminal_at: world.tick() });
			}
			terminalizeTurn(world.db, { turn_id: childTurnId, status: "completed", terminal_at: world.tick() });
		};
		const roundLine = (tag: string) => `- Nimbling (agent.spawn tool_spawn_${tag}, your tool call model_spawn_${tag}_call): Task ${tag}`;
		const where = (stopActionId: string) => ({ stop_action_id: stopActionId, recipient_conversation_id: CAPTAIN_HANDLE.conversationId });
		/** Rounds ended before the Stop whose notices sit unread in a running Captain Turn the Stop ends. */
		const unreadRounds = (world: IdleWorld, tags: Array<{ tag: string; text: string | null }>, stillRunning: string[] = []) => {
			const launcher = addTurn(world, CAPTAIN_HANDLE, "rounds_launcher");
			const spawns = tags.map(({ tag }) => ({ tag, ...spawnChild(world, CAPTAIN_HANDLE, launcher, tag, "background") }));
			// Rounds still running at the Stop come from the same launcher: the reader below must stay unanswered.
			const running = stillRunning.map((tag) => spawnChild(world, CAPTAIN_HANDLE, launcher, tag, "background"));
			finishTurn(world, launcher, CAPTAIN_HANDLE.conversationId);
			for (const [index, spawn] of spawns.entries()) answer(world, spawn.childTurnId, spawn.tag, tags[index]!.text);
			const reader = addTurn(world, CAPTAIN_HANDLE, "rounds_reader");
			for (const spawn of spawns) deliverNotice(world, reader, spawn.agentSpawnId);
			return Object.assign(spawns, { reader, running });
		};
		const stopNow = (world: IdleWorld, id: string) => {
			const stopped = submitSessionStop(world.db, { kind: "stop", client_command_id: id, requested_by: { kind: "user" }, now: world.tick() });
			if (stopped.kind !== "applied") throw new Error(`Stop rejected: ${JSON.stringify(stopped)}`);
			return stopped.action.stop_action_id;
		};
		const summaryOf = (world: IdleWorld) => {
			const carrier = addTurn(world, CAPTAIN_HANDLE, "rounds_summary");
			const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
			if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
			return JSON.parse((world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(attached.item_id) as { json_body: string }).json_body).text as string;
		};

		it("async invariant check: both round lists over 20 entries list the first 20 and how many more", async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			const unread = unreadRounds(world, Array.from({ length: 21 }, (_, index) => ({ tag: `u${String(index).padStart(2, "0")}`, text: `answer ${index}` })),
				Array.from({ length: 21 }, (_, index) => `s${String(index).padStart(2, "0")}`));
			const running = unread.running;
			const action = stopNow(world, "rounds_over_20");
			const text = summaryOf(world);
			expect(text.match(/- and 1 more\./g)).toHaveLength(2);
			assertAsyncStoreSound(world.db, { undecidable: [
				{ invariant: 2, code: "summary_truncated", subject_id: unread[20]!.agentSpawnId, ...where(action) },
				{ invariant: 2, code: "summary_truncated", subject_id: running[20]!.agentSpawnId, ...where(action) },
			] });
		});

		it("async invariant check: results use the total first, so a folded notice after them is cut; a round without a result needs none", async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			// Queued while Captain has no open Turn, so it waits as a notice command and the Stop folds it.
			endedFlow(world, "flow_invariant_after_results");
			expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_invariant_after_results", render: () => "f".repeat(5000), now: world.tick() }).kind).toBe("queued");
			const rounds = unreadRounds(world, [
				...Array.from({ length: 10 }, (_, index) => ({ tag: `r${index}`, text: `R${index}-${"r".repeat(2500)}` })),
				{ tag: "empty", text: null },
			]);
			const action = stopNow(world, "results_first");
			const text = summaryOf(world);
			// 10 results of 2,000 characters and the cut mark use 20,070; 3,930 are left for the notice.
			expect(text).toContain(`--- Flow end flow_invariant_after_results:\n${"f".repeat(3930)}\n[truncated: 1070 more characters of this notice are not shown]`);
			assertAsyncStoreSound(world.db, { undecidable: [
				...rounds.slice(0, 10).map((round) => ({ invariant: 2 as const, code: "summary_truncated", subject_id: round.agentSpawnId, ...where(action) })),
				{ invariant: 2, code: "summary_truncated", subject_id: "flow_invariant_after_results", ...where(action) },
			] });
		});

		it("async invariant check: a result quoting another round's whole entry does not carry that round when it is left out", async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			const victimEntry = `${roundLine("victim")}\n  It finished its task.\n  Result: VICTIM-RESULT`;
			const rounds = unreadRounds(world, [
				{ tag: "quoting", text: `I saw this:\n${victimEntry}` },
				...Array.from({ length: 12 }, (_, index) => ({ tag: `filler${index}`, text: "q".repeat(2500) })),
				{ tag: "victim", text: "VICTIM-RESULT" },
			]);
			const action = stopNow(world, "quoting");
			const text = summaryOf(world);
			expect(text).toContain(`${roundLine("victim")}\n  It finished its task.\n  Result left out`);
			const victim = rounds.at(-1)!;
			assertAsyncStoreSound(world.db, { undecidable: [
				...rounds.slice(1, 13).map((round) => ({ invariant: 2 as const, code: "summary_truncated", subject_id: round.agentSpawnId, ...where(action) })),
				{ invariant: 2, code: "summary_truncated", subject_id: victim.agentSpawnId, ...where(action) },
			] });
		});
	});

	it("async invariant check: foreground Shell process survives its ended Turn after the launcher already finished", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const { db } = world;
		const turnId = addTurn(world, CAPTAIN_HANDLE, "invariant_foreground_process");
		// Despite the fixture's name, mode is explicitly foreground. All baseline rows use real storage writers.
		const shell = startAsyncShell(world, turnId, "invariant_foreground_process", { mode: "foreground" });
		expect(db.sqlite.prepare(`SELECT json_extract(item.json_body,'$.arguments_json.mode') AS mode,
			EXISTS (SELECT 1 FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=tool.tool_invocation_id) AS detached
			FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
			WHERE tool.tool_invocation_id=?`).get(shell.toolInvocationId)).toEqual({ mode: "foreground", detached: 0 });
		expect(db.sqlite.prepare(`SELECT operation_id,operation_status,outcome FROM operations
			WHERE operation_id IN (?,?) ORDER BY operation_id`).all(shell.processRef, shell.toolInvocationId)).toEqual([
			{ operation_id: shell.processRef, operation_status: "running", outcome: null },
			{ operation_id: shell.toolInvocationId, operation_status: "finished", outcome: "success" },
		]);
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "running" });
		assertAsyncStoreSound(db, { checkpoint: "legal foreground process baseline, launcher already finished" });

		// One isolated negative-input mutation, as in the live-model negative fixture. The normal terminalizer requires settled closure.
		// This tests the checker, not a state the product is claimed to produce; no trigger or foreign-key check is disabled.
		expect(db.sqlite.prepare("UPDATE turns SET status='cancelled', terminal_at=? WHERE turn_id=? AND status='running'")
			.run(world.tick(), turnId).changes).toBe(1);
		const report = assertAsyncStoreSound(db, { violations: [{ invariant: 1, code: "child_open_after_parent_ended", subject_id: shell.processRef }] });
		expect(report.violations[0]).toMatchObject({
			subject_kind: "operation",
			evidence: { parent_kind: "turn", parent_id: turnId, parent_status: "cancelled", child_status: "running" },
		});
		assertFindingShape(report.violations[0]!);
	});

	// rework-invariants-2 item 1: a shell.exec call that does not write `mode` is foreground. Each case leaves one child open after
	// its parent Turn ended (one isolated update of the still running Turn, no trigger or foreign key bypass).
	it.each([
		["the process of a model call without mode", "process"],
		["the shell.exec call itself, written by the model without mode", "model_call"],
		["a direct shell.exec call without mode in its own input", "direct_call"],
	] as const)("async invariant check: a foreground command without mode stays open after its Turn ended: %s", async (ignoredLabel, shape) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const { db } = world;
		const turnId = addTurn(world, CAPTAIN_HANDLE, `invariant_no_mode_${shape}`);
		let open: string;
		if (shape === "process") open = startAsyncShell(world, turnId, `invariant_no_mode_${shape}`, { mode: null }).processRef;
		else if (shape === "model_call") open = startTool(world, turnId, `invariant_no_mode_${shape}`, "tool:shell.exec", { command: "no-mode" });
		else {
			open = `tool_invariant_no_mode_${shape}`;
			startToolInvocation(db, { tool_invocation_id: open, tool_id: "tool:shell.exec", direct: { turn_id: turnId, input: { command: "no-mode" } }, created_at: world.tick() });
		}
		expect(db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(open)).toEqual({ operation_status: shape === "process" ? "running" : "starting" });
		assertAsyncStoreSound(db, { checkpoint: "legal: the Turn still runs" });
		expect(db.sqlite.prepare("UPDATE turns SET status='cancelled', terminal_at=? WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')")
			.run(world.tick(), turnId).changes).toBe(1);
		const report = assertAsyncStoreSound(db, { violations: [{ invariant: 1, code: "child_open_after_parent_ended", subject_id: open }] });
		expect(report.violations[0]!.evidence).toMatchObject({ parent_kind: "turn", parent_id: turnId, parent_status: "cancelled" });
	});

	// rework-invariants-2, "compare by the event's own time": a legal Stop always writes an event (a Stop that ends nothing, folds
	// nothing and holds nothing is refused as nothing_to_stop, and the schema refuses the retired recovery events, so a Stop that only
	// abandons recovery cannot exist). A Kill whose scope is only a pending reminder writes none. An older fired reminder of the same
	// Conversation is held by it; one low-level delivery of that reminder's notice (bypassing the deferral the scan applies) is the
	// checker's input. The acceptance watermark now orders both a later time and an equal time as violations.
	it.each([
		["after the Kill", false],
		["at the Kill's own time", true],
	] as const)("async invariant check: a Kill with no event orders the later delivery by its watermark: %s", async (ignoredLabel, sameTime) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const { db } = world;
		const setter = addTurn(world, CAPTAIN_HANDLE, "invariant_anchorless_setter");
		const fired = scheduleReminder(world, setter, "invariant_anchorless_fired", 60);
		scheduleReminder(world, setter, "invariant_anchorless_pending", 86_400);
		finishTurn(world, setter, CAPTAIN_HANDLE.conversationId);
		expect(recordDueRemindersFiredSync(db, "2030-01-01T00:02:00.000Z")).toEqual([fired]);
		const killed = submitSessionStop(db, { kind: "kill", client_command_id: `anchorless_kill_${sameTime}`, requested_by: { kind: "user" }, now: "2030-01-01T00:03:00.000Z" });
		if (killed.kind !== "applied") throw new Error(`Kill rejected: ${JSON.stringify(killed)}`);
		const action = killed.action;
		expect(action.scope).toMatchObject({ turn_ids: [], flow_run_ids: [], process_refs: [], folded_notice_commands: [], held_queues: [] });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE occurred_at=?").get(action.requested_at)).toEqual({ n: 0 });
		db.transaction((tx) => {
			cancelSessionKillRemindersInTx(tx, action.stop_action_id, "2030-01-01T00:03:01.000Z");
			recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: "reminders", result: "done", at: "2030-01-01T00:03:01.000Z" });
			completeSessionKillInTx(tx, action.stop_action_id, "2030-01-01T00:03:01.000Z");
		});
		// The fixture clock ticks one second at a time; move it past the Kill so what follows is made after it.
		while (world.tick() < "2030-01-01T00:04:00.000Z") { /* advance */ }
		const at = sameTime ? action.requested_at : world.tick();
		const carrier = addTurn(world, CAPTAIN_HANDLE, `invariant_anchorless_carrier_${sameTime}`);
		const item = db.transaction((tx) => appendAcceptedItemInTx(tx, {
			item_id: `item_invariant_anchorless_${sameTime}`, conversation_id: CAPTAIN_HANDLE.conversationId, item_kind: "system",
			text_body: "reminder notice", producer_turn_id: carrier, created_at: at,
		})).item_id;
		insertRuntimeDelivery(db, `${REMINDER_NOTICE_ID_PREFIX}${fired}`, item, at);
		const delivery = db.sqlite.prepare("SELECT delivery_id FROM captain_runtime_notice_deliveries WHERE item_id=?").get(item) as { delivery_id: number };
		const subject = `captain_runtime_notice_deliveries:${delivery.delivery_id}`;
		const where = { recipient_conversation_id: CAPTAIN_HANDLE.conversationId, stop_action_id: action.stop_action_id };
		assertAsyncStoreSound(db, { violations: [{ invariant: 3, code: "counting_delivery_while_held", subject_id: subject, ...where }] });
	});

	it("async invariant check: a completed Kill cannot lose a scoped process cleanup step", async () => {
		const h = await openKillHarness();
		try {
			h.modes.set(h.sw.captainShell.processRef, "fail");
			await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody("invariant_missing_step"));
			await h.settle();
			const action = h.killAction();
			expect(action.steps.find((step) => step.step_key === "complete")?.result).toBe("completed_with_failures");
			assertAsyncStoreSound(h.world.db);
			withoutInvariantTrigger(h.world.db, "session_stop_action_steps_no_delete", () => {
				const result = h.world.db.sqlite.prepare("DELETE FROM session_stop_action_steps WHERE stop_action_id=? AND step_key=?")
					.run(action.stop_action_id, `process:${h.sw.captainShell.processRef}`);
				expect(result.changes).toBe(1);
			});
			assertAsyncStoreSound(h.world.db, { violations: [{
				invariant: 4, code: "kill_process_step_missing", subject_id: h.sw.captainShell.processRef,
				stop_action_id: action.stop_action_id,
			}] });
		} finally { await h.settle(); h.dispose(); }
	});

	it("async invariant check: unfinished Kill is undecidable rather than a completed-cleanup violation", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		addTurn(world, CAPTAIN_HANDLE, "invariant_unfinished_kill");
		assertAsyncStoreSound(world.db);
		const result = submitSessionStop(world.db, { kind: "kill", client_command_id: "invariant_unfinished_kill", requested_by: { kind: "user" }, now: world.tick() });
		if (result.kind !== "applied") throw new Error(`Kill rejected: ${result.kind}`);
		const report = assertAsyncStoreSound(world.db, { undecidable: [{ invariant: 4, code: "kill_cleanup_incomplete", subject_id: result.action.stop_action_id, stop_action_id: result.action.stop_action_id }] });
		report.undecidable.forEach(assertFindingShape);
	});

	it("async invariant check: repeated inspection changes neither total_changes nor data_version", async () => {
		const { world } = await duplicateFlowDelivery();
		const snapshot = () => ({
			changes: world.db.sqlite.prepare("SELECT total_changes() AS n").get(),
			dataVersion: world.db.sqlite.prepare("PRAGMA data_version").get(),
		});
		const before = snapshot();
		const first = checkAsyncInvariants(world.db, { checkpoint: "read only" });
		expect(first).toEqual({ checkpoint: "read only", violations: [], undecidable: [] });
		expect(checkAsyncInvariants(world.db, { checkpoint: "read only" })).toEqual(first);
		expect(snapshot()).toEqual(before);
	});
});

describe("async invariant check: each receiver's summary lists only its own part of the action", () => {
	type Scene = { world: IdleWorld; teammate: TeammateHandle; actions: string[]; items: Map<string, string>; captainTurn: string; teammateTurn: string; captainProcess: string; teammateProcess: string; flow: string };

	/** Captain and a Teammate each with an open Turn, a background command and (optionally) a folded notice; a Flow running; then Stop or Kill and one real input each. */
	async function receiverScene(kind: "stop" | "kill", options: { teammateFold?: boolean; foldText?: string; twice?: boolean; heldQueues?: boolean; heldRunQueue?: boolean } = {}): Promise<Scene> {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const teammate = addTeammate(world, "invariant_receiver");
		const fold = (handle: TeammateHandle, tag: string, text: string) => {
			const ended = endedShellNotice(world, handle, tag);
			expect(deliverRuntimeNoticeAsInput(world.db, { notice_id: ended.noticeId, conversation_id: handle.conversationId, render: () => text, now: world.tick() }).kind).toBe("queued");
		};
		fold(CAPTAIN_HANDLE, "receiver_captain_fold", options.foldText ?? "CAPTAIN FOLD TEXT");
		if (options.teammateFold !== false) fold(teammate, "receiver_char_fold", "TEAMMATE FOLD TEXT");
		const background = (handle: TeammateHandle, tag: string) => {
			const turn = addTurn(world, handle, `${tag}_turn`);
			const shell = startAsyncShell(world, turn, tag);
			finishTurn(world, turn, handle.conversationId);
			return shell.processRef;
		};
		const captainProcess = background(CAPTAIN_HANDLE, "receiver_captain_bg");
		const teammateProcess = background(teammate, "receiver_char_bg");
		const flowRun = "flow_receiver_scene";
		startRunningFlow(world, flowRun);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "receiver_captain_open");
		const teammateTurn = addTurn(world, teammate, "receiver_char_open");
		if (options.heldQueues) {
			// A person's message waits in each queue, so the action holds both.
			for (const [conversationId, type] of [[CAPTAIN_HANDLE.conversationId, "captain.send_message"], [teammate.conversationId, "ainode.send_message"]] as const)
				expect(submitCommand(world.db, { client_command_id: `receiver_queued_${type}`, command_type: type, conversation_id: conversationId, input: { text: `queued ${type}` }, now: world.tick() } as Parameters<typeof submitCommand>[1]).kind).toBe("accepted");
		}
		if (options.heldRunQueue) {
			const queued = submitCommand(world.db, { client_command_id: "receiver_queued_graph_run", command_type: "graph.run", graph_id: `graph_${flowRun}`, graph_snapshot_id: `snapshot_${flowRun}`, now: world.tick() });
			expect(queued.kind).toBe("accepted");
			if (queued.kind !== "accepted") throw new Error(`Run not queued: ${JSON.stringify(queued)}`);
			expect(queued.command).toMatchObject({ status: "queued", queue_scope: "session:flow", applied_flow_run_id: null });
		}
		const actions: string[] = [];
		for (const round of options.twice ? [1, 2] : [1]) {
			if (round === 2) { addTurn(world, CAPTAIN_HANDLE, "receiver_captain_again"); addTurn(world, teammate, "receiver_char_again"); }
			const stopped = submitSessionStop(world.db, { kind, client_command_id: `receiver_${kind}_${round}`, requested_by: { kind: "user" }, now: world.tick() });
			if (stopped.kind !== "applied") throw new Error(`${kind} rejected: ${JSON.stringify(stopped)}`);
			if (options.heldRunQueue) expect(stopped.action.scope.held_queues.map((held) => held.queue_scope)).toContain("session:flow");
			actions.push(stopped.action.stop_action_id);
			if (kind === "kill") world.db.transaction((tx) => {
				for (const turnId of stopped.action.scope.turn_ids) recordSessionStopStepInTx(tx, { stop_action_id: stopped.action.stop_action_id, step_key: `turn:${turnId}`, result: "not_running", at: world.tick() });
				for (const ref of stopped.action.scope.process_refs) recordSessionStopStepInTx(tx, { stop_action_id: stopped.action.stop_action_id, step_key: `process:${ref}`, result: "done", at: world.tick() });
				recordSessionStopStepInTx(tx, { stop_action_id: stopped.action.stop_action_id, step_key: "reminders", result: "done", detail: cancelSessionKillRemindersInTx(tx, stopped.action.stop_action_id, world.tick()), at: world.tick() });
				completeSessionKillInTx(tx, stopped.action.stop_action_id, world.tick());
			});
		}
		const items = new Map<string, string>();
		for (const handle of [CAPTAIN_HANDLE, teammate]) {
			const carrier = addTurn(world, handle, `receiver_next_${handle === CAPTAIN_HANDLE ? "captain" : "char"}`);
			const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick()));
			if (attached.kind !== "attached") throw new Error(`Summary not attached: ${JSON.stringify(attached)}`);
			items.set(handle.conversationId, attached.item_id);
		}
		return { world, teammate: teammate, actions, items, captainTurn: captainTurn, teammateTurn: teammateTurn, captainProcess: captainProcess, teammateProcess: teammateProcess, flow: flowRun };
	}

	const summaryText = (scene: Scene, conversationId: string) =>
		JSON.parse((scene.world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(scene.items.get(conversationId)!) as { json_body: string }).json_body).text as string;

	/** Negative input only: rewrites one stored summary's text; the database is never handed to a runtime. */
	function rewriteSummary(scene: Scene, conversationId: string, rewrite: (text: string) => string): void {
		const before = summaryText(scene, conversationId);
		const after = rewrite(before);
		expect(after, "the counterexample really changed the summary").not.toBe(before);
		withoutInvariantTrigger(scene.world.db, "conversation_items_no_update", () => {
			scene.world.db.sqlite.prepare("UPDATE conversation_items SET json_body=json_set(json_body, '$.text', ?) WHERE item_id=?").run(after, scene.items.get(conversationId)!);
		});
	}

	const foldBlock = (scene: Scene, conversationId: string) => {
		const text = summaryText(scene, conversationId);
		const start = text.indexOf("\n--- background command or reminder notice ");
		const end = text.indexOf("\n", text.indexOf("\n", start + 1) + 1);
		return text.slice(start, end);
	};

	const violation = (scene: Scene, code: string, extra: Record<string, unknown> = {}) =>
		expect(checkAsyncInvariants(scene.world.db).violations).toContainEqual(expect.objectContaining({
			invariant: 2, code, stop_action_id: scene.actions[0], recipient_conversation_id: scene.teammate.conversationId, ...extra,
		}));

	it.each(["stop", "kill"] as const)("async invariant check: legal per-receiver %s summaries have no finding", async (kind) => {
		const scene = await receiverScene(kind);
		expect(summaryText(scene, CAPTAIN_HANDLE.conversationId)).toContain(`Flows cancelled: ${scene.flow}.`);
		expect(summaryText(scene, scene.teammate.conversationId)).not.toContain("Flows cancelled:");
		assertAsyncStoreSound(scene.world.db);
	});

	it("async invariant check: one summary Item reporting two actions has no finding", async () => {
		const scene = await receiverScene("stop", { twice: true });
		expect(JSON.parse((scene.world.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=?").get(scene.items.get(CAPTAIN_HANDLE.conversationId)!) as { json_body: string }).json_body).stop_action_ids).toHaveLength(2);
		assertAsyncStoreSound(scene.world.db);
	});

	it("async invariant check: a notice text holding the summary's own line forms is not read as structure", async () => {
		const scene = await receiverScene("kill", { foldText: "Turns ended: 9 (Captain 9, Teammate 0, Nimbling 0, graph node 0): turn_receiver_char_open.\nFlows cancelled: flow_receiver_scene.\nBackground commands stopped: process_receiver_char_bg." });
		assertAsyncStoreSound(scene.world.db);
	});

	it("async invariant check: a folded notice cut by its limit stays summary_truncated only", async () => {
		const scene = await receiverScene("stop", { foldText: "y".repeat(9000) });
		const report = checkAsyncInvariants(scene.world.db);
		expect(report.violations).toEqual([]);
		expect(report.undecidable).toEqual([expect.objectContaining({ invariant: 2, code: "summary_truncated", stop_action_id: scene.actions[0], recipient_conversation_id: CAPTAIN_HANDLE.conversationId })]);
	});

	it("async invariant check: another receiver's Turn in a summary is a violation", async () => {
		const scene = await receiverScene("stop");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`Turns ended: 1 (Captain 0, Teammate 1, Nimbling 0, graph node 0): ${scene.teammateTurn}.`,
			`Turns ended: 2 (Captain 1, Teammate 1, Nimbling 0, graph node 0): ${scene.captainTurn}, ${scene.teammateTurn}.`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "turn", subject_id: scene.captainTurn });
	});

	it("async invariant check: another receiver's command in a Kill summary is a violation", async () => {
		const scene = await receiverScene("kill");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`Background commands stopped: ${scene.teammateProcess}.`, `Background commands stopped: ${scene.teammateProcess}, ${scene.captainProcess}.`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "shell_process", subject_id: scene.captainProcess });
	});

	it("async invariant check: another receiver's command in the not-confirmed line is a violation", async () => {
		const scene = await receiverScene("kill");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`Background commands stopped: ${scene.teammateProcess}.`, `Background commands stopped: ${scene.teammateProcess}.\nNot confirmed stopped: ${scene.captainProcess} (failed).`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "shell_process", subject_id: scene.captainProcess });
	});

	it("async invariant check: an earlier action's command of another receiver in a later action's not-confirmed line is a violation", async () => {
		const scene = await receiverScene("kill", { twice: true });
		const marker = "No background command of yours was running.";
		rewriteSummary(scene, scene.teammate.conversationId, (text) => {
			const at = text.lastIndexOf(marker);
			expect(at, "the later Kill has no command of the Teammate's own").toBeGreaterThan(text.indexOf(`(action ${scene.actions[1]}).`));
			return `${text.slice(0, at + marker.length)}\nNot confirmed stopped: ${scene.captainProcess} (failed).${text.slice(at + marker.length)}`;
		});
		violation(scene, "summary_lists_other_receiver", { stop_action_id: scene.actions[1], subject_kind: "shell_process", subject_id: scene.captainProcess });
	});

	it("async invariant check: legal per-receiver held-queues lines have no finding", async () => {
		const scene = await receiverScene("stop", { heldQueues: true });
		expect(summaryText(scene, CAPTAIN_HANDLE.conversationId)).toContain(`Queues held until the person releases them: conversation:${CAPTAIN_HANDLE.conversationId}.`);
		expect(summaryText(scene, scene.teammate.conversationId)).toContain(`Queues held until the person releases them: conversation:${scene.teammate.conversationId}.`);
		assertAsyncStoreSound(scene.world.db);
	});

	it("async invariant check: another receiver's held queue in a summary is a violation", async () => {
		const scene = await receiverScene("stop", { heldQueues: true });
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`Queues held until the person releases them: conversation:${scene.teammate.conversationId}.`,
			`Queues held until the person releases them: conversation:${scene.teammate.conversationId}, conversation:${CAPTAIN_HANDLE.conversationId}.`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "stop_action", subject_id: scene.actions[0], evidence: { listed_kind: "queue", listed_id: `conversation:${CAPTAIN_HANDLE.conversationId}` } });
	});

	it("async invariant check: a held Run queue belongs to Captain only, and listing it for a Teammate is a violation", async () => {
		const scene = await receiverScene("stop", { heldQueues: true, heldRunQueue: true });
		const teammateLine = `Queues held until the person releases them: conversation:${scene.teammate.conversationId}.`;
		expect(summaryText(scene, CAPTAIN_HANDLE.conversationId)).toContain(`Queues held until the person releases them: conversation:${CAPTAIN_HANDLE.conversationId}, session:flow.`);
		expect(summaryText(scene, scene.teammate.conversationId)).toContain(teammateLine);
		expect(summaryText(scene, scene.teammate.conversationId)).not.toContain("session:flow");
		// Positive control: the exact same facts and untouched summaries have no finding.
		assertAsyncStoreSound(scene.world.db, { checkpoint: "legal Captain-only Run queue before one summary corruption" });
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(teammateLine,
			`Queues held until the person releases them: conversation:${scene.teammate.conversationId}, session:flow.`));
		const report = assertAsyncStoreSound(scene.world.db, { violations: [{
			invariant: 2, code: "summary_lists_other_receiver", subject_id: scene.actions[0], recipient_conversation_id: scene.teammate.conversationId, stop_action_id: scene.actions[0],
		}] });
		expect(report.violations).toEqual([expect.objectContaining({
			subject_kind: "stop_action", subject_id: scene.actions[0], evidence: { listed_kind: "queue", listed_id: "session:flow" },
		})]);
	});

	it("async invariant check: a Flow line in a Teammate's summary is a violation", async () => {
		const scene = await receiverScene("stop");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`): ${scene.teammateTurn}.`, `): ${scene.teammateTurn}.\nFlows cancelled: ${scene.flow}.`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "flow_run", subject_id: scene.flow });
	});

	it.each(["before", "after"] as const)("async invariant check: another receiver's folded notice %s the own one is a violation", async (where) => {
		const scene = await receiverScene("stop");
		const foreign = foldBlock(scene, CAPTAIN_HANDLE.conversationId);
		const own = foldBlock(scene, scene.teammate.conversationId);
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(own, where === "before" ? `${foreign}${own}` : `${own}${foreign}`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "stop_action", subject_id: scene.actions[0] });
	});

	it("async invariant check: another receiver's folded notice in a summary with none of its own is a violation", async () => {
		const scene = await receiverScene("stop", { teammateFold: false });
		const foreign = foldBlock(scene, CAPTAIN_HANDLE.conversationId);
		const heading = "Notices that were queued and had not started were cancelled and will not be sent again; what each one said follows, as it would have been delivered:";
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			"\n\nThis is what happened after you were stopped.", `\n${heading}${foreign}\n\nThis is what happened after you were stopped.`));
		violation(scene, "summary_lists_other_receiver", { subject_kind: "stop_action", subject_id: scene.actions[0] });
	});

	it("async invariant check: an own Turn missing from the Turn line is a violation", async () => {
		const scene = await receiverScene("stop");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			`Turns ended: 1 (Captain 0, Teammate 1, Nimbling 0, graph node 0): ${scene.teammateTurn}.`, "No Turn of yours was running."));
		violation(scene, "summary_incomplete_for_receiver", { subject_kind: "stop_action", subject_id: scene.actions[0] });
	});

	it("async invariant check: an unknown structure after every own result is placed is still reported", async () => {
		const scene = await receiverScene("stop");
		rewriteSummary(scene, scene.teammate.conversationId, (text) => text.replace(
			"\n\nThis is what happened after you were stopped.", "\nAn extra line the summary never writes.\n\nThis is what happened after you were stopped."));
		expect(checkAsyncInvariants(scene.world.db).undecidable).toContainEqual(expect.objectContaining({
			invariant: 2, code: "summary_unreadable", subject_kind: "stop_action", subject_id: scene.actions[0], recipient_conversation_id: scene.teammate.conversationId,
		}));
	});
});
