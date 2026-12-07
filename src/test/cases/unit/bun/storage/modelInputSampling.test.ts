import { describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveModelLimits } from "../../../../../core";
import { generateDurableModel, type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { renderToolResultFollowups, type ModelInputItem } from "../../../../../modelContext";
import { maybeCompactAgentContext } from "../../../../../execution/agents/agentContextCompaction";
import { readToolResultFollowups } from "../../../../../execution/agents/agentRuntime";
import { completeModelCall, createDefaultAINodeConversation, createStorageModelCallPersistence, ensureCaptainActorConversation, publishContextCheckpoint, readToolResultInputVisibility, type StorageReader, startModelCall, startToolInvocation, startTurn } from "../../../../../storage";
import { sampleModelInputResults } from "../../../../../storage/operations/modelInputSampling";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { completeTestModelToolInvocationInTx, storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";

// Frozen comparison implementation: preserve the SQL, recognition and filtering logic.
const frozenSampleSchema = z.object({
	version: z.literal(1),
	tool_result_item_ids: z.array(z.string().min(1)).min(1),
}).strict();

type NormalizedResult = { item_id: string; tool_id: string | null; outcome: string | null };

function frozenResults(db: StorageReader, conversationId: string, items: readonly ModelInputItem[]): Map<string, NormalizedResult> {
	const refs = [...new Set(items.flatMap(item => item.provenance?.ref ? [item.provenance.ref] : []))];
	if (!refs.length) return new Map();
	const rows = db.sqlite.prepare(`SELECT item.item_id, tool.tool_id, operation.outcome FROM conversation_items item
		LEFT JOIN tool_invocations tool ON tool.result_item_id=item.item_id
		LEFT JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE item.conversation_id=? AND item.item_kind='tool_result' AND item.item_id IN (SELECT value FROM json_each(?))`)
		.all(conversationId, JSON.stringify(refs)) as NormalizedResult[];
	return new Map(rows.map(row => [row.item_id, row]));
}

/** Unknown/legacy results remain unread, except successful terminal AINode framework receipts. */
function frozenVisibility(db: StorageReader, conversationId: string, history: readonly ModelInputItem[]): {
	toolResults: ModelInputItem[]; unseen: ModelInputItem[];
} {
	const ids = frozenResults(db, conversationId, history);
	const toolResults = history.filter(item => item.kind === "tool_result" || item.tool_result || (item.provenance?.ref && ids.has(item.provenance.ref)));
	if (!toolResults.length) return { toolResults, unseen: [] };
	const rows = db.sqlite.prepare(`SELECT event.payload_json FROM model_calls call
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN events event ON event.operation_id=call.model_call_id AND event.event_type='operation.starting'
		WHERE turn_row.conversation_id=? AND operation.operation_status='finished' AND operation.outcome='success'
		AND call.model_call_id NOT GLOB '*_context_compaction*'
		AND json_type(event.payload_json,'$.model_input_sample')='object'
		AND NOT EXISTS (SELECT 1 FROM conversation_items checkpoint
			WHERE checkpoint.conversation_id=turn_row.conversation_id AND checkpoint.item_kind='system'
			AND json_extract(checkpoint.json_body,'$.checkpoint_kind')='contextCheckpoint'
			AND json_extract(checkpoint.json_body,'$.model_call_id')=call.model_call_id)`)
		.all(conversationId) as Array<{ payload_json: string }>;
	const seen = new Set<string>();
	for (const row of rows) {
		const sample = frozenSampleSchema.safeParse(JSON.parse(row.payload_json).model_input_sample);
		if (sample.success) for (const id of sample.data.tool_result_item_ids) seen.add(id);
	}
	return { toolResults, unseen: toolResults.filter(item => {
		const result = item.provenance?.ref ? ids.get(item.provenance.ref) : undefined;
		// Only successful terminal acknowledgements have nothing further for the model to read.
		// Their task results keep the independent one-tenth-budget handoff rule.
		if (result?.outcome === "success" && (result.tool_id === "tool:ai_node.complete" || result.tool_id === "tool:ai_node.fail")) return false;
		return !item.provenance?.ref || !ids.has(item.provenance.ref) || !seen.has(item.provenance.ref);
	}) };
}

function visibilityComparedWithFrozen(db: StorageReader, conversationId: string, history: readonly ModelInputItem[]) {
	const actual = readToolResultInputVisibility(db, conversationId, history);
	expect(actual).toEqual(frozenVisibility(db, conversationId, history));
	return actual;
}

const SECRET = "RESULT_BODY_MUST_NOT_BECOME_SAMPLING_METADATA_56";
class SamplingAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(private readonly events: ModelStreamEvent[] = [{ kind: "text_delta", text: "Ordinary answer" }, { kind: "completed", response: { status: "completed", stop_reason: "stop" } }]) { super(); }
	override async *stream(input: AdapterStreamInput) { this.requests.push(structuredClone(input.request)); yield* this.events; }
}

async function fixture(toolId = "tool:fixture.read", outcome: "success" | "failure" | "invalid" = "success", sessionId = "session_test") {
	let db = await openTempSessionDb(sessionId);
	const owner = ensureCaptainActorConversation(db);
	db.transaction(tx => {
		const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: "Read the fixture results." });
		createTurnInTx(tx, { ...owner, turn_id: "turn_service", input_item_id: input.item_id });
	});
	startTurn(db, "turn_service");
	const request = (input: ModelInputItem[] = []): ModelRequest => ({ ...storageModelRequest(), input,
		limits: resolveModelLimits(storageModelRequest().model, { deterministic: { context_window: 128_000, usable_percent: 100, max_output_tokens: 128, compact_percent: 0.01 } }),
		provenance: { session_id: db.session.session_id, ...owner, turn_id: "turn_service" } });
	const call = (id: string, input: ModelRequest, adapter = new SamplingAdapter(), prepareRequest?: (request: ModelRequest) => ModelRequest) => generateDurableModel({
		request: input, adapter, persistence: createStorageModelCallPersistence({ db }), execution: { model_call_id: id, operation_id: id }, prepareRequest,
	});
	await call("old_answer", request());
	const old = db.sqlite.prepare("SELECT response_first_item_id AS id FROM model_calls WHERE model_call_id='old_answer'").get() as { id: string };
	const tools = ["one", "two"].map(name => ({ tool_call_id: `call_${name}`, tool_id: toolId, arguments_json: {} }));
	await call("produce_results", request(), new SamplingAdapter([
		...tools.map(toolCall => ({ kind: "tool_call_completed" as const, tool_call: toolCall })),
		{ kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: tools } },
	]));
	const finishTool = (name: "one" | "two") => {
		const source = db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='tool_call' AND json_extract(json_body,'$.model_tool_call_id')=?").get(`call_${name}`) as { item_id: string };
		startToolInvocation(db, { tool_invocation_id: `tool_${name}`, tool_id: toolId, source: { model_call_id: "produce_results", tool_call_item_id: source.item_id } });
		db.transaction(tx => {
			transitionOperationRunningInTx(tx, `tool_${name}`);
			completeTestModelToolInvocationInTx(tx, { tool_invocation_id: `tool_${name}`, outcome, result_item_id: `result_${name}`,
				tool_result: { ok: outcome === "success", summary: name, modelText: `${SECRET}:${name}`,
					...(outcome === "success" ? {} : { error: { code: "fixture_error", message: name, retryable: false } }) } });
		});
		startTurn(db, "turn_service");
	};
	finishTool("one");
	const history = (): ModelInputItem[] => [
		{ kind: "history", role_hint: "assistant", layer: "owning_actor_history", priority: 1, text: "Ordinary answer", provenance: { component: "storage", ref: old.id } },
		...renderToolResultFollowups(readToolResultFollowups(db, "turn_service").map(row => row.snapshot)),
	];
	return { owner, get db() { return db; }, request, call, finishTool, history,
		async reopen() { db = await reopenTempSessionDb(db); },
		payload(id: string) { return JSON.parse((db.sqlite.prepare("SELECT payload_json FROM events WHERE operation_id=? AND event_type='operation.starting'").get(id) as { payload_json: string }).payload_json); },
	};
}

describe("minimal durable tool-result request sampling", () => {
	it.each([
		["tool:ai_node.complete", "success"], ["tool:ai_node.fail", "success"],
		["tool:fixture.read", "success"], ["tool:ai_node.completed", "success"],
		["tool:ai_node.complete", "invalid"], ["tool:ai_node.complete", "failure"], ["tool:ai_node.fail", "failure"],
	] as const)(
		"%s / %s: only successful terminal receipts bypass unread protection, including plain history projections", async (toolId, outcome) => {
			const f = await fixture(toolId, outcome);
			const results = f.history().filter(item => item.tool_result);
			const projected = results.map(({ provenance, text }) => ({ kind: "history" as const, layer: "owning_actor_history" as const,
				role_hint: "tool" as const, priority: 1, provenance, text }));
			const terminal = outcome === "success" && (toolId === "tool:ai_node.complete" || toolId === "tool:ai_node.fail");
			for (const history of [results, projected]) {
				const visibility = visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history);
				expect(visibility.toolResults).toEqual(history);
				expect(visibility.unseen).toEqual(terminal ? [] : history);
			}
			// A terminal tool name or success-looking body alone cannot establish a durable outcome.
			const unknown = results.map(item => ({ ...item, provenance: undefined }));
			expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, unknown).unseen).toEqual(unknown);
			// The exception changes retention, not the durable sampling contract.
			await f.call("sample_receipt", f.request(results));
			expect(f.payload("sample_receipt").model_input_sample.tool_result_item_ids).toEqual(["result_one"]);
		});

	it("records only normalized result IDs in the final dispatched request, survives reopen, and uses the existing starting event", async () => {
		const f = await fixture(); f.finishTool("two");
		const adapter = new SamplingAdapter();
		await f.call("sample_final", f.request(f.history()), adapter, request => ({ ...request, input: request.input.filter(item => item.provenance?.ref !== "result_two") }));
		expect(adapter.requests[0]!.input.filter(item => item.tool_result).map(item => item.provenance?.ref)).toEqual(["result_one"]);
		await f.reopen();
		expect(f.payload("sample_final")).toEqual({ model_input_sample: { version: 1, tool_result_item_ids: ["result_one"] } });
		expect(JSON.stringify(f.payload("sample_final"))).not.toContain(SECRET);
		expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE operation_id='sample_final' AND event_type='operation.starting'").get()).toEqual({ n: 1 });
	});

	it("adds no sample for requests with no real tool-result Item, synthetic results, or compaction requests", async () => {
		const f = await fixture();
		await f.call("no_results", f.request());
		const synthetic = f.history().filter(item => item.tool_result).map(item => ({ ...item, provenance: { component: "storage" as const, ref: "unsettled_call:tool_one" } }));
		await f.call("synthetic", f.request(synthetic));
		await f.call("not_named_as_compaction", f.request([...f.history(), {
			kind: "instruction", role_hint: "user", layer: "owning_actor_history", priority: 1, text: "Summarise", provenance: { component: "storage", ref: "context-compaction-request" },
		}]));
		for (const id of ["no_results", "synthetic", "not_named_as_compaction"]) expect(f.payload(id)).toEqual({});
	});

	it("recognises a normalized result rendered as history, deduplicates in request order, and keeps foreign or unidentified projections unknown", async () => {
		const f = await fixture(); f.finishTool("two");
		const results = f.history().filter(item => item.tool_result);
		const plain: ModelInputItem = { kind: "history", layer: "owning_actor_history", role_hint: "tool", priority: 1,
			text: SECRET, provenance: { component: "storage", ref: "result_two" } };
		await f.call("history_projection", f.request([plain, results[0]!, plain]));
		expect(f.payload("history_projection")).toEqual({ model_input_sample: { version: 1, tool_result_item_ids: ["result_two", "result_one"] } });
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, [plain, ...results]).unseen).toEqual([]);
		const other = createDefaultAINodeConversation(f.db);
		expect(visibilityComparedWithFrozen(f.db, other.conversation_id, results).unseen).toEqual(results);
		const unknown = results.map(item => ({ ...item, provenance: undefined }));
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, unknown).unseen).toEqual(unknown);
	});

	for (const outcome of ["success-one", "success-both", "failed", "compaction", "legacy"] as const) {
		it(`${outcome}: Agent compaction reads exact successful ordinary inclusion after reopen, not a response-end watermark`, async () => {
			const f = await fixture();
			// This public persistence/compactor contract freezes Q after R1, then
			// finishes R2 before starting Q: no overlapping model/tool calls, and
			// no claim that the current Agent owner schedules this freeze order.
			const frozen = f.request(f.history());
			f.finishTool("two");
			const withBoth = f.request(f.history());
			if (outcome === "legacy") {
				startModelCall(f.db, { model_call_id: "legacy_call", turn_id: "turn_service", provider_id: "fake", model_id: "deterministic" });
				completeModelCall(f.db, { model_call_id: "legacy_call", responses: [{ item_kind: "assistant_output", text_body: "Old call with no sampling fact" }] });
			} else {
				const sampled = outcome === "success-one" ? frozen : withBoth;
				const input = outcome === "compaction" ? { ...sampled, input: [...sampled.input, {
					kind: "instruction" as const, role_hint: "user" as const, layer: "owning_actor_history" as const, priority: 1, text: "Summarise", provenance: { component: "storage" as const, ref: "context-compaction-request" },
				}] } : sampled;
				await f.call(outcome === "compaction" ? "q_context_compaction_1" : "q_sample", input,
					outcome === "failed" ? new SamplingAdapter([{ kind: "failed", error: { code: "provider_unavailable", message: "Call failed", retryable: false } }]) : new SamplingAdapter());
				if (outcome === "failed") expect(f.payload("q_sample").model_input_sample.tool_result_item_ids).toEqual(["result_one", "result_two"]);
				if (outcome === "compaction") expect(f.payload("q_context_compaction_1")).toEqual({});
			}
			await f.reopen();
			visibilityComparedWithFrozen(f.db, f.owner.conversation_id, f.history());
			const adapter = new SamplingAdapter([{ kind: "text_delta", text: "Earlier work checkpoint" }, { kind: "completed", response: { status: "completed", stop_reason: "stop" } }]);
			const result = await maybeCompactAgentContext({ db: f.db, turn: { ...f.owner, turn_id: "turn_service" }, request: f.request(f.history()), adapter,
				modelPersistence: createStorageModelCallPersistence({ db: f.db }), checkpoint: async () => {}, now: () => "2030-01-01T00:00:00.000Z",
			}, {
				modelCallCount: db => (db.sqlite.prepare("SELECT count(*) AS n FROM model_calls").get() as { n: number }).n,
				latestModelCallId: db => (db.sqlite.prepare("SELECT model_call_id FROM model_calls ORDER BY rowid DESC LIMIT 1").get() as { model_call_id: string }).model_call_id,
			});
			expect(result).toEqual({ kind: "compacted" });
			const checkpoint = JSON.parse((f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get() as { json_body: string }).json_body);
			const retained: string[] = checkpoint.retained_item_ids ?? [];
			for (const name of ["one", "two"]) {
				const seen = outcome === "success-both" || (outcome === "success-one" && name === "one");
				expect(retained.some(id => [
					`result_${name}`, `tool_${name}`, `call_${name}`,
				].includes(id)), `${name}: only a successful ordinary request containing this result may permit summarising it`).toBe(!seen);
			}
		});
	}
	it("bounds recent history without losing older inclusions, duplicate order, or reopen equivalence", async () => {
		const f = await fixture();
		const older = f.history().filter(item => item.tool_result);
		await f.call("before_new_result", f.request(older));
		f.finishTool("two");
		const newer = f.history().filter(item => item.provenance?.ref === "result_two");
		// B is result_two's publication; the earlier viewer could only see result_one.
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, newer).unseen).toEqual(newer);
		await f.call("after_new_result_views_older", f.request(older));
		const history = [newer[0]!, older[0]!, newer[0]!];
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history)).toEqual({ toolResults: history, unseen: [newer[0]!, newer[0]!] });
		await f.reopen();
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history).unseen).toEqual([newer[0]!, newer[0]!]);
	});

	it("excludes contextCheckpoint archived viewers on both sides of the current publication bound", async () => {
		const f = await fixture();
		const archive = (id: string, source: string) => publishContextCheckpoint(f.db, {
			conversation_id: f.owner.conversation_id, turn_id: "turn_service", model_call_id: id,
			checkpoint_text: "Archived request", source_item_ids: [source],
		});
		// Legacy/custom-named compaction producers are excluded by the durable checkpoint, not their names.
		await f.call("archive_before_bound", f.request(f.history()));
		archive("archive_before_bound", "result_one");
		f.finishTool("two");
		const newer = f.history().filter(item => item.provenance?.ref === "result_two");
		await f.call("archive_after_bound", f.request(newer));
		archive("archive_after_bound", "result_two");
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, newer).unseen).toEqual(newer);
		const all = f.history().filter(item => item.tool_result);
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, all).unseen).toEqual(all);
		await f.reopen();
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, all).unseen).toEqual(all);
	});

	it("does not count a crashed sampled call as a viewer", async () => {
		const f = await fixture();
		const history = f.history().filter(item => item.tool_result);
		startModelCall(f.db, { model_call_id: "crashed_viewer", turn_id: "turn_service", provider_id: "fake", model_id: "deterministic",
			model_input_sample: sampleModelInputResults(f.db, f.request(history), "crashed_viewer") });
		completeModelCall(f.db, { model_call_id: "crashed_viewer", operation_status: "crashed", outcome: "interrupted",
			error: { code: "process_interrupted", message: "Fixture process lost" } });
		expect(f.payload("crashed_viewer").model_input_sample.tool_result_item_ids).toEqual(["result_one"]);
		await f.reopen();
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history).unseen).toEqual(history);
	});

	it("keeps interleaved Sessions independent even when their local result IDs coincide", async () => {
		const first = await fixture("tool:fixture.read", "success", "session_first");
		const second = await fixture("tool:fixture.read", "success", "session_second");
		const firstResults = first.history().filter(item => item.tool_result);
		const secondResults = second.history().filter(item => item.tool_result);
		await second.call("other_session_viewer", second.request(secondResults));
		first.finishTool("two");
		expect(visibilityComparedWithFrozen(first.db, first.owner.conversation_id, firstResults).unseen).toEqual(firstResults);
		expect(visibilityComparedWithFrozen(second.db, second.owner.conversation_id, secondResults).unseen).toEqual([]);
		await first.call("own_viewer", first.request(firstResults));
		expect(visibilityComparedWithFrozen(first.db, first.owner.conversation_id, firstResults).unseen).toEqual([]);
	});

	it("matches the frozen reader after hundreds of one-result calls with only recent history", async () => {
		const f = await fixture();
		// Keep each real transaction and database reopen. The sampling comparison
		// doesn't depend on flushing every fixture commit to physical storage.
		f.db.sqlite.exec("PRAGMA synchronous = NORMAL");
		const results: ModelInputItem[] = [];
		for (let index = 0; index < 256; index++) {
			const id = `long_${index}`;
			const tool = { tool_call_id: `call_${id}`, tool_id: "tool:fixture.read", arguments_json: {} };
			await f.call(id, f.request(results.slice(-5)), new SamplingAdapter([
				{ kind: "tool_call_completed", tool_call: tool },
				{ kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [tool] } },
			]));
			const source = f.db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='tool_call' AND json_extract(json_body,'$.model_tool_call_id')=?").get(tool.tool_call_id) as { item_id: string };
			startToolInvocation(f.db, { tool_invocation_id: `tool_${id}`, tool_id: tool.tool_id, source: { model_call_id: id, tool_call_item_id: source.item_id } });
			f.db.transaction(tx => {
				transitionOperationRunningInTx(tx, `tool_${id}`);
				completeTestModelToolInvocationInTx(tx, { tool_invocation_id: `tool_${id}`, outcome: "success", result_item_id: `result_${id}`,
					tool_result: { ok: true, summary: id, modelText: id } });
			});
			startTurn(f.db, "turn_service");
			results.push({ kind: "history", layer: "owning_actor_history", role_hint: "tool", priority: 1, text: id,
				provenance: { component: "storage", ref: `result_${id}` } });
		}
		const history = results.slice(-5);
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history).unseen).toEqual(history.slice(-1));
		await f.reopen();
		expect(visibilityComparedWithFrozen(f.db, f.owner.conversation_id, history).unseen).toEqual(history.slice(-1));
	});

});
