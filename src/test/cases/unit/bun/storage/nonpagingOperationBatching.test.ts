import { describe, expect, it } from "vitest";
import {
	listOperationsSync,
	type ListOperationsInput,
} from "../../../../../storage/repositoryReaders/operations";
import {
	instrumentSqlExecutions,
	type CapturedSqlExecution,
} from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { createOperationFilterFixture } from "../../../../support/fixtures/storage/operationFilterMatrixFixture.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("nonpaging Operation candidate batching", () => {
	it("keeps all filters and candidate order equivalent to exact-ID reads at current and fixed boundaries", async () => {
		const db = await openTempSessionDb();
		const owner = createOperationFilterFixture(db, "matrix_a", 0, true);
		createOperationFilterFixture(db, "matrix_b", 40, false);
		const current = listOperationsSync(db, { limit: 100 }).items;
		const terminal = current.find((row) => row.operation_id === owner.modelCallId);
		if (!terminal) throw new Error("Missing model fixture");
		const filters: ListOperationsInput[] = [
			{},
			{ actor_id: owner.actorId },
			{ flow_run_id: owner.flowRunId },
			{ conversation_id: owner.conversationId },
			{ turn_id: owner.turnId },
			{ node_run_id: owner.aiNodeRunId },
			{ graph_snapshot_id: owner.graphSnapshotId },
			{ graph_node_id: owner.aiGraphNodeId },
			{ operation_kind: "model" },
			{ operation_status: "finished" },
			{ operation_statuses: ["starting", "running"] },
			{ outcome: "denied" },
			{ tool_id: owner.toolId },
			{ source_model_call_id: owner.modelCallId },
			{ source_kind: "model" },
			{ source_kind: "direct_node" },
			{ invocation_surface: "ai_node" },
			{ provider_id: owner.providerId, model_id: owner.modelId },
			{ actor_id: "foreign_actor", flow_run_id: "foreign_flow" },
		];
		for (const throughEventSeq of [undefined, terminal.starting_event_seq, terminal.latest_event_seq]) {
			for (const filter of filters) {
				let scanBeforeEventSeq: number | undefined;
				for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
					const boundary = { through_event_seq: throughEventSeq, scan_before_event_seq: scanBeforeEventSeq, limit: 2 };
					const candidates = listOperationsSync(db, boundary);
					const expected = candidates.items.flatMap((candidate) => listOperationsSync(db, {
						...filter, through_event_seq: throughEventSeq, operation_id: candidate.operation_id,
					}).items);
					const captured: CapturedSqlExecution[] = [];
					const actual = listOperationsSync(instrumentSqlExecutions(db, captured), { ...boundary, ...filter });
					expect(actual).toEqual({ ...candidates, items: expected });
					expect(captured).toHaveLength(candidates.inspected_count > 0 ? 2 : 1);
					if (candidates.search_exhausted) break;
					scanBeforeEventSeq = candidates.next_before_event_seq;
				}
			}
		}
		for (const boundaries of [
			{ after_event_seq: terminal.starting_event_seq },
			{ before_event_seq: terminal.latest_event_seq },
			{ after_event_seq: terminal.starting_event_seq, before_event_seq: terminal.latest_event_seq + 1 },
		]) {
			const page = listOperationsSync(db, { ...boundaries, limit: 100 });
			const expected = current.flatMap((candidate) => listOperationsSync(db, { ...boundaries, operation_id: candidate.operation_id }).items);
			expect(page.items).toEqual(expected);
		}
	});

	it("does not hydrate the sentinel or treat an empty filtered page as exhaustion", async () => {
		const db = await openTempSessionDb();
		const owner = createOperationFilterFixture(db, "matrix_a", 0, true);
		createOperationFilterFixture(db, "matrix_b", 40, false);
		const candidates = listOperationsSync(db, { limit: 2 });
		const captured: CapturedSqlExecution[] = [];
		const empty = listOperationsSync(instrumentSqlExecutions(db, captured), { flow_run_id: owner.flowRunId, limit: 2 });
		expect(empty).toEqual({
			items: [], inspected_count: 2, search_exhausted: false,
			next_before_event_seq: candidates.next_before_event_seq,
		});
		expect(captured).toHaveLength(2);
		expect(captured[0]?.rows).toHaveLength(3);
		const lineageParams = captured[1]?.params[0] as Record<string, unknown>;
		expect(Object.entries(lineageParams).filter(([key]) => key.startsWith("operation_id_")).map(([, value]) => value)).toEqual(candidates.items.map((row) => row.operation_id));
		const continued = listOperationsSync(db, { flow_run_id: owner.flowRunId, limit: 100, scan_before_event_seq: empty.next_before_event_seq });
		expect(continued.items.length).toBeGreaterThan(0);
		expect(continued.items.every((row) => row.flow_run_id === owner.flowRunId && row.latest_event_seq < (empty.next_before_event_seq as number))).toBe(true);
		const skipped: CapturedSqlExecution[] = [];
		expect(listOperationsSync(instrumentSqlExecutions(db, skipped), { operation_statuses: [] })).toEqual({ items: [], inspected_count: 0, search_exhausted: true });
		expect(skipped).toHaveLength(0);
	});
});
