import { failRuntimeException,
	applyIdleConversationQueuedSends,
} from "../../../../../storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	setTurnSteerSelection,
	TurnSteerContinuationRequiredError,
	TurnSteerSelectionStaleError,
} from "../../../../../core/contracts/turnSteer";
import type { TransportConversationInput } from "../../../../../core/contracts/conversationInput";
import type { ModelRequest } from "../../../../../modelContext";
import {
	openSessionDb,
	closeSessionDb,
	ensureCaptainActorConversation,
	submitCommand,
	applyQueuedCommand,
	startTurn,
	terminalizeTurn,
	completeTurnWithAssistantOutput,
	completeModelCall,
	readConversationTranscriptPageSync,
	readAcceptedMessageDetailFactsSync,
	readCommandDetailFactsSync,
	createSessionImageResolver,
	recoverSessionStartup,
	readAcceptedInputContentSync,
	createGraphWithSnapshot,
	createFlowRun,
	markFlowRunRunning,
	createNodeRun,
	startNodeRun,
	createAINodeTurn,
	readCommandByIdSync,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import { appendStorageModelCallPersistenceEventInTx } from "../../../../../storage/operations/modelCallPersistence";
import {
	submitTurnSteerCommand,
	submitTurnSteerActionCommand,
} from "../../../../../storage/conversations/turnSteerFactOwner";
import {
	readTurnSteerSync,
	readTurnSteersSync,
	readPendingTurnSteersSync,
	readConversationSteersSync,
	hasTurnSteerAfterModelCallSync,
} from "../../../../../storage/conversations/turnSteerState";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { cleanupStagedInputUploads } from "../../../../../storage/commands/inputUploadStaging";
import { setArtifactStoreFailureInjectorForTesting } from "../../../../../storage/operations/artifactStore";
import {
	stageOrderedInputFixture,
	ORDERED_INPUT_PNG,
} from "../../../../support/fixtures/orderedInput.support";

import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const db of handles.splice(0)) {
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture(started = true) {
	const root = mkdtempSync(join(tmpdir(), "turn-steer-"));
	roots.push(root);
	const { db } = await openSessionDb({
		session_id: "steer",
		project_root: root,
		state_dir: root,
	});
	handles.push(db);
	ensureCaptainActorConversation(db, {
		actor_id: "captain",
		conversation_id: "conversation",
	});
	const send = command(
		submitCommand(db, {
			command_type: "captain.send_message",
			client_command_id: "initial",
			conversation_id: "conversation",
			input: { text: "initial" },
		}),
	);
	applyQueuedCommand(db, send.command_id, { turn_id: "turn" });
	if (started) startTurn(db, "turn");
	return db;
}
function command(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
function steer(
	db: SessionDbHandle,
	id: string,
	content: TransportConversationInput = { parts: [{ type: "text", text: id }] },
) {
	return submitTurnSteerCommand(
		db,
		{
			client_command_id: id,
			conversation_id: "conversation",
			expected_turn_id: "turn",
			input_content: content,
		},
		{ modelBackedRuntime: true },
	);
}
function action(
	db: SessionDbHandle,
	id: string,
	source: string,
	type: "steer.cancel" | "steer.retarget_as_queue" = "steer.cancel",
) {
	return submitTurnSteerActionCommand(db, {
		client_command_id: id,
		command_type: type,
		conversation_id: "conversation",
		steer_command_id: source,
	});
}
function request(db: SessionDbHandle, ids: string[]): ModelRequest {
	const rows = ids.map((id) => readTurnSteerSync(db, id)!);
	const req: ModelRequest = {
		model: { provider_id: "fixture", model_id: "fixture" },
		input: rows.map((row) => ({
			kind: "history",
			role_hint: "user",
			layer: "owning_actor_history",
			text: row.text,
			content: row.parts,
			provenance: { component: "messages", ref: row.input_item_id },
			priority: 7,
		})),
		provenance: {
			session_id: "steer",
			conversation_id: "conversation",
			turn_id: "turn",
			actor_id: "captain",
		},
	};
	setTurnSteerSelection(req, { turn_id: "turn", command_ids: ids });
	return req;
}
function start(db: SessionDbHandle, req: ModelRequest, id = "model") {
	db.transaction((tx) =>
		appendStorageModelCallPersistenceEventInTx(tx, {
			event_type: "model.model_call.started",
			operation_id: id,
			model_call_id: id,
			provenance: req.provenance,
			payload: {},
			request: req,
		}),
	);
}
function finish(db: SessionDbHandle, id = "model", text = "final") {
	completeModelCall(db, {
		model_call_id: id,
		responses: [{ item_kind: "assistant_output", text_body: text }],
	});
}
function counts(db: SessionDbHandle) {
	return [
		"commands",
		"turns",
		"conversation_items",
		"events",
		"artifacts",
		"artifact_links",
		"model_calls",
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
		db.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq),0) AS n FROM events")
			.get() as { n: number }
	).n;
}
function hold(
	db: SessionDbHandle,
	id: string,
	type: "queue.hold" | "queue.release",
) {
	return command(
		submitQueueManagementCommand(db, {
			command_type: type,
			client_command_id: id,
			queue_scope: "conversation:conversation",
			expected_snapshot_event_seq: readCommandQueueStateSync(
				db,
				"conversation:conversation",
			).snapshot_event_seq,
		}),
	);
}

describe("exact-Turn Steer storage", () => {
	it("fences a durable reply with later accepted Guide facts even after application or cancellation", async () => {
		const db = await fixture();
		start(db, request(db, []), "old_reply");
		expect(hasTurnSteerAfterModelCallSync(db, "turn", "old_reply")).toBe(false);
		const guide = command(steer(db, "accepted_during_reply"));
		finish(db, "old_reply");
		expect(hasTurnSteerAfterModelCallSync(db, "turn", "old_reply")).toBe(true);
		start(db, request(db, [guide.command_id]), "new_reply");
		finish(db, "new_reply");
		expect(hasTurnSteerAfterModelCallSync(db, "turn", "old_reply")).toBe(true);
		expect(hasTurnSteerAfterModelCallSync(db, "turn", "new_reply")).toBe(false);
		const cancelled = command(steer(db, "later_cancelled"));
		expect(submitTurnSteerActionCommand(db, { command_type: "steer.cancel", client_command_id: "cancel_later", steer_command_id: cancelled.command_id, conversation_id: "conversation" }).kind).toBe("accepted");
		expect(readPendingTurnSteersSync(db, "turn")).toHaveLength(0);
		expect(hasTurnSteerAfterModelCallSync(db, "turn", "new_reply")).toBe(true);
	});

	it("rejects stale/unstarted/runtime-disabled and Session paused requests without admission", async () => {
		const db = await fixture(false);
		const before = counts(db);
		expect(steer(db, "early").kind).toBe("rejected");
		expect(counts(db)).toEqual(before);
		startTurn(db, "turn");
		const req = {
			client_command_id: "flag",
			conversation_id: "conversation",
			expected_turn_id: "turn",
			input_content: { parts: [{ type: "text" as const, text: "x" }] },
		};
		expect(submitTurnSteerCommand(db, req).kind).toBe("rejected");
		const a = command(
			submitTurnSteerCommand(db, req, { modelBackedRuntime: true }),
		);
		expect(submitTurnSteerCommand(db, req).kind).toBe("idempotent");
		command(
			submitCommand(db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			}),
		);
		const paused = counts(db);
		expect(steer(db, "paused")).toMatchObject({
			kind: "rejected",
			code: "steer_session_paused",
		});
		expect(counts(db)).toEqual(paused);
		expect(readTurnSteerSync(db, a.command_id)?.status).toBe("pending");
	});
	it("applies multiple exact ordered parts atomically with ModelCall start and as-of read", async () => {
		const db = await fixture();
		const a = command(steer(db, "a")),
			b = command(steer(db, "b"));
		const cutoff = seq(db);
		expect(
			readAcceptedMessageDetailFactsSync(db, a.input_item_id!)?.command.steer
				?.status,
		).toBe("pending");
		const req = request(db, [a.command_id, b.command_id]);
		start(db, req);
		expect(
			readTurnSteersSync(db, "turn").map((x) => [
				x.status,
				x.application?.model_input_ordinal,
			]),
		).toEqual([
			["applied", 0],
			["applied", 1],
		]);
		expect(
			readTurnSteersSync(db, "turn", { throughEventSeq: cutoff }).map(
				(x) => x.status,
			),
		).toEqual(["pending", "pending"]);
		expect(readTurnSteerSync(db, a.command_id)?.application).toMatchObject({
			model_operation_status: "running",
		});
		expect(
			readCommandDetailFactsSync(db, a.command_id)?.last_event_seq,
		).toBe(readTurnSteerSync(db, a.command_id)?.application?.event_seq);
		const transcript = readConversationTranscriptPageSync(db, "conversation");
		expect(transcript?.turns[0]?.applied_inputs?.map((x) => x.item_id)).toEqual(
			[a.input_item_id, b.input_item_id],
		);
		expect(
			(
				db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get() as {
					n: number;
				}
			).n,
		).toBe(1);
		finish(db);
		expect(
			readTurnSteerSync(db, a.command_id)?.application?.model_outcome,
		).toBe("success");
		expect(action(db, "late", a.command_id).kind).toBe("rejected");
	});
	it("rolls back start and prior applications for stale/cancelled, trimmed, changed and reordered selections", async () => {
		const db = await fixture();
		const a = command(steer(db, "a")),
			b = command(steer(db, "b"));
		for (const mutate of [
			(q: ModelRequest) => {
				q.input = [...q.input].reverse();
			},
			(q: ModelRequest) => {
				q.input = [q.input[0]!];
			},
			(q: ModelRequest) => {
				q.input = [{ ...q.input[0]!, text: "changed" }, q.input[1]!];
			},
		]) {
			const q = request(db, [a.command_id, b.command_id]);
			mutate(q);
			const before = counts(db);
			expect(() => start(db, q)).toThrow(TurnSteerSelectionStaleError);
			expect(counts(db)).toEqual(before);
		}
		const q = request(db, [a.command_id, b.command_id]);
		command(action(db, "cancel-b", b.command_id));
		const before = counts(db);
		expect(() => start(db, q)).toThrow(TurnSteerSelectionStaleError);
		expect(counts(db)).toEqual(before);
		expect(
			readPendingTurnSteersSync(db, "turn").map((x) => x.command.command_id),
		).toEqual([a.command_id]);
		start(db, request(db, [a.command_id]));
	});
	it("fences final completion before terminalization but preserves actual assistant response", async () => {
		const db = await fixture();
		start(db, request(db, []));
		finish(db);
		const a = command(steer(db, "a"));
		expect(() =>
			completeTurnWithAssistantOutput(db, {
				turn_id: "turn",
				status: "completed",
				assistant: {
					conversation_id: "conversation",
					text: "final",
					model_call_id: "model",
				},
			}),
		).toThrow(TurnSteerContinuationRequiredError);
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='turn'").get(),
		).toEqual({ status: "running" });
		expect(
			db.sqlite
				.prepare(
					"SELECT text_body FROM conversation_items WHERE producer_turn_id='turn' AND item_kind='assistant_output'",
				)
				.get(),
		).toEqual({ text_body: "final" });
		start(db, request(db, [a.command_id]), "next");
		finish(db, "next", "continued");
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn",
			status: "completed",
			assistant: {
				conversation_id: "conversation",
				text: "continued",
				model_call_id: "next",
			},
		});
		const before = counts(db);
		expect(steer(db, "too-late").kind).toBe("rejected");
		expect(counts(db)).toEqual(before);
	});
	it("retargets the same Item through held Queue and keeps original admission Message identity", async () => {
		const db = await fixture();
		const a = command(steer(db, "a"));
		terminalizeTurn(db, { turn_id: "turn", status: "failed" });
		const before = seq(db);
		expect(readTurnSteerSync(db, a.command_id)?.status).toBe("needs_retarget");
		hold(db, "hold", "queue.hold");
		const carrier = command(
			action(db, "retarget", a.command_id, "steer.retarget_as_queue"),
		);
		expect(carrier.input_item_id).toBe(a.input_item_id);
		expect(readTurnSteerSync(db, a.command_id)?.status).toBe("retargeted");
		expect(
			readTurnSteerSync(db, a.command_id, { throughEventSeq: before })?.status,
		).toBe("needs_retarget");
		expect(applyQueuedCommand(db, carrier.command_id).status).toBe("queued");
		hold(db, "release", "queue.release");
		const applied = applyQueuedCommand(db, carrier.command_id, {
			turn_id: "second",
		});
		expect(applied.applied_turn_id).toBe("second");
		expect(
			readAcceptedMessageDetailFactsSync(db, a.input_item_id!)?.command
				.command_id,
		).toBe(a.command_id);
		expect(
			readCommandDetailFactsSync(db, carrier.command_id)?.effect,
		).toEqual({ kind: "turn", turn_id: "second" });
		expect(
			action(db, "retarget", a.command_id, "steer.retarget_as_queue").kind,
		).toBe("idempotent");
		expect(
			action(db, "twice", a.command_id, "steer.retarget_as_queue").kind,
		).toBe("rejected");
	});
	it("keeps pending on surviving reopen, needs_retarget after process-loss fence, and preserves consumed-token retry", async () => {
		const db = await fixture();
		const staged = await stageOrderedInputFixture(db);
		const content = { parts: [staged.parts[1]!] };
		const a = command(steer(db, "image", content));
		const row = readTurnSteerSync(db, a.command_id)!;
		const image = row.parts[0]!;
		if (image.type !== "image") throw new Error("image missing");
		expect(
			Array.from((await createSessionImageResolver(db)(image)).bytes),
		).toEqual(Array.from(ORDERED_INPUT_PNG));
		recoverSessionStartup({ db });
		expect(readTurnSteerSync(db, a.command_id)?.status).toBe("pending");
		start(db, request(db, []));
		recoverSessionStartup({ db });
		expect(readTurnSteerSync(db, a.command_id)?.status).toBe("needs_retarget");
		expect(steer(db, "image", content).kind).toBe("idempotent");
		expect(
			steer(db, "image", {
				parts: [
					{
						...(content.parts[0] as Extract<
							TransportConversationInput["parts"][number],
							{ type: "image" }
						>),
						detail: "high",
					},
				],
			}).kind,
		).toBe("conflict");
	});
	it("allows failed ModelCall retry with the same selection without duplicating first application", async () => {
		const db = await fixture();
		const a = command(steer(db, "a"));
		const req = request(db, [a.command_id]);
		start(db, req);
		completeModelCall(db, {
			model_call_id: "model",
			outcome: "failure",
			error: { code: "transient" },
		});
		setTurnSteerSelection(req, {
			turn_id: "turn",
			command_ids: [a.command_id],
			retry_of_model_call_id: "model",
		});
		start(db, req, "retry");
		finish(db, "retry");
		expect(
			(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'",
					)
					.get() as { n: number }
			).n,
		).toBe(1);
	});
	it("rolls back image publication and admission together without consuming upload tokens", async () => {
		const db = await fixture();
		const content = await stageOrderedInputFixture(db);
		const before = counts(db);
		const transaction = db.transactionImmediate!;
		db.transactionImmediate = (fn) =>
			transaction((tx) => {
				setArtifactStoreFailureInjectorForTesting(tx, (point) => {
					if (point === "after_rename_before_sql_commit")
						throw new Error("publication rollback");
				});
				return fn(tx);
			});
		try {
			expect(() => steer(db, "images", content)).toThrow(
				"publication rollback",
			);
		} finally {
			db.transactionImmediate = transaction;
		}
		expect(counts(db)).toEqual(before);
		const accepted = command(steer(db, "images", content));
		expect(
			readTurnSteerSync(db, accepted.command_id)?.parts.map((p) => p.type),
		).toEqual(["text", "image", "text", "image"]);
		const root = db.session.project_root;
		handles.splice(handles.indexOf(db), 1);
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
		const { db: reopened } = await openSessionDb({
			session_id: "steer",
			project_root: root,
			state_dir: root,
		});
		handles.push(reopened);
		expect(steer(reopened, "images", content).kind).toBe("idempotent");
	});
	it("lists Conversation Steers by admission chronology across per-Turn sequence resets", async () => {
		const db = await fixture();
		const old = [command(steer(db, "first")), command(steer(db, "second"))];
		for (const row of old)
			command(action(db, `cancel-${row.client_command_id}`, row.command_id));
		terminalizeTurn(db, { turn_id: "turn", status: "failed" });
		const send = command(
			submitCommand(db, {
				command_type: "captain.send_message",
				client_command_id: "next",
				conversation_id: "conversation",
				input: { text: "next" },
			}),
		);
		applyQueuedCommand(db, send.command_id, { turn_id: "next-turn" });
		startTurn(db, "next-turn");
		const boundary = seq(db);
		const next = command(
			submitTurnSteerCommand(
				db,
				{
					client_command_id: "next-steer",
					conversation_id: "conversation",
					expected_turn_id: "next-turn",
					input_content: { parts: [{ type: "text", text: "next" }] },
				},
				{ modelBackedRuntime: true },
			),
		);
		expect(
			readConversationSteersSync(db, "conversation").map(
				(row) => row.steer_command_id,
			),
		).toEqual([...old.map((row) => row.command_id), next.command_id]);
		expect(
			readConversationSteersSync(db, "conversation", {
				throughEventSeq: boundary,
			}).map((row) => row.steer_command_id),
		).toEqual(old.map((row) => row.command_id));
	});
	it("retargets undelivered AINode guidance into held direct chat after terminal failure", async () => {
		const db = await fixture();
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
			conversation_id: "ai-conversation",
			input_item_id: "ai-initial",
			turn_id: "ai-turn",
		});
		const original = command(
			submitTurnSteerCommand(
				db,
				{
					client_command_id: "ai-steer",
					conversation_id: "ai-conversation",
					expected_turn_id: "ai-turn",
					input_content: { parts: [{ type: "text", text: "Later" }] },
				},
				{ modelBackedRuntime: true },
			),
		);
		failRuntimeException(db, {
			flow_run_id: "flow",
			node_run_id: "node",
			turn_id: "ai-turn",
			error: { code: "retryable" },
		});
		const retarget = {
			client_command_id: "ai-retarget",
			command_type: "steer.retarget_as_queue" as const,
			steer_command_id: original.command_id,
			conversation_id: "ai-conversation",
		};
		const carrier = command(submitTurnSteerActionCommand(db, retarget));
		expect(carrier.input_item_id).toBe(original.input_item_id);
		const scope = "conversation:ai-conversation";
		command(
			submitQueueManagementCommand(db, {
				command_type: "queue.hold",
				client_command_id: "hold-ai",
				queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
					.snapshot_event_seq,
			}),
		);
		expect(readCommandByIdSync(db, carrier.command_id)?.status).toBe(
			"queued",
		);
		expect(readCommandQueueStateSync(db, scope).pending_count).toBe(1);
		expect(
			readTurnSteerSync(db, original.command_id)?.retarget_command_id,
		).toBe(carrier.command_id);
		// Held: automatic dispatch leaves it alone even though it is the only
		// queued input of this Conversation.
		expect(applyIdleConversationQueuedSends(db)).toEqual([]);
		command(
			submitQueueManagementCommand(db, {
				command_type: "queue.release",
				client_command_id: "release-ai",
				queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
					.snapshot_event_seq,
			}),
		);
		// Released: the retargeted Guide is found and becomes a direct chat Turn
		// that reuses the same accepted Item; it is not bound to the failed node.
		const applied = applyIdleConversationQueuedSends(db);
		expect(applied.map((row) => row.command_id)).toEqual([carrier.command_id]);
		expect(
			db.sqlite
				.prepare("SELECT input_item_id, node_run_id FROM turns WHERE turn_id=?")
				.get(applied[0]?.applied_turn_id),
		).toEqual({ input_item_id: original.input_item_id, node_run_id: null });
	});
	it("edits a retarget queue carrier using its exact retained image and preserves immutable old content", async () => {
		const db = await fixture();
		const content = await stageOrderedInputFixture(db);
		const a = command(steer(db, "images", content));
		terminalizeTurn(db, { turn_id: "turn", status: "failed" });
		const carrier = command(
			action(db, "retarget", a.command_id, "steer.retarget_as_queue"),
		);
		const image = readTurnSteerSync(db, a.command_id)!.parts[1]!;
		if (image.type !== "image") throw new Error("image missing");
		command(
			submitQueueManagementCommand(db, {
				command_type: "queue.item.edit",
				client_command_id: "edit",
				queue_scope: "conversation:conversation",
				expected_snapshot_event_seq: readCommandQueueStateSync(
					db,
					"conversation:conversation",
				).snapshot_event_seq,
				target_command_id: carrier.command_id,
				input_content: {
					parts: [
						{
							type: "retained_image",
							source_item_id: image.source_item_id,
							part_ordinal: image.part_ordinal,
							artifact_id: image.artifact_id,
							detail: "low",
						},
						{ type: "text", text: "new caption" },
					],
				},
			}),
		);
		const next = readCommandQueueStateSync(db, "conversation:conversation")
			.head_command_id!;
		const applied = applyQueuedCommand(db, next, { turn_id: "edited" });
		expect(applied.input_item_id).not.toBe(a.input_item_id);
		expect(
			readAcceptedInputContentSync(db, applied.input_item_id!)?.parts.map(
				(p) => p.type,
			),
		).toEqual(["image", "text"]);
		expect(
			readAcceptedInputContentSync(db, a.input_item_id!)?.parts.map(
				(p) => p.type,
			),
		).toEqual(["text", "image", "text", "image"]);
		expect(
			(
				db.sqlite.prepare("SELECT COUNT(*) AS n FROM artifacts").get() as {
					n: number;
				}
			).n,
		).toBe(2);
	});
});
