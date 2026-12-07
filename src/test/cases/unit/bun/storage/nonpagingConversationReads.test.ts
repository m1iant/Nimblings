import { describe, expect, it } from "vitest";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import {
	applyQueuedCommand,
	completeModelCall,
	ensureCaptainActorConversation,
	readConversationTranscriptPageSync,
	readConversationTurnTranscriptSync,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import {
	readConversationQueuedInputs,
	readConversationQueuedInputsSync,
} from "../../../../../storage/repositoryReaders/conversationQueuedInputs";
import { readConversationLatestAssistantOutputSync } from "../../../../../storage/repositoryReaders/conversationTranscriptReader";
import { submitQueueRunNowCommand } from "../../../../../storage/conversations/turnInterruptFactOwner";
import {
	submitQueueGuideCommand,
	submitTurnSteerActionCommand,
} from "../../../../../storage/conversations/turnSteerFactOwner";
import {
	instrumentSqlExecutions,
	type CapturedSqlExecution,
} from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const conversationId = "conversation_nonpaging";
const queueScope = `conversation:${conversationId}`;

function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}

async function fixture() {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: "captain_nonpaging",
		conversation_id: conversationId,
	});
	return db;
}

function send(db: SessionDbHandle, id: string) {
	return accepted(submitCommand(db, {
		command_type: "captain.send_message",
		client_command_id: id,
		conversation_id: conversationId,
		input: { text: id },
	}));
}

type ManagementAction = QueueManagementRequest extends infer Request
	? Request extends QueueManagementRequest
		? Omit<Request, "client_command_id" | "queue_scope" | "expected_snapshot_event_seq">
		: never
	: never;

function manage(db: SessionDbHandle, id: string, action: ManagementAction) {
	return accepted(submitQueueManagementCommand(db, {
		...action,
		client_command_id: id,
		queue_scope: queueScope,
		expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
	} as QueueManagementRequest));
}

function snapshot(db: SessionDbHandle) {
	return (db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number }).seq;
}

function assertQueueParity(db: SessionDbHandle, throughEventSeq?: number, queueLimit = 40) {
	const options = { queue_limit: queueLimit, through_event_seq: throughEventSeq };
	// NodeRun filtering belongs to Turn selection. The queue remains Conversation-scoped.
	const transcript = readConversationTranscriptPageSync(db, conversationId, {
		...options,
		node_run_id: "different_node_run",
	});
	const queue = readConversationQueuedInputsSync(db, conversationId, options);
	expect(queue).toEqual({
		queued_inputs: transcript?.queued_inputs,
		queue_limit: transcript?.queue_limit,
		has_more_queued_inputs: transcript?.has_more_queued_inputs,
	});
	return queue?.queued_inputs.map((row) => row.command_id);
}

describe("nonpaging Conversation read paths", () => {
	it("retains normalized queue order, edit, Hold, Guide, retarget, Run now and historical scope", async () => {
		const db = await fixture();
		const initial = send(db, "initial");
		applyQueuedCommand(db, initial.command_id, { turn_id: "turn_active" });
		startTurn(db, "turn_active");
		const a = send(db, "A"), b = send(db, "B"), c = send(db, "C");
		const boundaries: Array<{ seq: number; ids: string[] }> = [];
		const check = (ids: string[]) => {
			expect(assertQueueParity(db)).toEqual(ids);
			boundaries.push({ seq: snapshot(db), ids });
		};
		check([a.command_id, b.command_id, c.command_id]);
		manage(db, "move", { command_type: "queue.item.move", target_command_id: c.command_id, before_command_id: a.command_id });
		check([c.command_id, a.command_id, b.command_id]);
		manage(db, "edit", { command_type: "queue.item.edit", target_command_id: b.command_id, input_content: { parts: [{ type: "text", text: "B edited" }] } });
		const edited = readConversationQueuedInputsSync(db, conversationId)?.queued_inputs.at(-1);
		if (!edited) throw new Error("Missing edited queue input");
		expect(edited.item.text_body).toBe("B edited");
		expect(edited.item.json_body).toBeUndefined();
		check([c.command_id, a.command_id, edited.command_id]);
		manage(db, "hold", { command_type: "queue.hold" });
		check([c.command_id, a.command_id, edited.command_id]);
		expect(assertQueueParity(db, undefined, 2)).toEqual([c.command_id, a.command_id]);
		expect(readConversationQueuedInputsSync(db, conversationId, { queue_limit: 2 })?.has_more_queued_inputs).toBe(true);
		manage(db, "cancel", { command_type: "queue.item.cancel", target_command_id: a.command_id });
		check([c.command_id, edited.command_id]);
		const guide = accepted(submitQueueGuideCommand(db, {
			client_command_id: "guide",
			queue_scope: queueScope,
			target_command_id: c.command_id,
			expected_input_item_id: c.input_item_id as string,
			expected_turn_id: "turn_active",
			expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
		}, { modelBackedRuntime: true }));
		check([edited.command_id]);
		terminalizeTurn(db, { turn_id: "turn_active", status: "failed" });
		const retarget = accepted(submitTurnSteerActionCommand(db, {
			client_command_id: "retarget",
			command_type: "steer.retarget_as_queue",
			conversation_id: conversationId,
			steer_command_id: guide.command_id,
		}));
		check([edited.command_id, retarget.command_id]);
		accepted(submitQueueRunNowCommand(db, {
			client_command_id: "run-now",
			queue_scope: queueScope,
			target_command_id: retarget.command_id,
			expected_turn_id: null,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
		}, { runtimeAvailable: true }));
		check([edited.command_id]);
		for (const boundary of boundaries) {
			expect(assertQueueParity(db, boundary.seq)).toEqual(boundary.ids);
		}
		expect(await readConversationQueuedInputs(db, conversationId)).toEqual(readConversationQueuedInputsSync(db, conversationId));
		expect(readConversationQueuedInputsSync(db, "foreign_conversation")).toBeNull();
		expect(readConversationQueuedInputsSync(db, conversationId, { through_event_seq: 0 })).toBeNull();
		expect(() => readConversationQueuedInputsSync(db, conversationId, { queue_limit: 0 })).toThrow("queue_limit");
	});

	it("hydrates produced bodies once and reads queue bodies only for selected pending inputs", async () => {
		const db = await fixture();
		const input = send(db, "initial");
		applyQueuedCommand(db, input.command_id, { turn_id: "turn_content" });
		startTurn(db, "turn_content");
		startModelCall(db, { model_call_id: "model_content", turn_id: "turn_content", provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, {
			model_call_id: "model_content",
			responses: [
				{ item_id: "assistant_content", item_kind: "assistant_output", text_body: "full text ".repeat(300) },
				{ item_id: "tool_content", item_kind: "tool_call", json_body: { text: "full JSON ".repeat(300) } },
			],
		});
		const boundary = snapshot(db);
		const pending = send(db, "pending");
		send(db, "pending_next");
		for (const throughEventSeq of [undefined, boundary]) {
			for (const exactTurn of [false, true]) {
				const captured: CapturedSqlExecution[] = [];
				const tx = instrumentSqlExecutions(db, captured);
				const options = { through_event_seq: throughEventSeq };
				const turn = exactTurn
					? readConversationTurnTranscriptSync(tx, conversationId, "turn_content", options)
					: readConversationTranscriptPageSync(tx, conversationId, options)?.turns[0];
				expect(turn?.input_item?.item_id).toBe(input.input_item_id);
				expect(turn?.produced_items.map((item) => item.item_id)).toEqual(["assistant_content", "tool_content"]);
				expect(turn?.produced_items[1]?.json_body).toEqual({ text: "full JSON ".repeat(300) });
				const identity = captured.filter((entry) => entry.rows.length > 0 && entry.rows.every(isIdentityRow));
				expect(identity).toHaveLength(1);
				expect(identity[0]?.sql).not.toMatch(/\b(?:text_body|json_body)\b/iu);
				const identityBindings = [conversationId, "turn_content", ...(throughEventSeq === undefined ? [] : [throughEventSeq])];
				expect(identity[0]?.params).toHaveLength(identityBindings.length);
				expect(identity[0]?.params).toEqual(expect.arrayContaining(identityBindings));
				// The identity read carries each step's ordinal, which picks the steps a page shows before any body is read.
				expect(identity[0]?.rows).toEqual([
					{ item_id: "assistant_content", producer_turn_id: "turn_content", item_ordinal: 2 },
					{ item_id: "tool_content", producer_turn_id: "turn_content", item_ordinal: 3 },
				]);
				const hydrated = captured.filter((entry) => entry.rows.length > 0 && entry.rows.every(isHydratedRow));
				expect(hydrated.length).toBeGreaterThan(0);
				expect(hydrated.flatMap((entry) => entry.rows).filter((row) => (row as { item_id: string }).item_id === "tool_content")).toHaveLength(1);
			}
		}
		const captured: CapturedSqlExecution[] = [];
		readConversationQueuedInputsSync(instrumentSqlExecutions(db, captured), conversationId, { queue_limit: 1 });
		// Every execution counts, zero-row ones included: the queue page, the selected body, its
		// Artifact links, its tool links and its Command. An extra identity read fails here even
		// when it returns nothing.
		expect(captured).toHaveLength(5);
		expect(captured.some((entry) => entry.rows.some(isIdentityRow))).toBe(false);
		const bodyReads = captured.filter((entry) => entry.rows.length > 0 && entry.rows.every(isHydratedRow));
		expect(bodyReads).toHaveLength(1);
		expect(bodyReads[0]?.rows).toMatchObject([{ item_id: pending.input_item_id }]);
		expect(bodyReads[0]?.rows).toHaveLength(1);
	});

	it("finds the exact latest nonblank assistant output across bounded pages and publication boundaries", async () => {
		const db = await fixture();
		const initial = send(db, "initial");
		applyQueuedCommand(db, initial.command_id, { turn_id: "turn_output" });
		startTurn(db, "turn_output");
		startModelCall(db, { model_call_id: "model_old", turn_id: "turn_output", provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, { model_call_id: "model_old", responses: [{ item_id: "old_output", item_kind: "assistant_output", text_body: "old output" }] });
		const boundary = snapshot(db);
		startModelCall(db, { model_call_id: "model_new", turn_id: "turn_output", provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, {
			model_call_id: "model_new",
			responses: [
				{ item_id: "new_output", item_kind: "assistant_output", text_body: "  meaningful new output  " },
				...Array.from({ length: 35 }, (_, index) => ({ item_id: `blank_${index}`, item_kind: "assistant_output" as const, text_body: "\u00a0\u2003\n\t" })),
				{ item_id: "later_tool", item_kind: "tool_call", json_body: { text: "tool output is unrelated" } },
			],
		});
		const captured: CapturedSqlExecution[] = [];
		expect(readConversationLatestAssistantOutputSync(instrumentSqlExecutions(db, captured), conversationId, "turn_output")).toEqual({ item_id: "new_output", text_body: "  meaningful new output  " });
		expect(captured).toHaveLength(2);
		for (const execution of captured) {
			expect(execution.rows.length).toBeGreaterThan(0);
			expect(execution.rows.length).toBeLessThanOrEqual(32);
			expect(execution.sql).not.toMatch(/\bjson_body\b/iu);
			for (const row of execution.rows) {
				expect(hasFields(row, ["item_id", "item_ordinal", "text_body"])).toBe(true);
				expect(row).not.toHaveProperty("json_body");
			}
		}
		expect(readConversationLatestAssistantOutputSync(db, conversationId, "turn_output", { through_event_seq: boundary })).toEqual({ item_id: "old_output", text_body: "old output" });
		expect(readConversationLatestAssistantOutputSync(db, "foreign_conversation", "turn_output")).toBeUndefined();
		expect(readConversationLatestAssistantOutputSync(db, conversationId, "foreign_turn")).toBeUndefined();
	});
});

function hasFields(row: unknown, fields: readonly string[]): row is Record<string, unknown> {
	return typeof row === "object" && row !== null && fields.every((field) => Object.hasOwn(row, field));
}

function isIdentityRow(row: unknown): boolean {
	return hasFields(row, ["item_id", "producer_turn_id", "item_ordinal"]) && Object.keys(row).length === 3;
}

function isHydratedRow(row: unknown): boolean {
	return hasFields(row, ["item_id", "producer_turn_id", "conversation_id", "text_body", "json_body"]);
}
