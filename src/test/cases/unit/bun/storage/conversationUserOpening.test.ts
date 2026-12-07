import { describe, expect, it } from "vitest";
import {
	applyQueuedCommand, beginSessionRuntimeClose, completeModelCall, completeSessionRuntimeClose,
	completeAINodeTurn, createAINodeTurn, createFlowRun, createGraphWithSnapshot, createNodeRun,
	deliverRuntimeNoticeAsInput, prepareSessionRuntimeStartup, readCommandByIdSync, readCommandQueueStateSync,
	readConversationInterruptNoticeFactsSync, readNoticeCommandInterruptBlockSync, readTurnInterruptOpeningFactsSync,
	materializeQueuedAgentDirectMessages, readCommandByClientIdSync, submitAgentDirectMessage,
	spawnAgentChild, markFlowRunRunning, startInputRequest, startModelCall, startNodeRun, startTurn, submitCommand, terminalizeTurn,
	type CommandRecord, type SubmitCommandResult,
} from "../../../../../storage";
import { captainShellExitNoticeId } from "../../../../../core";
import {
	conversationReopenPendingSql, reopenedNoticeSourceInTurnSql,
} from "../../../../../storage/conversations/conversationReopenPolicy";
import { submitQueueRunNowCommand, submitTurnInterruptCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import { submitTurnSteerActionCommand, submitTurnSteerCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { interruptSettledTurnForRecovery } from "../../../../../storage/conversations/turnWriter";
import { userOpeningTurnSql } from "../../../../../storage/conversations/conversationUserOpening";
import {
	CAPTAIN_HANDLE, addTeammate, addTurn, endShell, startAsyncShell, startTool,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	latestNoticeCommand, makeScene, queueNotice, reopenScene, type NoticeScene, type NoticeSource, type Receiver,
} from "../../../../support/fixtures/storage/noticeRuleMatrix";

function accepted(result: SubmitCommandResult): CommandRecord {
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}

/** Both boundaries predate the candidate. Epochs, the Interrupt and the source use their real writers. */
async function heldConversation(receiver: Receiver, source: NoticeSource = "reminder", secondNotice = false) {
	const scene = await makeScene(source, receiver), { world, owner } = scene;
	const shell = secondNotice ? startAsyncShell(world, scene.caller, "second_old_notice") : undefined;
	prepareSessionRuntimeStartup(world.db, world.tick());
	accepted(submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "user_interrupt",
		conversation_id: owner.conversationId, expected_turn_id: scene.caller, now: world.tick() }));
	scene.end(); queueNotice(scene);
	let additionalNotice: CommandRecord | undefined;
	if (shell) {
		endShell(world, shell.processRef);
		expect(deliverRuntimeNoticeAsInput(world.db, { notice_id: captainShellExitNoticeId(shell.toolInvocationId),
			conversation_id: owner.conversationId, render: () => "second old source", now: world.tick() }).kind).toBe("queued");
		const row = world.db.sqlite.prepare(`SELECT command_id FROM commands WHERE input_item_id=(
			SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?)`).get(captainShellExitNoticeId(shell.toolInvocationId)) as { command_id: string };
		additionalNotice = readCommandByIdSync(world.db, row.command_id)!;
	}
	const interrupted = readConversationInterruptNoticeFactsSync(world.db, owner.conversationId);
	expect(interrupted).toHaveLength(1);
	beginSessionRuntimeClose(world.db, world.tick());
	completeSessionRuntimeClose(world.db, world.tick());
	await reopenScene(scene);
	prepareSessionRuntimeStartup(world.db, world.tick());
	return { ...scene, interrupted, additionalNotice };
}
type HeldConversation = Awaited<ReturnType<typeof heldConversation>>;

function userMessage(scene: NoticeScene, tag: string) {
	return accepted(submitCommand(scene.world.db, {
		command_type: scene.receiver === "captain" ? "captain.send_message" : "ainode.send_message",
		client_command_id: tag, conversation_id: scene.owner.conversationId, input: { text: tag }, now: scene.world.tick(),
	}));
}
function applyMessage(scene: NoticeScene, command: CommandRecord, turnId = "user_opening") {
	const applied = applyQueuedCommand(scene.world.db, command.command_id, { turn_id: turnId }, scene.world.tick());
	expect(applied).toMatchObject({ status: "applied", applied_turn_id: turnId });
	return turnId;
}
function runNow(scene: NoticeScene, selected: CommandRecord, active: string | null = null, start = true) {
	const scope = `conversation:${scene.owner.conversationId}`;
	accepted(submitQueueRunNowCommand(scene.world.db, { client_command_id: `run_${selected.command_id}`,
		queue_scope: scope, target_command_id: selected.command_id,
		expected_snapshot_event_seq: readCommandQueueStateSync(scene.world.db, scope).snapshot_event_seq,
		expected_turn_id: active, now: scene.world.tick() }, { runtimeAvailable: true }));
	const turn = readCommandByIdSync(scene.world.db, selected.command_id)?.applied_turn_id;
	if (!turn) throw new Error("Run now did not materialize its selected input");
	if (start) startTurn(scene.world.db, turn, scene.world.tick());
	return turn;
}

function assignedTask(scene: NoticeScene, sender: "captain" | "teammate" | "node" = "captain") {
	const { world, owner } = scene;
	const parent = sender === "captain" ? addTurn(world, CAPTAIN_HANDLE, "sender")
		: sender === "teammate" ? addTurn(world, addTeammate(world, "sender"), "sender")
		: addNodeTurn(world, "sender").turnId;
	return taskFromParent(scene, parent);
}
function taskFromParent(scene: NoticeScene, parent: string) {
	const spawned = attemptTask(scene, parent);
	if (spawned.kind !== "spawned") throw new Error(JSON.stringify(spawned));
	startTurn(scene.world.db, spawned.child_turn_id, scene.world.tick());
	return spawned.child_turn_id;
}
function attemptTask(scene: NoticeScene, parent: string) {
	const { world, owner } = scene;
	const tool = startTool(world, parent, "assignment", "tool:agent.spawn", {
		prompt: "Assigned work, without the user speaking", mode: "foreground",
		target: { kind: "teammate", teammate_id: owner.teammateId },
	});
	return spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: owner.actorId,
		child_turn_id: "assigned_task", child_input_item_id: "assigned_input", input: { task: "assigned work" },
		mode: "foreground", created_at: world.tick() });
}

/** Real running node owners: absent actor for the anonymous node, ordinary actor when Captain is its parent. */
function unboundNodeParent(scene: NoticeScene, owner: "anonymous" | "ordinary") {
	const { world } = scene, db = world.db;
	const graph = createGraphFixtureBuilder().start("start").aiNode("delegate", {
		context_mode: "fresh", initial_prompt: "Delegate a foreground task to the named Teammate.",
	}).end("end").edge("begin", "start", "delegate").edge("finish", "delegate", "end").build();
	createGraphWithSnapshot(db, { graph_id: "sender_graph", graph_snapshot_id: "sender_snapshot",
		graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
	createFlowRun(db, { flow_run_id: "sender_flow", graph_snapshot_id: "sender_snapshot", created_at: world.tick() });
	markFlowRunRunning(db, "sender_flow", world.tick());
	createNodeRun(db, { node_run_id: "sender_node", flow_run_id: "sender_flow", graph_node_id: "delegate",
		status: "ready", created_at: world.tick() });
	startNodeRun(db, "sender_node", world.tick());
	const parent = createAINodeTurn(db, { node_run_id: "sender_node", prompt: "Delegate work",
		...(owner === "ordinary" ? { parent_actor_id: CAPTAIN_HANDLE.actorId } : {}), created_at: world.tick() });
	expect(parent.status).toBe("running");
	expect(db.sqlite.prepare(`SELECT turn.actor_discriminator,actor.actor_kind FROM turns turn
		LEFT JOIN actors actor ON actor.actor_id=turn.actor_id WHERE turn.turn_id=?`).get(parent.turn_id))
		.toEqual(owner === "anonymous" ? { actor_discriminator: "actor_default_ai_node", actor_kind: null }
			: { actor_discriminator: null, actor_kind: "ordinary" });
	return parent.turn_id;
}

/** Check both pending and exact-opening/inline gates, not merely the presence of a message Item. */
function expectGates(scene: HeldConversation, turnId: string, opens: boolean, kind: "message" | "resume" = "message", reopenOpens = opens) {
	const { world, owner } = scene, db = world.db;
	const before = db.sqlite.prepare("SELECT count(*) AS n FROM events").get();
	expect.soft(readConversationInterruptNoticeFactsSync(db, owner.conversationId)).toEqual(opens ? [] : scene.interrupted);
	const opening = readTurnInterruptOpeningFactsSync(db, turnId);
	if (opens) {
		const ready = db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?").get(turnId) as { ready_event_seq: number };
		expect(opening).toEqual(scene.interrupted.map(interrupt => ({ opening_turn_id: turnId,
			opening_event_seq: ready.ready_event_seq, opening_kind: kind, interrupt_command_id: interrupt.command_id,
			interrupted_turn_id: interrupt.turn_id, interrupt_event_seq: interrupt.event_seq })));
	} else expect.soft(opening).toEqual([]);
	const pending = db.sqlite.prepare(`SELECT ${conversationReopenPendingSql("@conversation")} AS pending`)
		.get({ conversation: owner.conversationId });
	expect(pending).toEqual({ pending: Number(!reopenOpens) });
	const inline = (owed: string) => db.sqlite.prepare(`SELECT ${reopenedNoticeSourceInTurnSql("caller", "@turn", owed, owed)} AS eligible
		FROM turns caller WHERE caller.turn_id=@caller`).get({ turn: turnId, caller: scene.caller });
	expect(inline("1")).toEqual({ eligible: Number(reopenOpens) });
	expect(inline("0")).toEqual({ eligible: 0 }); // Owed-at-opening remains an independent condition.
	if (!opens) expect.soft(readNoticeCommandInterruptBlockSync(db, latestNoticeCommand(scene))).toEqual(scene.interrupted[0]);
	expect(db.sqlite.prepare("SELECT count(*) AS n FROM events").get()).toEqual(before);
}

const matrix: Array<{ row: number; name: string; check(): Promise<void> }> = [
	{ row: 1, name: "Captain applied user message", async check() {
		const scene = await heldConversation("captain");
		expectGates(scene, applyMessage(scene, userMessage(scene, "captain_message")), true);
	} },
	{ row: 2, name: "Teammate page applied direct message", async check() {
		const scene = await heldConversation("teammate");
		const chat = submitAgentDirectMessage({ db: scene.world.db, conversationId: scene.owner.conversationId,
			clientCommandId: "teammate_message", text: "The user speaks", at: scene.world.tick() });
		expect(chat.itemId).toMatch(/^item_teammate_direct_/);
		expect(chat.turnId).toBeDefined();
		expect(readCommandByClientIdSync(scene.world.db, "teammate_message"))
			.toMatchObject({ command_type: "ainode.send_message", status: "applied", input_item_id: chat.itemId, applied_turn_id: chat.turnId });
		expect(materializeQueuedAgentDirectMessages(scene.world.db, scene.world.tick())).toBe(0);
		expectGates(scene, chat.turnId!, true);
	} },
	{ row: 3, name: "Guide retargeted to an applied queued message", async check() {
		const scene = await heldConversation("teammate"), task = assignedTask(scene);
		const guide = accepted(submitTurnSteerCommand(scene.world.db, { client_command_id: "guide",
			conversation_id: scene.owner.conversationId, expected_turn_id: task,
			input_content: { parts: [{ type: "text", text: "retarget me" }] }, now: scene.world.tick() }, { modelBackedRuntime: true }));
		terminalizeTurn(scene.world.db, { turn_id: task, status: "failed", terminal_at: scene.world.tick() });
		const retargeted = accepted(submitTurnSteerActionCommand(scene.world.db, { command_type: "steer.retarget_as_queue",
			client_command_id: "retarget", conversation_id: scene.owner.conversationId,
			steer_command_id: guide.command_id, now: scene.world.tick() }));
		expectGates(scene, applyMessage(scene, retargeted), true);
	} },
	{ row: 4, name: "Interrupt and run fresh user input", async check() {
		const scene = await heldConversation("captain"), active = runNow(scene, latestNoticeCommand(scene));
		const replacement = accepted(submitTurnInterruptCommand(scene.world.db, { client_command_id: "interrupt_and_run",
			conversation_id: scene.owner.conversationId, expected_turn_id: active,
			input_content: { parts: [{ type: "text", text: "new user input" }] }, now: scene.world.tick() }, { runtimeAvailable: true }));
		if (!replacement.applied_turn_id) throw new Error("Missing replacement Turn");
		expectGates(scene, replacement.applied_turn_id, true);
	} },
	{ row: 5, name: "Run now selects a user message", async check() {
		const scene = await heldConversation("captain");
		expectGates(scene, runNow(scene, userMessage(scene, "run_user")), true);
	} },
	{ row: 6, name: "Exact Resume, including a notice input", async check() {
		for (const notice of [false, true]) {
			// A real unknown boundary, unlike an ordinary user Interrupt, permits Resume.
			// The notice variant also proves release of a still-pending direct Interrupt.
			const scene: HeldConversation = notice ? await heldConversation("captain")
				: { ...await makeScene("reminder", "captain"), interrupted: [], additionalNotice: undefined };
			if (!notice) prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());
			const interrupted = notice ? runNow(scene, latestNoticeCommand(scene)) : scene.caller;
			startModelCall(scene.world.db, { model_call_id: "unknown", turn_id: interrupted,
				provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
			completeModelCall(scene.world.db, { model_call_id: "unknown", outcome: "unknown", terminal_at: scene.world.tick() });
			interruptSettledTurnForRecovery(scene.world.db, { turn_id: interrupted, terminal_at: scene.world.tick() });
			if (!notice) {
				scene.end(); queueNotice(scene);
				beginSessionRuntimeClose(scene.world.db, scene.world.tick());
				completeSessionRuntimeClose(scene.world.db, scene.world.tick());
				await reopenScene(scene);
				prepareSessionRuntimeStartup(scene.world.db, scene.world.tick());
				expect(scene.world.db.sqlite.prepare(`SELECT ${conversationReopenPendingSql("?")} AS pending`)
					.get(scene.owner.conversationId)).toEqual({ pending: 1 });
			}
			const resumed = accepted(submitCommand(scene.world.db, { command_type: "turn.retry_interrupted", client_command_id: "resume",
				conversation_id: scene.owner.conversationId, turn_id: interrupted, now: scene.world.tick() }));
			if (!resumed.applied_turn_id) throw new Error("Missing resumed Turn");
			expectGates(scene, resumed.applied_turn_id, true, "resume");
		}
	} },
	{ row: 7, name: "Runtime notice inputs never count as speaking", async check() {
		for (const source of ["background_shell", "spawn", "reminder", "flow"] as const) {
			const scene = await heldConversation("captain", source), notice = latestNoticeCommand(scene);
			expect(applyQueuedCommand(scene.world.db, notice.command_id, {}, scene.world.tick()).status).toBe("queued");
			// An automatic start is held. The user's explicit selection can run this actual carrier,
			// but even its new applied-command/ready events must not open either gate.
			expectGates(scene, runNow(scene, notice), false);
		}
	} },
	{ row: 8, name: "Run now replacing a live Turn selects a notice", async check() {
		const scene = await heldConversation("captain", "reminder", true), active = runNow(scene, latestNoticeCommand(scene));
		if (!scene.additionalNotice) throw new Error("Missing second queued notice");
		// The replacement is already applied/ready; actual execution still waits for interruption cleanup.
		expectGates(scene, runNow(scene, scene.additionalNotice, active, false), false);
	} },
	{ row: 9, name: "Captain, Teammate and bound-node assignments are work", async check() {
		for (const sender of ["captain", "teammate", "node"] as const) {
			const scene = await heldConversation("teammate");
			expectGates(scene, assignedTask(scene, sender), false);
		}
	} },
	{ row: 11, name: "A node visit in the same Teammate Conversation", async check() {
		const scene = await heldConversation("teammate");
		const node = addNodeTurn(scene.world, scene.owner.teammateId);
		expect(node.teammate.conversationId).toBe(scene.owner.conversationId);
		expectGates(scene, node.turnId, false);
	} },
	{ row: 12, name: "Guide and a questionnaire answer keep the existing Turn", async check() {
		const scene = await heldConversation("teammate"), task = assignedTask(scene);
		const count = () => scene.world.db.sqlite.prepare("SELECT count(*) AS n FROM turns").get();
		const before = count();
		accepted(submitTurnSteerCommand(scene.world.db, { client_command_id: "guide_in_task",
			conversation_id: scene.owner.conversationId, expected_turn_id: task,
			input_content: { parts: [{ type: "text", text: "guide current work" }] }, now: scene.world.tick() }, { modelBackedRuntime: true }));
		expect(count()).toEqual(before); expectGates(scene, task, false);
		const request = startInputRequest(scene.world.db, { tool_invocation_id: "questionnaire",
			direct: { turn_id: task, input: { prompt: "Choose" } }, created_at: scene.world.tick() });
		const answer = accepted(submitCommand(scene.world.db, { command_type: "input.answer", client_command_id: "answer",
			input_request_id: request.input_request_id, answer: "yes", now: scene.world.tick() }));
		expect(applyQueuedCommand(scene.world.db, answer.command_id, {}, scene.world.tick()).status).toBe("applied");
		expect(count()).toEqual(before); expectGates(scene, task, false);
	} },
];

describe("user opening table: Interrupt and reopen gates", () => {
	it.each(matrix)("row $row: $name", async ({ check }) => { await check(); });
	it("an old applied message becoming ready after reopen does not open the new host epoch", async () => {
		const scene = await heldConversation("teammate"), { world, owner } = scene;
		const message = userMessage(scene, "old_applied_message"), turn = applyMessage(scene, message);
		startTurn(world.db, turn, world.tick());
		expectGates(scene, turn, true);
		const question = startInputRequest(world.db, { tool_invocation_id: "old_questionnaire",
			direct: { turn_id: turn, input: { prompt: "Choose after reopening" } }, created_at: world.tick() });
		const applications = () => world.db.sqlite.prepare("SELECT event_seq FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='command.applied'").all(message.command_id) as Array<{ event_seq: number }>;
		const before = applications();
		expect(before).toHaveLength(1);
		beginSessionRuntimeClose(world.db, world.tick()); completeSessionRuntimeClose(world.db, world.tick());
		await reopenScene(scene); prepareSessionRuntimeStartup(world.db, world.tick());
		const epoch = world.db.sqlite.prepare("SELECT opened_event_seq FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as { opened_event_seq: number };
		const answer = accepted(submitCommand(world.db, { command_type: "input.answer", client_command_id: "answer_old_question",
			input_request_id: question.input_request_id, answer: "yes", now: world.tick() }));
		expect(applyQueuedCommand(world.db, answer.command_id, {}, world.tick()).status).toBe("applied");
		const ready = world.db.sqlite.prepare("SELECT ready_event_seq,status,conversation_id FROM turns WHERE turn_id=?").get(turn) as { ready_event_seq: number; status: string; conversation_id: string };
		expect(ready).toEqual({ ready_event_seq: expect.any(Number), status: "queued", conversation_id: owner.conversationId });
		expect(ready.ready_event_seq).toBeGreaterThan(epoch.opened_event_seq);
		expect(before[0]!.event_seq).toBeLessThan(epoch.opened_event_seq);
		expect(applications()).toEqual(before);
		// The prior message already released Interrupt; rebuilding its ready event is no new user application.
		expectGates(scene, turn, true, "message", false);
	});
	for (const receiver of ["captain", "teammate"] as const) it(`${receiver}: a new applied message opens in the same millisecond as host reopen`, async () => {
		const scene = await heldConversation(receiver), { world, owner } = scene;
		const opened = world.db.sqlite.prepare("SELECT event.event_seq,event.occurred_at FROM session_runtime_epochs epoch JOIN events event ON event.event_seq=epoch.opened_event_seq WHERE epoch.ended_event_seq IS NULL").get() as { event_seq: number; occurred_at: string };
		const other = addTeammate(world, "other_conversation");
		const otherMessage = accepted(submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: "other_user",
			conversation_id: other.conversationId, input: { text: "continue elsewhere" }, now: opened.occurred_at }));
		expect(applyQueuedCommand(world.db, otherMessage.command_id, { turn_id: "other_opening" }, opened.occurred_at).status).toBe("applied");
		expectGates(scene, "other_opening", false); // Neither gate may borrow another Conversation's new application.
		const message = accepted(submitCommand(world.db, { command_type: receiver === "captain" ? "captain.send_message" : "ainode.send_message",
			client_command_id: "same_ms_user", conversation_id: owner.conversationId, input: { text: "continue now" }, now: opened.occurred_at }));
		expect(applyQueuedCommand(world.db, message.command_id, { turn_id: "same_ms_opening" }, opened.occurred_at).status).toBe("applied");
		const applied = world.db.sqlite.prepare("SELECT event_seq,occurred_at FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='command.applied'").get(message.command_id) as { event_seq: number; occurred_at: string };
		expect(applied.occurred_at).toBe(opened.occurred_at);
		expect(applied.event_seq).toBeGreaterThan(opened.event_seq);
		expectGates(scene, "same_ms_opening", true);
	});
	it("row 10: an ordinary node Agent's assignment cannot speak for the user", async () => {
		const scene = await heldConversation("teammate");
		expectGates(scene, taskFromParent(scene, unboundNodeParent(scene, "ordinary")), false);
	});
	it("row 10 boundary: an anonymous parent is refused before any child Turn is created", async () => {
		const scene = await heldConversation("teammate"), parent = unboundNodeParent(scene, "anonymous");
		const count = () => scene.world.db.sqlite.prepare("SELECT count(*) AS n FROM turns").get();
		const before = count();
		expect(attemptTask(scene, parent)).toMatchObject({ kind: "invalid", code: "cross_parent" });
		expect(count()).toEqual(before);
		expect(scene.world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id='assigned_task'").all()).toEqual([]);
		expectGates(scene, "assigned_task", false);
	});
	it("row 13: an ordinary Agent's commandless direct chat is not a user opening", async () => {
		const scene = await makeScene("reminder", "teammate"), { world } = scene;
		prepareSessionRuntimeStartup(world.db, world.tick());
		accepted(submitCommand(world.db, { command_type: "conversation.interrupt", client_command_id: "unrelated_interrupt",
			conversation_id: scene.owner.conversationId, expected_turn_id: scene.caller, now: world.tick() }));
		const held = readConversationInterruptNoticeFactsSync(world.db, scene.owner.conversationId);
		const sourceTurn = unboundNodeParent(scene, "ordinary");
		const owner = world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(sourceTurn) as { conversation_id: string };
		const chat = submitAgentDirectMessage({ db: world.db, conversationId: owner.conversation_id,
			clientCommandId: "ordinary_chat", text: "Reply after your node work", at: world.tick() });
		expect(chat).toMatchObject({ queued: true });
		completeAINodeTurn(world.db, { node_run_id: "sender_node", turn_id: sourceTurn,
			result: { text: "node work done" }, terminal_at: world.tick() });
		beginSessionRuntimeClose(world.db, world.tick());
		completeSessionRuntimeClose(world.db, world.tick());
		await reopenScene(scene);
		prepareSessionRuntimeStartup(world.db, world.tick());
		expect(materializeQueuedAgentDirectMessages(world.db, world.tick())).toBe(1);
		const turn = world.db.sqlite.prepare(`SELECT turn_id,${userOpeningTurnSql("turn")} AS opens FROM turns turn
			WHERE input_item_id=?`).get(chat.itemId) as { turn_id: string; opens: number };
		expect(turn).toEqual({ turn_id: chat.itemId.replace(/^item_/, "turn_"), opens: 0 });
		expect(world.db.sqlite.prepare("SELECT command_id FROM commands WHERE input_item_id=?").all(chat.itemId)).toEqual([]);
		// Ordinary chat stays outside the Interrupt hold's applicability. The shared predicate is
		// explicitly false above, so an empty Interrupt result is not mistaken for proof by itself.
		expect(readConversationInterruptNoticeFactsSync(world.db, owner.conversation_id)).toEqual([]);
		expect(readTurnInterruptOpeningFactsSync(world.db, turn.turn_id)).toEqual([]);
		expect(readConversationInterruptNoticeFactsSync(world.db, scene.owner.conversationId)).toEqual(held);
		expect(world.db.sqlite.prepare(`SELECT ${conversationReopenPendingSql("?")} AS pending`).get(owner.conversation_id))
			.toEqual({ pending: 1 });
		expect(world.db.sqlite.prepare(`SELECT ${reopenedNoticeSourceInTurnSql("caller", "@turn", "1", "1")} AS eligible
			FROM turns caller WHERE caller.turn_id=@source`).get({ turn: turn.turn_id, source: sourceTurn })).toEqual({ eligible: 0 });
	});
});
