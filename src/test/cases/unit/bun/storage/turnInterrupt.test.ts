import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	TurnInterruptCleanupPendingError,
	type TurnInterruptSummary,
	type TurnInterruptRequest,
} from "../../../../../core/contracts/turnInterrupt";
import {
	openSessionDb,
	closeSessionDb,
	ensureCaptainActorConversation,
	submitCommand,
	applyQueuedCommand,
	startTurn,
	terminalizeTurn,
	startModelCall,
	startToolInvocation,
	startInputRequest,
	completeModelCall,
	readCommandByIdSync,
	readAcceptedMessageDetailFactsSync,
	readCommandDetailFactsSync,
	recoverSessionStartup,
	createGraphWithSnapshot,
	createFlowRun,
	markFlowRunRunning,
	createNodeRun,
	startNodeRun,
	createAINodeTurn,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import {
	createActorConversation,
} from "../../../../../storage/agents/actorWriter";
import {
	acquireTeammateTurnLaneFact,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import { prepareToolResultItemInTx } from "../../../../../storage/operations/toolResultItemWriter";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import {
	submitTurnInterruptCommand,
	submitQueueRunNowCommand,
	markTurnInterruptCleanupProgress,
	markTurnInterruptCleanupPrepared,
	markTurnInterruptCleanupRetryRequired,
	setTurnInterruptFailureInjectorForTesting,
} from "../../../../../storage/conversations/turnInterruptFactOwner";
import {
	readTurnInterruptSummarySync,
	readTurnInterruptByOldTurnSync,
	readTurnInterruptByReplacementTurnSync,
	turnInterruptCleanupKeys,
	readConversationLocalStopSync,
} from "../../../../../storage/conversations/turnInterruptState";
import { openIdleWorld, CAPTAIN_HANDLE, addTurn, spawnChild } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { cleanupStagedInputUploads } from "../../../../../storage/commands/inputUploadStaging";
import { stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	spawnAgentChild,
	completeAgentChildRound,
} from "../../../../../storage/agents/agentSpawnFactOwner";
import { startManagedShell } from "../../../../../storage/operations/executionArtifactFactOwner";
const handles: SessionDbHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
	setTurnInterruptFailureInjectorForTesting(undefined);
	for (const db of handles.splice(0)) {
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture(active = true) {
	const root = mkdtempSync(join(tmpdir(), "interrupt-"));
	roots.push(root);
	const { db } = await openSessionDb({
		session_id: "interrupt",
		project_root: root,
		state_dir: root,
	});
	handles.push(db);
	ensureCaptainActorConversation(db, {
		actor_id: "captain",
		conversation_id: "conversation",
	});
	if (active) {
		const first = send(db, "initial");
		applyQueuedCommand(db, first.command_id, { turn_id: "old" });
		startTurn(db, "old");
	}
	return db;
}
function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing fixture fact");
	return value;
}
function send(db: SessionDbHandle, id: string) {
	return accepted(
		submitCommand(db, {
			command_type: "captain.send_message",
			client_command_id: id,
			conversation_id: "conversation",
			input: { text: id },
		}),
	);
}
function fresh(
	db: SessionDbHandle,
	id = "interrupt",
	extra: Partial<TurnInterruptRequest> = {},
) {
	return submitTurnInterruptCommand(
		db,
		{
			client_command_id: id,
			conversation_id: "conversation",
			expected_turn_id: "old",
			input_content: { parts: [{ type: "text", text: id }] },
			...extra,
		},
		{ runtimeAvailable: true },
	);
}
function runNow(
	db: SessionDbHandle,
	id: string,
	selected: string,
	expected: string | null,
) {
	return submitQueueRunNowCommand(
		db,
		{
			client_command_id: id,
			queue_scope: "conversation:conversation",
			target_command_id: selected,
			expected_snapshot_event_seq: readCommandQueueStateSync(
				db,
				"conversation:conversation",
			).snapshot_event_seq,
			expected_turn_id: expected,
		},
		{ runtimeAvailable: true },
	);
}
function state(db: SessionDbHandle, id: string) {
	return required(readTurnInterruptSummarySync(db, id));
}
function step(summary: TurnInterruptSummary) {
	return {
		command_id: summary.interrupt_command_id,
		required_event_seq: required(summary.cleanup.required_event_seq),
		scope: required(summary.cleanup.scope),
	};
}
function prepare(db: SessionDbHandle, summary: TurnInterruptSummary) {
	const input = step(summary);
	markTurnInterruptCleanupProgress(db, {
		...input,
		completed_keys: turnInterruptCleanupKeys(input.scope),
	});
	return markTurnInterruptCleanupPrepared(db, input);
}
function counts(db: SessionDbHandle) {
	return [
		"commands",
		"turns",
		"conversation_items",
		"events",
		"operations",
		"artifacts",
		"artifact_links",
	].map(
		(table) =>
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
	);
}
function seq(db: SessionDbHandle) {
	return (
		db.sqlite.prepare("SELECT MAX(event_seq) AS n FROM events").get() as {
			n: number;
		}
	).n;
}
function hold(db: SessionDbHandle) {
	return accepted(
		submitQueueManagementCommand(db, {
			command_type: "queue.hold",
			client_command_id: "hold",
			queue_scope: "conversation:conversation",
			expected_snapshot_event_seq: readCommandQueueStateSync(
				db,
				"conversation:conversation",
			).snapshot_event_seq,
		}),
	);
}
function model(db: SessionDbHandle, turn = "old", id = "model") {
	startModelCall(db, {
		model_call_id: id,
		turn_id: turn,
		provider_id: "fixture",
		model_id: "fixture",
	});
	db.transaction((tx) => transitionOperationRunningInTx(tx, id));
}

describe("exact Interrupt and selected Run now storage", () => {
	it("atomically fences active model and binds ordered fresh input behind durable cleanup", async () => {
		const db = await fixture();
		model(db);
		const content = await stageOrderedInputFixture(db);
		const command = accepted(fresh(db, "fresh", { input_content: content }));
		const summary = state(db, command.command_id);
		expect(summary).toMatchObject({
			old_turn_id: "old",
			input_command_id: command.command_id,
			input_item_id: command.input_item_id,
			cleanup: {
				status: "pending",
				scope: {
					turn_ids: ["old"],
					operations: [{ operation_id: "model", operation_kind: "model" }],
				},
			},
		});
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='old'").get(),
		).toEqual({ status: "interrupted" });
		expect(
			db.sqlite
				.prepare("SELECT outcome FROM operations WHERE operation_id='model'")
				.get(),
		).toEqual({ outcome: "interrupted" });
		const before = counts(db);
		expect(() => startTurn(db, summary.replacement_turn_id)).toThrow(
			TurnInterruptCleanupPendingError,
		);
		expect(() => model(db, summary.replacement_turn_id, "blocked")).toThrow(
			TurnInterruptCleanupPendingError,
		);
		expect(counts(db)).toEqual(before);
		expect(() =>
			completeModelCall(db, {
				model_call_id: "model",
				responses: [{ item_kind: "assistant_output", text_body: "late" }],
			}),
		).toThrow();
		const cutoff = seq(db);
		const prepared = prepare(db, summary);
		expect(prepared.cleanup.status).toBe("prepared");
		expect(
			readTurnInterruptSummarySync(db, command.command_id, {
				throughEventSeq: cutoff,
			})?.cleanup.status,
		).toBe("pending");
		startTurn(db, summary.replacement_turn_id);
		model(db, summary.replacement_turn_id, "replacement");
		expect(
			readAcceptedMessageDetailFactsSync(db, required(command.input_item_id))
				?.interrupt?.replacement_turn_id,
		).toBe(summary.replacement_turn_id);
		expect(
			readTurnInterruptByOldTurnSync(db, "old")?.interrupt_command_id,
		).toBe(command.command_id);
		expect(
			readTurnInterruptByReplacementTurnSync(db, summary.replacement_turn_id)
				?.cleanup.status,
		).toBe("prepared");
	});
	it("promotes exact held idle input without interrupt and preserves siblings and immutable application owner", async () => {
		const db = await fixture(false);
		const a = send(db, "A"),
			b = send(db, "B"),
			c = send(db, "C");
		hold(db);
		const revision = readCommandQueueStateSync(
			db,
			"conversation:conversation",
		).snapshot_event_seq;
		const request = {
			client_command_id: "run-b",
			queue_scope: "conversation:conversation",
			target_command_id: b.command_id,
			expected_snapshot_event_seq: revision,
			expected_turn_id: null,
		};
		const control = accepted(
			submitQueueRunNowCommand(db, request, { runtimeAvailable: true }),
		);
		const summary = state(db, control.command_id);
		expect(control.applied_turn_id).toBeNull();
		expect(summary.cleanup).toEqual({
			status: "not_required",
			completed_keys: [],
		});
		expect(summary.old_turn_id).toBeUndefined();
		expect(readCommandByIdSync(db, b.command_id)?.applied_turn_id).toBe(
			summary.replacement_turn_id,
		);
		expect(
			readCommandQueueStateSync(db, "conversation:conversation"),
		).toMatchObject({
			held: true,
			ordered_command_ids: [a.command_id, c.command_id],
		});
		expect(
			readAcceptedMessageDetailFactsSync(db, required(b.input_item_id))?.command
				.command_id,
		).toBe(b.command_id);
		expect(
			readCommandDetailFactsSync(db, control.command_id)?.interrupt
				?.selected_command_id,
		).toBe(b.command_id);
		expect(submitQueueRunNowCommand(db, request).kind).toBe("idempotent");
		expect(
			submitQueueRunNowCommand(db, {
				...request,
				target_command_id: a.command_id,
			}).kind,
		).toBe("conflict");
		startTurn(db, summary.replacement_turn_id);
	});
	it("keeps active Run now siblings held and rejects changing active/idle snapshots without effects", async () => {
		const db = await fixture();
		const a = send(db, "A"),
			b = send(db, "B");
		hold(db);
		const before = counts(db);
		expect(runNow(db, "wrong-idle", b.command_id, null)).toMatchObject({
			kind: "rejected",
			code: "interrupt_target_stale",
		});
		expect(counts(db)).toEqual(before);
		const control = accepted(runNow(db, "run-b", b.command_id, "old"));
		const summary = state(db, control.command_id);
		expect(summary.old_turn_id).toBe("old");
		expect(
			readCommandQueueStateSync(db, "conversation:conversation"),
		).toMatchObject({ held: true, ordered_command_ids: [a.command_id] });
		const pending = counts(db);
		expect(runNow(db, "another", a.command_id, null).kind).toBe("rejected");
		expect(counts(db)).toEqual(pending);
		prepare(db, summary);
	});
	it("rolls back owner fence, content publication and selected application together", async () => {
		const db = await fixture();
		const content = await stageOrderedInputFixture(db);
		const before = counts(db);
		setTurnInterruptFailureInjectorForTesting((point) => {
			if (point === "after_replacement_created")
				throw new Error("atomic rollback");
		});
		expect(() => fresh(db, "fresh", { input_content: content })).toThrow(
			"atomic rollback",
		);
		expect(counts(db)).toEqual(before);
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='old'").get(),
		).toEqual({ status: "running" });
		setTurnInterruptFailureInjectorForTesting(undefined);
		expect(fresh(db, "fresh", { input_content: content }).kind).toBe(
			"accepted",
		);
		expect(fresh(db, "fresh", { input_content: content }).kind).toBe(
			"idempotent",
		);
	});
	it("persists exact partial cleanup and retry across reopen without readmission or false preparation", async () => {
		let db = await fixture();
		const content = await stageOrderedInputFixture(db);
		const command = accepted(fresh(db, "fresh", { input_content: content }));
		const summary = state(db, command.command_id);
		const input = step(summary);
		expect(() => markTurnInterruptCleanupPrepared(db, input)).toThrow(
			"interrupt_cleanup_incomplete",
		);
		expect(() =>
			markTurnInterruptCleanupProgress(db, {
				...input,
				completed_keys: ["turn:foreign"],
			}),
		).toThrow("interrupt_cleanup_key_invalid");
		markTurnInterruptCleanupRetryRequired(db, {
			...input,
			failure_codes: ["cleanup_timeout"],
		});
		const cutoff = seq(db);
		const root = db.session.project_root;
		handles.splice(handles.indexOf(db), 1);
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
		db = (
			await openSessionDb({
				session_id: "interrupt",
				project_root: root,
				state_dir: root,
			})
		).db;
		handles.push(db);
		recoverSessionStartup({ db });
		expect(state(db, command.command_id).cleanup.status).toBe("retry_required");
		expect(fresh(db, "fresh", { input_content: content }).kind).toBe(
			"idempotent",
		);
		expect(() => startTurn(db, summary.replacement_turn_id)).toThrow(
			TurnInterruptCleanupPendingError,
		);
		const progress = markTurnInterruptCleanupProgress(db, {
			...input,
			completed_keys: ["turn:old"],
		});
		expect(progress.cleanup.completed_keys).toEqual(["turn:old"]);
		const after = seq(db);
		markTurnInterruptCleanupProgress(db, {
			...input,
			completed_keys: ["turn:old"],
		});
		expect(seq(db)).toBe(after);
		markTurnInterruptCleanupPrepared(db, input);
		expect(
			readTurnInterruptSummarySync(db, command.command_id, {
				throughEventSeq: cutoff,
			})?.cleanup.status,
		).toBe("retry_required");
		startTurn(db, summary.replacement_turn_id);
	});
	it("cancels exact pending Input instead of answering it and gates real Teammate claim and Tool start", async () => {
		const db = await fixture();
		startInputRequest(db, {
			tool_invocation_id: "input",
			direct: { turn_id: "old", input: { prompt: "answer" } },
		});
		const summary = state(db, accepted(fresh(db)).command_id);
		expect(
			db.sqlite
				.prepare(
					"SELECT status FROM input_requests WHERE input_request_id='input'",
				)
				.get(),
		).toEqual({ status: "cancelled" });
		const before = counts(db);
		expect(() =>
			db.transaction((tx) =>
				acquireTeammateTurnLaneFact(tx, {
					turn_id: summary.replacement_turn_id,
				}),
			),
		).toThrow(TurnInterruptCleanupPendingError);
		expect(() =>
			startToolInvocation(db, {
				tool_id: "tool:test",
				direct: { turn_id: summary.replacement_turn_id, input: {} },
			}),
		).toThrow(TurnInterruptCleanupPendingError);
		expect(counts(db)).toEqual(before);
		prepare(db, summary);
		startTurn(db, summary.replacement_turn_id);
	});
	it("rejects pause, idle fresh interrupt and Graph scope without new effects", async () => {
		const db = await fixture(false);
		const a = send(db, "A");
		const before = counts(db);
		expect(fresh(db).kind).toBe("rejected");
		expect(
			submitQueueRunNowCommand(
				db,
				{
					client_command_id: "graph",
					queue_scope: "session:flow",
					target_command_id: a.command_id,
					expected_snapshot_event_seq: 0,
					expected_turn_id: null,
				},
				{ runtimeAvailable: true },
			).kind,
		).toBe("rejected");
		expect(counts(db)).toEqual(before);
		accepted(
			submitCommand(db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			}),
		);
		const paused = counts(db);
		expect(runNow(db, "paused", a.command_id, null)).toMatchObject({
			kind: "rejected",
			code: "interrupt_session_paused",
		});
		expect(counts(db)).toEqual(paused);
	});
	it("captures exact child and Shell identities and requires all partial cleanup keys before preparation", async () => {
		const db = await fixture();
		model(db);
		completeModelCall(db, {
			model_call_id: "model",
			responses: [
				{
					item_id: "spawn-call",
					item_kind: "tool_call",
					json_body: { task: "child" },
				},
				{
					item_id: "shell-call",
					item_kind: "tool_call",
					json_body: { command: "fixture" },
				},
			],
		});
		createActorConversation(db, {
			actor_id: "child",
			actor_kind: "ordinary",
			parent_actor_id: "captain",
			conversation_id: "child-conversation",
		});
		startToolInvocation(db, {
			tool_invocation_id: "spawn",
			tool_id: "tool:agent.spawn",
			source: { model_call_id: "model", tool_call_item_id: "spawn-call" },
		});
		startToolInvocation(db, {
			tool_invocation_id: "shell-tool",
			tool_id: "tool:shell.exec",
			source: { model_call_id: "model", tool_call_item_id: "shell-call" },
		});
		db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "shell-tool",
				result: {
					ok: true,
					summary: "Fixture Shell admitted.",
					structured: { process_ref: "shell" },
				},
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "shell-tool",
				outcome: "success",
				prepared_result_item: prepared,
			});
		});
		// Storage owner fixture only: no OS process is started or claimed as cleaned.
		startManagedShell(db, {
			process_ref: "shell",
			origin_tool_invocation_id: "shell-tool",
			command: "fixture",
		});
		spawnAgentChild(db, {
			agent_spawn_id: "spawn",
			child_actor_id: "child",
			input: { task: "work" },
			child_turn_id: "child-turn",
		});
		startTurn(db, "child-turn");
		model(db, "child-turn", "child-model");
		const summary = state(db, accepted(fresh(db)).command_id),
			input = step(summary);
		expect(input.scope.turn_ids).toEqual(["old", "child-turn"]);
		expect(input.scope.operations.map((row) => row.operation_id)).toEqual([
			"child-model",
			"shell",
			"spawn",
		]);
		expect(
			db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id='child-turn'")
				.get(),
		).toEqual({ status: "interrupted" });
		expect(() =>
			completeAgentChildRound(db, {
				agent_spawn_id: "spawn",
				child_turn_id: "child-turn",
				result: { late: true },
			}),
		).toThrow();
		markTurnInterruptCleanupProgress(db, {
			...input,
			completed_keys: ["shell:shell"],
		});
		markTurnInterruptCleanupRetryRequired(db, {
			...input,
			failure_codes: ["mcp_cleanup_failed"],
		});
		const cutoff = seq(db);
		expect(() => markTurnInterruptCleanupPrepared(db, input)).toThrow(
			"interrupt_cleanup_incomplete",
		);
		markTurnInterruptCleanupProgress(db, {
			...input,
			completed_keys: ["turn:old", "turn:child-turn"],
		});
		expect(
			markTurnInterruptCleanupPrepared(db, input).cleanup.completed_keys,
		).toEqual(["shell:shell", "turn:child-turn", "turn:old"]);
		expect(
			readTurnInterruptSummarySync(db, summary.interrupt_command_id, {
				throughEventSeq: cutoff,
			})?.cleanup,
		).toMatchObject({
			status: "retry_required",
			completed_keys: ["shell:shell"],
		});
	});
	it("keeps unknown replacement Captain work behind explicit recovery after startup", async () => {
		const db = await fixture();
		const summary = state(db, accepted(fresh(db)).command_id);
		prepare(db, summary);
		startTurn(db, summary.replacement_turn_id);
		model(db, summary.replacement_turn_id, "replacement-model");
		recoverSessionStartup({ db });
		expect(
			db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id=?")
				.get(summary.replacement_turn_id),
		).toEqual({ status: "interrupted" });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS n FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?",
				)
				.get(summary.replacement_turn_id),
		).toEqual({ n: 1 });
		const queued = send(db, "later"),
			before = counts(db);
		expect(runNow(db, "bypass", queued.command_id, null)).toMatchObject({
			kind: "rejected",
			code: "interrupt_recovery_required",
		});
		expect(counts(db)).toEqual(before);
		expect(fresh(db).kind).toBe("idempotent");
	});
	it("keeps the admitted AINode interrupt associated with its original node and attempt", async () => {
		const db = await fixture(false);
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" })
			.end("end")
			.edge("in", "start", "ai")
			.edge("out", "ai", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph",
			graph_snapshot_id: "snapshot",
			graph_json: graphSnapshotDocument(graph),
		});
		createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
		markFlowRunRunning(db, "flow");
		createNodeRun(db, {
			node_run_id: "node",
			flow_run_id: "flow",
			graph_node_id: "ai",
			status: "ready",
		});
		startNodeRun(db, "node");
		createAINodeTurn(db, {
			node_run_id: "node",
			prompt: "Run",
			conversation_id: "ai",
			turn_id: "ai-old",
		});
		const request = {
			client_command_id: "interrupt-ai",
			conversation_id: "ai",
			expected_turn_id: "ai-old",
			expected_node_run_id: "node",
			input_content: {
				parts: [{ type: "text" as const, text: "Replacement" }],
			},
		};
		const summary = state(
			db,
			accepted(
				submitTurnInterruptCommand(db, request, { runtimeAvailable: true }),
			).command_id,
		);
		expect(summary).toMatchObject({
			node_run_id: "node",
			flow_run_id: "flow",
			attempt: 1,
			old_turn_id: "ai-old",
		});
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS n FROM node_runs").get(),
		).toEqual({ n: 1 });
		prepare(db, summary);

	});
});

describe("local Interrupt availability after delegated work", () => {
	it.each(["completed", "failed", "cancelled", "interrupted"] as const)("has no interruptible Turn after a foreground child is %s", async status => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const parent = addTurn(world, CAPTAIN_HANDLE, `local-stop-${status}`);
		const child = spawnChild(world, CAPTAIN_HANDLE, parent, `local-stop-${status}`, "foreground");
		const conversationId = `conversation_nimbling_local-stop-${status}`;
		startTurn(world.db, child.childTurnId, world.tick());
		expect(readConversationLocalStopSync(world.db, conversationId)).toEqual({ available: false, reason: "interrupt_owner_unavailable" });
		terminalizeTurn(world.db, { turn_id: child.childTurnId, status, terminal_at: world.tick() });
		expect(readConversationLocalStopSync(world.db, conversationId)).toEqual({ available: false, reason: "interrupt_turn_unavailable" });
	});
});
