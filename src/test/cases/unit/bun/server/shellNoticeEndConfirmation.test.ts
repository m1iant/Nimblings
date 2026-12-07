import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmShellProcessEndedCommand, postShellProcessStopRoute } from "../../../../../server";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { readCommandQueueStateSync } from "../../../../../storage";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { createKeepShellStopControl, keepRequestText, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { waitUntil } from "../../../../support/common/wait";
import { shellQuote } from "../../../../support/harnesses/appServerHarness";
import { captureTracePosition } from "../../../../tooling/turnRuntime/requestCaptureTrace";

// One owned process preserves the real file gate without shell job PID diagnostics at Stop.
const WAIT_FOR_RELEASE = `exec ${shellQuote(process.execPath)} -e ${shellQuote("import { existsSync, writeFileSync } from \"node:fs\"; writeFileSync(\"started\", \"\"); while (!existsSync(\"release\")) await Bun.sleep(20);")}`;
const USER = "The user confirmed it had ended; this does not confirm that the stop attempt succeeded.";
const SYSTEM = "Its end after the stop was confirmed.";
const CORRECTION = "[Runtime notice correction, not a user message]";
type Shell = { process_ref: string; origin_tool_invocation_id: string };
type Delivery = { notice_id: string; item_id: string; text_body: string };
function deliveries(world: AsyncKeepWorld): Delivery[] {
	return world.db.sqlite.prepare(`SELECT d.notice_id,d.item_id,i.text_body FROM captain_runtime_notice_deliveries d
		JOIN conversation_items i ON i.item_id=d.item_id ORDER BY d.delivery_id`).all() as Delivery[];
}
function corrections(world: AsyncKeepWorld) {
	return world.db.sqlite.prepare("SELECT item_id,producer_turn_id,text_body FROM conversation_items WHERE item_kind='system' AND text_body LIKE ? ORDER BY item_ordinal")
		.all(`${CORRECTION}%`) as Array<{ item_id: string; producer_turn_id: string; text_body: string }>;
}
async function holdQueue(world: AsyncKeepWorld, conversationId: string, hold: boolean) {
	const scope = `conversation:${conversationId}`;
	expect(await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: hold ? "hold" : "release" }, {
		client_command_id: world.ids.next("queue"), payload: { queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	})).toMatchObject({ body: { status: "completed" } });
}
async function stop(world: AsyncKeepWorld, shell: Shell) {
	return postShellProcessStopRoute(world.context, { sessionId: world.context.sessionId, operationId: shell.origin_tool_invocation_id }, {
		client_command_id: world.ids.next("stop"), payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}
async function confirm(world: AsyncKeepWorld, shell: Shell) {
	return confirmShellProcessEndedCommand(world.context, { operationId: shell.origin_tool_invocation_id, clientCommandId: world.ids.next("confirm"), at: world.now(), requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } });
}
async function idle(world: AsyncKeepWorld) { await world.waitForCaptainIdle(); await world.waitForAgentsIdle(); }
const shellOf = (world: AsyncKeepWorld) => world.db.sqlite.prepare("SELECT process_ref,origin_tool_invocation_id FROM shell_processes ORDER BY process_ref LIMIT 1").get() as Shell;
const textOf = (call: KeepRequest, itemId: string) => call.request.input.find(item => item.provenance?.ref === itemId)?.text;

// Real shell/tool/Stop/Confirm/queue/request paths; only the provider replies and failed host stop are controlled.
describe("confirmed background command notices", () => {
	for (const receiver of ["captain", "teammate"] as const) for (const confirmedBy of ["user", "system"] as const) {
		for (const queued of [false, true]) it(`${receiver}/${confirmedBy}: confirmation ${queued ? "after queueing adds a located correction" : "before the first notice changes that notice"}`, async () => {
			const control = createKeepShellStopControl();
			let advance = false;
			await withAsyncKeepWorld({ tag: `confirm-${receiver}-${confirmedBy}-${queued}`, stopControl: control,
				teammates: receiver === "teammate" ? [teammateDefinition("reviewer", "Reviewer"), teammateDefinition("other", "Other")] : [], script: call => {
					if (call.index === 0) return { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: {
						command: WAIT_FOR_RELEASE, mode: "background",
					} }] };
					if (advance) { advance = false; return { tools: [{ tool_call_id: "continue", tool_id: "tool:captain.reminder_set", arguments_json: { note: "next request", delay_seconds: 3600 } }] }; }
					return { text: "ACK" };
				} }, async world => {
				const conversation = receiver === "captain" ? "conversation_captain" : world.teammates.get("reviewer")!.conversationId;
				const send = () => receiver === "captain" ? world.sendCaptain("START") : world.sendTeammate("reviewer", "START");
				const active = !queued ? world.model.holdRequest(call => call.turnRequest === 2) : undefined;
				let sending: ReturnType<typeof send> | undefined;
				try {
					sending = send();
					if (active) await active.entered; else { await sending; await idle(world); await holdQueue(world, conversation, true); }
					const shell = shellOf(world);
					control.modes.set(shell.process_ref, "fail");
					expect(await stop(world, shell)).toMatchObject({ body: { status: "failed" } });
					if (queued) await waitUntil(() => deliveries(world).length === 1, "the unconfirmed notice is queued");
					const before = deliveries(world);
					expect(before).toHaveLength(queued ? 1 : 0);
					if (queued) {
						expect(before[0]!.text_body).toContain("it is not confirmed that the process has exited");
						expect(world.model.requests.some(call => textOf(call, before[0]!.item_id) !== undefined)).toBe(false);
					}
					const requestCount = world.model.requests.length;
					const turnCount = world.db.sqlite.prepare("SELECT count(*) AS n FROM turns").get();
					if (confirmedBy === "user") expect(await confirm(world, shell)).toMatchObject({ status: "completed" });
					else { control.modes.clear(); expect(await stop(world, shell)).toMatchObject({ body: { status: "completed" } }); }
					expect(world.model.requests).toHaveLength(requestCount);
					expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM turns").get()).toEqual(turnCount);
					if (active) { advance = true; active.release(); await sending; } else await holdQueue(world, conversation, false);
					await idle(world);
					const after = deliveries(world);
					expect(after).toHaveLength(1);
					const statement = confirmedBy === "user" ? USER : SYSTEM;
					const ownerRequests = world.model.requests.filter(call => call.request.provenance.conversation_id === conversation);
					if (!queued) {
						expect(after[0]!.text_body).toBe(`[Runtime notice, not a user message] Your background command ${shell.process_ref} (your tool call background): ${statement}\nCommand: ${WAIT_FOR_RELEASE}\nNo output was captured in this notice. Check the process for final output.`);
						expect(after[0]!.text_body).not.toContain("it is not confirmed");
						expect(ownerRequests.some(call => textOf(call, after[0]!.item_id)?.includes(statement))).toBe(true);
						expect(corrections(world)).toEqual([]);
					} else {
						expect(after).toEqual(before);
						const [correction] = corrections(world);
						expect(corrections(world)).toHaveLength(1);
						expect(correction!.text_body).toBe(`${CORRECTION}\nCorrection to the earlier runtime notice about your background command ${shell.process_ref} (your tool call background).\nCommand: ${WAIT_FOR_RELEASE}\n${statement}\nThis updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result.`);
						const request = ownerRequests.find(call => textOf(call, correction!.item_id) !== undefined)!;
						expect(request).toBeDefined();
						expect(textOf(request, before[0]!.item_id)).toBe(before[0]!.text_body);
						expect(request.request.input.findIndex(item => item.provenance?.ref === before[0]!.item_id)).toBeLessThan(request.request.input.findIndex(item => item.provenance?.ref === correction!.item_id));
					}
					if (confirmedBy === "user") expect(await confirm(world, shell)).toMatchObject({ status: "already_applied" });
					const itemCount = corrections(world).length;
					await (receiver === "captain" ? world.sendCaptain("LATER") : world.sendTeammate("reviewer", "LATER")); await idle(world);
					expect(corrections(world)).toHaveLength(itemCount);
					if (receiver === "teammate") {
						await world.sendCaptain("CAPTAIN IS A DIFFERENT RECEIVER"); await world.sendTeammate("other", "OTHER RECEIVER"); await idle(world);
						for (const call of world.model.requests.filter(call => call.request.provenance.conversation_id !== conversation)) expect(keepRequestText(call)).not.toContain(CORRECTION);
					}
					world.assertSound();
				} finally { active?.release(); control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), ""); await sending; }
			});
		});
	}
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: retry reads its own earlier background command's completion once when it ends during provider retry wait`, async () => {
		await withAsyncKeepWorld({ tag: `${receiver}-shell-ending-during-retry`, teammates: receiver === "teammate" ? [teammateDefinition("reviewer", "Reviewer")] : [], script: call => {
			if (call.index === 0) return { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec",
				arguments_json: { command: "while [ ! -f release ]; do sleep 0.02; done; printf RETRY-SHELL-RESULT", mode: "background" } }] };
			if (call.index === 1) return { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "shell ends during the actual retry wait", retryable: true, retry_after_ms: 2000 } }] };
			return { text: "ACK" };
		} }, async world => {
			const retry = world.model.holdRequest(call => call.turnRequest === 3);
			const sending = receiver === "captain" ? world.sendCaptain("START") : world.sendTeammate("reviewer", "START");
			try {
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.model_retry_updated' AND json_extract(payload_json,'$.phase')='waiting'").get(), `the ${receiver}'s actual provider retry waits`);
				const shell = shellOf(world), first = world.model.requests[1]!;
				expect(deliveries(world)).toEqual([]);
				writeFileSync(join(world.db.session.project_root, "release"), "");
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM operations WHERE operation_id=? AND operation_status='finished'").get(shell.process_ref), "the real background process ends during retry wait");
				const attempt = await retry.entered;
				expect(attempt.turnId).toBe(first.turnId);
				const notices = attempt.request.input.filter(item => item.text.startsWith("[Runtime notice, not a user message] Your background command"));
				expect(notices.map(item => item.text)).toEqual([expect.stringContaining("RETRY-SHELL-RESULT")]);
				expect(deliveries(world)).toHaveLength(1);
				expect(notices[0]!.provenance?.ref).toBe(deliveries(world)[0]!.item_id);
				retry.release(); await sending; await idle(world);
				expect(deliveries(world)).toHaveLength(1);
				expect(world.model.requests.filter(call => call.request.input.some(item => item.provenance?.ref === notices[0]!.provenance?.ref))).toEqual([attempt]);
			} finally { retry.release(); writeFileSync(join(world.db.session.project_root, "release"), ""); await sending; }
		});
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: a confirmation during provider retry wait reaches the very next attempt`, async () => {
		const control = createKeepShellStopControl(); let failNext = false;
		await withAsyncKeepWorld({ tag: `confirm-retry-${receiver}`, stopControl: control,
			teammates: receiver === "teammate" ? [teammateDefinition("reviewer", "Reviewer")] : [], script: call => {
				if (call.index === 0) return { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: { command: WAIT_FOR_RELEASE, mode: "background" } }] };
				if (failNext) { failNext = false; return { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "one real retry boundary", retryable: true, retry_after_ms: 2000 } }] }; }
				return { text: "ACK" };
			} }, async world => {
			try {
				const conversation = receiver === "captain" ? "conversation_captain" : world.teammates.get("reviewer")!.conversationId;
				await (receiver === "captain" ? world.sendCaptain("START") : world.sendTeammate("reviewer", "START")); await idle(world);
				await holdQueue(world, conversation, true);
				const shell = shellOf(world); control.modes.set(shell.process_ref, "fail"); await stop(world, shell);
				await waitUntil(() => deliveries(world).length === 1, "the old notice queues");
				const [old] = deliveries(world); failNext = true;
				await holdQueue(world, conversation, false);
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.model_retry_updated' AND json_extract(payload_json,'$.phase')='waiting'").get(), "the actual provider retry waits");
				const first = world.model.requests.find(call => textOf(call, old!.item_id) !== undefined)!;
				expect(keepRequestText(first)).not.toContain(CORRECTION);
				expect(await confirm(world, shell)).toMatchObject({ status: "completed" });
				await idle(world);
				const requests = world.model.requests.filter(call => call.turnId === first.turnId);
				expect(requests).toHaveLength(2);
				expect(keepRequestText(requests[1]!)).toContain(CORRECTION); expect(keepRequestText(requests[1]!)).toContain(USER);
				expect(corrections(world)).toHaveLength(1); expect(deliveries(world)).toEqual([old]);
			} finally { control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), ""); }
		});
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: compaction retries keep their snapshot; confirmation reaches the first subsequent work request once`, async () => {
		const control = createKeepShellStopControl(); let started = false, failCompaction = false, forceTeammateCompaction = false;
		await withAsyncKeepWorld({ tag: `confirm-compaction-retry-${receiver}`, stopControl: control,
			captainContextCompactionThresholdTokens: receiver === "captain" ? 1 : undefined,
			teammates: receiver === "teammate" ? [teammateDefinition("reviewer", "Reviewer")] : [], script: call => {
			if (call.request.input.some(item => item.provenance?.ref === "context-compaction-request")) {
				if (failCompaction) { failCompaction = false; return { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "compaction retry boundary", retryable: true, retry_after_ms: 2000 } }] }; }
				return { text: "Use the background command's later runtime facts." };
			}
			if (forceTeammateCompaction) { forceTeammateCompaction = false; return { fail: { code: "provider_context_length", message: "compact the actual Teammate notice request" } }; }
			if (!started) { started = true; return { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: { command: WAIT_FOR_RELEASE, mode: "background" } }] }; }
			return { text: "ACK" };
		} }, async world => {
			try {
				const conversation = receiver === "captain" ? "conversation_captain" : world.teammates.get("reviewer")!.conversationId;
				await (receiver === "captain" ? world.sendCaptain("START") : world.sendTeammate("reviewer", "START")); await idle(world);
				await holdQueue(world, conversation, true);
				const shell = shellOf(world); control.modes.set(shell.process_ref, "fail"); await stop(world, shell);
				await waitUntil(() => deliveries(world).length === 1, "the old notice queues before compaction"); const old = deliveries(world);
				const boundary = world.model.requests.length; failCompaction = true; forceTeammateCompaction = receiver === "teammate";
				await holdQueue(world, conversation, false);
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.model_retry_updated' AND json_extract(payload_json,'$.phase')='waiting'").get(), "the actual compaction retry waits");
				expect(await confirm(world, shell)).toMatchObject({ status: "completed" });
				expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='shell_process.end_confirmed' AND operation_id=?").get(shell.process_ref)).toEqual({ n: 1 });
				if (captureTracePosition()) {
					// The real timer rechecks Date. Only this test action advances its owned fixed clock,
					// after confirmation, to the actual persisted retry boundary; capture stays read-only.
					const waiting = world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.model_retry_updated' AND json_extract(payload_json,'$.phase')='waiting' ORDER BY event_seq DESC LIMIT 1").get() as { payload_json: string };
					const retryAt = JSON.parse(waiting.payload_json).retry_at as string;
					world.clock.set(retryAt);
				}
				await idle(world);
				const attempts = world.model.requests.slice(boundary).filter(call => call.request.input.some(item => item.provenance?.ref === "context-compaction-request"));
				expect(attempts).toHaveLength(2); expect(keepRequestText(attempts[0]!)).not.toContain(CORRECTION);
				// answers.md 21:20: the compaction's own retries reuse its first sample, including its old uncertainty.
				expect(attempts[1]!.request.input).toEqual(attempts[0]!.request.input);
				expect(keepRequestText(attempts[1]!)).not.toContain(CORRECTION);
				const firstWork = world.model.requests.slice(world.model.requests.indexOf(attempts[1]!) + 1)
					.find(call => call.turnId === attempts[1]!.turnId && !call.request.input.some(item => item.provenance?.ref === "context-compaction-request"));
				expect(firstWork).toBeDefined();
				expect(firstWork!.request.input.filter(item => item.text.startsWith(CORRECTION))).toHaveLength(1);
				expect(keepRequestText(firstWork!)).toContain(USER);
				expect(corrections(world)).toHaveLength(1); expect(deliveries(world)).toEqual(old);
			} finally { control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), ""); }
		});
	});
	it("Captain compaction retains an unsent correction before the next work request, without changing the old notice", async () => {
		const control = createKeepShellStopControl(); let started = false;
		await withAsyncKeepWorld({ tag: "confirm-compaction", stopControl: control, captainContextCompactionThresholdTokens: 1, script: call => {
			if (call.request.input.some(item => item.provenance?.ref === "context-compaction-request")) return { text: "A background command was started. Use the later runtime facts." };
			if (!started) { started = true; return { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: { command: WAIT_FOR_RELEASE, mode: "background" } }] }; }
			return { text: "ACK" };
		} }, async world => {
			try {
				await world.sendCaptain("START"); await idle(world); await holdQueue(world, "conversation_captain", true);
				const shell = shellOf(world); control.modes.set(shell.process_ref, "fail"); await stop(world, shell);
				await waitUntil(() => deliveries(world).length === 1, "the old notice queues"); const old = deliveries(world);
				await confirm(world, shell); const boundary = world.model.requests.length;
				await holdQueue(world, "conversation_captain", false); await idle(world);
				const later = world.model.requests.slice(boundary);
				expect(later.some(call => call.request.input.some(item => item.provenance?.ref === "context-compaction-request") && keepRequestText(call).includes(CORRECTION))).toBe(true);
				expect(later.at(-1)!.request.input.some(item => item.text.includes(CORRECTION))).toBe(true);
				for (const request of later) if (textOf(request, old[0]!.item_id)) expect(keepRequestText(request)).toContain(CORRECTION);
				expect(deliveries(world)).toEqual(old); expect(corrections(world)).toHaveLength(1);
			} finally { control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), ""); }
		});
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: already-read history remains immutable and confirmation alone starts no Turn; reopening does not repeat the correction`, async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({ tag: `confirm-read-${receiver}`, stopControl: control, teammates: receiver === "teammate" ? [teammateDefinition("reviewer", "Reviewer")] : [],
			script: call => call.index === 0 ? { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: {
				command: WAIT_FOR_RELEASE, mode: "background",
			} }] } : { text: "ACK" } }, async world => {
			const send = (w: AsyncKeepWorld, text: string) => receiver === "captain" ? w.sendCaptain(text) : w.sendTeammate("reviewer", text);
			try {
				await send(world, "START"); await idle(world);
				const shell = shellOf(world); control.modes.set(shell.process_ref, "fail"); await stop(world, shell);
				await waitUntil(() => deliveries(world).length === 1, "the notice queues"); await idle(world);
				const [old] = deliveries(world);
				expect(world.model.requests.some(call => textOf(call, old!.item_id) === old!.text_body)).toBe(true);
				const sent = structuredClone(world.model.requests), turns = await world.turns();
				expect(await confirm(world, shell)).toMatchObject({ status: "completed" }); await idle(world);
				expect(world.model.requests).toEqual(sent); expect(await world.turns()).toEqual(turns);
				const beforePreparation = await world.snapshotAndRecover(() => ({ text: "RECOVERED BEFORE PREPARATION" }));
				await send(beforePreparation, "FIRST REQUEST AFTER REOPEN"); await idle(beforePreparation);
				expect(corrections(beforePreparation)).toHaveLength(1);
				expect(beforePreparation.model.requests.some(call => keepRequestText(call).includes(USER) && keepRequestText(call).includes(CORRECTION))).toBe(true);
				expect(corrections(world)).toEqual([]);
				await send(world, "AFTER CONFIRM"); await idle(world);
				expect(deliveries(world)).toEqual([old]); expect(corrections(world)).toHaveLength(1);
				expect(world.model.requests.some(call => keepRequestText(call).includes(USER) && keepRequestText(call).includes(CORRECTION))).toBe(true);
				expect(world.model.requests.slice(0, sent.length)).toEqual(sent);
				const ids = corrections(world);
				control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), "");
				const copy = await world.snapshotAndRecover(() => ({ text: "REOPENED" }));
				await send(copy, "AFTER REOPEN"); await idle(copy);
				expect(corrections(copy)).toEqual(ids); expect(deliveries(copy)).toEqual([old]);
			} finally { control.modes.clear(); writeFileSync(join(world.db.session.project_root, "release"), ""); }
		});
	});
});
