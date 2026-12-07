import { readSessionReopenReportsSync } from "../../../../../storage";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { createSidebarNimbling, readTeammateBusyReasonsSync, readConversationReopenStateSync, recordDueRemindersFiredSync, readCommandByClientIdSync, applyQueuedCommand, readCommandQueueStateSync, readHeldBackRuntimeNoticeConversationsSync, readBackgroundNoticeFactsSync, submitCommand } from "../../../../../storage";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { REOPEN_NEW_MESSAGE, REOPEN_OLD_MESSAGE } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { abandonReopenedTurn, reachReopenBoundary, releaseReopenedQueue, reopenQuietly, sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";

describe("DONE-4-A: reopen notice opening is checked at queue head selection and actual application", () => {
	for (const owner of ["captain", "teammate"] as const) for (const exit of ["close", "kill"] as const) {
		it(`${owner}/${exit}: a pre-reopen reminder that fires after the opening waits for its own notice Turn`, async () => {
			await withRestartHost(`reopen-${owner}-reminder-${exit}`, async run => {
				const cut = await reachReopenBoundary(run, exit);
				let releaseFirst!: () => void, releaseSecond!: () => void;
				const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; }), secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
				let opener: KeepRequest | undefined, following: KeepRequest | undefined;
				const host = await run.startNextHost(async call => {
					if (!opener && call.request.input.some(item => item.text === REOPEN_NEW_MESSAGE) && call.turnRequest === 1) {
						opener = call; await firstGate; return { tools: [requestCheckpoint("opening_checkpoint")] };
					}
					if (opener && call.turnId === opener.turnId) { following = call; await secondGate; }
					return { text: "Read the facts assigned to this Turn." };
				}), db = host.db!;
				const reminder = db.sqlite.prepare("SELECT reminder_id,due_at FROM reminders WHERE note='REOPEN-FUTURE-REMINDER'").get() as { reminder_id: string; due_at: string };
				const sending = sendReopenedMessage(run, owner, String(cut.conversation_id), REOPEN_NEW_MESSAGE, "open_before_reminder_fires");
				try {
					await waitUntil(() => !!opener, "the genuine opening request before the old reminder fires");
					const applied = db.sqlite.prepare("SELECT payload_json FROM events event JOIN commands command ON command.command_id=event.subject_id WHERE event.event_type='command.applied' AND command.client_command_id='open_before_reminder_fires'").get() as { payload_json: string };
					expect(JSON.parse(applied.payload_json)).toEqual({ command_type: owner === "captain" ? "captain.send_message" : "ainode.send_message", reopen_fired_reminder_ids: [] });
					// The timer's actual writer crosses the source outcome while the opening ModelCall is held.
					expect(recordDueRemindersFiredSync(db, reminder.due_at)).toEqual([reminder.reminder_id]);
					releaseFirst();
					await waitUntil(() => !!following, "the same opening Turn's actual checkpoint follow-up");
					expect(requestText(following!)).not.toContain(`[Runtime notice, not a user message] Reminder ${reminder.reminder_id}`);
					expect(db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").all()).toEqual([]);
					releaseSecond(); await sending; await host.context!.agentRuntime!.drainReadyTurns(); await host.context!.captainInteractionService!.waitForIdle!();
					await runCaptainStartupDeliveries(host.context!); await host.context!.agentRuntime!.drainReadyTurns(); await host.context!.captainInteractionService!.waitForIdle!();
					await waitUntil(() => run.model!.requests.some(call => call.turnId !== opener!.turnId && requestText(call).includes(`[Runtime notice, not a user message] Reminder ${reminder.reminder_id}`)), "the reminder keeps its ordinary separate notice Turn");
					const deliveries = db.sqlite.prepare("SELECT d.item_id FROM captain_runtime_notice_deliveries d WHERE d.notice_id=?").all(`reminder_${reminder.reminder_id}`) as Array<{ item_id: string }>;
					expect(deliveries).toHaveLength(1);
					expect(run.model!.requests.filter(call => call.request.input.some(item => item.provenance?.ref === deliveries[0]!.item_id))).toHaveLength(1);
					run.assertSound();
				} finally { releaseFirst(); releaseSecond(); await sending; }
			});
		}, testTime(60_000));
	}
	for (const exit of ["close", "kill"] as const) it(`${exit}: Captain's new message and a task assignment do not open the old Teammate's notice gate`, async () => {
		await withRestartHost(`reopen-teammate-background-${exit}`, async (run) => {
			const cut = await reachReopenBoundary(run, exit);
			let taskRequest: KeepRequest | undefined;
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			const host = await run.startNextHost(async (call) => {
				if (call.actorId === "actor_captain" && call.turnRequest === 1 && call.request.input.some((item) => item.text === "Assign work without sending a direct Teammate message.")) return { tools: [{ tool_call_id: "new_task", tool_id: "tool:agent.spawn",
					arguments_json: { prompt: "REOPEN-NONOPENING-TASK", mode: "background", target: { kind: "teammate", teammate_id: "reopen_worker" } } }] };
				if (call.actorId === cut.actor_id && call.turnRequest === 1 && requestText(call).includes("REOPEN-NONOPENING-TASK")) {
					taskRequest = call; await gate; return { tools: [requestCheckpoint("assignment_checkpoint")] };
				}
				return { text: "The assigned work is complete." };
			});
			let assigning: Promise<unknown> | undefined;
			try {
				expect.soft(run.model!.requests).toHaveLength(0);
				assigning = run.sendCaptain("Assign work without sending a direct Teammate message.", "assign_after_reopen");
				await waitUntil(() => taskRequest !== undefined, "the actual Teammate task assignment reaches its provider");
				expect.soft(requestText(taskRequest!)).not.toContain("[Runtime notice, not a user message] Your background command");
			} finally { release(); await assigning; await host.context!.agentRuntime?.drainReadyTurns(); }
			await waitUntil(() => run.model!.requests.some(call => call.turnId === taskRequest!.turnId && call.turnRequest === 2), "the task checkpoint follow-up request");
			const following = run.model!.requests.find((call) => call.turnId === taskRequest!.turnId && call.turnRequest === 2);
			expect(following).toBeTruthy();
			expect.soft(requestText(following!)).not.toContain("[Runtime notice, not a user message] Your background command");
			expect.soft(host.db!.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all()).toEqual([]);
			await sendReopenedMessage(run, "teammate", String(cut.conversation_id), REOPEN_NEW_MESSAGE, "teammate_opens_itself");
			await host.context!.agentRuntime?.drainReadyTurns();
			await waitUntil(() => run.model!.requests.some(call=>call.request.input.some(item=>item.text===REOPEN_NEW_MESSAGE)), "the Teammate real message reaches the provider");
			const real = run.model!.requests.find((call) => call.request.input.some((item) => item.text === REOPEN_NEW_MESSAGE))!;
			expect(real.request.input.filter((item) => item.text?.startsWith("[Runtime notice, not a user message] Your background command"))).toHaveLength(1);
			run.assertSound();
		});
	}, testTime(60_000));
	for (const source of ["reminder", "spawn", "flow"] as const) for (const exit of ["close", "kill"] as const) it(`${source} / ${exit}: no source bypasses the reopen opening gate; a real user message carries it once`, async () => {
		await withRestartHost(source === "reminder" ? `reopen-captain-reminder-${exit}` : `reopen-captain-source-${source}-${exit}`, async (run) => {
			await reachReopenBoundary(run, exit);
			const host = await run.startNextHost(() => ({ text: "Read the genuine input and its owed notices." }), source === "reminder"
				? { now: () => new Date(Date.now() + 2 * 86_400_000).toISOString() } : {});
			await host.context!.captainInteractionService?.waitForIdle?.();
			const reportItems=readSessionReopenReportsSync(host.db!,{include_resolved:true}).reports.flatMap(report=>report.sections.flatMap(section=>section.items));
			if(source==="reminder") {
			 const fired=host.db!.sqlite.prepare("SELECT reminder_id,due_at,outcome_at FROM reminders WHERE outcome='fired'").all() as {reminder_id:string;due_at:string;outcome_at:string}[];
			 expect(reportItems.filter(item=>item.kind==="due_reminder").map(item=>[item.object_id,item.at_generation.due_at,item.at_generation.fired_at]))
			  .toEqual(fired.map(row=>[row.reminder_id,row.due_at,row.outcome_at]));
			 expect(fired.length).toBeGreaterThan(0);
			}
			if (source === "spawn") expect(reportItems.some(item=>item.kind==="owed_notice")).toBe(true);
			if (source === "flow") {
				const paused = host.db!.sqlite.prepare("SELECT flow_run_id FROM flow_runs WHERE status='paused'").get() as { flow_run_id: string } | undefined;
				if (paused) {
					expect(submitCommand(host.db!, { command_type: "flow.stop", client_command_id: "end_paused_source", flow_run_id: paused.flow_run_id }).kind).toBe("accepted");
					await runCaptainStartupDeliveries(host.context!);
				}
			}
			expect.soft(run.model!.requests, "sources settle, but none of them opens a Turn").toHaveLength(0);
			const receiptTable = source === "reminder" ? "captain_runtime_notice_deliveries" : source === "spawn" ? "agent_spawn_deliveries" : "captain_flow_terminal_deliveries";
			expect.soft(host.db!.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${receiptTable}`).get(), "opening must be rechecked before materializing a delivery").toEqual({ n: 0 });
			const before = run.model!.requests.length;
			await run.sendCaptain(REOPEN_NEW_MESSAGE, "opening_all_sources");
			await host.context!.captainInteractionService?.waitForIdle?.();
			const call = run.model!.requests.slice(before).find((entry) => entry.request.input.some((item) => item.text === REOPEN_NEW_MESSAGE))!;
			expect(call).toBeTruthy();
			const marker = source === "reminder" ? "[Runtime notice, not a user message] Reminder" : source === "spawn" ? "REOPEN-BACKGROUND-CHILD" : "[Runtime notice, not a user message]";
			expect(requestText(call)).toContain(marker);
			expect(host.db!.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${receiptTable}`).get()).toEqual({ n: 1 });
			const receipt = host.db!.sqlite.prepare(`SELECT item_id FROM ${receiptTable} ORDER BY delivery_id`).get() as { item_id: string };
			expect(call.request.input.filter((item) => item.provenance?.ref === receipt.item_id), "the actual opening request contains the recorded delivery").toHaveLength(1);
			const after = run.model!.requests.length;
			await runCaptainStartupDeliveries(host.context!); await host.context!.captainInteractionService?.waitForIdle?.();
			expect(run.model!.requests).toHaveLength(after);
			run.assertSound();
		});
	}, testTime(60_000));
	for (const exit of ["close", "kill"] as const) it(`${exit}: real Nimbling activity cannot open Captain's owed child-notice gate`, async () => {
		await withRestartHost(`reopen-captain-source-spawn-${exit}`, async run => {
			await reachReopenBoundary(run, exit);
			const host = await reopenQuietly(run), db = host.db!;
			expect(run.model!.requests).toHaveLength(0);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			const nimbling = createSidebarNimbling(db);
			const response = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/conversations/${nimbling.conversation_id}/agent-messages`, body: JSON.stringify({ client_command_id: "new_nimbling_activity", payload: { message: "NIMBLING OPENS ONLY ITSELF" } }) });
			expect(response.statusCode).toBe(200);
			await host.context!.agentRuntime!.drainReadyTurns();
			await waitUntil(() => run.model!.requests.some(call => call.actorId === nimbling.actor_id), "the actual new Nimbling message request");
			expect(run.model!.requests.filter(call => call.actorId === "actor_captain")).toEqual([]);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			expect(readCommandByClientIdSync(db, "new_nimbling_activity")).toMatchObject({ command_type: "ainode.send_message" });
			await run.sendCaptain(REOPEN_NEW_MESSAGE, "captain_opens_after_nimbling");
			await host.context!.captainInteractionService!.waitForIdle!();
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 1 });
			const receipt = db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries").get() as { item_id: string };
			expect(run.model!.requests.filter(call => call.actorId === "actor_captain").flatMap(call => call.request.input.filter(item => item.provenance?.ref === receipt.item_id))).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 }); run.assertSound();
		});
	}, testTime(60_000));

	for (const owner of ["captain", "teammate"] as const) for (const exit of ["close", "kill"] as const) {
		for (const position of ["head", "tail"] as const) it(`${owner} / ${exit} / physical notice ${position}: skip only the held notice, preserve old FIFO, deliver once`, async () => {
			await withRestartHost(`reopen-${owner}-notice-${position}-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const db = host.db!;
				const scope = `conversation:${cut.conversation_id}`;
				const old = db.sqlite.prepare("SELECT command_id,input_item_id FROM commands WHERE client_command_id='reopen_old_queued'").get() as { command_id: string; input_item_id: string };
				const notice = db.sqlite.prepare("SELECT c.command_id,c.input_item_id,d.notice_id FROM captain_runtime_notice_deliveries d JOIN commands c ON c.input_item_id=d.item_id ORDER BY d.delivery_id LIMIT 1").get() as { command_id: string; input_item_id: string; notice_id: string };
				expect.soft(run.model!.requests, "neither old message nor physical notice starts on reopen").toHaveLength(0);
				expect(readCommandQueueStateSync(db, scope)).toMatchObject({ held: true,
					ordered_command_ids: position === "head" ? [notice.command_id, old.command_id] : [old.command_id, notice.command_id] });
				const retryable = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(String(cut.turn_id)) as { event_seq: number };
				expect(abandonReopenedTurn(run, cut, retryable.event_seq)).toMatchObject({ kind: "accepted" });
				const snapshot = readCommandQueueStateSync(db, scope);
				// Going directly to the real apply writer must recheck Hold and opening, even when a caller cached a candidate.
				expect(applyQueuedCommand(db, notice.command_id).status).toBe("queued");
				expect(readCommandQueueStateSync(db, scope)).toEqual(snapshot);
				expect(run.model!.requests).toHaveLength(0);
				await sendReopenedMessage(run, owner, String(cut.conversation_id), REOPEN_NEW_MESSAGE, "reopen_new");
				const newer = db.sqlite.prepare("SELECT command_id,input_item_id FROM commands WHERE client_command_id='reopen_new'").get() as typeof old;
				expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([...snapshot.ordered_command_ids, newer.command_id]);
				expect(run.model!.requests, "accepted new Send alone does not open the gate while held").toHaveLength(0);
				expect(await releaseReopenedQueue(run, scope)).toMatchObject({ body: { status: "completed" } });
				await wakeSessionQueueRuntime(host.context!, scope);
				await runCaptainStartupDeliveries(host.context!);
				await host.context!.agentRuntime?.drainReadyTurns();
				await host.context!.captainInteractionService?.waitForIdle?.();
				await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM commands c JOIN turns t ON t.turn_id=c.applied_turn_id WHERE c.command_id=? AND t.status='completed'").get(newer.command_id)), "both real queue messages finish");
				const genuine = run.model!.requests.filter((call) => [old.input_item_id, newer.input_item_id].some((id) => call.request.input.some((item) => item.provenance?.ref === id && item.text?.includes(id === old.input_item_id ? REOPEN_OLD_MESSAGE : REOPEN_NEW_MESSAGE))));
				expect(genuine[0]!.request.input.some((item) => item.provenance?.ref === old.input_item_id)).toBe(true);
				const carriers = db.sqlite.prepare("SELECT d.item_id,t.turn_id FROM captain_runtime_notice_deliveries d JOIN turns t ON t.turn_id=(SELECT producer_turn_id FROM conversation_items WHERE item_id=d.item_id) OR t.input_item_id=d.item_id WHERE d.notice_id=? ORDER BY d.delivery_id,t.turn_ordinal").all(notice.notice_id);
				expect(carriers, "the notice may ride the opening Turn or its original input, but only one carrier counts").toHaveLength(1);
				const source = carriers[0] as { item_id: string; turn_id: string };
				expect(run.model!.requests.filter((call) => call.turnId === source.turn_id && call.request.input.some((item) => item.provenance?.ref === source.item_id))).toHaveLength(1);
				const count = run.model!.requests.length;
				await runCaptainStartupDeliveries(host.context!); await wakeSessionQueueRuntime(host.context!, scope);
				expect(run.model!.requests).toHaveLength(count);
				run.assertSound();
			});
		}, testTime(75_000));

		it(`${owner} / ${exit}: only an owed background notice; scans, Release and Session Continue never open it`, async () => {
			await withRestartHost(`reopen-${owner}-background-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const db = host.db!;
				expect.soft(run.model!.requests).toHaveLength(0);
				expect.soft(db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all(), "startup must not even materialize a notice input").toEqual([]);
				const scope = `conversation:${cut.conversation_id}`;
				expect(readCommandQueueStateSync(db, scope).held, "only notices do not invent a queue Hold").toBe(false);
				await releaseReopenedQueue(run, scope);
				const paused = submitCommand(db, { command_type: "session.pause", client_command_id: "pause_again", expected_control_sequence: 0 });
				expect(paused.kind).toBe("accepted");
				expect(submitCommand(db, { command_type: "session.continue", client_command_id: "continue_again", expected_control_sequence: 1 }).kind).toBe("accepted");
				await runCaptainStartupDeliveries(host.context!); await wakeSessionQueueRuntime(host.context!, scope);
				expect.soft(run.model!.requests, "Continue and Release are not conversation input").toHaveLength(0);
				expect.soft(readHeldBackRuntimeNoticeConversationsSync(db).filter(id=>id===cut.conversation_id).length).toBeGreaterThan(0);
				const facts = readBackgroundNoticeFactsSync(db).filter(fact => fact.recipient.conversation_id === cut.conversation_id);
				expect(facts).toHaveLength(1);
				expect(facts[0]!.reasons).toContainEqual({ kind: "reopen", epoch_id: expect.any(String), conversation_id: cut.conversation_id, waiting_for: "message_or_resume" });
				expect(facts[0]!.reasons.some(reason => reason.kind === "stop")).toBe(false);
				await sendReopenedMessage(run, owner, String(cut.conversation_id), REOPEN_NEW_MESSAGE, "open_with_real_message");
				await waitUntil(() => run.model!.requests.some((call) => requestText(call).includes(REOPEN_NEW_MESSAGE)), "the real opening request");
				const opening = run.model!.requests.find((call) => call.request.input.some((item) => item.text === REOPEN_NEW_MESSAGE))!;
				const notices = opening.request.input.filter((item) => item.text?.startsWith("[Runtime notice, not a user message] Your background command"));
				expect(notices).toHaveLength(1);
				const process = db.sqlite.prepare("SELECT process_ref,command FROM shell_processes ORDER BY rowid LIMIT 1").get() as { process_ref: string; command: string };
				if (exit === "close") expect(notices[0]!.text).toBe(`[Runtime notice, not a user message] Your background command ${process.process_ref} (your tool call background_work) was ended because the host was shut down. The runtime confirmed that the process ended; this does not mean the command finished its task successfully. The command was not restarted.\nCommand: ${process.command.trim().split("\n")[0]}\nNo output was captured.`);
				else {
					expect(notices[0]!.text).toContain("was lost: the runtime no longer holds it");
					expect(notices[0]!.text).toContain("it is not known whether it finished, how it ended, or whether the process is still running");
					expect(notices[0]!.text).not.toContain("The runtime confirmed that the process ended");
				}
				run.assertSound();
			});
		}, testTime(60_000));
	}
});


// Only the model and host clock are controlled. Reminder creation, host shutdown,
// startup firing, Captain's tool call, input opening and delivery use product writers.
describe("overdue reopen reminder reserves its Teammate for Flow admission", () => {
	for (const exit of ["close", "kill"] as const) it(`${exit}: Captain must wait for the user's Teammate input before graph.run`, async () => {
		await withRestartHost(`reopen-teammate-reminder-${exit}`, async run => {
			const cut = await reachReopenBoundary(run, exit);
			const teammateId = "reopen_worker", conversationId = String(cut.conversation_id);
			const version = `version_owed_reminder_${exit}`;
			let graphCalls = 0;
			const host = await run.startNextHost(call => call.actorId === "actor_captain" && call.turnRequest === 1 && graphCalls < 2
				? { tools: [{ tool_call_id: `run_bound_teammate_${++graphCalls}`, tool_id: "tool:graph.run", arguments_json: {
					graph_id: testGraphIdForVersion(version), graph_version_id: version, mode: "background",
				} }] }
				: call.request.provenance?.node_run_id
					? { tools: [{ tool_call_id: "complete_bound_teammate", tool_id: "tool:ai_node.complete", arguments_json: { text: "The bound Teammate completed its node." } }] }
					: { text: "The explicitly requested work is complete." },
				{ now: () => new Date(Date.now() + 2 * 86_400_000).toISOString() });
			const db = host.db!, context = host.context!;
			const reminder = db.sqlite.prepare("SELECT reminder_id,due_at,outcome,outcome_at FROM reminders WHERE conversation_id=?").get(conversationId) as {
				reminder_id: string; due_at: string; outcome: string; outcome_at: string;
			};
			const noticeId = `reminder_${reminder.reminder_id}`;
			const deliveryCount = () => db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(noticeId);
			const flowCount = () => db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get();
			const current = db.sqlite.prepare("SELECT opened.occurred_at AS opened_at FROM session_runtime_epochs epoch JOIN events opened ON opened.event_seq=epoch.opened_event_seq WHERE epoch.ended_event_seq IS NULL").get() as { opened_at: string };
			expect(Date.parse(reminder.due_at)).toBeLessThan(Date.parse(current.opened_at));
			expect(reminder.outcome).toBe("fired");expect(Date.parse(reminder.outcome_at)).toBeGreaterThanOrEqual(Date.parse(current.opened_at));
			expect(deliveryCount()).toEqual({ n: 0 });expect(run.model!.requests).toEqual([]);
			expect(readConversationReopenStateSync(db, conversationId).notice_opening_pending).toBe(true);
			// Prepare the Graph through the existing Snapshot writer and real Teammate registry;
			// its execution below is always Captain's actual graph.run ToolInvocation.
			await persistCompiledGraph(db, version, createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: teammateId }] } })
				.start("start").aiNode("work", { context_mode: "fresh", initial_prompt: "Run only after the ordinary reminder debt is cleared.", teammate_ref: { teammateId: teammateId } })
				.end("end").edge("in", "start", "work").edge("out", "work", "end").build(), {
				teammateResolver: { resolveTeammateRef: async ref => {
					const resolved = await context.teammateRegistry!.resolveRefs({ projectRoot: db.session.project_root, refs: [ref] });
					const found = resolved.ok ? resolved.refs.find(item => item.teammateId === ref.teammateId) : undefined;
					return found ? { ok: true, ref: found } : { ok: false, message: "Missing test Teammate" };
				} },
			});
			const busy = readTeammateBusyReasonsSync(db, [teammateId], { heldProcessRefs: new Set() }).get(teammateId) ?? [];
			await run.sendCaptain("Try the bound graph before the Teammate opens.", "captain_before_teammate_opening");
			await context.captainInteractionService!.waitForIdle!();
			const results = db.sqlite.prepare("SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id WHERE tool.tool_id='tool:graph.run' ORDER BY tool.rowid").all() as Array<{ json_body: string }>;
			expect.soft(busy.map(reason => [reason.kind, reason.state, reason.object_id])).toEqual([["notice_owed", "reminder", noticeId]]);
			expect.soft(results).toHaveLength(1);
			expect.soft(results[0]?.json_body).toContain("flow_teammates_busy");
			expect.soft(results[0]?.json_body).toContain(noticeId);
			expect.soft(results[0]?.json_body).toContain("user messages this Teammate");
			expect.soft(readConversationReopenStateSync(db, conversationId).notice_opening_pending).toBe(true);
			expect.soft(deliveryCount()).toEqual({ n: 0 });
			// Fatal only after the real Captain call: the red case proves an actual admitted Flow,
			// rather than stopping before the product entry on a direct reader assertion.
			expect(flowCount(), "an owed pre-reopen reminder must refuse Captain's real call without creating a Flow").toEqual({ n: 0 });
			expect(run.model!.requests.filter(call => call.actorId === String(cut.actor_id))).toEqual([]);

			await sendReopenedMessage(run, "teammate", conversationId, REOPEN_NEW_MESSAGE, "teammate_opens_reminder");
			await context.agentRuntime!.drainReadyTurns();
			await waitUntil(() => run.model!.requests.some(call => call.actorId === String(cut.actor_id) && call.request.input.some(item => item.text === REOPEN_NEW_MESSAGE)), "the user's real Teammate input reaches its provider");
			const opening = run.model!.requests.find(call => call.actorId === String(cut.actor_id) && call.request.input.some(item => item.text === REOPEN_NEW_MESSAGE))!;
			expect(opening.request.input.filter(item => item.text.startsWith(`[Runtime notice, not a user message] Reminder ${reminder.reminder_id}`))).toHaveLength(1);
			expect(deliveryCount()).toEqual({ n: 1 });
			expect(readConversationReopenStateSync(db, conversationId).notice_opening_pending).toBe(false);
			await waitUntil(() => !db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')").get(conversationId), "the Teammate opening Turn finishes");
			expect(readTeammateBusyReasonsSync(db, [teammateId], { heldProcessRefs: new Set() }).get(teammateId)).toBeUndefined();
			await run.sendCaptain("Try the same bound graph after the Teammate opens.", "captain_after_teammate_opening");
			await context.captainInteractionService!.waitForIdle!();
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='succeeded'").get()), "the same graph succeeds after the real opening delivers its notice");
			expect(flowCount()).toEqual({ n: 1 });expect(deliveryCount()).toEqual({ n: 1 });
			const node = db.sqlite.prepare("SELECT conversation_id FROM turns WHERE node_run_id IS NOT NULL").get();
			expect(node).toEqual({ conversation_id: conversationId });run.assertSound();
		});
	}, testTime(60_000));
});
