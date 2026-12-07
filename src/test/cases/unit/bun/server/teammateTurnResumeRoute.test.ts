import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { deliverTeammateRuntimeNotices } from "../../../../../execution/agents/queuedNoticeInputs";
import { createActorConversation, readCommandQueueStateSync, recoverSessionStartup, spawnAgentChild, startTurn, submitAgentDirectMessage, submitCommand, submitQueueManagementCommand } from "../../../../../storage";
import { createDeterministicClock } from "../../../../support";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { steerCaptainContext, steerSend, steerText, SteerAdapter } from "../../../../support/fixtures/steerRuntime.support";
import {
	addTeammate,
	addTurn,
	endShell,
	finishTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	queueChatMessage,
	startAsyncShell,
	startTool,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { testTime } from "../../../../support/common/testTime";

// S9 step 4: the Resume of a Teammate's interrupted direct chat Turn through its real route (POST /agent-turns/:turnId/resume).
// The facts are the ones a restart leaves (a model call in flight when the host died, then startup recovery); the host, the route,
// the command and the executor are the real ones; only the model is faked. What is proved: the retry Turn runs as the Teammate
// (its Actor, its Conversation, its prompt, its tools), never through Captain's executor; one click is one run; the exact-retry
// limit, Session Pause and a held queue still apply. Clock: 2030-01-01; recovery observes 2030-06-01.

const CLOCK = "2030-01-01T00:00:00.000Z";
const OBSERVED = "2030-06-01T00:00:00.000Z";
const PROMPT = "REVIEWER-PROMPT-MARKER";

async function open() {
	const world = await openIdleWorld(CLOCK);
	const ada = addTeammate(world, "reviewer");
	const adapter = new SteerAdapter((ignoredInput, ordinal) => steerText(`RESUMED-REPLY-${ordinal}`));
	const clock = createDeterministicClock({ now: "2030-07-01T00:00:00.000Z", step_ms: 1 });
	const context = await steerCaptainContext(world.db, adapter, {
		now: () => clock.tick(),
		teammateRegistry: createInMemoryTeammateRegistry([teammateDefinition("reviewer", PROMPT)]).registry,
	});
	// Captain's executor is watched: a Teammate's Resume must not enter any of it.
	const captainCalls: string[] = [];
	const captainService = context.captainInteractionService as unknown as Record<string, unknown>;
	for (const name of ["controlTurn", "recoverTurn", "submitUserMessage", "resumeAnsweredTurn", "kickCaptainQueue"]) {
		const original = captainService[name] as ((...args: unknown[]) => unknown) | undefined;
		if (!original) continue;
		captainService[name] = (...args: unknown[]) => { captainCalls.push(name); return original.apply(captainService, args); };
	}
	return { world, ada, adapter, context, captainCalls };
}
type Env = Awaited<ReturnType<typeof open>>;
const stop = (env: Env) => env.context.agentRuntime?.stop({ timeoutMs: 5_000 });

/** The Turn was cut off in its model call; startup recovery marked it retryable. */
function cutOffChat(world: IdleWorld, handle: TeammateHandle, tag: string): string {
	const turnId = addTurn(world, handle, tag);
	startUnansweredModelCall(world, turnId, tag);
	recoverSessionStartup({ db: world.db, now: () => OBSERVED });
	return turnId;
}

const resumeRoute = (context: AppServerContext, handle: Pick<TeammateHandle, "actorId" | "conversationId">, turnId: string, clientCommandId: string, actorId = handle.actorId) =>
	handleAppServerHttpMutationRequest(context, {
		method: "POST", path: `/sessions/${context.sessionId}/agent-turns/${turnId}/resume`,
		body: JSON.stringify({ client_command_id: clientCommandId, payload: { conversation_id: handle.conversationId, requested_by: { actor_id: actorId, conversation_id: handle.conversationId } } }),
	});
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown> & { error?: { code: string } };
const retryTurns = (world: IdleWorld, turnId: string) => world.db.sqlite.prepare("SELECT turn_id, status, actor_id FROM turns WHERE retry_of_turn_id=?").all(turnId) as Array<{ turn_id: string; status: string; actor_id: string }>;

async function until(condition: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Resume of a Teammate's interrupted chat Turn, through its route", () => {
	it("runs the retry Turn as the Teammate itself: its Actor, Conversation, prompt and tools, and nothing of Captain's executor", async () => {
		const env = await open();
		const { world, ada, adapter, context, captainCalls } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			const response = await resumeRoute(context, ada, turnId, "resume_chat");
			expect(response.statusCode).toBe(200);
			expect(bodyOf(response)).toMatchObject({ status: "completed", command_type: "agent_turn.resume" });
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			// One model request, made for the Teammate's own Turn, Conversation and prompt.
			expect(adapter.requests).toHaveLength(1);
			const request = adapter.requests[0]!;
			const retry = retryTurns(world, turnId)[0]!;
			expect(request.provenance).toMatchObject({ turn_id: retry.turn_id, actor_id: ada.actorId });
			expect(retry.actor_id).toBe(ada.actorId);
			const text = JSON.stringify(request.input);
			expect(text).toContain(PROMPT);
			expect(text).toContain("Work for ada_chat.");
			// Its tools are the Teammate's, not Captain's: Captain's graph tools are not offered.
			const toolIds = (request.tools ?? []).map((tool) => tool.id);
			expect(toolIds.length).toBeGreaterThan(0);
			expect(toolIds.filter((id) => id.startsWith("tool:graph."))).toEqual([]);
			// The reply is stored in the Teammate's Conversation, and Captain's executor was never entered.
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE conversation_id=? AND item_kind='assistant_output' AND text_body LIKE 'RESUMED-REPLY-%'").get(ada.conversationId)).toEqual({ n: 1 });
			expect(captainCalls).toEqual([]);
			// Captain, asked the same way, does offer them: the difference above is the identity, not the fake model.
			await steerSend(context, "captain_ask", "Captain question");
			await context.captainInteractionService?.waitForIdle?.();
			const captainRequest = adapter.requests.find((candidate) => candidate.provenance.actor_id === "actor_captain");
			expect((captainRequest?.tools ?? []).some((tool) => tool.id.startsWith("tool:graph."))).toBe(true);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("handles a repeated click once: the same request again is answered from the stored command, another request finds nothing to resume", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			const [first, again] = [await resumeRoute(context, ada, turnId, "resume_chat"), await resumeRoute(context, ada, turnId, "resume_chat")];
			expect(bodyOf(first).status).toBe("completed");
			expect(bodyOf(again).status).toBe("already_applied");
			const other = bodyOf(await resumeRoute(context, ada, turnId, "resume_chat_2"));
			expect(other).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			await context.agentRuntime?.waitForIdle();
			expect(retryTurns(world, turnId)).toHaveLength(1);
			expect(adapter.requests).toHaveLength(1);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("keeps the exact-retry limit: a Turn cut off in a tool call is not resumable, and nothing runs", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			const turnId = addTurn(world, ada, "ada_tool");
			startTool(world, turnId, "ada_edit", "tool:file.write", { path: "x.txt" });
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_tool"))).toMatchObject({ status: "failed", error: { code: "retry_boundary_missing" } });
			await context.agentRuntime?.waitForIdle();
			expect(retryTurns(world, turnId)).toEqual([]);
			expect(adapter.requests).toEqual([]);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("is refused for another requester, for a real interrupted Captain Turn, and for a real interrupted Turn a spawn made; nothing is written", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			const bob = addTeammate(world, "bob");
			const turnId = cutOffChat(world, ada, "ada_chat");
			// A real Captain Turn cut off in its model call (Captain's conversation is not a Teammate's: the route is not Captain's Resume).
			const captainTurn = cutOffChat(world, CAPTAIN_HANDLE, "captain_chat");
			// A real Turn that an agent.spawn call handed to Bob, cut off in its model call: a task Turn, never resumable.
			const cara = addTeammate(world, "cara");
			const parentTurn = addTurn(world, cara, "cara_parent");
			const spawnToolId = startTool(world, parentTurn, "spawn_bob", "tool:agent.spawn", { task: "for bob", mode: "background" });
			const toBob = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: bob.actorId, input: { task: "for bob" }, child_turn_id: "turn_bob_task", child_input_item_id: "item_bob_task", mode: "background", created_at: world.tick() });
			if (toBob.kind !== "spawned") throw new Error(`spawn rejected: ${toBob.code}`);
			startTurn(world.db, toBob.child_turn_id, world.tick());
			startUnansweredModelCall(world, toBob.child_turn_id, "bob_task");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?, ?)").all(captainTurn, toBob.child_turn_id)).toEqual([{ status: "interrupted" }, { status: "interrupted" }]);
			const before = (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_wrong_actor", bob.actorId))).toMatchObject({ status: "failed", error: { code: "agent_turn_not_authorized" } });
			expect(bodyOf(await resumeRoute(context, bob, turnId, "resume_wrong_conversation"))).toMatchObject({ status: "failed", error: { code: "agent_turn_not_authorized" } });
			expect(bodyOf(await resumeRoute(context, CAPTAIN_HANDLE, captainTurn, "resume_captain_turn"))).toMatchObject({ status: "failed", error: { code: "agent_turn_not_authorized" } });
			// Bob owns the spawn's Turn, so authorization passes and the command layer refuses it (a spawn's task Turn is not a named-agent chat Turn).
			expect(bodyOf(await resumeRoute(context, bob, toBob.child_turn_id, "resume_spawn_task"))).toMatchObject({ status: "failed", error: { code: "turn_stale" } });
			expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(before);
			expect(retryTurns(world, turnId)).toEqual([]);
			expect(retryTurns(world, captainTurn)).toEqual([]);
			expect(retryTurns(world, toBob.child_turn_id)).toEqual([]);
			expect(adapter.requests).toEqual([]);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("keeps an original Nimbling delegation task outside HTTP Resume and Abandon", async () => {
		const env = await open();
		const { world, context, adapter } = env;
		try {
			const parent = addTurn(world, CAPTAIN_HANDLE, "nimbling_task_parent");
			const child = createActorConversation(world.db, { actor_kind: "nimbling", parent_actor_id: CAPTAIN_HANDLE.actorId, created_at: world.tick() });
			const tool = startTool(world, parent, "nimbling_task_spawn", "tool:agent.spawn", { task: "Delegated work", mode: "background" });
			const spawn = spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: child.actor_id, input: { task: "Delegated work" }, mode: "background", created_at: world.tick() });
			if (spawn.kind !== "spawned") throw new Error(`spawn rejected: ${spawn.code}`);
			startTurn(world.db, spawn.child_turn_id, world.tick());
			startUnansweredModelCall(world, spawn.child_turn_id, "nimbling_task");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(await readConversationPage(context, child.conversation_id)).toMatchObject({ pending_resume: undefined });
			const before = world.db.sqlite.prepare("SELECT total_changes() AS n").get();
			const handle = { actorId: child.actor_id, conversationId: child.conversation_id };
			expect(bodyOf(await resumeRoute(context, handle, spawn.child_turn_id, "resume_nimbling_task"))).toMatchObject({ status: "failed", error: { code: "turn_stale" } });
			const abandon = await handleAppServerHttpMutationRequest(context, { method: "POST",
				path: `/sessions/${context.sessionId}/conversations/${child.conversation_id}/turns/${spawn.child_turn_id}/abandon`,
				body: JSON.stringify({ client_command_id: "abandon_nimbling_task", payload: { expected_retryable_event_seq: 1, requested_by: { actor_id: child.actor_id, conversation_id: child.conversation_id } } }),
			});
			expect(bodyOf(abandon)).toMatchObject({ status: "failed", error: { code: "turn_stale" } });
			expect(world.db.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(before);
			expect(retryTurns(world, spawn.child_turn_id)).toEqual([]);
			expect(adapter.requests).toEqual([]);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("does not run while the Session is paused: the click is refused, the Turn stays interrupted, and the same request succeeds after Continue", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			expect(submitCommand(world.db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 }).kind).toBe("accepted");
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_paused"))).toMatchObject({ status: "failed", error: { code: "session_execution_paused" } });
			await context.agentRuntime?.drainReadyTurns();
			expect(retryTurns(world, turnId)).toEqual([]);
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
			expect(adapter.requests).toEqual([]);
			// Continue, then the very same request (same client command id) goes through and runs once.
			expect(submitCommand(world.db, { command_type: "session.continue", client_command_id: "continue", expected_control_sequence: 1 }).kind).toBe("accepted");
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_paused")).status).toBe("completed");
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			expect(adapter.requests).toHaveLength(1);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("keeps a queued command that waits behind the Resume queued while the queue is held, and runs it after the Resume's Turn once released (the order of a queued ainode.send_message command and a runtime notice command under Hold is the next test)", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			const scope = `conversation:${ada.conversationId}`;
			const queued = queueChatMessage(world, ada, "later");
			const held = submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "hold", now: OBSERVED, queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq });
			expect(held).toMatchObject({ kind: "accepted" });
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_chat")).status).toBe("completed");
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			await context.agentRuntime?.drainReadyTurns();
			// The held message did not run ahead of the Resume's Turn, and does not run while held.
			expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queued)).toEqual({ status: "queued" });
			expect(adapter.requests).toHaveLength(1);
			const released = submitQueueManagementCommand(world.db, { command_type: "queue.release", client_command_id: "release", now: "2031-01-01T00:00:00.000Z", queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq });
			expect(released.kind).toBe("accepted");
			await context.agentRuntime?.drainReadyTurns();
			await until(() => (world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queued) as { status: string }).status === "applied", "the released message to be applied");
			await context.agentRuntime?.waitForIdle();
			expect(adapter.requests).toHaveLength(2);
			void startTurn;
		} finally { await stop(env); }
	}, testTime(60_000));
	it("under a held queue, a queued ainode.send_message command and a runtime notice command that were queued before the Resume are applied in the order they were queued, after the Resume's Turn", async () => {
		const env = await open();
		const { world, ada, adapter, context } = env;
		try {
			// A command Ada started in an earlier Turn has ended since: its end is a runtime notice owed to Ada.
			const earlier = addTurn(world, ada, "ada_earlier");
			const shell = startAsyncShell(world, earlier, "ada_bg");
			finishTurn(world, earlier, ada.conversationId);
			endShell(world, shell.processRef);
			const turnId = cutOffChat(world, ada, "ada_cut_off");
			const scope = `conversation:${ada.conversationId}`;
			const typed = queueChatMessage(world, ada, "typed_first");
			const noticed = deliverTeammateRuntimeNotices(world.db, OBSERVED);
			expect(noticed).toHaveLength(1);
			const queuedIds = (world.db.sqlite.prepare("SELECT command_id FROM commands WHERE queue_scope=? AND status='queued' ORDER BY queue_seq").all(scope) as Array<{ command_id: string }>).map((row) => row.command_id);
			// Queue order: the queued message command, then the notice command.
			expect(queuedIds).toHaveLength(2);
			expect(queuedIds[0]).toBe(typed);
			const held = submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "hold_two", now: OBSERVED, queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq });
			expect(held).toMatchObject({ kind: "accepted" });
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_two")).status).toBe("completed");
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			await context.agentRuntime?.drainReadyTurns();
			// Held: neither ran ahead of the Resume's Turn.
			for (const id of queuedIds) expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(id)).toEqual({ status: "queued" });
			expect(adapter.requests).toHaveLength(1);
			const released = submitQueueManagementCommand(world.db, { command_type: "queue.release", client_command_id: "release_two", now: "2031-01-01T00:00:00.000Z", queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq });
			expect(released.kind).toBe("accepted");
			await context.agentRuntime?.drainReadyTurns();
			await until(() => queuedIds.every((id) => (world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(id) as { status: string }).status === "applied"), "both queued commands to be applied");
			await context.agentRuntime?.waitForIdle();
			// Applied in queue order: the queued message command first, then the notice command.
			// Each command's input Item starts one Turn; the Turns' order is the order the commands ran in.
			const inputOf = (id: string) => (world.db.sqlite.prepare("SELECT input_item_id AS item FROM commands WHERE command_id=?").get(id) as { item: string }).item;
			const ran = world.db.sqlite.prepare("SELECT input_item_id AS item FROM turns WHERE conversation_id=? AND input_item_id IN (?, ?) ORDER BY rowid").all(ada.conversationId, inputOf(queuedIds[0] as string), inputOf(queuedIds[1] as string)) as Array<{ item: string }>;
			expect(ran.map((row) => row.item)).toEqual(queuedIds.map(inputOf));
			expect(adapter.requests).toHaveLength(3);
		} finally { await stop(env); }
	}, testTime(60_000));

	it("is not reachable through Captain's Resume route: Captain's executor never runs a Teammate's Turn", async () => {
		const env = await open();
		const { world, ada, adapter, context, captainCalls } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			const before = (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
			const response = await handleAppServerHttpMutationRequest(context, {
				method: "POST", path: `/sessions/${context.sessionId}/captain-turns/${turnId}/resume`,
				body: JSON.stringify({ client_command_id: "captain_route_resume", payload: { conversation_id: ada.conversationId, requested_by: { actor_id: ada.actorId, conversation_id: ada.conversationId } } }),
			});
			expect(bodyOf(response)).toMatchObject({ status: "failed" });
			await context.agentRuntime?.drainReadyTurns();
			expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(before);
			expect(retryTurns(world, turnId)).toEqual([]);
			expect(adapter.requests).toEqual([]);
			expect(captainCalls.filter((name) => name === "recoverTurn")).toEqual([]);
		} finally { await stop(env); }
	}, testTime(60_000));
	it("shows the page of the Teammate's conversation the exact Turn to resume and what waits behind it, until the Resume is made", async () => {
		const env = await open();
		const { world, ada, context } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			queueChatMessage(world, ada, "later");
			expect(submitAgentDirectMessage({ db: world.db, conversationId: ada.conversationId, clientCommandId: "direct_later", text: "typed later", at: "2030-06-02T00:00:00.000Z" }).queued).toBe(true);
			const before = await readConversationPage(context, ada.conversationId);
			expect(before).toMatchObject({ retryable_interrupted_turn_id: turnId, queued_behind_resume_count: 2 });
			expect(bodyOf(await resumeRoute(context, ada, turnId, "resume_chat")).status).toBe("completed");
			await until(() => retryTurns(world, turnId)[0]?.status === "completed", "the retry Turn to complete");
			const after = await readConversationPage(context, ada.conversationId);
			expect(after).not.toHaveProperty("retryable_interrupted_turn_id");
			expect(after).not.toHaveProperty("queued_behind_resume_count");
		} finally { await stop(env); }
	}, testTime(60_000));
	it("counts every message that waits behind the Resume, not only the 20 the page previews (1 interruption + 25 typed messages shows 25)", async () => {
		const env = await open();
		const { world, ada, context } = env;
		try {
			const turnId = cutOffChat(world, ada, "ada_chat");
			for (let index = 0; index < 25; index += 1)
				submitAgentDirectMessage({ db: world.db, conversationId: ada.conversationId, clientCommandId: `direct_${index}`, text: `typed ${index}`, at: `2030-06-02T00:00:${String(index).padStart(2, "0")}.000Z` });
			const page = await readConversationPage(context, ada.conversationId);
			expect(page).toMatchObject({ retryable_interrupted_turn_id: turnId, queued_behind_resume_count: 25 });
			// The preview itself stays at 20.
			expect((page as { pending_agent_messages: unknown[] }).pending_agent_messages).toHaveLength(20);
		} finally { await stop(env); }
	}, testTime(60_000));
});
