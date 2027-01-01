import { failRuntimeException } from "../../../../../storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { parseQueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import {
	openSessionDb,
	closeSessionDb,
	ensureCaptainActorConversation,
	submitCommand,
	applyQueuedCommand,
	readCommandByIdSync,
	readAcceptedInputContentSync,
	submitConversationInputCommand,
	createSessionImageResolver,
	createGraphWithSnapshot,
	createFlowRun,
	markFlowRunRunning,
	createNodeRun,
	startNodeRun,
	createAINodeTurn,
	terminalizeTurn,
	startTurn,
	readCommandDetailFactsSync,
	type SessionDbHandle,
	type CommandRecord,
	type SubmitCommandResult,
} from "../../../../../storage";
import {
	readCommandQueueStateSync,
	readQueueManagementEffectSync,
	readQueueScopeOwnerSync,
} from "../../../../../storage/commands/commandQueueState";
import {
	readQueueEditSourceSync,
	submitQueueManagementCommand,
} from "../../../../../storage/commands/queueManagementFactOwner";
import { subscribeCommandProgress } from "../../../../../storage/commands/commandProgressSignal";
import {
	stageInputImageUpload,
	stageSmallInputFile,
	pinStagedInputUpload,
	cleanupStagedInputUploads,
} from "../../../../../storage/commands/inputUploadStaging";
import { setArtifactStoreFailureInjectorForTesting } from "../../../../../storage/operations/artifactStore";
import {
	ORDERED_INPUT_PNG,
	stageOrderedInputFixture,
} from "../../../../support/fixtures/orderedInput.support";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";

const roots: string[] = [];
const handles: SessionDbHandle[] = [];
const scope = "conversation:captain_conversation";
afterEach(async () => {
	for (const db of handles.splice(0)) {
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "queue-management-"));
	roots.push(root);
	const { db } = await openSessionDb({
		session_id: "management",
		project_root: root,
		state_dir: root,
	});
	handles.push(db);
	ensureCaptainActorConversation(db, {
		actor_id: "captain",
		conversation_id: "captain_conversation",
	});
	return db;
}
function command(result: SubmitCommandResult): CommandRecord {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
function send(db: SessionDbHandle, id: string, text = id) {
	return command(
		submitCommand(db, {
			client_command_id: id,
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text },
		}),
	);
}
type Action = QueueManagementRequest extends infer T
	? T extends QueueManagementRequest
		? Omit<
				T,
				"queue_scope" | "expected_snapshot_event_seq" | "client_command_id"
			>
		: never
	: never;
function manage(
	db: SessionDbHandle,
	id: string,
	action: Action,
	queueScope = scope,
) {
	return submitQueueManagementCommand(db, {
		...action,
		client_command_id: id,
		queue_scope: queueScope,
		expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope)
			.snapshot_event_seq,
	} as QueueManagementRequest);
}
function required<T>(value: T | null | undefined): T {
	if (value === undefined || value === null)
		throw new Error("Required test fact missing.");
	return value;
}
function counts(db: SessionDbHandle) {
	return [
		"commands",
		"conversation_items",
		"artifacts",
		"artifact_links",
		"events",
		"turns",
	].map(
		(table) =>
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
	);
}
async function reopen(db: SessionDbHandle) {
	const ref = db.session;
	handles.splice(handles.indexOf(db), 1);
	cleanupStagedInputUploads(db);
	await closeSessionDb(db);
	const opened = await openSessionDb({
		session_id: ref.session_id,
		project_root: ref.project_root,
		state_dir: ref.project_root,
	});
	handles.push(opened.db);
	return opened.db;
}

describe("durable queue management", () => {
	it("folds moves before cancelling their neighbor and preserves historical rank after reopen", async () => {
		let db = await fixture();
		const a = send(db, "A"),
			b = send(db, "B"),
			c = send(db, "C");
		const initial = readCommandQueueStateSync(db, scope);
		const move = command(
			manage(db, "move", {
				command_type: "queue.item.move",
				target_command_id: c.command_id,
				before_command_id: a.command_id,
			}),
		);
		const moved = readCommandQueueStateSync(db, scope);
		expect(moved.ordered_command_ids).toEqual([
			c.command_id,
			a.command_id,
			b.command_id,
		]);
		command(
			manage(db, "cancel", {
				command_type: "queue.item.cancel",
				target_command_id: a.command_id,
			}),
		);
		expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([
			c.command_id,
			b.command_id,
		]);
		expect(
			readCommandDetailFactsSync(db, c.command_id)?.queue_position,
		).toBe(1);
		expect(
			readCommandDetailFactsSync(db, c.command_id, {
				kind: "event_snapshot",
				event_seq: initial.snapshot_event_seq,
			})?.queue_position,
		).toBe(3);
		expect(
			readCommandDetailFactsSync(db, move.command_id)?.management
				?.effect.event_type,
		).toBe("queue.item.moved");
		db = await reopen(db);
		expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([
			c.command_id,
			b.command_id,
		]);
		expect(
			readCommandQueueStateSync(db, scope, {
				throughEventSeq: moved.snapshot_event_seq,
			}).ordered_command_ids,
		).toEqual(moved.ordered_command_ids);
		expect(readCommandByIdSync(db, c.command_id)?.queue_seq).toBe(c.queue_seq);
	});
	it("edits a nonhead at its effective position with immutable source and full legacy text", async () => {
		const db = await fixture();
		const a = send(db, "A"),
			b = send(db, "B", "x".repeat(40000)),
			c = send(db, "C");
		expect(readQueueEditSourceSync(db, b.command_id)?.parts).toEqual([
			{ type: "text", text: "x".repeat(40000) },
		]);
		command(
			manage(db, "move", {
				command_type: "queue.item.move",
				target_command_id: c.command_id,
				before_command_id: b.command_id,
			}),
		);
		const edit = command(
			manage(db, "edit", {
				command_type: "queue.item.edit",
				target_command_id: b.command_id,
				input_content: { parts: [{ type: "text", text: "B revised" }] },
			}),
		);
		const effect = readQueueManagementEffectSync(db, edit.command_id)?.effect;
		if (effect?.event_type !== "queue.item.edited")
			throw new Error("missing edit");
		expect(effect.effective_position).toBe(3);
		expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([
			a.command_id,
			c.command_id,
			effect.replacement_command_id,
		]);
		expect(readCommandByIdSync(db, b.command_id)).toMatchObject({
			status: "cancelled",
			input_item_id: b.input_item_id,
			queue_seq: b.queue_seq,
		});
		expect(
			readAcceptedInputContentSync(db, required(b.input_item_id))?.text,
		).toBe("x".repeat(40000));
		expect(
			readQueueEditSourceSync(db, effect.replacement_command_id)?.parts,
		).toEqual([{ type: "text", text: "B revised" }]);
		const replacement = readCommandByIdSync(db, effect.replacement_command_id)!;
		expect(db.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?").get(replacement.input_item_id))
			.toEqual({ text_body: "B revised", json_body: null });
	});
	it("CAS includes admission/promotion, rejects stale edit without writes and retries before fresh CAS", async () => {
		let db = await fixture();
		const a = send(db, "A");
		const snapshot = readCommandQueueStateSync(db, scope).snapshot_event_seq;
		const request: QueueManagementRequest = {
			command_type: "queue.item.cancel",
			client_command_id: "cancel",
			queue_scope: scope,
			expected_snapshot_event_seq: snapshot,
			target_command_id: a.command_id,
		};
		send(db, "B");
		const before = counts(db);
		expect(submitQueueManagementCommand(db, request)).toMatchObject({
			kind: "rejected",
			code: "queue_snapshot_stale",
		});
		expect(counts(db)).toEqual(before);
		request.expected_snapshot_event_seq = readCommandQueueStateSync(
			db,
			scope,
		).snapshot_event_seq;
		const accepted = command(submitQueueManagementCommand(db, request));
		send(db, "C");
		db = await reopen(db);
		expect(submitQueueManagementCommand(db, request)).toMatchObject({
			kind: "idempotent",
			command: { command_id: accepted.command_id },
		});
		expect(
			submitQueueManagementCommand(db, {
				...request,
				target_command_id: "other",
			}).kind,
		).toBe("conflict");
		const head = required(readCommandQueueStateSync(db, scope).head_command_id);
		const oldSnapshot = readCommandQueueStateSync(db, scope).snapshot_event_seq;
		expect(applyQueuedCommand(db, head).status).toBe("applied");
		expect(
			submitQueueManagementCommand(db, {
				...request,
				client_command_id: "late",
				target_command_id: head,
				expected_snapshot_event_seq: oldSnapshot,
			}),
		).toMatchObject({ kind: "rejected", code: "queue_snapshot_stale" });
	});
	it("holds an empty queue across reopen and defers both held and nonhead application", async () => {
		let db = await fixture();
		command(manage(db, "hold", { command_type: "queue.hold" }));
		db = await reopen(db);
		const a = send(db, "A"),
			b = send(db, "B");
		expect(applyQueuedCommand(db, a.command_id).status).toBe("queued");
		expect(applyQueuedCommand(db, b.command_id).status).toBe("queued");
		expect(readCommandQueueStateSync(db, scope)).toMatchObject({
			held: true,
			pending_count: 2,
			head_command_id: a.command_id,
		});
		command(
			manage(db, "move", {
				command_type: "queue.item.move",
				target_command_id: b.command_id,
				before_command_id: a.command_id,
			}),
		);
		command(manage(db, "release", { command_type: "queue.release" }));
		expect(applyQueuedCommand(db, a.command_id).status).toBe("queued");
		expect(applyQueuedCommand(db, b.command_id).status).toBe("applied");
	});
	it("clears all held members atomically and notifies only after outer commit", async () => {
		const db = await fixture();
		send(db, "A");
		send(db, "B");
		command(manage(db, "hold", { command_type: "queue.hold" }));
		let notified = 0;
		const unsubscribe = subscribeCommandProgress(db, () => {
			notified++;
			expect(readCommandQueueStateSync(db, scope).pending_count).toBe(0);
		});
		const before = counts(db);
		expect(() =>
			db.transaction(() => {
				command(manage(db, "clear", { command_type: "queue.clear" }));
				expect(notified).toBe(0);
				throw new Error("rollback");
			}),
		).toThrow("rollback");
		expect(counts(db)).toEqual(before);
		expect(notified).toBe(0);
		db.transaction(() => {
			command(manage(db, "clear", { command_type: "queue.clear" }));
			expect(notified).toBe(0);
		});
		expect(notified).toBe(1);
		unsubscribe();
		expect(readCommandQueueStateSync(db, scope)).toMatchObject({
			held: true,
			pending_count: 0,
		});
	});
	it("retains the original file identity and name when editing queue order", async () => {
		const db = await fixture();
		const file = stageSmallInputFile(db, Buffer.from("hello"), { filename: "dir/café-original.txt", mime: "text/plain" });
		const old = command(submitConversationInputCommand(db, {
			command_type: "captain.send_message", client_command_id: "old_file",
			conversation_id: "captain_conversation", input: {},
		}, { parts: [
			{ type: "text", text: "before" },
			{ type: "file", artifact_id: file.artifact_id, upload_token: file.upload_token },
		] }));
		const request: QueueManagementRequest = {
			command_type: "queue.item.edit", client_command_id: "edit_file", queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq,
			target_command_id: old.command_id,
			input_content: { parts: [
				{ type: "retained_file", source_item_id: required(old.input_item_id), part_ordinal: 1, artifact_id: file.artifact_id },
				{ type: "text", text: "after" },
			] },
		};
		const management = command(submitQueueManagementCommand(db, request));
		const effect = required(readQueueManagementEffectSync(db, management.command_id)).effect;
		if (effect.event_type !== "queue.item.edited") throw new Error("missing edit");
		const replacement = required(readQueueEditSourceSync(db, effect.replacement_command_id));
		expect(replacement.parts).toMatchObject([
			{ type: "file", filename: "café-original.txt", artifact_id: file.artifact_id, part_ordinal: 0 },
			{ type: "text", text: "after" },
		]);
		expect(submitQueueManagementCommand(db, request).kind).toBe("idempotent");
	});
	it("retains/reorders exact old images with new staged image and retries consumed tokens after promotion/reopen", async () => {
		let db = await fixture();
		const content = await stageOrderedInputFixture(db);
		const old = command(
			submitConversationInputCommand(
				db,
				{
					command_type: "captain.send_message",
					client_command_id: "old",
					conversation_id: "captain_conversation",
					input: {},
				},
				content,
			),
		);
		const images = required(
			readQueueEditSourceSync(db, old.command_id),
		).parts.filter((p) => p.type === "image");
		const staged = await stageInputImageUpload(
			db,
			(async function* () {
				yield ORDERED_INPUT_PNG;
			})(),
		);
		const request: QueueManagementRequest = {
			command_type: "queue.item.edit",
			client_command_id: "edit",
			queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
				.snapshot_event_seq,
			target_command_id: old.command_id,
			input_content: {
				parts: [
					{
						type: "retained_image",
						source_item_id: required(old.input_item_id),
						part_ordinal: required(images[1]).part_ordinal,
						artifact_id: required(images[1]).artifact_id,
						detail: "low",
					},
					{ type: "text", text: "then new" },
					{
						type: "image",
						artifact_id: staged.artifact_id,
						upload_token: staged.upload_token,
					},
					{
						type: "retained_image",
						source_item_id: required(old.input_item_id),
						part_ordinal: required(images[0]).part_ordinal,
						artifact_id: required(images[0]).artifact_id,
						detail: "high",
					},
				],
			},
		};
		const management = command(submitQueueManagementCommand(db, request));
		const effect = required(
			readQueueManagementEffectSync(db, management.command_id),
		).effect;
		if (effect.event_type !== "queue.item.edited")
			throw new Error("missing edit");
		const replacement = required(
			readCommandByIdSync(db, effect.replacement_command_id),
		);
		const actual = required(
			readAcceptedInputContentSync(db, required(replacement.input_item_id)),
		);
		expect(
			actual.parts.map((p) => (p.type === "text" ? p.text : p.artifact_id)),
		).toEqual([
			required(images[1]).artifact_id,
			"then new",
			staged.artifact_id,
			required(images[0]).artifact_id,
		]);
		for (const part of actual.parts)
			if (part.type === "image")
				expect(
					Array.from((await createSessionImageResolver(db)(part)).bytes),
				).toEqual(Array.from(ORDERED_INPUT_PNG));
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS n FROM events WHERE event_type='artifact.published'",
				)
				.get(),
		).toEqual({ n: 3 });
		expect(() =>
			pinStagedInputUpload(db, staged.artifact_id, staged.upload_token),
		).toThrow();
		expect(applyQueuedCommand(db, replacement.command_id).status).toBe(
			"applied",
		);
		db = await reopen(db);
		const before = counts(db);
		expect(submitQueueManagementCommand(db, request).kind).toBe("idempotent");
		expect(counts(db)).toEqual(before);
		expect(
			submitQueueManagementCommand(db, {
				...request,
				input_content: { parts: [...request.input_content.parts].reverse() },
			}).kind,
		).toBe("conflict");
	});
	it("rejects cross-input retained references and rolls publication failure back without consuming token", async () => {
		const db = await fixture();
		const old = send(db, "old"),
			other = send(db, "other");
		const before = counts(db);
		expect(
			manage(db, "wrong", {
				command_type: "queue.item.edit",
				target_command_id: old.command_id,
				input_content: {
					parts: [
						{
							type: "retained_image",
							source_item_id: required(other.input_item_id),
							part_ordinal: 0,
							artifact_id: "absent",
						},
					],
				},
			}),
		).toMatchObject({
			kind: "rejected",
			code: "queue_retained_image_mismatch",
		});
		expect(counts(db)).toEqual(before);
		const staged = await stageInputImageUpload(
			db,
			(async function* () {
				yield ORDERED_INPUT_PNG;
			})(),
		);
		const action: Action = {
			command_type: "queue.item.edit",
			target_command_id: old.command_id,
			input_content: {
				parts: [
					{
						type: "image",
						artifact_id: staged.artifact_id,
						upload_token: staged.upload_token,
					},
				],
			},
		};
		const transaction = required(db.transactionImmediate);
		db.transactionImmediate = (fn) =>
			transaction((tx) => {
				setArtifactStoreFailureInjectorForTesting(tx, (point) => {
					if (point === "after_rename_before_sql_commit")
						throw new Error("publication rollback");
				});
				return fn(tx);
			});
		expect(() => manage(db, "edit", action)).toThrow();
		db.transactionImmediate = transaction;
		expect(counts(db)).toEqual(before);
		expect(readCommandByIdSync(db, old.command_id)?.status).toBe("queued");
		expect(manage(db, "edit", action).kind).toBe("accepted");
	});
	it("preserves editable queued direct chat after the owning Flow fails", async () => {
		const db = await fixture();
		aiNode(db);
		const queued = command(
			submitCommand(
				db,
				{
					command_type: "ainode.send_message",
					client_command_id: "guidance",
					conversation_id: "ai_conversation",
					input: { text: "Later" },
				},
				{
					aiNodeAdmissionTarget: { flow_run_id: "flow", node_run_id: "node" },
				},
			),
		);
		failRuntimeException(db, {
			flow_run_id: "flow",
			turn_id: "ai_turn",
			node_run_id: "node",
			error: { code: "retryable" },
		});
		expect(
			readQueueScopeOwnerSync(db, "conversation:ai_conversation")?.kind,
		).toBe("ainode");
		const before = counts(db);
		expect(
			manage(
				db,
				"edit",
				{
					command_type: "queue.item.edit",
					target_command_id: queued.command_id,
					input_content: { parts: [{ type: "text", text: "Revised later" }] },
				},
				"conversation:ai_conversation",
			).kind,
		).toBe("accepted");
		expect(counts(db).slice(-1)).toEqual(before.slice(-1));
		expect(
			db.sqlite
				.prepare(
					"SELECT status FROM flow_runs WHERE flow_run_id='flow'",
				)
				.get(),
		).toEqual({ status: "failed" });
		expect(
			readCommandQueueStateSync(db, "conversation:ai_conversation")
				.pending_count,
		).toBe(1);
	});
	it("keeps Graph at one pending/one active and rejects input editing or foreign scope", async () => {
		const db = await fixture();
		aiNode(db);
		const graph = command(
			submitCommand(db, {
				command_type: "graph.run",
				graph_id: "graph",
				client_command_id: "graph",
			}),
		);
		expect(
			submitCommand(db, {
				command_type: "graph.run",
				graph_id: "graph",
				client_command_id: "extra",
			}),
		).toMatchObject({ kind: "rejected", code: "queued_graph_run_exists" });
		expect(applyQueuedCommand(db, graph.command_id).status).toBe("queued");
		expect(
			manage(
				db,
				"edit-graph",
				{
					command_type: "queue.item.edit",
					target_command_id: graph.command_id,
					input_content: { parts: [{ type: "text", text: "bad" }] },
				},
				"session:flow",
			),
		).toMatchObject({ kind: "rejected", code: "queue_edit_unsupported" });
		command(
			manage(
				db,
				"cancel-graph",
				{
					command_type: "queue.item.cancel",
					target_command_id: graph.command_id,
				},
				"session:flow",
			),
		);
		expect(
			submitCommand(db, {
				command_type: "graph.run",
				graph_id: "graph",
				client_command_id: "next",
			}).kind,
		).toBe("accepted");
		for (const invalid of [
			"conversation:missing",
			"recovery:flow:node",
			"session:execution-control",
			"input:request",
		])
			expect(
				manage(db, invalid, { command_type: "queue.hold" }, invalid),
			).toMatchObject({ kind: "rejected", code: "queue_scope_unavailable" });
	});
	it("Session fence remains independent and applied Captain work is not manageable", async () => {
		const db = await fixture();
		const a = send(db, "A");
		const applied = applyQueuedCommand(db, a.command_id);
		startTurn(db, required(applied.applied_turn_id));
		expect(
			manage(db, "cancel-applied", {
				command_type: "queue.item.cancel",
				target_command_id: a.command_id,
			}),
		).toMatchObject({ kind: "rejected", code: "queue_item_not_queued" });
		command(
			submitCommand(db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			}),
		);
		const b = send(db, "B");
		command(manage(db, "hold", { command_type: "queue.hold" }));
		command(manage(db, "release", { command_type: "queue.release" }));
		terminalizeTurn(db, {
			turn_id: required(applied.applied_turn_id),
			status: "completed",
		});
		expect(applyQueuedCommand(db, b.command_id).status).toBe("queued");
	});
	it("terminal Flow preserves held direct chat, its order and queue management", async () => {
		const db = await fixture();
		aiNode(db);
		const inputs = ["B", "C"].map((id) =>
			command(
				submitCommand(
					db,
					{
						command_type: "ainode.send_message",
						client_command_id: id,
						conversation_id: "ai_conversation",
						input: { text: id },
					},
					{
						aiNodeAdmissionTarget: {
							flow_run_id: "flow",
							node_run_id: "node",
						},
					},
				),
			),
		);
		const queueScope = "conversation:ai_conversation";
		command(manage(db, "hold", { command_type: "queue.hold" }, queueScope));
		command(
			manage(
				db,
				"move",
				{
					command_type: "queue.item.move",
					target_command_id: required(inputs[1]).command_id,
					before_command_id: required(inputs[0]).command_id,
				},
				queueScope,
			),
		);
		const revision = readCommandQueueStateSync(
			db,
			queueScope,
		).snapshot_event_seq;
		command(
			submitCommand(db, {
				command_type: "flow.stop",
				client_command_id: "stop",
				flow_run_id: "flow",
			}),
		);
		expect(readCommandQueueStateSync(db, queueScope)).toMatchObject({
			held: true,
			pending_count: 2,
		});
		expect(
			readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
		).toBe(revision);
		for (const input of inputs)
			expect(readCommandByIdSync(db, input.command_id)?.status).toBe(
				"queued",
			);
		expect(
			manage(db, "release", { command_type: "queue.release" }, queueScope),
		).toMatchObject({ kind: "accepted" });
	});
	it("rejects ambiguous move, extra fields and malformed edit content before writes", async () => {
		const db = await fixture();
		const a = send(db, "A");
		const before = counts(db);
		const request = {
			command_type: "queue.item.move",
			client_command_id: "move",
			queue_scope: scope,
			expected_snapshot_event_seq: 0,
			target_command_id: a.command_id,
			before_command_id: "b",
			after_command_id: "c",
		};
		expect(() => parseQueueManagementRequest(request)).toThrow();
		expect(
			submitQueueManagementCommand(db, request as QueueManagementRequest),
		).toMatchObject({ kind: "rejected", code: "queue_request_invalid" });
		expect(counts(db)).toEqual(before);
	});
});

function aiNode(db: SessionDbHandle) {
	createGraphWithSnapshot(db, {
		graph_id: "graph",
		graph_snapshot_id: "snapshot",
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "agent",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "a", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "agent" } },
					{ edge_id: "b", kind: "execution", from: { graph_node_id: "agent" }, to: { graph_node_id: "end" } },
				],
			}),
		),
	});
	createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
	markFlowRunRunning(db, "flow");
	createNodeRun(db, {
		node_run_id: "node",
		flow_run_id: "flow",
		graph_node_id: "agent",
		status: "ready",
	});
	startNodeRun(db, "node");
	return createAINodeTurn(db, {
		node_run_id: "node",
		prompt: "Run",
		conversation_id: "ai_conversation",
		input_item_id: "ai_initial",
		turn_id: "ai_turn",
	});
}
