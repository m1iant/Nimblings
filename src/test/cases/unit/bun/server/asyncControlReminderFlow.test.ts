import { describe, expect, it } from "vitest";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { answerInputRequestCommand, cancelFlowRunCommand, pauseFlowRunCommand, runGraphVersionCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { readNormalizedToolResultItemSync, readTeammateBusyReasonsSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// REFACTOR-ASYNC-20261113 / WP22 behavior 7. Only the provider and clock are controlled.
// Run, reminder acceptance/firing, queue application, Pause and completion use their product paths.
const REFUSAL = "A reminder (captain.reminder_set) is not available while this Teammate is bound to a Flow that has not ended: a direct chat then works in the foreground only. Finish your current reply without setting a reminder. Captain can set a reminder, or you can set one after the Flow has ended.";
const chars = () => [teammateDefinition("reviewer", "Review work"), teammateDefinition("other", "Other work")];
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const rows = (world: AsyncKeepWorld) => world.db.sqlite.prepare("SELECT reminder_id,created_turn_id,note,outcome FROM reminders ORDER BY rowid").all() as Array<{ reminder_id: string; created_turn_id: string; note: string; outcome: string | null }>;
const receipts = (world: AsyncKeepWorld, id: string) => world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=? ORDER BY delivery_id").all(`reminder_${id}`) as Array<{ item_id: string }>;
const callsReading = (world: AsyncKeepWorld, itemId: string) => world.model.requests.filter(call => call.request.input.some(item => item.provenance?.ref === itemId));
function reply(call: KeepRequest) {
	return call.request.provenance?.node_run_id
		? { tools: [{ tool_call_id: "complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE" } }] }
		: { text: "ACK" };
}
function draft(position: "contract_only" | "before_node" | "after_node") {
	const builder = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start");
	if (position === "contract_only") return builder.inputNode("ask", { prompt: "FLOW-STILL-RUNNING" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();
	builder.aiNode("worker", { initial_prompt: "REVIEW-IN-NODE", context_mode: "fresh", teammate_ref: { teammateId: "reviewer" } })
		.inputNode("ask", { prompt: "FLOW-STILL-RUNNING" }).end("end");
	if (position === "before_node") builder.typeScriptNode("to_text", { code: 'return "REVIEW-IN-NODE";' });
	return position === "before_node"
		? builder.edge("in", "start", "ask").edge("text", "ask", "to_text").edge("work", "to_text", "worker").edge("out", "worker", "end").build()
		: builder.edge("in", "start", "worker").edge("wait", "worker", "ask").edge("out", "ask", "end").build();
}
async function run(world: AsyncKeepWorld, position: Parameters<typeof draft>[0]) {
	const saved = await world.saveGraph(draft(position));
	const result = await runGraphVersionCommand(world.context, { ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	expect(result.status, JSON.stringify(result)).toBe("accepted");
	if (result.status !== "accepted" || result.target_ref?.kind !== "flow_run") throw new Error(JSON.stringify(result));
	const flowRunId = result.target_ref.flow_run_id;
	await waitUntil(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_input", "the real Flow reaches its InputNode");
	return flowRunId;
}
async function finish(world: AsyncKeepWorld, flowRunId: string) {
	const pending = (await world.conversation()).pending_input_requests;
	expect(pending).toHaveLength(1);
	expect(await answerInputRequestCommand(world.context, { inputRequestId: pending[0]!.input_request_id,
		answer: { text: "CONTINUE" }, clientCommandId: world.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
	await waitUntil(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the actual Flow completes");
}
async function cleanupFlow(world: AsyncKeepWorld, id: string) {
	if (!["succeeded", "failed", "cancelled", "interrupted"].includes((await world.flowRun(id))?.flow_status ?? ""))
		await cancelFlowRunCommand(world.context, control(world, id));
}
function queue(world: AsyncKeepWorld, conversationId: string) {
	const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}` });
	if (page.body.status !== "ok") throw new Error(JSON.stringify(page));
	return page.body;
}

describe("behavior 7: a bound Flow reserves reminder setting and holds due reminder application", () => {
	it("a contract-only bound Teammate cannot set while waiting or paused; Captain, another Teammate and the same Teammate after completion can", async () => {
		let nextNote = "";
		await withAsyncKeepWorld({ tag: "reminder-flow-set", teammates: chars(), script: call => {
			if (nextNote && !call.request.provenance?.node_run_id && call.turnRequest === 1) {
				const note = nextNote; nextNote = "";
				return { tools: [{ tool_call_id: "set", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 600, note } }] };
			}
			return reply(call);
		} }, async world => {
			const send = async (who: string, note: string) => {
				nextNote = note;
				await (who === "captain" ? world.sendCaptain(note) : world.sendTeammate(who, note));
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
			};
			await send("reviewer", "BEFORE-FLOW");
			expect(rows(world).map(row => row.note)).toEqual(["BEFORE-FLOW"]);
			const flowRun = await run(world, "contract_only"); // pending reminder must not prevent the actual Run
			try {
				for (const phase of ["waiting_input", "paused"] as const) {
					if (phase === "paused") expect(await pauseFlowRunCommand(world.context, control(world, flowRun))).toMatchObject({ status: "completed" });
					expect((await world.flowRun(flowRun))?.flow_status).toBe(phase);
					const before = rows(world), at = world.model.requests.length;
					await send("reviewer", `REFUSE-${phase}`);
					const actual = world.model.requests.slice(at).flatMap(call => call.request.input.filter(item => item.tool_result?.toolCallId === "set"));
					expect.soft(actual.at(-1)?.tool_result).toMatchObject({ ok: false });
					const result = world.db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE producer_turn_id=? AND item_kind='tool_result' ORDER BY item_ordinal DESC LIMIT 1").get(world.model.requests[at]!.turnId) as { item_id: string };
					expect(readNormalizedToolResultItemSync(world.db, result.item_id).error).toEqual({ code: "reminder_not_allowed_during_flow", message: REFUSAL, retryable: false });
					expect.soft(actual.at(-1)?.text).toContain(REFUSAL);
					expect.soft(rows(world)).toEqual(before);
				}
				await send("captain", "CAPTAIN-EXCEPTION"); await send("other", "UNBOUND-EXCEPTION");
				expect(rows(world).map(row => row.note)).toEqual(["BEFORE-FLOW", "CAPTAIN-EXCEPTION", "UNBOUND-EXCEPTION"]);
				await cleanupFlow(world, flowRun);
				await send("reviewer", "AFTER-FLOW");
				expect(rows(world).at(-1)?.note).toBe("AFTER-FLOW");
				world.assertSound();
			} finally { await cleanupFlow(world, flowRun); }
		});
	});
	for (const position of ["before_node", "after_node"] as const) for (const release of ["pause", "finish"] as const)
		it(`${position}/${release}: the due reminder stays queued, then the existing drain delivers it without another message or source scan`, async () => {
			let set = false;
			await withAsyncKeepWorld({ tag: `reminder-flow-${position}-${release}`, teammates: chars(), script: call => {
				if (!set && call.actorId !== "actor_captain" && !call.request.provenance?.node_run_id) {
					set = true;
					return { tools: [{ tool_call_id: "set", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 600, note: "PRE-FLOW-REMINDER" } }] };
				}
				return reply(call);
			} }, async world => {
				await world.sendTeammate("reviewer", "SET-BEFORE-FLOW"); await world.waitForAgentsIdle();
				const reminder = rows(world)[0]!, owner = world.teammates.get("reviewer")!;
				const flowRun = await run(world, position);
				try {
					world.clock.advanceBy(601_000);
					expect(checkCaptainReminders(world.context)).toEqual([reminder.reminder_id]);
					await world.waitForAgentsIdle();
					expect(rows(world)[0]?.outcome).toBe("fired");
					const receipt = receipts(world, reminder.reminder_id); expect(receipt).toHaveLength(1);
					expect.soft(callsReading(world, receipt[0]!.item_id).map(call => call.turnId)).toEqual([]);
					expect.soft(queue(world, owner.conversationId).items).toHaveLength(1);
					expect.soft(readTeammateBusyReasonsSync(world.db, ["reviewer"], { heldProcessRefs: new Set() }).get("reviewer") ?? []).toEqual([]);
					expect(checkCaptainReminders(world.context)).toEqual([]); expect(receipts(world, reminder.reminder_id)).toEqual(receipt);
					if (release === "pause") {
						expect(await pauseFlowRunCommand(world.context, control(world, flowRun))).toMatchObject({ status: "completed" });
						await waitUntil(async () => (await world.flowRun(flowRun))?.flow_status === "paused", "the actual Flow is safely paused");
					} else await finish(world, flowRun);
					// Deliberately no checkCaptainReminders, deliverTeammateRuntimeNotices or drain call after release.
					await waitUntil(() => callsReading(world, receipt[0]!.item_id).some(call => !call.request.provenance?.node_run_id), "the existing Flow release drain dispatches the reminder");
					await world.waitForAgentsIdle();
					expect(callsReading(world, receipt[0]!.item_id).map(call => [call.request.provenance?.conversation_id, !!call.request.provenance?.node_run_id])).toEqual([[owner.conversationId, false]]);
					expect(receipts(world, reminder.reminder_id)).toEqual(receipt);
					world.assertSound();
				} finally { await cleanupFlow(world, flowRun); }
			});
		});
});

it("keeps an earlier reminder pending when the same Teammate tries to cancel it inside a node", async () => {
	let reminderId = "", seeded = false;
	await withAsyncKeepWorld({ tag: "reminder-node-cancel-existing", teammates: chars(), script: call => {
		if (call.request.provenance.node_run_id && call.turnRequest === 1)
			return { tools: [{ tool_call_id: "node-cancel-existing", tool_id: "tool:captain.reminder_cancel", arguments_json: { reminder_id: reminderId } }] };
		if (!seeded && call.actorId !== "actor_captain" && !call.request.provenance.node_run_id) {
			seeded = true;
			return { tools: [{ tool_call_id: "old-reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 3600, note: "STILL-EXISTS" } }] };
		}
		return reply(call);
	} }, async world => {
		await world.sendTeammate("reviewer", "Set the old reminder"); await world.waitForAgentsIdle();
		const before = rows(world); expect(before).toHaveLength(1); reminderId = before[0]!.reminder_id;
		const flowRun = await run(world, "after_node");
		try {
			const call = world.model.requests.find(call => call.request.provenance.node_run_id && call.turnRequest === 1)!;
			const stored = world.db.sqlite.prepare("SELECT tool.error_json FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE item.producer_turn_id=? AND json_extract(item.json_body, '$.model_tool_call_id')=?").get(call.turnId!, "node-cancel-existing") as { error_json: string };
			const message = "captain.reminder_cancel is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). If a reminder set earlier needs cancelling, report it in your result to whoever started you or the user.";
			expect(JSON.parse(stored.error_json)).toEqual({ code: "reminder_cancel_named_agent_only", message, retryable: false });
			expect(world.model.requests.flatMap(call => call.request.input).filter(item => item.tool_result?.toolCallId === "node-cancel-existing").at(-1)?.text).toContain(message);
			expect(rows(world)).toEqual(before); expect(rows(world)[0]!.outcome).toBeNull(); world.assertSound();
		} finally { await cleanupFlow(world, flowRun); }
	});
});
