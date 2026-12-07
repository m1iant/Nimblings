import { describe, expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { readElementPage } from "../../../../../server/readModel/elements";
import {
	completeModelCall, createActorConversation, createDefaultAINodeConversation,
	ensureCaptainActorConversation, startModelCall, startTurn, terminalizeTurn,
	type SessionDbHandle, type StorageTransaction,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { instrumentSqlExecutions, type CapturedSqlExecution } from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

function instrumented(db: SessionDbHandle, captured: CapturedSqlExecution[]): SessionDbHandle {
	return { ...db, sqlite: instrumentSqlExecutions(db, captured).sqlite,
		transaction: (read) => db.transaction((tx) => read(instrumentSqlExecutions(tx, captured))) };
}

describe("actual Turn pages on optimized Conversation reads", () => {
	it("pages all four owner kinds completely without hydrating off-page history or reading Turns one by one", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "captain", conversation_id: "captain" });
		createActorConversation(db, { actor_id: "ordinary", actor_kind: "ordinary", parent_actor_id: "captain", conversation_id: "ordinary" });
		createActorConversation(db, { actor_id: "teammate", actor_kind: "teammate", teammate_id: "reviewer", parent_actor_id: "captain", conversation_id: "teammate" });
		createDefaultAINodeConversation(db, { conversation_id: "ai" });
		for (const conversationId of ["captain", "ordinary", "teammate", "ai"]) {
			for (let index = 1; index <= 9; index++) {
				const turnId = `${conversationId}_${index}`;
				db.transaction((tx) => {
					appendAcceptedItemInTx(tx, { item_id: `input_${turnId}`, conversation_id: conversationId,
						item_kind: "user_input", text_body: `Prompt ${turnId}` });
					createTurnInTx(tx, { turn_id: turnId, conversation_id: conversationId, input_item_id: `input_${turnId}`,
						...(conversationId === "teammate" ? { execution_teammate_id: "reviewer" } : {}),
						...(conversationId === "ai" ? { actor_discriminator: "actor_default_ai_node" as const } : { actor_id: conversationId }) });
				});
				startTurn(db, turnId);
				startModelCall(db, { model_call_id: `model_${turnId}`, turn_id: turnId, provider_id: "fixture", model_id: "fixture" });
				completeModelCall(db, { model_call_id: `model_${turnId}`, responses: Array.from({ length: index === 5 ? 405 : 1 }, (_, item) => ({
					item_id: `output_${turnId}_${item}`, item_kind: "assistant_output" as const, text_body: `Full response ${turnId}/${item}`,
				})) });
				terminalizeTurn(db, { turn_id: turnId, status: "completed" });
			}
		}
		const schemaBefore = db.sqlite.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
		for (const conversationId of ["captain", "ordinary", "teammate", "ai"]) {
			const context = { db, sessionId: db.session.session_id } as AppServerContext;
			const eager = await readConversationPage(context, conversationId);
			if (eager?.status !== "ok") throw new Error("Expected full comparison page");
			let cursor: number | undefined;
			const pages = [];
			for (const expectedOrdinals of [[6, 7, 8, 9], [2, 3, 4, 5], [1]]) {
				const captured: CapturedSqlExecution[] = [];
				const page = await readConversationPage({ ...context, db: instrumented(db, captured) }, conversationId,
					{ turnPagingMode: "actual", turnLimit: 4, beforeTurnOrdinal: cursor });
				if (page?.status !== "ok") throw new Error("Expected actual Turn page");
				expect(page.recent_turns.map((turn) => turn.turn_ordinal)).toEqual(expectedOrdinals);
				expect(page.recent_turns).toEqual(eager.recent_turns.filter((turn) => expectedOrdinals.includes(turn.turn_ordinal)));
				const selectedIds = new Set(page.recent_turns.flatMap((turn) => [turn.input_item?.item_id, ...turn.items.map((item) => item.item_id)]));
				// Full bodies and Turn metadata have disjoint result shapes; populated fixtures
				// make missing or empty families fail rather than pass an every([]) check.
				const bodyReads = captured.filter((call) => call.rows.length > 0 && call.rows.every((row) =>
					hasFields(row, ["item_id", "text_body", "json_body"]) && Object.keys(row).length === 3));
				expect(bodyReads.length).toBeGreaterThan(0);
				expect(bodyReads.flatMap((call) => call.rows).every((row) => selectedIds.has((row as { item_id: string }).item_id))).toBe(true);
				expect(bodyReads.every((call) => call.rows.length <= 400)).toBe(true);
				expect(bodyReads.flatMap((call) => call.rows.map((row) => (row as { item_id: string }).item_id)).sort()).toEqual([...selectedIds].sort());
				for (const execution of bodyReads) {
					const ids = execution.rows.map((row) => (row as { item_id: string }).item_id);
					expect(execution.params).toHaveLength(ids.length + 1);
					expect(execution.params).toEqual(expect.arrayContaining([conversationId, ...ids]));
				}
				const turnReads = captured.filter((call) => call.rows.length > 0 && call.rows.every((row) =>
					hasFields(row, ["turn_id", "turn_ordinal", "input_item_id", "ready_event_seq"])));
				expect(turnReads).toHaveLength(1);
				expect(turnReads[0]?.rows).toHaveLength(expectedOrdinals.length);
				expect(turnReads[0]?.rows.map((row) => (row as { turn_id: string }).turn_id).sort()).toEqual(expectedOrdinals.map((ordinal) => `${conversationId}_${ordinal}`).sort());
				pages.unshift(...page.recent_turns);
				cursor = page.next_before_turn_ordinal;
				expect(page.has_older_turns).toBe(expectedOrdinals[0] !== 1);
			}
			expect(pages).toEqual(eager.recent_turns);
			const empty = await readConversationPage(context, conversationId, { turnPagingMode: "actual", turnLimit: 4, beforeTurnOrdinal: 1 });
			expect(empty).toMatchObject({ recent_turns: [], has_older_turns: false });
			const foreignNode = await readConversationPage(context, conversationId, { turnPagingMode: "actual", turnLimit: 4, transcriptScope: { kind: "node_run", nodeRunId: "not_owned" } });
			expect(foreignNode).toMatchObject({ recent_turns: [], has_older_turns: false });
		}
		const metadataSql: string[] = [];
		const observeMetadata = (tx: StorageTransaction): StorageTransaction => ({ ...tx,
			sqlite: new Proxy(tx.sqlite, { get(target, key) {
				if (key === "prepare") return (...args: Parameters<typeof target.prepare>) => {
					metadataSql.push(args[0]);
					return target.prepare(...args);
				};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			} }),
		});
		const metadataContext = { db: { ...db, sqlite: observeMetadata(db).sqlite,
			transaction: (read) => db.transaction((tx) => read(observeMetadata(tx))) },
			sessionId: db.session.session_id } as AppServerContext;
		for (const target of ["captain", "conversation:ordinary", "conversation:teammate", "conversation:ai"]) {
			const page = await readElementPage(metadataContext, target);
			expect(page?.status).toBe("ok");
			expect(JSON.stringify(page)).not.toContain("Full response");
		}
		expect(metadataSql).toHaveLength(4);
		for (const sql of metadataSql) {
			expect(sql).not.toMatch(/\b(?:from|join)\s+["`\[]?(?:turns|conversation_items)\b/iu);
		}
		expect(db.sqlite.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schemaBefore);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
	});
});

function hasFields(row: unknown, fields: readonly string[]): row is Record<string, unknown> {
	return typeof row === "object" && row !== null && fields.every((field) => Object.hasOwn(row, field));
}
