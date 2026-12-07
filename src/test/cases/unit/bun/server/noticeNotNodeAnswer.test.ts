import { describe, expect, it } from "vitest";

import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postQueueGuideRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { postQueueRunNowRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { readCommandQueueStateSync, readConversationInterruptTargetSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { type KeepRequest, keepRequestText, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";

// Rule 7 (async behavior table 1.3, K9): while a Teammate is in a graph node's room, a runtime notice of that Teammate is not an
// answer to the node and does not enter the node's Turns. The notice stays owed; the user's own reply, even when it is queued after
// the notice, answers the node; once the Teammate leaves the room the notice is delivered as ordinary direct chat, once.
//
// A Teammate sets a reminder in direct chat; a Flow then uses the Teammate in an AINode, which ends with plain text and
// waits for the user's reply; the reminder comes due.

const isNode = (call: KeepRequest) => call.request.provenance?.graph_node_id === "ask";
const isTheNotice = (text: string | undefined) => (text ?? "").includes("[Runtime notice, not a user message] Reminder") && (text ?? "").includes("K9-NOTE");

describe("K9: a Teammate's reminder notice while its node waits for a reply", () => {
	it("K9 the notice stays owed while the node waits, the user's later reply answers the node, and the notice is delivered after the Flow", async () => {
		let asked = false;
		await withAsyncKeepWorld({
			tag: "k9-notice-node-answer",
			teammates: [teammateDefinition("reviewer", "You review.")],
			script: (call) => {
				if (isNode(call)) {
					if (!asked) { asked = true; return { text: "Staging or production?" }; }
					return { tools: [{ tool_call_id: `complete_${call.index}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "done" } }] };
				}
				if (keepRequestText(call).includes("SET A REMINDER") && call.turnRequest === 1)
					return { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "K9-NOTE" } }] };
				return { text: "ok" };
			},
		}, async (world) => {
			const reviewer = world.teammates.get("reviewer")!;
			await world.sendTeammate("reviewer", "SET A REMINDER");
			await waitUntil(async () => (await world.turns(reviewer.conversationId))[0]?.status === "completed", "the reminder set", { timeoutMs: 15_000 });
			const { graphId, graphVersionId } = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("ask", { label: "Deploy planner", context_mode: "fresh", initial_prompt: "Ask the user.", teammate_ref: { teammateId: "reviewer" } })
				.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build(), "k9");
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId, clientCommandId: "k9_run", requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			const drain = () => void drainAppServerRuntime(world.context, flowRunId).catch(() => undefined);
			drain();
			const flowRunStatus = () => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
			await waitUntil(() => flowRunStatus() === "waiting_input", "the node waiting for the user's reply", { timeoutMs: 15_000 });
			const nodeRun = world.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='ask'").get(flowRunId) as { node_run_id: string };
			const nodeTurns = () => world.db.sqlite.prepare(`SELECT turn_row.turn_id, item.text_body FROM turns turn_row
				LEFT JOIN conversation_items item ON item.item_id = turn_row.input_item_id
				WHERE turn_row.node_run_id = ? ORDER BY turn_row.rowid`).all(nodeRun.node_run_id) as Array<{ turn_id: string; text_body: string | null }>;
			const queuedNotice = () => world.db.sqlite.prepare(`SELECT command.status FROM commands command
				JOIN conversation_items item ON item.item_id = command.input_item_id
				WHERE command.queue_scope = 'conversation:' || ? AND item.text_body LIKE '%K9-NOTE%'`).all(reviewer.conversationId) as Array<{ status: string }>;
			expect(nodeTurns()).toHaveLength(1);

			// The reminder comes due while the node waits; the runtime takes more than one pass.
			world.clock.advanceBy(120_000);
			checkCaptainReminders(world.context);
			await waitUntil(() => queuedNotice().length === 1, "the reminder notice queued", { timeoutMs: 15_000 });
			drain();
			drain();
			await new Promise((resolve) => setTimeout(resolve, 200));

			// The notice is owed, not the node's answer: no second node Turn, the Flow still waits for the user.
			expect(nodeTurns()).toHaveLength(1);
			expect(queuedNotice()).toEqual([{ status: "queued" }]);
			expect(flowRunStatus()).toBe("waiting_input");
			expect(world.model.requests.some((call) => isNode(call) && call.request.input.some((item) => isTheNotice(item.text)))).toBe(false);

			// Run now on the notice does not make it the node's answer either: refused, nothing changes.
			const scope = `conversation:${reviewer.conversationId}`;
			const noticeCommand = world.db.sqlite.prepare(`SELECT command.command_id FROM commands command
				JOIN conversation_items item ON item.item_id = command.input_item_id
				WHERE command.queue_scope = ? AND item.text_body LIKE '%K9-NOTE%'`).get(scope) as { command_id: string };
			const target = readConversationInterruptTargetSync(world.db, reviewer.conversationId);
			if (!target.available) throw new Error(`Run now target unavailable: ${target.reason}`);
			const runNow = await postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, {
				client_command_id: "k9_run_now_notice",
				payload: {
					queue_scope: scope,
					target_command_id: noticeCommand.command_id,
					expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
					expected_turn_id: target.expected_turn_id,
					...(target.kind === "ainode" && target.node_run_id ? { expected_node_run_id: target.node_run_id } : {}),
					requested_by: { actor_id: "actor_captain" },
				},
			});
			expect(JSON.stringify(runNow)).toContain("reminder_notice_held_by_flow");
			expect(nodeTurns()).toHaveLength(1);
			expect(queuedNotice()).toEqual([{ status: "queued" }]);
			expect(flowRunStatus()).toBe("waiting_input");

			// The user's reply, queued after the notice, answers the node; the Flow ends.
			await world.sendTeammate("reviewer", "PRODUCTION");
			drain();
			await waitUntil(() => nodeTurns().length === 2, "the user's reply as the node's second Turn", { timeoutMs: 15_000 });
			expect(nodeTurns()[1]!.text_body).toContain("PRODUCTION");
			drain();
			await waitUntil(() => flowRunStatus() === "succeeded", "the Flow ended by the user's reply", { timeoutMs: 15_000 });

			// Out of the room, the owed notice is delivered once, as direct chat: exactly one Turn has the notice as its input, and
			// it is not a node Turn. The node's model never read it.
			await waitUntil(() => queuedNotice()[0]?.status === "applied", "the owed notice delivered after the Flow", { timeoutMs: 15_000 });
			const noticeTurns = world.db.sqlite.prepare(`SELECT turn_row.node_run_id FROM turns turn_row
				JOIN commands command ON command.input_item_id = turn_row.input_item_id
				WHERE command.command_id = ?`).all(noticeCommand.command_id) as Array<{ node_run_id: string | null }>;
			expect(noticeTurns).toEqual([{ node_run_id: null }]);
			await waitUntil(() => world.model.requests.some((call) => !isNode(call) && call.request.input.some((item) => isTheNotice(item.text))), "the notice read in direct chat", { timeoutMs: 15_000 });
			expect(world.model.requests.some((call) => isNode(call) && call.request.input.some((item) => isTheNotice(item.text)))).toBe(false);
			expect(nodeTurns()).toHaveLength(2);
		});
	});

	// Run now stops the Turn that works in the room before it applies the selected input. A notice selected while the node works
	// (a held model call) or waits on its questionnaire must be refused before anything changes: the node's Turn is not
	// interrupted, the notice stays queued, no replacement node Turn appears.
	it.each(["working", "questionnaire"] as const)("K9 Run now on an owed notice is refused while the node is %s, and the node's Turn goes on", async (room) => {
		const QUESTIONNAIRE = { questions: [{ id: "env", header: "Env", question: "Staging or production?", options: [
			{ label: "Staging (Recommended)", description: "Deploy to staging." }, { label: "Production", description: "Deploy to production." }] }] };
		await withAsyncKeepWorld({
			tag: `k9-notice-run-now-${room}`,
			teammates: [teammateDefinition("reviewer", "You review.")],
			script: (call) => {
				if (isNode(call)) {
					if (room === "questionnaire" && call.turnRequest === 1)
						return { tools: [{ tool_call_id: "q", tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE }] };
					return { tools: [{ tool_call_id: `complete_${call.index}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "done" } }] };
				}
				if (keepRequestText(call).includes("SET A REMINDER") && call.turnRequest === 1)
					return { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "K9-NOTE" } }] };
				return { text: "ok" };
			},
		}, async (world) => {
			const reviewer = world.teammates.get("reviewer")!;
			await world.sendTeammate("reviewer", "SET A REMINDER");
			await waitUntil(async () => (await world.turns(reviewer.conversationId))[0]?.status === "completed", "the reminder set", { timeoutMs: 15_000 });
			const held = room === "working" ? world.model.holdRequest(isNode) : undefined;
			const { graphId, graphVersionId } = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("ask", { label: "Deploy planner", context_mode: "fresh", initial_prompt: "Ask the user.", teammate_ref: { teammateId: "reviewer" } })
				.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build(), `k9-${room}`);
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId, clientCommandId: `k9_${room}_run`, requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			const running = drainAppServerRuntime(world.context, flowRunId).catch(() => undefined);
			try {
				if (held) await held.entered;
				else await waitUntil(() => world.db.sqlite.prepare("SELECT 1 FROM input_requests WHERE status='pending'").get() !== null, "the node's questionnaire pending", { timeoutMs: 15_000 });
				const nodeRun = world.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='ask'").get(flowRunId) as { node_run_id: string };
				const nodeTurns = () => world.db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE node_run_id=? ORDER BY rowid").all(nodeRun.node_run_id) as Array<{ turn_id: string; status: string }>;
				const [nodeTurn] = nodeTurns();
				const before = nodeTurn!.status;
				expect(before).toBe(room === "working" ? "running" : "waiting_input");

				world.clock.advanceBy(120_000);
				checkCaptainReminders(world.context);
				const scope = `conversation:${reviewer.conversationId}`;
				await waitUntil(() => world.db.sqlite.prepare(`SELECT 1 FROM commands command JOIN conversation_items item ON item.item_id = command.input_item_id
					WHERE command.queue_scope = ? AND command.status = 'queued' AND item.text_body LIKE '%K9-NOTE%'`).get(scope) !== null, "the reminder notice queued", { timeoutMs: 15_000 });
				const noticeCommand = world.db.sqlite.prepare(`SELECT command.command_id FROM commands command
					JOIN conversation_items item ON item.item_id = command.input_item_id
					WHERE command.queue_scope = ? AND item.text_body LIKE '%K9-NOTE%'`).get(scope) as { command_id: string };
				const target = readConversationInterruptTargetSync(world.db, reviewer.conversationId);
				if (!target.available) throw new Error(`Run now target unavailable: ${target.reason}`);
				const runNow = await postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, {
					client_command_id: `k9_${room}_run_now_notice`,
					payload: {
						queue_scope: scope,
						target_command_id: noticeCommand.command_id,
						expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
						expected_turn_id: target.expected_turn_id,
						...(target.kind === "ainode" && target.node_run_id ? { expected_node_run_id: target.node_run_id } : {}),
						requested_by: { actor_id: "actor_captain" },
					},
				});
				expect(JSON.stringify(runNow)).toContain("reminder_notice_held_by_flow");
				expect(nodeTurns()).toEqual([{ turn_id: nodeTurn!.turn_id, status: before }]);
				expect((world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(noticeCommand.command_id) as { status: string }).status).toBe("queued");
				if (room === "questionnaire") expect(world.db.sqlite.prepare("SELECT status FROM input_requests").all()).toEqual([{ status: "pending" }]);
			} finally {
				held?.release();
				const status = (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
				if (!["succeeded", "failed", "cancelled", "interrupted"].includes(status))
					await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: `k9_${room}_cancel`, requestedBy: { actorId: "actor_captain" } }).catch(() => undefined);
				await running;
			}
		});
	});

	// Stop Run while the node waits for the reply takes the Teammate out of the room. Nothing else happens afterwards (no answer,
	// no manual wake): the owed notice is still delivered, once, as direct chat.
	it.each(["waiting_reply", "questionnaire"] as const)("K9 Stop Run while the node is in %s delivers the owed notice afterwards, once, as direct chat", async (room) => {
		const QUESTIONNAIRE = { questions: [{ id: "env", header: "Env", question: "Staging or production?", options: [
			{ label: "Staging (Recommended)", description: "Deploy to staging." }, { label: "Production", description: "Deploy to production." }] }] };
		await withAsyncKeepWorld({
			tag: `k9-notice-stop-${room}`,
			teammates: [teammateDefinition("reviewer", "You review.")],
			script: (call) => {
				if (isNode(call)) return room === "questionnaire"
					? { tools: [{ tool_call_id: "q", tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE }] }
					: { text: "Staging or production?" };
				if (keepRequestText(call).includes("SET A REMINDER") && call.turnRequest === 1)
					return { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "K9-NOTE" } }] };
				return { text: "ok" };
			},
		}, async (world) => {
			const reviewer = world.teammates.get("reviewer")!;
			await world.sendTeammate("reviewer", "SET A REMINDER");
			await waitUntil(async () => (await world.turns(reviewer.conversationId))[0]?.status === "completed", "the reminder set", { timeoutMs: 15_000 });
			const { graphId, graphVersionId } = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("ask", { label: "Deploy planner", context_mode: "fresh", initial_prompt: "Ask the user.", teammate_ref: { teammateId: "reviewer" } })
				.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build(), `k9-stop-${room}`);
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId, clientCommandId: `k9_stop_${room}_run`, requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			void drainAppServerRuntime(world.context, flowRunId).catch(() => undefined);
			const flowRunStatus = () => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
			await waitUntil(() => flowRunStatus() === "waiting_input", "the node waiting for the user", { timeoutMs: 15_000 });

			world.clock.advanceBy(120_000);
			checkCaptainReminders(world.context);
			const scope = `conversation:${reviewer.conversationId}`;
			const notice = () => world.db.sqlite.prepare(`SELECT command.command_id, command.status FROM commands command
				JOIN conversation_items item ON item.item_id = command.input_item_id
				WHERE command.queue_scope = ? AND item.text_body LIKE '%K9-NOTE%'`).get(scope) as { command_id: string; status: string } | null;
			await waitUntil(() => notice()?.status === "queued", "the reminder notice owed", { timeoutMs: 15_000 });

			expect(await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: `k9_stop_${room}`, requestedBy: { actorId: "actor_captain" } }))
				.toMatchObject({ status: "completed" });
			await waitUntil(() => flowRunStatus() === "cancelled", "the Flow stopped", { timeoutMs: 15_000 });

			// Nothing else: the notice must reach the Teammate as direct chat by itself, once.
			await waitUntil(() => notice()?.status === "applied", "the owed notice delivered after Stop Run", { timeoutMs: 15_000 });
			await waitUntil(() => world.model.requests.some((call) => !isNode(call) && call.request.input.some((item) => isTheNotice(item.text))), "the notice read in direct chat", { timeoutMs: 15_000 });
			const noticeTurns = world.db.sqlite.prepare(`SELECT turn_row.node_run_id FROM turns turn_row
				JOIN commands command ON command.input_item_id = turn_row.input_item_id
				WHERE command.command_id = ?`).all(notice()!.command_id) as Array<{ node_run_id: string | null }>;
			expect(noticeTurns).toEqual([{ node_run_id: null }]);
		});
	});

	// Reminder notices first obey their bound Flow hold (including Guide and Run now); the
	// node-room guard remains a separate refusal for other runtime notices.
	// Guide (turn a queued input into a Guide for the working Turn) is refused for a notice while the node works: it is not an
	// answer to the node in any form.
	it("K9 turning an owed notice into a Guide for the working node is refused, and the node's Turn goes on", async () => {
		await withAsyncKeepWorld({
			tag: "k9-notice-guide",
			teammates: [teammateDefinition("reviewer", "You review.")],
			script: (call) => {
				if (isNode(call)) return { tools: [{ tool_call_id: `complete_${call.index}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "done" } }] };
				if (keepRequestText(call).includes("SET A REMINDER") && call.turnRequest === 1)
					return { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "K9-NOTE" } }] };
				return { text: "ok" };
			},
		}, async (world) => {
			const reviewer = world.teammates.get("reviewer")!;
			await world.sendTeammate("reviewer", "SET A REMINDER");
			await waitUntil(async () => (await world.turns(reviewer.conversationId))[0]?.status === "completed", "the reminder set", { timeoutMs: 15_000 });
			const held = world.model.holdRequest(isNode);
			const { graphId, graphVersionId } = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("ask", { label: "Deploy planner", context_mode: "fresh", initial_prompt: "Ask the user.", teammate_ref: { teammateId: "reviewer" } })
				.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build(), "k9-guide");
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId, clientCommandId: "k9_guide_run", requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			const running = drainAppServerRuntime(world.context, flowRunId).catch(() => undefined);
			try {
				await held.entered;
				const nodeTurn = world.db.sqlite.prepare(`SELECT turn_row.turn_id, turn_row.status FROM turns turn_row JOIN node_runs node ON node.node_run_id = turn_row.node_run_id
					WHERE node.flow_run_id = ? AND node.graph_node_id = 'ask'`).get(flowRunId) as { turn_id: string; status: string };
				expect(nodeTurn.status).toBe("running");
				world.clock.advanceBy(120_000);
				checkCaptainReminders(world.context);
				const scope = `conversation:${reviewer.conversationId}`;
				const notice = () => world.db.sqlite.prepare(`SELECT command.command_id, command.status, command.input_item_id FROM commands command
					JOIN conversation_items item ON item.item_id = command.input_item_id
					WHERE command.queue_scope = ? AND item.text_body LIKE '%K9-NOTE%'`).get(scope) as { command_id: string; status: string; input_item_id: string } | null;
				await waitUntil(() => notice()?.status === "queued", "the reminder notice owed", { timeoutMs: 15_000 });
				const response = postQueueGuideRoute(world.context, { sessionId: world.context.sessionId }, {
					client_command_id: "k9_guide_notice",
					payload: {
						queue_scope: scope,
						target_command_id: notice()!.command_id,
						expected_input_item_id: notice()!.input_item_id,
						expected_turn_id: nodeTurn.turn_id,
						expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
						requested_by: { actor_id: "actor_captain" },
					},
				});
				expect(JSON.stringify(response)).toContain("reminder_notice_held_by_flow");
				expect(notice()?.status).toBe("queued");
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type = 'turn.steer'").get()).toEqual({ n: 0 });
				expect((world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(nodeTurn.turn_id) as { status: string }).status).toBe("running");
			} finally {
				held.release();
				const status = (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
				if (!["succeeded", "failed", "cancelled", "interrupted"].includes(status))
					await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: "k9_guide_cancel", requestedBy: { actorId: "actor_captain" } }).catch(() => undefined);
				await running;
			}
		});
	});
});
