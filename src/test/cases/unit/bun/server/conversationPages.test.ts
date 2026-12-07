import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import {
	type ConversationPageDTO,
	type AppServerContext,
	getConversationPageRoute,
	getConversationTurnPageRoute,
	readConversationPage,
	readElementPage,
	readOperationDetail,
} from "../../../../../server";
import { buildConversationItemDTO } from "../../../../../server/conversations/conversationPages";
import { readConversationTranscriptPageSync, readGraphVersionSync } from "../../../../../storage";
import { readFlowRunOperations } from "../../../../../server/flowRuns/graphAndRunPages";
import { PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS } from "../../../../../server/conversations/inputRequestDtos";
import type { JsonValue } from "../../../../../core";
import {
	closeConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	completeModelCall,
	completeTurnWithAssistantOutput,
	interruptSettledTurnForRecovery,
	markFlowRunRunning,
	startModelCall,
	startInputRequest,
	startNodeRun,
	startToolInvocation,
	startTurn,
	stableJson,
	submitCommand,
} from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { buildConversationTranscript } from "../../../../../webUI/conversations/conversationTranscriptEntries";
import { ConversationPersistedToolInvocationView } from "../../../../../webUI/conversations/conversationFallbackToolRow";
import {
	admitConversationTurn,
	completeAssistantTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { buildPromptAINodeDraftGraph, createRunningGraphNodeFixture } from "../../../../support/harnesses/appServerHarness";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { openIdleWorld, CAPTAIN_HANDLE, addTurn, spawnChild, spawnNotifyChild, endChild, finishTool, finishTurn, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverCaptainSpawnNotices } from "../../../../../execution";
import { terminalizeTurn, applyQueuedCommand, spawnAgentChild } from "../../../../../storage";

describe("delegated result delivery time", () => {
	it.each(["foreground", "background"] as const)("exposes %s from the exact spawn that created the child Turn", async mode => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const parent = addTurn(world, CAPTAIN_HANDLE, `mode-${mode}-parent`);
		spawnChild(world, CAPTAIN_HANDLE, parent, `mode-${mode}-child`, mode);
		const page = await readConversationPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext, `conversation_nimbling_mode-${mode}-child`);
		if (page?.status !== "ok") throw new Error("child page unavailable");
		expect(page.recent_turns[0]?.delegation).toMatchObject({ mode, parent_turn_id: parent });
	});
	it("numbers only actual tasks of the same Nimbling, skipping notice inputs and a retried chat Turn", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const firstParent = addTurn(world, CAPTAIN_HANDLE, "history-first-parent");
		const first = spawnChild(world, CAPTAIN_HANDLE, firstParent, "history-first", "background");
		endChild(world, first.childTurnId); finishTurn(world, firstParent, CAPTAIN_HANDLE.conversationId);
		const nimbling = { actorId: "actor_nimbling_history-first", conversationId: "conversation_nimbling_history-first", teammateId: "" };
		const chat = addTurn(world, nimbling, "history-chat", { parentTurnId: first.childTurnId });
		startModelCall(world.db, { model_call_id: "history-chat-model", turn_id: chat, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
		completeModelCall(world.db, { model_call_id: "history-chat-model", operation_status: "crashed", outcome: "unknown", terminal_at: world.tick() });
		interruptSettledTurnForRecovery(world.db, { turn_id: chat, terminal_at: world.tick() });
		expect(submitCommand(world.db, { command_type: "turn.retry_interrupted", client_command_id: "history-retry", conversation_id: nimbling.conversationId,
			turn_id: chat, server_ids: { turn_id: "history-retry-turn" }, now: world.tick() })).toMatchObject({ kind: "accepted", command: { applied_turn_id: "history-retry-turn" } });
		startTurn(world.db, "history-retry-turn", world.tick()); finishTurn(world, "history-retry-turn", nimbling.conversationId);
		expect(deliverCaptainSpawnNotices(world.db, world.tick())).toEqual([CAPTAIN_HANDLE.conversationId]);
		const notice = world.db.sqlite.prepare(`SELECT command.command_id FROM agent_spawn_deliveries delivery
			JOIN commands command ON command.input_item_id=delivery.item_id WHERE delivery.agent_spawn_id=?`).get(first.agentSpawnId) as { command_id: string };
		const secondParent = "history-second-parent";
		expect(applyQueuedCommand(world.db, notice.command_id, { turn_id: secondParent }, world.tick()).applied_turn_id).toBe(secondParent);
		startTurn(world.db, secondParent, world.tick());
		const other = spawnNotifyChild(world, CAPTAIN_HANDLE, secondParent, "history-other"); endChild(world, other.childTurnId);
		const second = startTool(world, secondParent, "history-second", "tool:agent.spawn", { prompt: "SECOND TASK", mode: "background", target: { kind: "agent", actor_id: nimbling.actorId } });
		expect(spawnAgentChild(world.db, { agent_spawn_id: second, child_actor_id: nimbling.actorId, child_turn_id: "history-second-turn",
			child_input_item_id: "history-second-input", input: { text: "SECOND TASK" }, mode: "background", created_at: world.tick() })).toMatchObject({ kind: "spawned" });
		finishTool(world, second);
		const page = await readConversationPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext, nimbling.conversationId);
		if (page?.status !== "ok") throw new Error("Nimbling page unavailable");
		expect(page.recent_turns.find(turn => turn.turn_id === first.childTurnId)?.delegation).toMatchObject({ task_number: 1 });
		expect(page.recent_turns.find(turn => turn.turn_id === "history-second-turn")?.delegation).toMatchObject({ task_number: 2, previous_task_turn_id: first.childTurnId });
		for (const id of [chat, "history-retry-turn"]) expect(page.recent_turns.find(turn => turn.turn_id === id)?.delegation).toBeUndefined();
	});
	it("keeps the foreground result time equal to the spawn call's end, without a notice delivery", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const parent = addTurn(world, CAPTAIN_HANDLE, "foreground-time-parent");
		const child = spawnChild(world, CAPTAIN_HANDLE, parent, "foreground-time-child", "foreground");
		endChild(world, child.childTurnId);
		const childEnd = world.db.sqlite.prepare("SELECT terminal_at FROM turns WHERE turn_id=?")
			.get(child.childTurnId) as { terminal_at: string };
		finishTool(world, child.agentSpawnId, { kind: "agent.result", text: "child result" });
		const spawnEnd = world.db.sqlite.prepare("SELECT operation_status, terminal_at FROM operations WHERE operation_id=?")
			.get(child.agentSpawnId) as { operation_status: string; terminal_at: string };
		expect(spawnEnd.operation_status).toBe("finished");
		expect(spawnEnd.terminal_at).not.toBe(childEnd.terminal_at);
		expect(world.db.sqlite.prepare("SELECT delivery_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?").all(child.agentSpawnId)).toEqual([]);
		const page = await readConversationPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext, "conversation_nimbling_foreground-time-child");
		if (page?.status !== "ok") throw new Error("child page unavailable");
		expect(page.recent_turns[0]!.delegation?.result_returned_at).toBe(spawnEnd.terminal_at);
	});

	it.each(["accepted", "delivered", "redelivered"] as const)("renders the first real delivery, not background admission (%s)", async stage => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const parent = addTurn(world, CAPTAIN_HANDLE, "delivery-time-parent");
		const child = spawnNotifyChild(world, CAPTAIN_HANDLE, parent, "delivery-time-child");
		const admission = world.db.sqlite.prepare("SELECT operation_status, terminal_at FROM operations WHERE operation_id=?")
			.get(child.agentSpawnId) as { operation_status: string; terminal_at: string };
		expect(admission.operation_status).toBe("finished");
		if (stage !== "accepted") {
			endChild(world, child.childTurnId);
			finishTurn(world, parent, CAPTAIN_HANDLE.conversationId);
			expect(deliverCaptainSpawnNotices(world.db, world.tick())).toEqual([CAPTAIN_HANDLE.conversationId]);
		}
		if (stage === "redelivered") {
			// The first carrier failed before a model answer, so the real dispatcher retries it.
			const command = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id=?")
				.get(`agent_spawn_notice_${child.agentSpawnId}`) as { command_id: string };
			expect(applyQueuedCommand(world.db, command.command_id, { turn_id: "turn_failed_carrier" }, world.tick()).status).toBe("applied");
			startTurn(world.db, "turn_failed_carrier", world.tick());
			terminalizeTurn(world.db, { turn_id: "turn_failed_carrier", status: "failed", terminal_at: world.tick() });
			expect(deliverCaptainSpawnNotices(world.db, world.tick())).toEqual([CAPTAIN_HANDLE.conversationId]);
		}
		const deliveries = world.db.sqlite.prepare("SELECT created_at FROM agent_spawn_deliveries WHERE agent_spawn_id=? ORDER BY delivery_id")
			.all(child.agentSpawnId) as Array<{ created_at: string }>;
		expect(deliveries).toHaveLength(stage === "accepted" ? 0 : stage === "delivered" ? 1 : 2);
		if (deliveries.length) expect(deliveries[0]!.created_at).not.toBe(admission.terminal_at);
		const page = await readConversationPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext, "conversation_nimbling_delivery-time-child");
		if (page?.status !== "ok") throw new Error("child page unavailable");
		const client = new QueryClient();
		try {
			const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConversationView, {
				sessionId: page.session_id, conversation: page, openTab: () => undefined, showComposer: false,
			})));
			const footer = html.match(/class="conversation-delegation-footer"[^>]*>(.*?)<\/div>/s)?.[0];
			expect(footer).toBeDefined();
			if (stage === "accepted") expect(footer).not.toContain("<time");
			else expect(footer).toContain(`dateTime="${deliveries[0]!.created_at}"`);
			expect(page.recent_turns[0]!.delegation?.result_returned_at).toBe(deliveries[0]?.created_at);
		} finally { client.clear(); }
	});
});

describe("Fresh AppServer Conversation page", () => {
	it("surfaces the pending InputNode question of an active FlowRun in the Captain conversation even without a FlowRun card", async () => {
		// A recovery Restart creates a new FlowRun without a Captain Turn; its pending input must remain answerable.
		const { db, context } = await freshConversationContext();
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("input_node", { prompt: "Please choose whether to continue or stop." })
			.end("end")
			.edge("start_input", "start", "input_node")
			.edge("input_end", "input_node", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_restarted_run", graph_snapshot_id: "graph_version_restarted_run",
			graph_json: graphSnapshotDocument(graph), created_at: "2026-10-07T00:00:00.000Z",
		});
		createFlowRun(db, { flow_run_id: "flow_restarted_run", graph_snapshot_id: "graph_version_restarted_run", created_at: "2026-10-07T00:00:01.000Z" });
		markFlowRunRunning(db, "flow_restarted_run", "2026-10-07T00:00:02.000Z");
		createNodeRun(db, { node_run_id: "node_run_restarted_input", flow_run_id: "flow_restarted_run", graph_node_id: "input_node", status: "ready", created_at: "2026-10-07T00:00:03.000Z" });
		startNodeRun(db, "node_run_restarted_input", "2026-10-07T00:00:04.000Z");
		const question = `## Your decision is needed\n\n${"The original words from B.".repeat(600)}`;
		startInputRequest(db, {
			tool_invocation_id: "input_request_restarted_run",
			direct: { node_run_id: "node_run_restarted_input", input: { prompt: question, answer_label: "User decision" } },
			created_at: "2026-10-07T00:00:05.000Z",
		});

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.pending_input_requests).toEqual([
			expect.objectContaining({
				input_request_id: "input_request_restarted_run", source_kind: "flow_run", status: "pending",
				prompt_preview: expect.objectContaining({ text: question, truncated: false }),
				answer_label: "User decision",
			}),
		]);
		// The question and its answer box render at the end of the Captain transcript, above the composer.
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
			sessionId: context.sessionId, conversation: page, openTab: () => undefined, showComposer: false,
		})));
		expect(html).toContain("Input needed");
		expect(html).toContain("The original words from B.");
		// An InputNode has no model behind it: the card says the text is passed on as written.
		expect(html).toContain("It becomes this node&#x27;s result and is passed on as written");
	});

	it("shows a node-owned Turn's own question complete and as Markdown, naming the asking node without a link to the page already open", async () => {
		// Node-owned questions must retain complete Markdown and explain that the agent can ask follow-up questions.
		const { db, context } = await freshConversationContext();
		context.projectRoot = db.session.project_root;
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_own_question", flowRunId: "flow_own_question",
			nodeRunId: "node_own_question", graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Review the ledger."),
		});
		createAINodeTurn(db, {
			node_run_id: "node_own_question", prompt: "Review the ledger.",
			conversation_id: "conversation_own_question", input_item_id: "input_own_question",
			turn_id: "turn_own_question", created_at: "2026-10-19T00:00:01.000Z",
		});
		const question = `## Automatic edits stopped; choose the next step\n\nReason for stopping: **BLOCKED**。\nCurrent section: S02.\n\n${"- Option description.\n".repeat(400)}`;
		expect(question.length).toBeGreaterThan(3000);
		startModelCall(db, { model_call_id: "model_own_question", turn_id: "turn_own_question",
			provider_id: "fixture", model_id: "deterministic", created_at: "2026-10-19T00:00:02.000Z" });
		completeModelCall(db, { model_call_id: "model_own_question", responses: [{
			item_id: "item_own_question_call", item_kind: "tool_call",
			json_body: { model_tool_call_id: "call_own_question", tool_id: "tool:user.input_request",
				arguments_json: { prompt: question, answer_label: "Action after this Run ends" } },
		}], terminal_at: "2026-10-19T00:00:03.000Z" });
		startInputRequest(db, {
			tool_invocation_id: "input_request_own_question",
			source: { model_call_id: "model_own_question", tool_call_item_id: "item_own_question_call" },
			created_at: "2026-10-19T00:00:04.000Z",
		});

		const page = await readConversationPage(context, "conversation_own_question");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.recent_turns[0]?.node_ref).toMatchObject({ graph_name: readGraphVersionSync(db, "snapshot_own_question")!.name });
		expect(page.pending_input_requests).toEqual([
			expect.objectContaining({
				input_request_id: "input_request_own_question", source_kind: "conversation", status: "pending",
				prompt_preview: { text: question, truncated: false, omitted_chars: 0, max_chars: question.length },
				answer_label: "Action after this Run ends",
				asked_by: expect.objectContaining({
					kind: "ai_node", graph_node_id: "ai_complete", node_label: "AppServer runtime AINode",
					node_run_id: "node_own_question", flow_run_id: "flow_own_question",
					graph_version_id: "snapshot_own_question", conversation_id: "conversation_own_question",
				}),
			}),
		]);
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
			sessionId: context.sessionId, conversation: page, openTab: () => undefined, showComposer: false,
		})));
		const form = html.slice(html.indexOf("conversation-input-form"));
		expect(form).toContain("<h2");
		expect(form).toContain("Automatic edits stopped; choose the next step");
		expect(form).not.toContain("## Automatic edits");
		expect(form).toContain('data-streamdown="strong">BLOCKED</span>');
		expect(form.match(/Option description./g)?.length).toBe(400);
		// Its own page: "Input needed", no "<node> asks", no link to the page already open.
		expect(form).toContain('data-own-page="true"');
		expect(form).toContain(">Input needed</span>");
		expect(form).not.toContain(" asks</span>");
		expect(form).not.toContain("Open conversation");
		expect(form).toContain("Your reply goes back to this agent as the answer. You can ask a question first");
	});

	it("shows an answered questionnaire by its question ids, each header and answer as written", async () => {
		const { db, context } = await freshConversationContext();
		context.projectRoot = db.session.project_root;
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_answered_questionnaire", flowRunId: "flow_answered_questionnaire",
			nodeRunId: "node_answered_questionnaire", graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Pick the release plan."),
		});
		createAINodeTurn(db, {
			node_run_id: "node_answered_questionnaire", prompt: "Pick the release plan.",
			conversation_id: "conversation_answered_questionnaire", input_item_id: "input_answered_questionnaire",
			turn_id: "turn_answered_questionnaire", created_at: "2026-10-19T00:00:01.000Z",
		});
		// Question ids are the model's own keys; headers and answers are shown as written.
		const questions = [
			{ id: "token", header: "Plan", question: "Which plan?", options: [
				{ label: "A", description: "Ship now." }, { label: "B", description: "Wait a week." }] },
			{ id: "plan", header: "token=abc", question: "Anything else?", options: [
				{ label: "No", description: "Nothing to add." }, { label: "Yes", description: "Something to add." }] },
		];
		startModelCall(db, { model_call_id: "model_answered_questionnaire", turn_id: "turn_answered_questionnaire",
			provider_id: "fixture", model_id: "deterministic", created_at: "2026-10-19T00:00:02.000Z" });
		completeModelCall(db, { model_call_id: "model_answered_questionnaire", responses: [{
			item_id: "item_answered_questionnaire_call", item_kind: "tool_call",
			json_body: { model_tool_call_id: "call_answered_questionnaire", tool_id: "tool:user.input_request", arguments_json: { questions } },
		}], terminal_at: "2026-10-19T00:00:03.000Z" });
		startInputRequest(db, {
			tool_invocation_id: "input_request_answered_questionnaire",
			source: { model_call_id: "model_answered_questionnaire", tool_call_item_id: "item_answered_questionnaire_call" },
			created_at: "2026-10-19T00:00:04.000Z",
		});
		expect(submitCommand(db, {
			command_type: "input.answer", input_request_id: "input_request_answered_questionnaire", client_command_id: "client_answered_questionnaire",
			answer: { answers: { token: { answers: ["A"] }, plan: { answers: ["Ship it; password=FAKE_OTHER_VALUE"] } } },
			server_ids: { command_id: "command_answered_questionnaire" }, now: "2026-10-19T00:00:05.000Z",
		})).toMatchObject({ kind: "accepted" });
		const page = await readConversationPage(context, "conversation_answered_questionnaire");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		const answer = page.recent_turns.flatMap((turn) => turn.items)
			.find((item) => item.item_kind === "tool_result" && item.tool?.tool_id === "tool:user.input_request")?.tool?.input_request?.answer;
		expect(answer).toBe("Plan: A\ntoken=abc: Ship it; password=FAKE_OTHER_VALUE");
	});

	it("marks the chosen options of an answered questionnaire only where the answer names exactly one option", async () => {
		const answerQuestionnaire = async (name: string, questions: JsonValue, answer: JsonValue) => {
			const { db, context } = await freshConversationContext();
			context.projectRoot = db.session.project_root;
			await createRunningGraphNodeFixture(db, {
				graphVersionId: `snapshot_${name}`, flowRunId: `flow_${name}`, nodeRunId: `node_${name}`, graphNodeId: "ai_complete",
				draft: buildPromptAINodeDraftGraph("Pick the release plan."),
			});
			createAINodeTurn(db, {
				node_run_id: `node_${name}`, prompt: "Pick the release plan.", conversation_id: `conversation_${name}`,
				input_item_id: `input_${name}`, turn_id: `turn_${name}`, created_at: "2026-10-30T00:00:01.000Z",
			});
			startModelCall(db, { model_call_id: `model_${name}`, turn_id: `turn_${name}`,
				provider_id: "fixture", model_id: "deterministic", created_at: "2026-10-30T00:00:02.000Z" });
			completeModelCall(db, { model_call_id: `model_${name}`, responses: [{
				item_id: `item_${name}_call`, item_kind: "tool_call",
				json_body: { model_tool_call_id: `call_${name}`, tool_id: "tool:user.input_request", arguments_json: { questions } },
			}], terminal_at: "2026-10-30T00:00:03.000Z" });
			startInputRequest(db, {
				tool_invocation_id: `input_request_${name}`,
				source: { model_call_id: `model_${name}`, tool_call_item_id: `item_${name}_call` },
				created_at: "2026-10-30T00:00:04.000Z",
			});
			expect(submitCommand(db, {
				command_type: "input.answer", input_request_id: `input_request_${name}`, client_command_id: `client_${name}`,
				answer, server_ids: { command_id: `command_${name}` }, now: "2026-10-30T00:00:05.000Z",
			})).toMatchObject({ kind: "accepted" });
			const page = await readConversationPage(context, `conversation_${name}`);
			if (page?.status !== "ok") throw new Error("expected Conversation page");
			const items = page.recent_turns.flatMap((turn) => turn.items).filter((item) => item.tool?.tool_id === "tool:user.input_request");
			const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
				sessionId: context.sessionId, conversation: page, openTab: () => undefined, showComposer: false,
			})));
			return { call: items.find((item) => item.item_kind === "tool_call")?.tool?.input_request,
				result: items.find((item) => item.item_kind === "tool_result")?.tool?.input_request, html };
		};
		const questions = [
			{ id: "plan", header: "Plan", question: "Which plan?", options: [
				{ label: "A", description: "Ship now." }, { label: "B", description: "Wait a week." }] },
			// Two options share a label: an answer "Same" cannot say which one was meant.
			{ id: "twin", header: "Twin", question: "Which twin?", options: [
				{ label: "Same", description: "The first." }, { label: "Same", description: "The second." }, { label: "Neither", description: "Neither twin." }] },
			// Text typed under Other that equals a label is the same answer as picking it; other text matches nothing.
			{ id: "note", header: "Note", question: "Anything else?", options: [
				{ label: "No", description: "Nothing to add." }, { label: "Yes", description: "Something to add." }] },
		];
		const choices = await answerQuestionnaire("choices", questions,
			{ answers: { plan: { answers: ["B"] }, twin: { answers: ["Same"] }, note: { answers: ["Yes", "Ship on Friday."] } } });
		// The call item keeps its Markdown question; only the result carries the marked questionnaire.
		expect(choices.call?.questionnaire).toBeUndefined();
		expect(choices.result?.answer).toBe("Plan: B\nTwin: Same\nNote: Yes; Ship on Friday.");
		expect(choices.result?.questionnaire).toEqual({
			answer_form: "choices",
			questions: [
				{ id: "plan", header: "Plan", question: "Which plan?", options: [
					{ label: "A", description: "Ship now.", chosen: false }, { label: "B", description: "Wait a week.", chosen: true }],
					other_answers: [], ambiguous_answers: [] },
				{ id: "twin", header: "Twin", question: "Which twin?", options: [
					{ label: "Same", description: "The first.", chosen: false }, { label: "Same", description: "The second.", chosen: false },
					{ label: "Neither", description: "Neither twin.", chosen: false }],
					other_answers: [], ambiguous_answers: ["Same"] },
				{ id: "note", header: "Note", question: "Anything else?", options: [
					{ label: "No", description: "Nothing to add.", chosen: false }, { label: "Yes", description: "Something to add.", chosen: true }],
					other_answers: ["Ship on Friday."], ambiguous_answers: [] },
			],
		});
		const exchange = choices.html.slice(choices.html.indexOf('class="conversation-input-exchange"'));
		expect(exchange).toContain('class="answered-questionnaire" data-answer-form="choices"');
		expect(exchange.match(/data-chosen="true"/g)).toHaveLength(3);
		expect(exchange).toContain('data-chosen="unresolved"><span class="answered-questionnaire-label">Same</span>');
		expect(exchange).toContain('<span class="answered-questionnaire-label">Other</span><span class="answered-questionnaire-pick">Your answer</span><div class="answered-questionnaire-text">Ship on Friday.</div>');
		expect(exchange).toContain('data-chosen="true"><span class="answered-questionnaire-label">B</span><span class="answered-questionnaire-pick">Your answer</span>');
		expect(exchange).toContain("Your answer · ");

		// A reply typed for the whole questionnaire (a message from the composer) marks no option, even one equal to a label.
		const typed = await answerQuestionnaire("typed", questions.slice(0, 1), "B");
		expect(typed.result?.answer).toBe("B");
		expect(typed.result?.questionnaire).toEqual({
			answer_form: "text",
			questions: [{ id: "plan", header: "Plan", question: "Which plan?", options: [
				{ label: "A", description: "Ship now.", chosen: false }, { label: "B", description: "Wait a week.", chosen: false }],
				other_answers: [], ambiguous_answers: [] }],
		});
		expect(typed.html).toContain('data-answer-form="text"');
		expect(typed.html).not.toContain('data-chosen="true"');
		expect(typed.html).toContain('<p class="conversation-input-answer-text">B</p>');
	});

	it("keeps an answered question in the transcript as the agent's question and the person's answer", async () => {
		// Answered exchanges remain visible when a later question is added.
		const { db, context } = await freshConversationContext();
		context.projectRoot = db.session.project_root;
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_answered_question", flowRunId: "flow_answered_question",
			nodeRunId: "node_answered_question", graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Review the ledger."),
		});
		createAINodeTurn(db, {
			node_run_id: "node_answered_question", prompt: "Review the ledger.",
			conversation_id: "conversation_answered_question", input_item_id: "input_answered_question",
			turn_id: "turn_answered_question", created_at: "2026-10-19T00:00:01.000Z",
		});
		const question = "The issue is in the **store_recipe (Recipe handoff accounting) node**.\n\nThe synthetic credential fixture /Users/example/secret-notes/hidden.txt contains password=FAKE_QUESTION_VALUE.\nShould Captain fix only this issue after completion?";
		const answerText = "store_recipe (Recipe handoff accounting). Which node is it, and what are its name, description and type?\ntoken=FAKE_ANSWER_VALUE\n";
		startModelCall(db, { model_call_id: "model_answered_question", turn_id: "turn_answered_question",
			provider_id: "fixture", model_id: "deterministic", created_at: "2026-10-19T00:00:02.000Z" });
		completeModelCall(db, { model_call_id: "model_answered_question", responses: [{
			item_id: "item_answered_question_call", item_kind: "tool_call",
			json_body: { model_tool_call_id: "call_answered_question", tool_id: "tool:user.input_request",
				arguments_json: { prompt: question, answer_label: "Follow-up decision token=FAKE_LABEL_VALUE" } },
		}], terminal_at: "2026-10-19T00:00:03.000Z" });
		startInputRequest(db, {
			tool_invocation_id: "input_request_answered_question",
			source: { model_call_id: "model_answered_question", tool_call_item_id: "item_answered_question_call" },
			created_at: "2026-10-19T00:00:04.000Z",
		});
		expect(submitCommand(db, {
			command_type: "input.answer", input_request_id: "input_request_answered_question", client_command_id: "client_answered_question",
			answer: answerText, server_ids: { command_id: "command_answered_question" }, now: "2026-10-19T00:00:05.000Z",
		})).toMatchObject({ kind: "accepted" });

		// Captain's own question in the Captain conversation, answered with a JSON object (the codec shows it as normalized JSON).
		const captainTurnId = admitConversationTurn(db, {
			commandId: "command_answered_object", itemId: "item_answered_object_input", turnId: "turn_answered_object",
			text: "Ask me for the deployment parameters", at: "2026-10-19T00:00:06.000Z",
		});
		startTurn(db, captainTurnId, "2026-10-19T00:00:06.500Z");
		startModelCall(db, { model_call_id: "model_answered_object", turn_id: captainTurnId,
			provider_id: "fixture", model_id: "deterministic", created_at: "2026-10-19T00:00:07.000Z" });
		completeModelCall(db, { model_call_id: "model_answered_object", responses: [{
			item_id: "item_answered_object_call", item_kind: "tool_call",
			json_body: { model_tool_call_id: "call_answered_object", tool_id: "tool:user.input_request",
				arguments_json: { prompt: "Please provide deployment parameters.", answer_label: "Parameters" } },
		}], terminal_at: "2026-10-19T00:00:07.500Z" });
		startInputRequest(db, {
			tool_invocation_id: "input_request_answered_object",
			source: { model_call_id: "model_answered_object", tool_call_item_id: "item_answered_object_call" },
			created_at: "2026-10-19T00:00:08.000Z",
		});
		// The detail page may trim a JSON answer (16,000-char strings, 200 items, depth 6, 512-char keys);
		// the transcript must keep the whole answer as written.
		const longKey = `${"k".repeat(600)}TAIL`;
		const objectAnswer = {
			password: "FAKE_REVIEW_VALUE", safe: "ok", replicas: 2,
			note: `${"x".repeat(17_000)}TAIL`,
			items: Array.from({ length: 201 }, (_, index) => index),
			fields: Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`field_${String(index).padStart(3, "0")}`, index])),
			deep: { a: { b: { c: { d: { e: { f: { g: "SAFE_DEEP_TAIL" } } } } } } },
			[longKey]: 42,
		};
		expect(submitCommand(db, {
			command_type: "input.answer", input_request_id: "input_request_answered_object", client_command_id: "client_answered_object_answer",
			answer: objectAnswer, server_ids: { command_id: "command_answered_object_answer" }, now: "2026-10-19T00:00:09.000Z",
		})).toMatchObject({ kind: "accepted" });

		const page = await readConversationPage(context, "conversation_answered_question");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.pending_input_requests).toEqual([]);
		const items = page.recent_turns.flatMap((turn) => turn.items).filter((item) => item.tool?.tool_id === "tool:user.input_request");
		// Whole text, exactly as written: paths and credential-shaped values included.
		expect(items.map((item) => [item.item_kind, item.tool?.input_request])).toEqual([
			["tool_call", { prompt: question, answer_label: "Follow-up decision token=FAKE_LABEL_VALUE" }],
			["tool_result", { answer: answerText }],
		]);
		const captainPage = await readConversationPage(context, "conversation_captain");
		if (captainPage?.status !== "ok") throw new Error("expected Captain page");
		expect(captainPage.pending_input_requests).toEqual([]);
		const captainItems = captainPage.recent_turns.flatMap((turn) => turn.items).filter((item) => item.tool?.tool_id === "tool:user.input_request");
		expect(captainItems.map((item) => [item.item_kind, item.tool?.input_request])).toEqual([
			["tool_call", { prompt: "Please provide deployment parameters.", answer_label: "Parameters" }],
			["tool_result", { answer: stableJson(objectAnswer) }],
		]);
		expect(captainItems[1]?.tool?.input_request?.answer).toContain(`${"x".repeat(17_000)}TAIL`);
		expect(captainItems[1]?.tool?.input_request?.answer).toContain("SAFE_DEEP_TAIL");
		expect(captainItems[1]?.tool?.input_request?.answer).toContain(`"${longKey}":42`);
		expect(captainItems[1]?.tool?.input_request?.answer).toContain('"field_200":200');
		expect(captainItems[1]?.tool?.input_request?.answer).not.toContain("omitted");
		const captainHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
			sessionId: context.sessionId, conversation: captainPage, openTab: () => undefined, showComposer: false,
		})));
		expect(captainHtml).toContain("Question · Parameters");
		expect(captainHtml).toContain("&quot;safe&quot;:&quot;ok&quot;");
		expect(captainHtml).toContain("&quot;password&quot;:&quot;FAKE_REVIEW_VALUE&quot;");
		expect(captainHtml).not.toContain("conversation-input-form");
		const detail = await readOperationDetail(context, "input_request_answered_question");
		if (detail.status !== "ok" || detail.view.kind !== "input" || detail.view.request_state === "not_created") throw new Error("expected created input detail");
		// The transcript and the operation detail agree on the question and label.
		expect(detail.view.question).toBe(items[0]?.tool?.input_request?.prompt);
		expect(detail.view.answer_label).toBe(items[0]?.tool?.input_request?.answer_label);
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
			sessionId: context.sessionId, conversation: page, openTab: () => undefined, showComposer: false,
		})));
		expect(html).not.toContain("conversation-input-form");
		expect(html).not.toContain("Input needed");
		const exchange = html.slice(html.indexOf('class="conversation-input-exchange"'));
		expect(exchange).toContain('data-input-status="answered"');
		expect(exchange).toContain("Question · Follow-up decision");
		expect(exchange).toContain('data-streamdown="strong">store_recipe (Recipe handoff accounting) node</span>');
		expect(exchange).toContain("Your answer · ");
		expect(exchange).toContain("conversation-turn user conversation-input-answer");
		expect(exchange).toContain("store_recipe (Recipe handoff accounting). Which node is it, and what are its name, description and type?");
		for (const written of ["FAKE_QUESTION_VALUE", "FAKE_LABEL_VALUE", "FAKE_ANSWER_VALUE", "/Users/example/secret-notes"]) {
			expect(html).toContain(written);
		}
	});

	it.each(["tool:search.grep", "tool:search.glob", "tool:shell.exec"])("presents zero-result %s as Empty without changing successful execution", async (toolId) => {
		const {db, context} = await freshConversationContext();
		const turnId = admitConversationTurn(db, {commandId: "command_empty", itemId: "input_empty", turnId: "turn_empty", text: "Search", at: "2026-09-23T00:00:00Z"});
		startTurn(db, turnId);
		startModelCall(db, {model_call_id: "model_empty", turn_id: turnId, provider_id: "fixture", model_id: "deterministic"});
		completeModelCall(db, {model_call_id: "model_empty", responses: [{item_id: "call_empty", item_kind: "tool_call", json_body: {model_tool_call_id: "native_empty", tool_id: toolId, arguments_json: {query: "absent", pattern: "absent*", command: "rg absent"}}}]});
		startToolInvocation(db, {tool_invocation_id: "operation_empty", tool_id: toolId, source: {model_call_id: "model_empty", tool_call_item_id: "call_empty"}});
		completeTestModelToolInvocation(db, {tool_invocation_id: "operation_empty", result_item_id: "result_empty", outcome: "success", tool_result: {ok: true, summary: "No matches", structured: {match_count: 0, truncated: false, returned_matches: [], returned_paths: [], ...(toolId === "tool:shell.exec" ? {search_outcome: "empty", mode: "foreground", exit_code: 1, stdout_preview: "", stderr_preview: "", timed_out: false} : {})}}});
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing conversation fixture");
		const sourceItem = page.recent_turns[0]?.items.find(item => item.item_kind === "tool_call");
		const resultItem = page.recent_turns[0]?.items.find(item => item.item_kind === "tool_result");
		if (!sourceItem || !resultItem) throw new Error("Missing actual tool items");
		expect(resultItem.tool).toMatchObject({outcome: "success", empty_result: true});
		for (const operation of [undefined, resultItem.tool?.operation]) {
			const html = renderToStaticMarkup(createElement(ConversationToolInvocationRow, {sessionId: context.sessionId, sourceItem, resultItem, operation}));
			expect(html).toContain(">Empty</span>");
			expect(html).toContain('data-tool-outcome="success"');
			expect(html).not.toContain('tool-result fail');
		}
		const detail = await readOperationDetail(context, "operation_empty");
		expect(detail).toMatchObject({status: "ok", operation: {outcome: "success"}, view: {empty_result: true}});
	});
	it("maps full ordinary Item bodies without legacy transcript sections", async () => {
		const { db, context } = await freshConversationContext({
			title: "Exact Captain title",
		});
		const secretTail = "private-tail-must-not-leak";
		const longResponse = `${"visible ".repeat(3_000)}${secretTail}`;
		const turnId = admitConversationTurn(db, {
			commandId: "command_applied",
			itemId: "input_applied",
			turnId: "turn_applied",
			text: "Run the request",
			at: "2026-09-02T02:00:01.000Z",
		});
		completeAssistantTurn(db, {
			turnId,
			modelCallId: "model_applied",
			itemId: "output_applied",
			text: longResponse,
			startedAt: "2026-09-02T02:00:02.000Z",
			completedAt: "2026-09-02T02:00:03.000Z",
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_queued",
				command_type: "captain.send_message",
				conversation_id: "conversation_captain",
				input: { text: "Queued after transcript" },
				server_ids: {
					command_id: "command_queued",
					input_item_id: "input_queued",
				},
				now: "2026-09-02T02:00:04.000Z",
			}),
		).toMatchObject({ kind: "accepted", command: { status: "queued" } });

		const page = await readConversationPage(context, "conversation_captain");
		expect(page).toMatchObject({
			status: "ok",
			kind: "conversation",
			session_id: "session_test",
			conversation_id: "conversation_captain",
			title: "Exact Captain title",
			conversation_status: "open",
			conversation: {
				owner: {
					kind: "actor",
					actor_id: "actor_captain",
					actor_kind: "captain",
				},
			},
			recent_turns: [
				{
					turn_id: "turn_applied",
					turn_ordinal: 1,
					status: "completed",
					input_item: {
						item_id: "input_applied",
						accepted_command_id: "command_applied",
						item_kind: "user_input",
						body: { kind: "text", text: "Run the request" },
					},
					items: [
						{
							item_id: "output_applied",
							item_kind: "assistant_output",
							producer_turn_id: "turn_applied",
							body: {
								kind: "text",
								text: longResponse,
								truncated: false,
								omitted_chars: 0,
								max_chars: longResponse.length,
							},
						},
					],
				},
			],
			queued_inputs: [
				{
					command_id: "command_queued",
					queue_position: 1,
					item: {
						item_id: "input_queued",
						accepted_command_id: "command_queued",
						body: { kind: "text", text: "Queued after transcript" },
					},
				},
			],
			limits: {
				turns: 40,
				queued_inputs: 40,
				item_preview_chars: 16_384,
			},
		});
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		const publicJson = JSON.stringify(page);
		expect(publicJson).toContain(secretTail);
		expect(publicJson.match(/Run the request/g)).toHaveLength(1);
		expect(publicJson.match(/Queued after transcript/g)).toHaveLength(1);
		for (const removed of [
			"recent_messages",
			"pending_waits",
			"child_turn_queue_items",
			"accepted_result_handoffs",
			"projection_health",
			"active_turn_id",
			"last_event_seq",
		]) {
			expect(page).not.toHaveProperty(removed);
		}
	});

	it("preserves greater-than-90k Markdown bodies through storage, DTO and Web rendering", async () => {
		const { db, context } = await freshConversationContext();
		const userTerminal = "USER_MARKDOWN_TERMINAL_5f82";
		const assistantTerminal = "ASSISTANT_MARKDOWN_TERMINAL_9a31";
		const userText = `# User source\n\n${"u".repeat(90_001)}\n\n**user markdown marker**\n\n${userTerminal}`;
		const assistantText = `## Assistant source\n\n${"a".repeat(90_001)}\n\nassistant \`source\` marker\n\n${assistantTerminal}`;
		expect(userText.length).toBeGreaterThan(90_000);
		expect(assistantText.length).toBeGreaterThan(90_000);
		const turnId = admitConversationTurn(db, {
			commandId: "command_long_markdown",
			itemId: "input_long_markdown",
			turnId: "turn_long_markdown",
			text: userText,
			at: "2026-09-02T02:10:01.000Z",
		});
		completeAssistantTurn(db, {
			turnId,
			modelCallId: "model_long_markdown",
			itemId: "output_long_markdown",
			text: assistantText,
			startedAt: "2026-09-02T02:10:02.000Z",
			completedAt: "2026-09-02T02:10:03.000Z",
		});
		closeConversation(db, "conversation_captain", "2026-09-02T02:10:04.000Z");

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.recent_turns[0]?.input_item?.body).toMatchObject({
			kind: "text",
			text: userText,
			truncated: false,
		});
		expect(page.recent_turns[0]?.items[0]?.body).toMatchObject({
			kind: "text",
			text: assistantText,
			truncated: false,
		});
		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: context.sessionId,
					conversation: page,
					openTab: () => undefined,
					showComposer: false,
				}),
			),
		);
		expect(html).toContain(userTerminal);
		expect(html).toContain(assistantTerminal);
		expect(html).toContain('data-streamdown="heading-1"');
		expect(html).toContain('data-streamdown="heading-2"');
		expect(html).not.toContain("characters omitted");
	});

	it("renders one compact bounded Tool row for one real failed ToolInvocation", async () => {
		const { db, context } = await freshConversationContext();
		context.projectRoot = db.session.project_root;
		const apiKeySecret = "TOOL_API_KEY_VALUE";
		const authorizationSecret = "TOOL_BEARER_VALUE";
		const urlSecret = "TOOL_URL_TOKEN_VALUE";
		const privatePath = `${db.session.project_root}/private/tool-secret.txt`;
		const turnId = admitConversationTurn(db, {
			commandId: "command_tool_presentation",
			itemId: "input_tool_presentation",
			turnId: "turn_tool_presentation",
			text: "Inspect the file",
			at: "2026-09-02T02:20:01.000Z",
		});
		startTurn(db, turnId, "2026-09-02T02:20:02.000Z");
		startModelCall(db, {
			model_call_id: "model_tool_presentation",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: "2026-09-02T02:20:02.100Z",
		});
		completeModelCall(db, {
			model_call_id: "model_tool_presentation",
			responses: [
				{
					item_id: "item_tool_call_presentation",
					item_kind: "tool_call",
					json_body: {
						tool_call_id: "item_tool_call_presentation", tool_id: "tool:file.read",
						arguments_json: {
						path: privatePath,
						api_key: apiKeySecret,
						headers: { authorization: `Bearer ${authorizationSecret}` },
						url: `https://user:pass@example.test/read?token=${urlSecret}`,
						records: Array.from({ length: 8 }, (_, index) => ({
							index,
							value: `record-${index}`,
						})),
						detail: `${"i".repeat(5_000)}TOOL_INPUT_TAIL_MUST_BE_BOUNDED`,
						},
					},
				},
			],
			terminal_at: "2026-09-02T02:20:03.000Z",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_presentation",
			tool_id: "tool:file.read",
			source: {
				model_call_id: "model_tool_presentation",
				tool_call_item_id: "item_tool_call_presentation",
			},
			created_at: "2026-09-02T02:20:04.000Z",
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(
				tx,
				"tool_invocation_presentation",
				"2026-09-02T02:20:05.000Z",
			),
		);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "tool_invocation_presentation",
			result_item_id: "item_tool_result_presentation",
			tool_result: {
				ok: false,
				summary: "RESULT_ERROR_SENTINEL",
				modelText: "RESULT_ERROR_SENTINEL",
				structured: {
					error: "RESULT_ERROR_SENTINEL",
					detail: `${"r".repeat(5_000)}TOOL_RESULT_TAIL_MUST_BE_BOUNDED`,
				},
				error: {
					code: "failure",
					message: "RESULT_ERROR_SENTINEL",
					retryable: false,
				},
			},
			outcome: "failure",
			terminal_at: "2026-09-02T02:20:06.000Z",
		});
		startTurn(db, turnId, "2026-09-02T02:20:07.000Z");
		startModelCall(db, {
			model_call_id: "model_tool_final",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: "2026-09-02T02:20:08.000Z",
		});
		completeModelCall(db, {
			model_call_id: "model_tool_final",
			responses: [
				{
					item_id: "item_tool_final",
					item_kind: "assistant_output",
					text_body: "The file read failed safely.",
				},
			],
			terminal_at: "2026-09-02T02:20:09.000Z",
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: turnId,
			status: "completed",
			assistant: {
				conversation_id: "conversation_captain",
				text: "The file read failed safely.",
				model_call_id: "model_tool_final",
			},
			terminal_at: "2026-09-02T02:20:10.000Z",
		});
		closeConversation(db, "conversation_captain", "2026-09-02T02:20:11.000Z");

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(
			page.recent_turns[0]?.items.filter((item) => item.tool),
		).toHaveLength(2);
		const serializedPage = JSON.stringify(page);
		// The compact page carries no tool detail; the detail itself shows the arguments as recorded.
		expect(serializedPage).not.toContain(apiKeySecret);
		expect(page.recent_turns[0]?.items.filter((item) => item.tool).every((item) => item.tool?.detail === undefined)).toBe(true);
		expect(serializedPage).toContain("private/tool-secret.txt");
		expect(
			page.recent_turns[0]?.items.every(
				(item) => !item.tool || item.body.kind === "none",
			),
		).toBe(true);
		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: context.sessionId,
					conversation: page,
					openTab: () => undefined,
					showComposer: false,
				}),
			),
		);
		expect(html.match(/data-tool-invocation-id=/g)).toHaveLength(1);
		expect(html).toContain('aria-label="Expand Read file"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain("private/tool-secret.txt");
		expect(html.match(/>failure</g)).toHaveLength(1);
		expect(html).not.toContain("transcript-tool-detail");
		expect(html).not.toContain("Open details");
		expect(page.recent_turns[0]?.items.find((item) => item.item_kind === "tool_call")?.tool?.detail_availability).toBe("available");
		expect(html).not.toContain("TOOL_INPUT_TAIL_MUST_BE_BOUNDED");
		expect(html).not.toContain('data-item-kind="tool_result"');
		expect(html).not.toContain("Tool result");

		// The persisted fallback still provides readable, bounded content when
		// the caller has no typed operation, using the same real invocation.
		const fallbackItems = readConversationTranscriptPageSync(db, "conversation_captain")?.turns[0]?.produced_items.map((item) => buildConversationItemDTO(context, item)) ?? [];
		const sourceItem = fallbackItems.find((item) => item.item_kind === "tool_call");
		const resultItem = fallbackItems.find((item) => item.item_kind === "tool_result");
		expect(JSON.stringify(fallbackItems)).not.toContain("[redacted]");
		for (const recorded of [apiKeySecret, authorizationSecret, urlSecret, privatePath]) expect(JSON.stringify(fallbackItems)).toContain(recorded);
		if (!sourceItem || !resultItem) throw new Error("Expected tool pair");
		const fallbackHtml = renderToStaticMarkup(
			createElement(ConversationPersistedToolInvocationView, {
				expanded: true,
				sessionId: context.sessionId,
				sourceItem,
				resultItem,
				openTab: () => undefined,
			}),
		);
		expect(fallbackHtml.match(/data-tool-invocation-id=/g)).toHaveLength(1);
		expect(fallbackHtml.match(/>failure</g)).toHaveLength(1);
		expect(fallbackHtml).toContain("error: code: failure");
		expect(fallbackHtml).toContain("message: RESULT_ERROR_SENTINEL");
		expect(fallbackHtml).not.toContain("&quot;code&quot;:");
		expect(fallbackHtml).toMatch(/Additional tool detail omitted \(\d+ records\)/);
		expect(fallbackHtml).toContain("characters omitted");
		expect(fallbackHtml).toContain("Open details");
		expect(fallbackHtml).not.toContain("TOOL_INPUT_TAIL_MUST_BE_BOUNDED");
		expect(fallbackHtml).not.toContain('data-item-kind="tool_result"');
		expect(fallbackHtml).not.toContain("Tool result");
	});

	it("keeps exact typed Captain and old AINode tools outside the recent FlowRun operation window", async () => {
		const { db, context } = await freshConversationContext();
		context.projectRoot = db.session.project_root;
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_historical_tools", flowRunId: "flow_historical_tools",
			nodeRunId: "node_historical_tools", graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Write the result."),
		});
		createAINodeTurn(db, {
			node_run_id: "node_historical_tools", prompt: "Write the result.",
			conversation_id: "conversation_historical_tools", input_item_id: "input_historical_tools",
			turn_id: "turn_historical_tools", created_at: "2026-09-03T00:00:01.000Z",
		});
		let tick = 2;
		const now = () => new Date(Date.UTC(2026, 8, 3, 0, 0, tick++)).toISOString();
		const toolTurn = (turnId: string, conversationId: string, tag: string, toolId: string, args: JsonValue) => {
			if (conversationId === "conversation_captain") startTurn(db, turnId, now());
			startModelCall(db, { model_call_id: `model_${tag}`, turn_id: turnId,
				provider_id: "fixture", model_id: "deterministic", created_at: now() });
			completeModelCall(db, { model_call_id: `model_${tag}`, responses: [{
				item_id: `call_${tag}`, item_kind: "tool_call",
				json_body: { tool_call_id: `call_${tag}`, tool_id: toolId, arguments_json: args },
			}], terminal_at: now() });
			startToolInvocation(db, { tool_invocation_id: `tool_${tag}`, tool_id: toolId,
				source: { model_call_id: `model_${tag}`, tool_call_item_id: `call_${tag}` }, created_at: now() });
			completeTestModelToolInvocation(db, { tool_invocation_id: `tool_${tag}`, result_item_id: `result_${tag}`,
				tool_result: { ok: true, summary: "Completed", modelText: "Completed" },
				outcome: "success", terminal_at: now() });
			if (conversationId === "conversation_captain") completeAssistantTurn(db, { conversationId, turnId, modelCallId: `final_model_${tag}`,
				itemId: `final_${tag}`, text: "Done.", startedAt: now(), completedAt: now() });
		};
		toolTurn("turn_historical_tools", "conversation_historical_tools", "historical_file", "tool:file.write",
			{ path: `${db.session.project_root}/result.py`, content: "print(1)" });
		for (let index = 0; index < 21; index++) {
			const tag = `later_${index}`;
			const turnId = admitConversationTurn(db, { commandId: `command_${tag}`, itemId: `input_${tag}`,
				turnId: `turn_${tag}`, text: "Check the result.", at: now() });
			toolTurn(turnId, "conversation_captain", tag, "tool:shell.exec", { command: "python3 result.py" });
		}
		const windowBefore = await readFlowRunOperations(context, "flow_historical_tools");
		expect(windowBefore).toMatchObject({ recent_operations: [], recent_search_exhausted: false,
			recent_next_before_event_seq: expect.any(Number) });
		for (const [conversationId, turnId, operationId, toolId, target, title] of [
			["conversation_historical_tools", "turn_historical_tools", "tool_historical_file", "tool:file.write", "result.py", "Write file"],
			["conversation_captain", "turn_later_20", "tool_later_20", "tool:shell.exec", "python3 result.py", "Shell command"],
		] as const) {
			const response = await getConversationPageRoute(context, { sessionId: context.sessionId, conversationId });
			if (response.body.status !== "ok") throw new Error("Expected conversation page");
			const turn = response.body.recent_turns.find((value) => value.turn_id === turnId)!;
			const toolItems = turn.items.filter((item) => item.tool);
			expect(toolItems).toHaveLength(2);
			for (const item of toolItems) expect(item.tool?.operation).toMatchObject({
				operation_id: operationId, operation_kind: "tool", tool_id: toolId,
				operation_status: "finished", outcome: "success", compact_target: target,
				target_ref: { kind: "operation", session_id: context.sessionId, operation_id: operationId },
			});
			expect(toolItems[0]?.tool?.operation).toBe(toolItems[1]?.tool?.operation);
			const detail = await getConversationTurnPageRoute(context, { sessionId: context.sessionId, conversationId, turnId });
			expect(detail.body).toMatchObject({ status: "ok", turn });
			const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ConversationView, {
				sessionId: context.sessionId, conversation: response.body, openTab: () => undefined, showComposer: false,
			})));
			expect(html).toContain(`aria-label="Expand ${title}"`);
			expect(html).toContain(target);
			expect(html).not.toContain("transcript-tool-detail");
			expect(html).not.toContain(db.session.project_root);
		}
		expect(await readFlowRunOperations(context, "flow_historical_tools")).toEqual(windowBefore);
	});

	it.each(["direct", "model"] as const)("projects the exact pending InputRequest question and shared Conversation answer form from %s ownership", async (ownership) => {
		const { db, context } = await freshConversationContext();
		const answerLabelTail = "ANSWER_LABEL_TAIL_MUST_BE_BOUNDED";
		const answerLabel = `${"L".repeat(50_041 - answerLabelTail.length)}${answerLabelTail}`;
		const turnId = admitConversationTurn(db, {
			commandId: "command_input_question",
			itemId: "item_input_question",
			turnId: "turn_input_question",
			text: "Ask me before continuing",
			at: "2026-09-02T02:25:01.000Z",
		});
		startTurn(db, turnId, "2026-09-02T02:25:02.000Z");
		const input = {
			prompt: "UNIQUE_INPUT_QUESTION: deploy now?",
			answer_label: answerLabel,
		};
		if (ownership === "model") {
			startModelCall(db, {
				model_call_id: "model_input_question", turn_id: turnId,
				provider_id: "fixture", model_id: "deterministic",
				created_at: "2026-09-02T02:25:02.100Z",
			});
			completeModelCall(db, {
				model_call_id: "model_input_question",
				responses: [{ item_id: "item_input_tool_call", item_kind: "tool_call",
					json_body: { model_tool_call_id: "call_input_question",
						tool_id: "tool:user.input_request", arguments_json: input } }],
				terminal_at: "2026-09-02T02:25:02.200Z",
			});
		}
		startInputRequest(db, {
			tool_invocation_id: "input_request_exact_question",
			...(ownership === "direct"
				? { direct: { turn_id: turnId, input } }
				: { source: { model_call_id: "model_input_question", tool_call_item_id: "item_input_tool_call" } }),
			created_at: "2026-09-02T02:25:03.000Z",
		});

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.pending_input_requests).toEqual([
			expect.objectContaining({
				input_request_id: "input_request_exact_question",
				status: "pending",
				prompt_preview: expect.objectContaining({
					text: "UNIQUE_INPUT_QUESTION: deploy now?",
				}),
				answer_label: "L".repeat(
					PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS,
				),
				answer_label_truncated: true,
				answer_label_omitted_chars:
					answerLabel.length - PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS,
				answer_label_max_chars:
					PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS,
			}),
		]);
		expect(page.recent_turns[0]?.dependencies).toEqual([
			{
				kind: "input_request",
				input_request_id: "input_request_exact_question",
				tool_invocation_id: "input_request_exact_question",
				status: "pending",
			},
		]);
		const queryClient = new QueryClient();
		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement(ConversationView, {
					sessionId: context.sessionId,
					conversation: page,
					openTab: () => undefined,
					showComposer: false,
				}),
			),
		);
		expect(html).toContain("UNIQUE_INPUT_QUESTION: deploy now?");
		expect(html).toContain(
			`placeholder="${"L".repeat(PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS)}"`,
		);
		expect(html).toContain("Answer label shortened;");
		expect(html).toContain("49641 characters omitted.");
		expect(html).not.toContain(answerLabelTail);
		expect(html.match(/input_request_exact_question/g) ?? []).toHaveLength(0);
		expect(html).toContain("Waiting for input");
		expect(html.match(/data-testid="turn-activity"/g)).toHaveLength(1);

		const aiNodePage: ConversationPageDTO = {
			...page,
			conversation: {
				...page.conversation,
				owner: {
					kind: "default_ai_node",
					discriminator: "actor_default_ai_node",
				},
			},
			pending_input_requests: [],
		};
		const aiNodeHtml = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: context.sessionId,
					conversation: aiNodePage,
					openTab: () => undefined,
					showComposer: false,
				}),
			),
		);
		expect(aiNodeHtml).toContain("Waiting for input");
		expect(aiNodeHtml).not.toContain(answerLabelTail);
	});

	it("retains complete retry lineage outside the page window without a retired Captain Resume control", async () => {
		let { db, context } = await freshConversationContext();
		const sourceTurnId = admitConversationTurn(db, {
			commandId: "command_retry_source",
			itemId: "item_retry_source",
			turnId: "turn_retry_source",
			text: "Resume this exact input",
			at: "2026-09-02T02:27:01.000Z",
		});
		startTurn(db, sourceTurnId, "2026-09-02T02:27:02.000Z");
		startModelCall(db, {
			model_call_id: "model_retry_source",
			turn_id: sourceTurnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: "2026-09-02T02:27:03.000Z",
		});
		completeModelCall(db, {
			model_call_id: "model_retry_source",
			operation_status: "crashed",
			outcome: "unknown",
			terminal_at: "2026-09-02T02:27:04.000Z",
		});
		interruptSettledTurnForRecovery(db, {
			turn_id: sourceTurnId,
			terminal_at: "2026-09-02T02:27:05.000Z",
		});

		let hiddenPage = await readConversationPage(context, "conversation_captain", {
			turnLimit: 1,
			beforeTurnOrdinal: 1,
		});
		if (hiddenPage?.status !== "ok") throw new Error("expected Conversation page");
		expect(hiddenPage.recent_turns).toEqual([]);
		expect(hiddenPage.retryable_interrupted_turn_id).toBe(sourceTurnId);
		const hiddenHtml = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: context.sessionId,
					conversation: hiddenPage,
					openTab: () => undefined,
				}),
			),
		);
		// The retired transcript Resume stays gone: the hidden Turn is not drawn in the transcript. Resume of the exact
		// retryable Turn sits beside Captain's Send box (the composer row), where the Session shell's Captain Stop/Resume moved.
		const transcriptHtml = hiddenHtml.slice(0, hiddenHtml.indexOf('<form class="composer'));
		expect(transcriptHtml).not.toContain(`data-turn-id="${sourceTurnId}"`);
		expect(transcriptHtml).not.toContain(" Resume</button>");
		const composerRow = hiddenHtml.match(/<div class="input-control-row">[\s\S]*?<\/form>/)?.[0] ?? "";
		expect(composerRow).toContain(`data-turn-id="${sourceTurnId}"`);
		expect(composerRow).toContain('data-control-action="resume"');

		db = await reopenTempSessionDb(db);
		context = { ...context, db };
		hiddenPage = await readConversationPage(context, "conversation_captain", {
			turnLimit: 1,
			beforeTurnOrdinal: 1,
		});
		expect(hiddenPage).toMatchObject({
			status: "ok",
			retryable_interrupted_turn_id: sourceTurnId,
		});

		const retryRequest = {
			client_command_id: "client_retry_source",
			command_type: "turn.retry_interrupted" as const,
			conversation_id: "conversation_captain",
			turn_id: sourceTurnId,
			server_ids: {
				command_id: "command_retry_child",
				turn_id: "turn_retry_child",
			},
			now: "2026-09-02T02:27:06.000Z",
		};
		expect(submitCommand(db, retryRequest)).toMatchObject({
			kind: "accepted",
			command: { applied_turn_id: "turn_retry_child" },
		});
		expect(submitCommand(db, retryRequest)).toMatchObject({
			kind: "idempotent",
			command: { applied_turn_id: "turn_retry_child" },
		});
		let resolvedPage = await readConversationPage(context, "conversation_captain");
		if (resolvedPage?.status !== "ok") throw new Error("expected Conversation page");
		expect(resolvedPage.retryable_interrupted_turn_id).toBeUndefined();

		completeAssistantTurn(db, {
			turnId: "turn_retry_child",
			modelCallId: "model_retry_child",
			itemId: "item_retry_child_output",
			text: "Recovered",
			startedAt: "2026-09-02T02:27:07.000Z",
			completedAt: "2026-09-02T02:27:08.000Z",
		});
		resolvedPage = await readConversationPage(context, "conversation_captain");
		if (resolvedPage?.status !== "ok") throw new Error("expected Conversation page");
		expect(resolvedPage.retryable_interrupted_turn_id).toBeUndefined();
	});

	it("selects the exact newest active ModelCall after a compact ToolInvocation", async () => {
		const { db, context } = await freshConversationContext();
		const turnId = admitConversationTurn(db, {
			commandId: "command_active_model",
			itemId: "item_active_model",
			turnId: "turn_active_model",
			text: "Continue after the tool",
			at: "2026-09-02T02:26:01.000Z",
		});
		startTurn(db, turnId, "2026-09-02T02:26:02.000Z");
		startModelCall(db, {
			model_call_id: "model_call_old_terminal",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: "2026-09-02T02:26:03.000Z",
		});
		completeModelCall(db, {
			model_call_id: "model_call_old_terminal",
			responses: [
				{
					item_id: "item_active_tool_call",
					item_kind: "tool_call",
					json_body: { tool_call_id: "item_active_tool_call", tool_id: "tool:file.read", arguments_json: { path: "safe.txt" } },
				},
			],
			terminal_at: "2026-09-02T02:26:04.000Z",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_active_compact",
			tool_id: "tool:file.read",
			source: {
				model_call_id: "model_call_old_terminal",
				tool_call_item_id: "item_active_tool_call",
			},
			created_at: "2026-09-02T02:26:05.000Z",
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(
				tx,
				"tool_active_compact",
				"2026-09-02T02:26:06.000Z",
			),
		);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "tool_active_compact",
			result_item_id: "item_active_tool_result",
			tool_result: {
				ok: true,
				summary: "Read safe.txt.",
				modelText: '{"ok":true,"path":"safe.txt"}',
				structured: { ok: true, path: "safe.txt" },
			},
			outcome: "success",
			terminal_at: "2026-09-02T02:26:07.000Z",
		});
		startTurn(db, turnId, "2026-09-02T02:26:08.000Z");
		startModelCall(db, {
			model_call_id: "model_call_new_active",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: "2026-09-02T02:26:09.000Z",
		});

		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("expected Conversation page");
		expect(page.recent_turns[0]?.active_model_call_id).toBe(
			"model_call_new_active",
		);
		expect(
			buildConversationTranscript(page).map((entry) => entry.kind),
		).toEqual(["item", "tool_invocation", "model_activity", "turn_lifecycle"]);
		expect(
			buildConversationTranscript(page).find(
				(entry) => entry.kind === "model_activity",
			),
		).toMatchObject({ modelCallId: "model_call_new_active" });
	});

	it("paginates on causal Turn ordinals and keeps queue rank independent", async () => {
		const { db, context } = await freshConversationContext();
		for (const [index, turnId] of ["turn_z", "turn_a", "turn_m"].entries()) {
			admitConversationTurn(db, {
				commandId: `command_${turnId}`,
				itemId: `input_${turnId}`,
				turnId,
				text: turnId,
				at: `2026-09-02T02:00:0${index + 1}.000Z`,
			});
			completeAssistantTurn(db, {
				turnId,
				modelCallId: `model_${turnId}`,
				itemId: `output_${turnId}`,
				text: `done ${turnId}`,
				startedAt: `2026-09-02T02:00:1${index}.000Z`,
				completedAt: `2026-09-02T02:00:2${index}.000Z`,
			});
		}
		const latest = await readConversationPage(context, "conversation_captain", {
			turnLimit: 2,
			queueLimit: 1,
		});
		expect(latest).toMatchObject({
			status: "ok",
			has_older_turns: true,
			next_before_turn_ordinal: 2,
		});
		if (latest?.status !== "ok") throw new Error("expected page");
		expect(latest.recent_turns.map((turn) => turn.turn_id)).toEqual([
			"turn_a",
			"turn_m",
		]);
		const older = await readConversationPage(context, "conversation_captain", {
			turnLimit: 2,
			queueLimit: 1,
			beforeTurnOrdinal: 2,
		});
		if (older?.status !== "ok") throw new Error("expected older page");
		expect(older.recent_turns.map((turn) => turn.turn_id)).toEqual(["turn_z"]);
	});

	it("resolves Captain and Conversation elements directly from Fresh facts", async () => {
		const { db, context } = await freshConversationContext({
			title: "Captain element transcript",
		});
		const turnId = admitConversationTurn(db, {
			commandId: "command_element",
			itemId: "input_element",
			turnId: "turn_element",
			text: "Element input",
			at: "2026-09-02T02:30:01.000Z",
		});
		completeAssistantTurn(db, {
			turnId,
			modelCallId: "model_element",
			itemId: "output_element",
			text: "Element output",
			startedAt: "2026-09-02T02:30:02.000Z",
			completedAt: "2026-09-02T02:30:03.000Z",
		});

		const captainPage = await readElementPage(context, "captain");
		expect(captainPage).toMatchObject({
			status: "ok", page_kind: "captain_agent",
			body: {kind: "captain_agent", conversation_id: "conversation_captain"},
		});
		expect(JSON.stringify(captainPage)).not.toContain("output_element");
		const page = await readElementPage(context, "conversation:conversation_captain");
		expect(page).toMatchObject({
				status: "ok",
				page_kind: "conversation",
				title: "Captain element transcript",
				body: {
					kind: "conversation_reference",
					conversation_id: "conversation_captain",
				},
		});
		expect(JSON.stringify(page)).not.toContain("output_element");
		expect(JSON.stringify(page)).not.toContain("projection_health");
		expect(JSON.stringify(page)).not.toContain("message_id");
	});

	it("keeps all Items of a Turn together at the Turn page boundary", async () => {
		const {db, context} = await freshConversationContext();
		const turnId = admitConversationTurn(db, {
			commandId: "command_window", itemId: "input_window", turnId: "turn_window",
			text: "Make several replies", at: "2026-09-02T03:00:01.000Z",
		});
		startTurn(db, turnId);
		startModelCall(db, {model_call_id: "model_window", turn_id: turnId, provider_id: "fixture", model_id: "deterministic"});
		completeModelCall(db, {model_call_id: "model_window", responses: Array.from({length: 7}, (_, index) => ({
			item_id: `output_window_${index}`, item_kind: "assistant_output" as const, text_body: `reply ${index}`,
		}))});
		const page = await readConversationPage(context, "conversation_captain", {turnLimit: 1, turnPagingMode: "actual"});
		if (page?.status !== "ok") throw new Error("Missing Turn page");
		expect(page.recent_turns).toHaveLength(1);
		expect(page.recent_turns[0]!.items.map((item) => item.item_id)).toEqual(
			Array.from({length: 7}, (_, index) => `output_window_${index}`));
		expect(page.recent_turns[0]!.input_item?.item_id).toBe("input_window");
	});

	it("returns bounded 400 and exact 404 route responses", async () => {
		const { context } = await freshConversationContext();
		await expect(
			getConversationPageRoute(context, {
				sessionId: "session_test",
				conversationId: "conversation_captain",
				options: { turnLimit: Number.NaN },
			}),
		).resolves.toEqual({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_turn_limit",
				message: "turn_limit must be an integer from 1 to 100.",
			},
		});
		await expect(
			getConversationPageRoute(context, {
				sessionId: "another_session",
				conversationId: "conversation_captain",
			}),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", session_id: "another_session" },
		});
		await expect(
			getConversationPageRoute(context, {
				sessionId: "session_test",
				conversationId: "missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_test",
				conversation_id: "missing",
			},
		});
	});
});
