import { describe, expect, it } from "vitest";
import { ToolWorkProtectionError } from "../../../../../core/policy/toolWorkProtection";
import type { JsonValue } from "../../../../../core";
import {
	appendStorageToolInvocationPersistenceEventInTx,
	applyQueuedCommand,
	applyIdleConversationQueuedSends,
	createStorageToolInvocationPersistence,
	createActorConversation,
	completeToolInvocation,
	startTurn,
	submitCommand,
	deliverNoticeSourcesAsInputBatch,
	deliverRuntimeNoticeAsInput,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { addTeammate, addTurn, endChild, endShell, finishTurn, openIdleWorld, shellExitNoticeId, CAPTAIN_HANDLE, spawnNotifyChild, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { readTurnInterruptSummarySync } from "../../../../../storage";
import { markTurnInterruptCleanupPrepared, markTurnInterruptCleanupProgress, submitTurnInterruptCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import { turnInterruptCleanupKeys } from "../../../../../storage/conversations/turnInterruptState";
import { submitTurnSteerActionCommand, submitTurnSteerCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	readToolFailureStreakSync,
	resolveToolWorkTargets,
	type ToolWorkCountFact,
} from "../../../../../storage/operations/toolWorkCountPolicy";
import {
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
	type ToolInvocationRequestIdentity,
	type ToolInvocationPersistenceEvent,
	type ToolResult,
} from "../../../../../tools";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

const failed: ToolResult = {
	ok: false,
	summary: "Actual failure",
	error: { code: "test_failure", message: "Actual failure" },
};
const succeeded: ToolResult = { ok: true, summary: "Success" };
const toolIds = [
	"tool:file.write",
	"tool:file.update",
	"tool:graph.update",
	"tool:graph.create",
	"tool:search.grep",
	"mcp:server.call",
];

describe("durable behavioral Tool work protection", () => {
	it("keeps A failures across B success and changed repair content, and resets only on A success", async () => {
		const f = await fixture();
		const first = await run(f, "tool:file.write", {
			path: "a.txt",
			content: "first",
		});
		await run(
			f,
			"tool:file.write",
			{ path: "b.txt", content: "other" },
			succeeded,
		);
		await run(f, "tool:file.update", {
			path: "./a.txt",
			replacements: [{ old_text: "old", new_text: "corrected" }],
		});
		expect(streak(f.db, first.tool_invocation_id)).toBe(2);
		await run(
			f,
			"tool:file.update",
			{ path: "a.txt", replacements: [] },
			succeeded,
		);
		expect(streak(f.db, first.tool_invocation_id)).toBe(0);
		await run(f, "tool:file.write", { path: "a.txt", content: "third" });
		expect(streak(f.db, first.tool_invocation_id)).toBe(1);
	});

	it("blocks before attempt eleven, survives reopen and replays a recorded terminal without new admission", async () => {
		const f = await fixture();
		const requests = [];
		for (let i = 0; i < 10; i++)
			requests.push(
				await run(f, "tool:file.write", { path: "a.txt", content: `${i}` }),
			);
		expect(f.calls).toBe(10);
		await expect(
			run(f, "tool:file.write", { path: "a.txt", content: "correction" }),
		).rejects.toMatchObject({
			code: "TOOL_CONSECUTIVE_FAILURE_LIMIT",
			detail: { count: 10, limit: 10 },
		});
		expect(invocationCount(f.db)).toBe(10);
		f.db = await reopenTempSessionDb(f.db);
		await expect(
			run(f, "tool:file.update", { path: "a.txt" }),
		).rejects.toBeInstanceOf(ToolWorkProtectionError);
		const first = requests[0];
		if (!first) throw new Error("Missing first invocation");
		const replay = await run(
			f,
			"tool:file.write",
			{ path: "a.txt", content: "0" },
			failed,
			{ id: first.tool_invocation_id },
		);
		expect(replay.result.ok).toBe(false);
		expect(f.calls).toBe(10);
		expect(invocationCount(f.db)).toBe(10);
		expect(streak(f.db, first.tool_invocation_id)).toBe(10);
	});

	it("allows one real fresh user instruction attempt, consumes it even when cancelled, and resets after a later successful manual attempt", async () => {
		const f = await fixture();
		let first = "";
		for (let i = 0; i < 10; i++) {
			const executed = await run(f, "tool:file.write", {
				path: "a.txt",
				content: "bad",
			});
			first ||= executed.tool_invocation_id;
		}
		await newInstruction(f, "Correct the failing file");
		const cancelled = await run(
			f,
			"tool:file.write",
			{ path: "a.txt", content: "new" },
			failed,
			{ cancel: true },
		);
		expect(
			workFact(f.db, cancelled.tool_invocation_id).targets[0]?.manual_epoch,
		).toBeGreaterThan(0);
		expect(streak(f.db, first)).toBe(10);
		f.db = await reopenTempSessionDb(f.db);
		await expect(
			run(f, "tool:file.write", { path: "a.txt" }),
		).rejects.toBeInstanceOf(ToolWorkProtectionError);
		await newInstruction(f, "Try the actual corrected file once");
		await run(
			f,
			"tool:file.update",
			{ path: "a.txt", replacements: [] },
			succeeded,
		);
		expect(streak(f.db, first)).toBe(0);
		await run(f, "tool:file.write", { path: "a.txt", content: "later" });
		expect(streak(f.db, first)).toBe(1);
	});

	it("does not treat an input queued before the failures as a new manual grant", async () => {
		const f = await fixture();
		const queued = queueInstruction(f, "This was queued earlier");
		for (let i = 0; i < 10; i++)
			await run(f, "tool:file.write", { path: "a.txt", content: "bad" });
		ensureRunning(f);
		terminalizeTurn(f.db, { turn_id: f.owner.turn_id, status: "failed" });
		const applied = applyQueuedCommand(f.db, queued);
		if (!applied.applied_turn_id)
			throw new Error("Queued input was not applied");
		f.owner.turn_id = applied.applied_turn_id;
		await expect(
			run(f, "tool:file.write", { path: "a.txt" }),
		).rejects.toBeInstanceOf(ToolWorkProtectionError);
	});

	it("keeps Graph repair identity across candidates and treats real MCP/network-labelled tool failures as failures", async () => {
		const f = await fixture();
		const graph = await run(f, "tool:graph.update", {
			graph_id: "graph_a",
			graph: { nodes: [1] },
		});
		await run(
			f,
			"tool:graph.update",
			{ graph_id: "graph_b", graph: { nodes: [] } },
			succeeded,
		);
		await run(f, "tool:graph.update", {
			graph_id: "graph_a",
			base_preview_id: "new_preview",
			graph: { nodes: [2, 3] },
		});
		expect(streak(f.db, graph.tool_invocation_id)).toBe(2);
		const mcp = await run(
			f,
			"mcp:server.call",
			{ resource_uri: "resource:a" },
			{
				ok: false,
				summary: "Network diagnostic",
				error: {
					code: "mcp_protocol_error",
					message: "network unavailable",
					retryable: true,
				},
			},
		);
		expect(streak(f.db, mcp.tool_invocation_id)).toBe(1);
	});

	it("keeps a Graph creation intent across candidate renames but separates a new user creation task", async () => {
		const f = await fixture();
		const first = await run(f, "tool:graph.create", { title: "first", graph: { nodes: [1] } });
		await run(f, "tool:graph.create", { title: "renamed correction", graph: { nodes: [2] } });
		expect(streak(f.db, first.tool_invocation_id)).toBe(2);
		await newInstruction(f, "Create a different graph");
		const other = await run(f, "tool:graph.create", { title: "unrelated task", graph: { nodes: [3] } });
		expect(streak(f.db, first.tool_invocation_id)).toBe(2);
		expect(streak(f.db, other.tool_invocation_id)).toBe(1);
		expect(workFact(f.db, first.tool_invocation_id).targets[0]?.key).not.toBe(workFact(f.db, other.tool_invocation_id).targets[0]?.key);
	});

	it("ignores cancellation and resets Search failures after a genuine successful empty result", async () => {
		const f = await fixture();
		const search = await run(f, "tool:search.grep", { query: "[" });
		await run(f, "tool:search.grep", { query: "cancel" }, failed, {
			cancel: true,
		});
		expect(streak(f.db, search.tool_invocation_id)).toBe(1);
		await run(
			f,
			"tool:search.grep",
			{ query: "valid" },
			{
				ok: true,
				summary: "No matches",
				structured: { match_count: 0, matches: [] },
			},
		);
		expect(streak(f.db, search.tool_invocation_id)).toBe(0);
	});

	it("rolls back every shared start and manual consumption when an atomic batch member is blocked", async () => {
		const f = await fixture();
		for (const path of ["a.txt", "b.txt"])
			for (let i = 0; i < 10; i++) await run(f, "tool:file.write", { path });
		await newInstruction(f, "Correct both files once");
		await run(f, "tool:file.write", { path: "b.txt" }, failed, {
			cancel: true,
		});
		ensureRunning(f);
		const before = invocationCount(f.db);
		expect(() =>
			f.db.transactionImmediate?.((tx) => {
				appendStorageToolInvocationPersistenceEventInTx(
					tx,
					startEvent(f, "batch_a", "a.txt"),
				);
				appendStorageToolInvocationPersistenceEventInTx(
					tx,
					startEvent(f, "batch_b", "b.txt"),
				);
			}),
		).toThrow(ToolWorkProtectionError);
		expect(invocationCount(f.db)).toBe(before);
		const admitted = await run(
			f,
			"tool:file.write",
			{ path: "a.txt" },
			succeeded,
		);
		expect(
			workFact(f.db, admitted.tool_invocation_id).targets[0]?.manual_epoch,
		).toBeGreaterThan(0);
	});

	it("counts a deferred tool's actual owner settlement without an adapter terminal callback", async () => {
		const f = await fixture();
		const execution = await run(
			f,
			"tool:file.write",
			{ path: "a.txt" },
			{ ok: true, summary: "Waiting for owner", completion: "deferred" },
		);
		expect(streak(f.db, execution.tool_invocation_id)).toBe(0);
		completeToolInvocation(f.db, {
			tool_invocation_id: execution.tool_invocation_id,
			outcome: "failure",
			error: { code: "deferred_failure" },
		});
		expect(streak(f.db, execution.tool_invocation_id)).toBe(1);
	});

	it("does not grant manual permission to a fresh automatic child Turn in the same parent task", async () => {
		const f = await fixture();
		const parent = { ...f.owner };
		createActorConversation(f.db, {
			actor_id: "actor_child",
			conversation_id: "conversation_child",
			actor_kind: "ordinary",
			parent_actor_id: parent.actor_id,
		});
		const child = (ordinal: number) =>
			f.db.transaction((tx) => {
				const item = appendAcceptedItemInTx(tx, {
					conversation_id: "conversation_child",
					item_kind: "user_input",
					text_body: "Automatic child input",
				});
				return createTurnInTx(tx, {
					turn_id: `child_${ordinal}`,
					actor_id: "actor_child",
					conversation_id: "conversation_child",
					input_item_id: item.item_id,
					parent_turn_id: parent.turn_id,
				}).turn_id;
			});
		f.owner = {
			...parent,
			actor_id: "actor_child",
			conversation_id: "conversation_child",
			turn_id: child(1),
		};
		for (let i = 0; i < 10; i++)
			await run(f, "tool:file.write", { path: "a.txt" });
		ensureRunning(f);
		terminalizeTurn(f.db, { turn_id: f.owner.turn_id, status: "failed" });
		f.owner.turn_id = child(2);
		await expect(
			run(f, "tool:file.write", { path: "a.txt" }),
		).rejects.toBeInstanceOf(ToolWorkProtectionError);
	});

	describe("a Teammate the user talks to directly", () => {
		async function teammateFixture() {
			const f = await fixture();
			createActorConversation(f.db, {
				actor_id: "actor_direct_teammate",
				conversation_id: "conversation_direct_teammate",
				actor_kind: "teammate",
				parent_actor_id: f.owner.actor_id,
				teammate_id: "teammate:direct",
			});
			const asTeammate = (turnId: string) => {
				f.owner = {
					...f.owner,
					actor_id: "actor_direct_teammate",
					conversation_id: "conversation_direct_teammate",
					turn_id: turnId,
				};
				ensureRunning(f);
			};
			// The page's current queued direct-chat command, applied when the Teammate is idle.
			const send = (text: string) =>
				submitAgentDirectMessage({
					db: f.db,
					conversationId: "conversation_direct_teammate",
					clientCommandId: `direct_${++f.sequence}`,
					text,
				});
			const chat = (text: string) => {
				const sent = send(text);
				if (!sent.turnId) throw new Error("Direct message was queued, not started");
				asTeammate(sent.turnId);
			};
			const failTenTimes = async () => {
				let first = "";
				for (let i = 0; i < 10; i++) {
					const executed = await run(f, "tool:file.write", { path: "a.txt", content: "bad" });
					first ||= executed.tool_invocation_id;
				}
				await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
				terminalizeTurn(f.db, { turn_id: f.owner.turn_id, status: "failed" });
				return first;
			};
			return { f, asTeammate: asTeammate, chat, send, failTenTimes };
		}

		it("lets the user's next message grant one more attempt, as it does for Captain", async () => {
			const { f, chat, failTenTimes } = await teammateFixture();
			chat("First task");
			const first = await failTenTimes();
			chat("Please try the corrected file");
			const retried = await run(f, "tool:file.write", { path: "a.txt", content: "fixed" }, succeeded);
			expect(workFact(f.db, retried.tool_invocation_id).targets[0]?.manual_epoch).toBeGreaterThan(0);
			expect(streak(f.db, first)).toBe(0);
		});

		it("does not let a message that was queued before the failures grant an attempt when it later becomes a Turn", async () => {
			const { f, asTeammate: asTeammate, chat, send, failTenTimes } = await teammateFixture();
			chat("First task");
			// The Teammate is busy: the message is queued and no Turn is made for it yet.
			const early = send("Also do this afterwards");
			expect(early).toMatchObject({ queued: true });
			await failTenTimes();
			expect(applyIdleConversationQueuedSends(f.db)).toHaveLength(1);
			const row = f.db.sqlite.prepare("SELECT turn_id FROM turns WHERE input_item_id=?").get(early.itemId) as { turn_id: string };
			asTeammate(row.turn_id);
			await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
			// A message sent after the failures, once the Teammate is idle again, does grant one.
			terminalizeTurn(f.db, { turn_id: f.owner.turn_id, status: "completed" });
			chat("Now fix it");
			await run(f, "tool:file.write", { path: "a.txt", content: "fixed" }, succeeded);
		});
	});

	// The notice Turn is the real thing: a background Nimbling ended, and its delivery record points at the queued input Item.
	it.each(["Captain", "a Teammate"] as const)("does not let a runtime notice Turn grant %s an attempt", async (who) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const handle = who === "Captain" ? CAPTAIN_HANDLE : addTeammate(world, "notice");
		const f = {
			db: world.db,
			owner: { actor_id: handle.actorId, conversation_id: handle.conversationId, turn_id: addTurn(world, handle, "notice_work"), session_id: world.db.session.session_id },
			calls: 0,
			sequence: 0,
		} as unknown as Fixture;
		const child = spawnNotifyChild(world, handle, f.owner.turn_id, "notice_child");
		for (let i = 0; i < 10; i++) await run(f, "tool:file.write", { path: "a.txt", content: "bad" });
		await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
		finishTurn(world, f.owner.turn_id, handle.conversationId);
		endChild(world, child.childTurnId);
		deliverNoticeSourcesAsInputBatch(world.db, { sources: [{ kind: "agent_spawn", id: child.agentSpawnId }], conversation_id: handle.conversationId, render: notice => notice.notice_id, render_agent_spawn: () => "[Runtime notice, not a user message] Nimbling ended", label_sources: true, now: world.tick() });
		const queued = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id=?").get(`agent_spawn_notice_${child.agentSpawnId}`) as { command_id: string } | null;
		if (!queued) throw new Error("Notice was not queued");
		const applied = applyQueuedCommand(world.db, queued.command_id, undefined, world.tick());
		if (!applied.applied_turn_id) throw new Error("Notice was not applied");
		f.owner.turn_id = applied.applied_turn_id;
		startTurn(world.db, applied.applied_turn_id, world.tick());
		await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
	});

	describe("in a world with background work", () => {
		async function idleFixture(who: "Captain" | "a Teammate") {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			const handle = who === "Captain" ? CAPTAIN_HANDLE : addTeammate(world, "notice");
			const turn = addTurn(world, handle, "bg_work");
			const f = {
				db: world.db,
				owner: { actor_id: handle.actorId, conversation_id: handle.conversationId, turn_id: turn, session_id: world.db.session.session_id },
				calls: 0,
				sequence: 0,
			} as unknown as Fixture;
			const lockTarget = async () => {
				for (let i = 0; i < 10; i++) await run(f, "tool:file.write", { path: "a.txt", content: "bad" });
				await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
			};
			const resume = (turnId: string) => {
				f.owner.turn_id = turnId;
				const status = (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;
				if (status === "queued") startTurn(world.db, turnId, world.tick());
			};
			return { world, handle, f, turn, lockTarget, resume };
		}

		it.each(["Captain", "a Teammate"] as const)("does not let the end of a background command grant %s an attempt", async (who) => {
			const { world, handle, f, turn, lockTarget, resume } = await idleFixture(who);
			const shell = startAsyncShell(world, turn, "bg_shell");
			const noticeId = shellExitNoticeId(shell.toolInvocationId);
			resume(turn);
			await lockTarget();
			finishTurn(world, turn, handle.conversationId);
			endShell(world, shell.processRef);
			expect(deliverRuntimeNoticeAsInput(world.db, { notice_id: noticeId, conversation_id: handle.conversationId, render: () => "[Runtime notice, not a user message] command ended", now: world.tick() }).kind).toBe("queued");
			const queued = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id LIKE ? ORDER BY rowid DESC").get(`%${noticeId}%`) as { command_id: string } | null;
			if (!queued) throw new Error("Notice was not queued");
			const applied = applyQueuedCommand(world.db, queued.command_id, undefined, world.tick());
			if (!applied.applied_turn_id) throw new Error("Notice was not applied");
			resume(applied.applied_turn_id);
			await expect(run(f, "tool:file.write", { path: "a.txt" })).rejects.toBeInstanceOf(ToolWorkProtectionError);
		});

		it("lets Captain's Send now (an interrupting message) grant an attempt: it is a real message of the user", async () => {
			const { world, f, turn, lockTarget, resume } = await idleFixture("Captain");
			resume(turn);
			await lockTarget();
			const result = submitTurnInterruptCommand(world.db, {
				client_command_id: "send_now_after_failures",
				conversation_id: "conversation_captain",
				expected_turn_id: turn,
				input_content: { parts: [{ type: "text" as const, text: "Try the corrected file now" }] },
				now: world.tick(),
			}, { runtimeAvailable: true });
			if (result.kind !== "accepted") throw new Error(`Send now was ${result.kind}`);
			const replacement = world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE retry_of_turn_id IS NULL AND status='queued' AND conversation_id='conversation_captain' ORDER BY turn_ordinal DESC").get() as { turn_id: string } | null;
			if (!replacement) throw new Error("Send now made no replacement Turn");
			// The runtime's cleanup of the interrupted Turn is not what is under test: record it as done, as the runtime does.
			const summary = world.db.transaction((tx) => readTurnInterruptSummarySync(tx, result.command.command_id));
			if (!summary) throw new Error("Send now has no interrupt summary");
			const step = { command_id: result.command.command_id, required_event_seq: summary.cleanup.required_event_seq!, scope: summary.cleanup.scope! };
			markTurnInterruptCleanupProgress(world.db, { ...step, completed_keys: turnInterruptCleanupKeys(step.scope), now: world.tick() });
			markTurnInterruptCleanupPrepared(world.db, { ...step, now: world.tick() });
			resume(replacement.turn_id);
			const retried = await run(f, "tool:file.write", { path: "a.txt", content: "fixed" }, succeeded);
			expect(workFact(f.db, retried.tool_invocation_id).targets[0]?.manual_epoch).toBeGreaterThan(0);
		});

		it("lets Captain's turning a Guide into a queued message grant an attempt: it is a new decision of the user (a change from before)", async () => {
			const { world, f, turn, lockTarget, resume } = await idleFixture("Captain");
			resume(turn);
			const steer = submitTurnSteerCommand(world.db, {
				client_command_id: "guide_before_failures",
				conversation_id: "conversation_captain",
				expected_turn_id: turn,
				input_content: { parts: [{ type: "text" as const, text: "Try something else" }] },
				now: world.tick(),
			}, { modelBackedRuntime: true });
			if (steer.kind !== "accepted") throw new Error(`Guide was ${steer.kind}`);
			await lockTarget();
			terminalizeTurn(world.db, { turn_id: turn, status: "failed", terminal_at: world.tick() });
			const carrier = submitTurnSteerActionCommand(world.db, {
				command_type: "steer.retarget_as_queue",
				client_command_id: "retarget_after_failures",
				conversation_id: "conversation_captain",
				steer_command_id: steer.command.command_id,
				now: world.tick(),
			});
			if (carrier.kind !== "accepted") throw new Error(`Retarget was ${carrier.kind}`);
			const applied = applyQueuedCommand(world.db, carrier.command.command_id, undefined, world.tick());
			if (!applied.applied_turn_id) throw new Error("Carrier was not applied");
			resume(applied.applied_turn_id);
			const retried = await run(f, "tool:file.write", { path: "a.txt", content: "fixed" }, succeeded);
			expect(workFact(f.db, retried.tool_invocation_id).targets[0]?.manual_epoch).toBeGreaterThan(0);
		});
	});

	it("normalizes actual cwd, resource selectors and conservative Shell program scope without repair-content hashes", () => {
		const identity = identityFor("tool:file.write", { path: "src/a.ts" });
		expect(resolveToolWorkTargets(identity)).toEqual(
			resolveToolWorkTargets({
				...identity,
				input: { path: "/actual/work/src/a.ts", content: "different" },
			}),
		);
		const shell = identityFor("tool:shell.exec", { command: "git status" });
		expect(resolveToolWorkTargets(shell)).toEqual(
			resolveToolWorkTargets({
				...shell,
				input: { command: "git diff --stat" },
			}),
		);
		expect(
			resolveToolWorkTargets({
				...shell,
				input: { command: "python script.py" },
			}),
		).not.toEqual(resolveToolWorkTargets(shell));
		expect(
			resolveToolWorkTargets(
				identityFor("mcp:server.call", { resource_uri: "resource:a" }),
			),
		).not.toEqual(
			resolveToolWorkTargets(
				identityFor("mcp:server.call", { resource_uri: "resource:b" }),
			),
		);
	});
});

describe("argument-less file calls and failure wording", () => {
	it("persists an empty-argument file call without a work count, and later real edits keep their own count", async () => {
		const f = await fixture();
		for (const tool of ["tool:file.write", "tool:file.update"]) {
			const empty = await run(f, tool, {});
			expect(workFact(f.db, empty.tool_invocation_id)).toBeUndefined();
		}
		expect(invocationCount(f.db)).toBe(2);
		const real = await run(f, "tool:file.write", { path: "a.txt", content: "x" });
		expect(streak(f.db, real.tool_invocation_id)).toBe(1);
	});

	it("gives an empty-argument file call no repair target, keeps the file path as the label and names the tool in the error", () => {
		for (const tool of ["tool:file.write", "tool:file.update"]) {
			expect(resolveToolWorkTargets(identityFor(tool, {}))).toEqual([]);
			expect(resolveToolWorkTargets(identityFor(tool, { content: "x" }))).toEqual([]);
		}
		const [target] = resolveToolWorkTargets(identityFor("tool:file.update", { path: "src/a.ts" }));
		expect(target?.label).toBe("/actual/work/src/a.ts");
		const error = new ToolWorkProtectionError({
			scope_key: "s",
			target_key: target?.key ?? "k",
			target_label: target?.label ?? "l",
			tool_id: "tool:file.update",
			count: 10,
			limit: 10,
		});
		expect(error.message).toBe(
			"file.update has failed 10 consecutive times on /actual/work/src/a.ts. Correct the problem and explicitly retry once.",
		);
		expect(error.detail.tool_id).toBe("tool:file.update");
	});
});

async function fixture() {
	const db = await openTempSessionDb();
	return {
		db,
		owner: createRunningTestTurnOwner(db, "tool_work"),
		calls: 0,
		sequence: 0,
	};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function ensureRunning(f: Fixture) {
	const turn = f.db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(f.owner.turn_id) as { status: string };
	if (turn.status === "queued") startTurn(f.db, f.owner.turn_id);
}
async function run(
	f: Fixture,
	toolId: string,
	input: JsonValue,
	result = failed,
	options: { id?: string; cancel?: boolean } = {},
) {
	ensureRunning(f);
	const service = createToolInvocationService({
		registry: createToolRegistry(
			toolIds.map((toolId) => ({
				spec: {
					tool_id: toolId,
					kind: "builtin" as const,
					description: "Actual test-owned Tool",
					input_schema: { type: "object" as const },
				},
				workCountCwd: "/actual/work",
				execute() {
					f.calls += 1;
					return result;
				},
			})),
		),
		persistence: createStorageToolInvocationPersistence({ db: f.db }),
	});
	return service.execute({
		tool_id: toolId,
		input,
		surface: "test",
		provenance: f.owner,
		tool_invocation_id: options.id ?? `tool_work_${++f.sequence}`,
		...(options.cancel
			? { cancellation: createToolCancellationController("cancelled") }
			: {}),
	});
}
function workFact(db: SessionDbHandle, id: string): ToolWorkCountFact {
	const event = db.sqlite
		.prepare(
			"SELECT payload_json FROM events WHERE operation_id=? AND event_type='operation.starting'",
		)
		.get(id) as { payload_json: string };
	return JSON.parse(event.payload_json).work_count;
}
function streak(db: SessionDbHandle, id: string) {
	const fact = workFact(db, id);
	const target = fact.targets[0];
	if (!target) throw new Error("Missing actual work target");
	return readToolFailureStreakSync(db, fact.scope_key, target.key).count;
}
function invocationCount(db: SessionDbHandle) {
	return (
		db.sqlite
			.prepare("SELECT COUNT(*) AS count FROM tool_invocations")
			.get() as { count: number }
	).count;
}
function queueInstruction(f: Fixture, text: string) {
	const decision = submitCommand(f.db, {
		client_command_id: `instruction_${++f.sequence}`,
		command_type: "captain.send_message",
		conversation_id: f.owner.conversation_id,
		input: { text },
	});
	if (decision.kind !== "accepted")
		throw new Error(`Instruction admission ${decision.kind}`);
	return decision.command.command_id;
}
async function newInstruction(f: Fixture, text: string) {
	ensureRunning(f);
	terminalizeTurn(f.db, { turn_id: f.owner.turn_id, status: "failed" });
	const command = applyQueuedCommand(f.db, queueInstruction(f, text));
	if (!command.applied_turn_id)
		throw new Error("Manual instruction was not applied");
	f.owner.turn_id = command.applied_turn_id;
}
function identityFor(
	toolId: string,
	input: JsonValue,
): ToolInvocationRequestIdentity {
	return {
		tool_id: toolId,
		tool_kind: "builtin",
		invocation_surface: "test",
		tool_spec: {
			tool_id: toolId,
			kind: "builtin",
			description: "Test",
			input_schema: { type: "object" },
		},
		input,
		work_count_cwd: "/actual/work",
		policy_evidence: {},
		provenance: {},
	};
}
function startEvent(
	f: Fixture,
	id: string,
	path: string,
): ToolInvocationPersistenceEvent {
	return {
		event_type: "tools.tool_invocation.started",
		tool_invocation_id: id,
		operation_id: id,
		provenance: f.owner,
		payload: {},
		request_identity: {
			...identityFor("tool:file.write", { path }),
			provenance: f.owner,
		},
	};
}
