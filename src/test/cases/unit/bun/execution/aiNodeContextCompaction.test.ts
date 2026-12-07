import { afterEach, describe, expect, it, vi } from "vitest";
import { applyHostModelLimits, modelCompactionThreshold } from "../../../../../core";
import { contextItemIsKeptHistory, estimateModelRequestInputTokens, estimateTextTokens, fitModelRequestToBudget, modelRequestInputBudget } from "../../../../../modelContext";
import type { ModelRequest, ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { completeModelCall, ensureCaptainActorConversation, publishArtifact, publishContextCheckpoint, startModelCall, startToolInvocation, startTurn, terminalizeTurn, type SessionDbHandle } from "../../../../../storage";
import { AI_NODE_NO_MESSAGE_TEXT } from "../../../../../prompts";
import { testTime } from "../../../../support/common/testTime";

import * as contextRendering from "../../../../../modelContext";
import * as teammateHistory from "../../../../../execution/agents/teammateHistory";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { completeToolInvocationInTx } from "../../../../../storage/operations/toolInvocationWriter";
import { completeTestModelToolInvocationInTx, storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";

afterEach(() => applyHostModelLimits(undefined));

const shape = (request: ModelRequest | undefined) =>
	(request?.input ?? []).map((item) => `${item.layer}|${item.role_hint}|${item.title ?? ""}|${item.text ?? ""}|${item.tool_result?.toolCallId ?? ""}`);
/** What the OpenAI adapter sends as `input`: system and developer items go to `instructions`; the reminder changes every call. */
const conversation = (request: ModelRequest | undefined) => shape({ ...(request as ModelRequest), input: (request?.input ?? [])
	.filter((item) => item.role_hint !== "system" && item.role_hint !== "developer" && item.provenance?.ref !== "runtime-tool-read-progress") });
const isPrefix = (earlier: string[], later: string[]) => expect(later.slice(0, earlier.length)).toEqual(earlier);

describe("AINode context compaction", () => {
	it("keeps rejected completion errors and original arguments unread through a checkpoint", async () => {
		applyHostModelLimits({ test: { context_window: 40_000 } });
		const draft = { text: "REJECTED_DRAFT_59 ".repeat(800), data: { count: "correct this field" } };
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "doc", type: "string", initial: "DOC ".repeat(2_000) }], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the doc, then report the count.",
				data_schema: { type: "object", required: ["count"], properties: { count: { type: "number" } }, additionalProperties: false } })
			.end("end").edge("s", "start", "worker").edge("e", "worker", "end").build();
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") return "CHECKPOINT_AFTER_REJECTED_COMPLETION";
			if (ordinal < 5) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			if (ordinal === 5) {
				// Trigger compaction immediately after rejection, before any ordinary call can read it.
				const limits = request.limits!;
				const tokens = estimateModelRequestInputTokens(request);
				const compactAt = tokens + estimateTextTokens(JSON.stringify(draft)) / 4;
				expect(compactAt).toBeLessThan(modelCompactionThreshold(limits));
				applyHostModelLimits({ test: { context_window: limits.context_window, compact_percent: 100 * compactAt / limits.context_window } });
				return { tool_call_id: "rejected_complete", tool_id: "tool:ai_node.complete", arguments_json: draft };
			}
			return { tool_call_id: "corrected_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "corrected", data: { count: 3 } } };
		});
		try {
			await f.run();
			const at = f.adapter.requests.findIndex(request => request.tool_choice === "none");
			expect(at).toBe(5);
			const compaction = f.adapter.requests[at]!;
			const rejected = compaction.input.find(item => item.tool_result?.toolCallId === "rejected_complete")!;
			expect(rejected?.tool_result).toMatchObject({ ok: false, toolArguments: draft });
			expect(rejected.tool_result?.modelText).toContain("data.count expected number, received string");
			const invocation = f.db.sqlite.prepare("SELECT tool.tool_invocation_id, operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.result_item_id=?")
				.get(rejected.provenance!.ref!) as { tool_invocation_id: string; outcome: string };
			expect(invocation.outcome).not.toBe("success");
			const after = f.adapter.requests[at + 1]!;
			expect(after.tool_choice).not.toBe("none");
			expect(after.provenance.turn_id).toBe(compaction.provenance.turn_id);
			expect(after.input.find(item => item.text?.includes("CHECKPOINT_AFTER_REJECTED_COMPLETION"))).toBeDefined();
			const retained = after.input.find(item => item.provenance?.ref === rejected.provenance?.ref);
			expect(retained).toEqual(rejected);
			const checkpoint = JSON.parse((f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get() as { json_body: string }).json_body) as { retained_item_ids: string[] };
			expect(checkpoint.retained_item_ids).toEqual(expect.arrayContaining([
				rejected.provenance!.ref!, "rejected_complete",
			]));
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("compacts more than once in one Turn, as the normal request plus a checkpoint request, and keeps this visit", async () => {
		// A small window: about 9 KB of new tool output per call reaches the compaction point after a few calls.
		applyHostModelLimits({ test: { context_window: 24_000 } });
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "doc", type: "string", initial: "DOC ".repeat(2_000) }], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the doc repeatedly." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build();
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") return `CHECKPOINT_${ordinal}: the doc was read ${ordinal} times.`;
			if (ordinal < 14) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			return "finished";
		});
		try {
			await f.run();
			const requests = f.adapter.requests;
			const compactions = requests.flatMap((request, index) => (request.tool_choice === "none" ? [index] : []));
			expect(compactions.length).toBeGreaterThanOrEqual(2);
			expect(new Set(requests.map((request) => request.provenance.turn_id)).size).toBe(1);
			for (const at of compactions) {
				const compaction = requests[at]!;
				const before = requests[at - 1]!;
				// Same tools and instructions; the history is the previous request's plus what arrived since, then the ask.
				expect(compaction.tools?.map((tool) => tool.id)).toEqual(before.tools?.map((tool) => tool.id));
				expect(compaction.input.filter((item) => item.role_hint === "system" || item.role_hint === "developer"))
					.toEqual(before.input.filter((item) => item.role_hint === "system" || item.role_hint === "developer"));
				isPrefix(conversation(before), conversation(compaction).slice(0, -1));
				expect(compaction.input.at(-1)?.title).toBe("Context checkpoint request");
				expect(estimateModelRequestInputTokens(compaction)).toBeLessThanOrEqual(modelRequestInputBudget(compaction));
				// The next call starts from the checkpoint and still holds this visit's opening line, its message and the
				// unread result; the node task stays ahead of the checkpoint and is never summarised.
				const after = requests[at + 1]!;
				const history = after.input.filter((item) => item.layer === "owning_actor_history");
				expect(history[0]?.text).toContain(`CHECKPOINT_${at + 1}`);
				expect(history.some((item) => item.text === "Task handed to you: worker.")).toBe(true);
				expect(history.some((item) => item.role_hint === "user" && item.text === AI_NODE_NO_MESSAGE_TEXT)).toBe(true);
				expect(after.input.find((item) => item.layer === "node_tasks")?.text).toContain("Read the doc repeatedly.");
				expect(after.input.findIndex((item) => item.layer === "node_tasks")).toBeLessThan(after.input.indexOf(history[0]!));
				expect(history.filter((item) => item.tool_result).map((item) => item.tool_result?.toolCallId)).toEqual([`get_${at}`]);
			}
			// Between compactions every request only grows.
			for (let index = 1; index < requests.length; index += 1) {
				if (requests[index]?.tool_choice === "none" || requests[index - 1]?.tool_choice === "none") continue;
				isPrefix(conversation(requests[index - 1]), conversation(requests[index]));
			}
			expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get())
				.toEqual({ n: compactions.length });
			// Each checkpoint records the size of the history it replaced, for the transcript's compacted row.
			const sizes = f.db.sqlite.prepare("SELECT json_extract(json_body,'$.source_tokens') AS tokens FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all() as Array<{ tokens: number }>;
			for (const { tokens } of sizes) expect(tokens).toBeGreaterThan(1_000);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it.each([
		["empty", ""],
		["whitespace-only", "   \n\t "],
	])("treats an %s checkpoint reply as a compaction that did not help and finishes the node", async (ignoredLabel, reply) => {
		applyHostModelLimits({ test: { context_window: 24_000 } });
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "doc", type: "string", initial: "DOC ".repeat(2_000) }], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the doc repeatedly." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build();
		let emptyReplies = 0;
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") {
				// The first compaction answers with no checkpoint text; later ones answer normally.
				if (emptyReplies === 0) { emptyReplies += 1; return reply; }
				return `CHECKPOINT_${ordinal}: the doc was read ${ordinal} times.`;
			}
			if (ordinal < 8) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			return "finished";
		});
		try {
			// run() asserts the Flow succeeded and says why when it did not.
			await f.run();
			expect(emptyReplies).toBe(1);
			const requests = f.adapter.requests;
			const firstCompaction = requests.findIndex((request) => request.tool_choice === "none");
			// The Turn went on: the call after the failed compaction is an ordinary request in the same Turn.
			expect(requests[firstCompaction + 1]?.tool_choice).not.toBe("none");
			expect(requests[firstCompaction + 1]?.provenance.turn_id).toBe(requests[firstCompaction]?.provenance.turn_id);
		} finally {
			await f.services.agentRuntime.stop({ timeoutMs: testTime(5_000) });
		}
	}, testTime(30_000));

	it("applies pending Guides only in the ordinary call after the checkpoint, keeping every one verbatim", async () => {
		applyHostModelLimits({ test: { context_window: 28_000 } }); // 24_000: the 5th request (16785 tokens against a 16800 threshold) turned into 16841 once agent.spawn's description grew by 226 characters (background target rules), so compaction came one request early
		const doc = "DOC ".repeat(2_000);
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "doc", type: "string", initial: doc }], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the doc repeatedly." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build();
		let db!: SessionDbHandle;
		let statesDuringCompaction: string[] = [];
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") {
				statesDuringCompaction = readTurnSteersSync(db, request.provenance.turn_id!).map(row => row.status);
				return `CHECKPOINT_${ordinal}`;
			}
			// Put the threshold just beyond this actual request, inside the next read's
			// growth. Tool descriptions may shrink without moving the compaction boundary.
			if (ordinal === 5) {
				const limits = request.limits!;
				const tokens = estimateModelRequestInputTokens(request);
				const compactAt = Math.min(modelCompactionThreshold(limits), tokens + estimateTextTokens(doc) / 4);
				expect(tokens).toBeLessThan(compactAt);
				applyHostModelLimits({ test: { context_window: limits.context_window, compact_percent: (100 * compactAt) / limits.context_window } });
				admitSteer(db, request.provenance.turn_id as string, "guide_compaction", "GUIDE_BEFORE_COMPACTION");
				admitSteer(db, request.provenance.turn_id as string, "guide_compaction_2", "SECOND_GUIDE_BEFORE_COMPACTION");
			}
			if (ordinal < 9) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			return "finished";
		});
		db = f.db;
		try {
			await f.run();
			const compaction = f.adapter.requests.findIndex((request) => request.tool_choice === "none");
			expect(compaction).toBeGreaterThan(4);
			expect(compaction).toBe(5);
			expect(estimateModelRequestInputTokens(f.adapter.requests[compaction]!)).toBeLessThanOrEqual(modelRequestInputBudget(f.adapter.requests[compaction]!));
			expect(statesDuringCompaction).toEqual(["pending", "pending"]);
			expect(f.adapter.requests.findIndex((request) => request.input.some((item) => item.text === "GUIDE_BEFORE_COMPACTION"))).toBe(compaction + 1);
			expect(f.adapter.requests[compaction]!.input.some(item => item.text === "SECOND_GUIDE_BEFORE_COMPACTION")).toBe(false);
			const after = f.adapter.requests[compaction + 1]!;
			expect(after.input.filter((item) => item.text === "GUIDE_BEFORE_COMPACTION")).toHaveLength(1);
			expect(after.input.filter((item) => item.text === "SECOND_GUIDE_BEFORE_COMPACTION")).toHaveLength(1);
			expect(after.input.find((item) => item.layer === "owning_actor_history")?.text).toContain("CHECKPOINT_");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps a Guide that arrives while the checkpoint is being written", async () => {
		applyHostModelLimits({ test: { context_window: 24_000 } });
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "doc", type: "string", initial: "DOC ".repeat(2_000) }], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the doc repeatedly." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build();
		let db!: SessionDbHandle;
		let guided = false;
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") {
				// Accepted after the compaction request was built, before its checkpoint is published.
				if (!guided) admitSteer(db, request.provenance.turn_id as string, "guide_during_compaction", "GUIDE_DURING_COMPACTION");
				guided = true;
				return `CHECKPOINT_${ordinal}`;
			}
			if (ordinal < 9) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			return "finished";
		});
		db = f.db;
		try {
			await f.run();
			const compaction = f.adapter.requests.findIndex((request) => request.tool_choice === "none");
			expect(compaction).toBeGreaterThan(0);
			expect(f.adapter.requests[compaction]?.input.some((item) => item.text === "GUIDE_DURING_COMPACTION")).toBe(false);
			// The next call carries the Guide once, after the checkpoint.
			const after = f.adapter.requests[compaction + 1]!;
			const history = after.input.filter((item) => item.layer === "owning_actor_history");
			expect(history[0]?.text).toContain("CHECKPOINT_");
			expect(history.filter((item) => item.text === "GUIDE_DURING_COMPACTION")).toHaveLength(1);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("leaves the newest step out of a compaction request that would not fit and keeps its model-visible result after the checkpoint", async () => {
		applyHostModelLimits({ test: { context_window: 22_500 } });
		// Three small reads, then one large read: the next request, and the compaction request built from it,
		// would not fit, so the compaction leaves the large read's step out whole.
		const graph = createGraphFixtureBuilder({ contract: { variables: [
			{ name: "doc", type: "string", initial: "DOC ".repeat(2_000) },
			{ name: "big", type: "string", initial: "BIG ".repeat(8_000) },
		], teammate_refs: [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the docs." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build();
		const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
			if (request.tool_choice === "none") return `CHECKPOINT_${ordinal}`;
			if (ordinal < 4) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
			if (ordinal === 4) return { tool_call_id: "get_big", tool_id: "tool:flow.variables.get", arguments_json: { name: "big" } };
			return "finished";
		});
		try {
			await f.run();
			const at = f.adapter.requests.findIndex((request) => request.tool_choice === "none");
			expect(at).toBeGreaterThan(0);
			const toolCalls = (request: ModelRequest | undefined) => (request?.input ?? []).flatMap((item) => (item.tool_result?.toolCallId ? [item.tool_result.toolCallId] : []));
			// Everything before the newest step is summarised; the newest step is not sent to the summariser.
			expect(toolCalls(f.adapter.requests[at]), JSON.stringify(f.adapter.requests.map(r => ({tokens: estimateModelRequestInputTokens(r), choice: r.tool_choice, calls: toolCalls(r)})))).toEqual(["get_1", "get_2", "get_3"]);
			const checkpoint = JSON.parse((f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get() as { json_body: string }).json_body) as { retained_item_ids: string[] };
			expect(checkpoint.retained_item_ids).toContain("get_big");
			// The next call starts from the checkpoint and still has the large result verbatim.
			const after = f.adapter.requests[at + 1];
			expect(after?.input.find((item) => item.layer === "owning_actor_history")?.text).toContain("CHECKPOINT_");
			expect(toolCalls(after)).toEqual(["get_big"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it.each([
		// About 700 tokens: within a tenth of the 18,000-token input budget, so the latest result stays.
		{ size: 2_800, kept: 1, visits: 16 },
		// About 2,000 tokens: above a tenth of the budget, so not even the latest result stays.
		{ size: 8_000, kept: 0, visits: 8 },
	])("keeps only the latest earlier result beside a checkpoint ($size characters keep $kept) and never trims kept history per call", async ({ size, kept, visits }) => {
		applyHostModelLimits({ test: { context_window: 24_000 } });
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "n", type: "number", initial: 0 }], teammate_refs: [] } }).start("start")
			.typeScriptNode("build", { code: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_" + n;`, reads_variables: ["n"], writes_variables: ["n"] })
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Report on the visit." })
			.decisionNode("again", { code: `return (ctx.variables.get("n") ?? 0) < ${visits} ? "more" : "done";`, reads_variables: ["n"] } as never)
			.end("end")
			.edge("s", "start", "build").edge("msg", "build", "worker", { input_name: "message" })
			.edge("w", "worker", "again")
			.edge("more", "again", "build", { condition: { kind: "decision_case", value: "more" }, label: "more" })
			.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
			.build();
		let visit = 0;
		const f = await redesignFixture(graph, (request, ordinal) => {
			if (request.tool_choice === "none") return `CHECKPOINT_${ordinal}`;
			visit += 1;
			return `RESULT_${visit} ` + "r".repeat(size);
		});
		try {
			await f.run();
			const requests = f.adapter.requests;
			const compactions = requests.flatMap((request, index) => (request.tool_choice === "none" ? [index] : []));
			expect(compactions.length).toBeGreaterThanOrEqual(1);
			const handoffs = (request: ModelRequest) => request.input.filter((item) => item.role_hint === "assistant" && item.text.startsWith('{"text":"RESULT_'));
			for (const at of compactions) {
				// Right after a checkpoint the earlier results are covered, except the latest one when it fits.
				const after = requests[at + 1]!;
				expect(handoffs(after)).toHaveLength(kept);
				const latestBefore = Math.max(...requests[at]!.input.flatMap((item) => {
					const match = /RESULT_(\d+)/.exec(JSON.stringify(item.tool_result?.toolArguments ?? item.text));
					return match ? [Number(match[1])] : [];
				}));
				if (kept) expect(handoffs(after)[0]?.text).toContain(`RESULT_${latestBefore} `);
				// A covered task result must not leak through terminal framework arguments.
				expect(after.input.filter(item => ["tool:ai_node.complete", "tool:ai_node.fail"].includes(item.tool_result?.toolId ?? ""))).toHaveLength(0);
				const requestTurn = after.provenance.turn_id as string;
				const checkpoint = JSON.parse((f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE producer_turn_id=? AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint' ORDER BY item_ordinal LIMIT 1").get(requestTurn) as { json_body: string }).json_body);
				const previous = f.db.sqlite.prepare(`SELECT result.node_result_id, tool.result_item_id, tool.tool_invocation_id,
					json_extract(call.json_body,'$.model_tool_call_id') AS tool_call_id FROM node_results result
					JOIN turns previous ON previous.node_run_id=result.node_run_id JOIN turns current ON current.turn_id=?
					JOIN tool_invocations tool ON tool.source_model_call_id IN (SELECT model_call_id FROM model_calls WHERE turn_id=previous.turn_id)
					JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id
					WHERE previous.conversation_id=current.conversation_id AND previous.turn_ordinal<current.turn_ordinal
					AND tool.tool_id='tool:ai_node.complete' ORDER BY previous.turn_ordinal DESC LIMIT 1`).get(requestTurn) as {
					node_result_id: string; result_item_id: string; tool_invocation_id: string; tool_call_id: string;
				};
				expect(checkpoint.covered_result_ids.includes(previous.node_result_id)).toBe(kept === 0);
				for (const ref of [previous.result_item_id, previous.tool_invocation_id, previous.tool_call_id]) expect(checkpoint.retained_item_ids).not.toContain(ref);
			}
			const checkpoints = f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint' ORDER BY item_ordinal")
				.all() as Array<{ json_body: string }>;
			const covered = JSON.parse(checkpoints.at(-1)!.json_body).covered_result_ids as string[];
			const last = requests.at(-1)!;
			for (const item of last.input) if (item.provenance?.ref && covered.includes(item.provenance.ref)) throw new Error("covered result was sent");
			// Results newer than the last checkpoint are in their complete calls; each result appears once.
			const resultCopies = last.input.flatMap((item) => [...`${item.text}${JSON.stringify(item.tool_result?.toolArguments ?? "")}`.matchAll(/RESULT_(\d+) /g)].map((match) => match[1]));
			expect(new Set(resultCopies).size).toBe(resultCopies.length);
			// The per-call budget never drops history, least of all the checkpoint, frames or task results
			// (rebuilt here from the database, as the runtime does before every call).
			const rebuilt = prepareAINodeModelRequest(f.db, last.provenance.turn_id as string, last);
			const keptItems = rebuilt.input.filter(contextItemIsKeptHistory);
			expect(keptItems.some((item) => item.text.includes("Earlier context checkpoint"))).toBe(true);
			const fitted = fitModelRequestToBudget(rebuilt);
			for (const item of keptItems) expect(fitted.input).toContain(item);
			expect(fitted.input.filter((item) => item.layer === "owning_actor_history")).toHaveLength(rebuilt.input.filter((item) => item.layer === "owning_actor_history").length);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));
});



// Observe the original renderer as well as the final request: the final public
// checkpoint cut would otherwise hide a broken pre-render predicate.
describe("B3 checkpoint pre-render entry", () => {
	const cases: Array<{ name: string; retained?: "item" | "invocation" | "call"; noCheckpoint?: boolean }> = [
		{ name: "skips wholly covered prior Turns and cuts current results at the bound" },
		{ name: "retains an Item and reads its Turn, while skipping other covered Turns", retained: "item" },
		{ name: "resolves a retained tool invocation to its Turn", retained: "invocation" },
		{ name: "does not skip any Turn when a retained provider call cannot resolve", retained: "call" },
		{ name: "without a checkpoint keeps tools but removes an unstored compaction reply", noCheckpoint: true },
	];

	it.each(cases.map((row) => [row.name, row] as const))("%s", async (ignoredName, { retained, noCheckpoint }) => {
		const db = await openTempSessionDb();
		const owner = ensureCaptainActorConversation(db);
		const makeTurn = (id: string) => {
			db.transaction((tx) => {
				const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: id });
				createTurnInTx(tx, { turn_id: id, ...owner, input_item_id: input.item_id });
			});
			startTurn(db, id);
		};
		const reply = (turnId: string, id: string, text = id) => {
			startModelCall(db, { model_call_id: `model_${id}`, turn_id: turnId, provider_id: "fake", model_id: "deterministic" });
			completeModelCall(db, { model_call_id: `model_${id}`, responses: [{ item_id: id, item_kind: "assistant_output", text_body: text }] });
		};
		const tool = (turnId: string, id: string, ending: "success" | "cancelled" = "success", image = false) => {
			startModelCall(db, { model_call_id: `model_${id}`, turn_id: turnId, provider_id: "fake", model_id: "deterministic" });
			completeModelCall(db, { model_call_id: `model_${id}`, responses: [{ item_id: `call_item_${id}`, item_kind: "tool_call", json_body: {
				model_tool_call_id: `call_${id}`, tool_id: "mcp:editor.inspect", arguments_json: {},
				provider_metadata: { provider_call_id: `call_${id}`, provider_tool_name: "editor_inspect" },
			} }], stop_reason: "tool_calls" });
			startToolInvocation(db, { tool_invocation_id: `tool_${id}`, tool_id: "mcp:editor.inspect", source: { model_call_id: `model_${id}`, tool_call_item_id: `call_item_${id}` } });
			db.transaction((tx) => transitionOperationRunningInTx(tx, `tool_${id}`, new Date().toISOString()));
			if (ending === "cancelled") {
				// Fenced calls have a projected result but no durable result Item/ordinal.
				db.transaction((tx) => completeToolInvocationInTx(tx, { tool_invocation_id: `tool_${id}`, outcome: "cancelled", error: { code: "tool_cancelled", message: "Stopped", retryable: false } }));
				startTurn(db, turnId);
				return;
			}
			// Image followups carry their real toolInvocationId; exercise this
			// retention route using a stored locator owned by this actual invocation.
			const artifact = image ? publishArtifact(db, { artifact_kind: "image", mime: "image/png", bytes: ORDERED_INPUT_PNG,
				links: [{ operation_id: `tool_${id}`, role: "attachment", ordinal: 0 }] }) : undefined;
			db.transaction((tx) => completeTestModelToolInvocationInTx(tx, {
				tool_invocation_id: `tool_${id}`, outcome: "success", result_item_id: `result_${id}`,
				tool_result: { ok: true, summary: id, modelText: id,
					...(artifact ? { contentRefs: [artifact.artifact_id], images: [{ type: "image" as const, artifact_id: artifact.artifact_id,
						sha256: artifact.sha256, mime: "image/png" as const, size_bytes: ORDERED_INPUT_PNG.length, width: 1, height: 1, detail: "auto" as const,
						source_tool_invocation_id: `tool_${id}`, part_ordinal: 0 }] } : {}),
				},
			}));
			// Completing the tool requeues its waiting Turn; dispatch it before
			// constructing the next ModelCall, as the runtime scheduler does.
			startTurn(db, turnId);
		};
		makeTurn("turn_old");
		tool("turn_old", "old", "success", true);
		reply("turn_old", "old_reply");
		terminalizeTurn(db, { turn_id: "turn_old", status: "completed" });
		makeTurn("turn_other");
		reply("turn_other", "other_reply");
		terminalizeTurn(db, { turn_id: "turn_other", status: "completed" });
		makeTurn("turn_current");
		tool("turn_current", "before");
		tool("turn_current", "boundary");
		reply("turn_current", "turn_current_context_compaction", "Earlier work");
		if (!noCheckpoint) publishContextCheckpoint(db, {
			item_id: "checkpoint_entry", conversation_id: owner.conversation_id, turn_id: "turn_current",
			model_call_id: "model_turn_current_context_compaction", checkpoint_text: "Earlier work",
			source_item_ids: ["result_old", "old_reply", "other_reply", "result_before", "result_boundary"],
			retained_item_ids: retained ? [retained === "item" ? "result_old" : retained === "invocation" ? "tool_old" : "call_old"] : [],
		});
		tool("turn_current", "after");
		tool("turn_current", "unsettled", "cancelled");

		const render = vi.spyOn(contextRendering, "renderToolResultFollowups");
		const history = vi.spyOn(teammateHistory, "readTurnHistoryItems");
		try {
			const request = prepareAINodeModelRequest(db, "turn_current", {
				...storageModelRequest(), input: [], provenance: { session_id: db.session.session_id, ...owner, turn_id: "turn_current" },
			});
			const expectedRendered = [
				...(noCheckpoint || retained ? ["call_old"] : []),
				...(noCheckpoint ? ["call_before", "call_boundary"] : []), "call_after", "call_unsettled",
			];
			expect(render.mock.calls.flatMap(([followups]) => (followups ?? []).map((result) => result.toolCallId))).toEqual(expectedRendered);
			expect(request.input.flatMap((item) => item.tool_result ? [item.tool_result.toolCallId] : [])).toEqual(expectedRendered);
			const readTurns = history.mock.calls.map(([, turnId]) => turnId);
			expect(readTurns).toEqual([
				...(noCheckpoint || retained ? ["turn_old"] : []),
				...(noCheckpoint || retained === "call" ? ["turn_other"] : []), "turn_current",
			]);
			expect(history.mock.results.flatMap((result) => result.value).map((item) => item.item_id)).toContain("turn_current_context_compaction");
			const refs = request.input.map((item) => item.provenance?.ref);
			expect(refs).not.toContain("turn_current_context_compaction");
			expect(refs.includes("checkpoint_entry")).toBe(!noCheckpoint);
			expect(refs.includes("old_reply")).toBe(Boolean(noCheckpoint));
			expect(request.input.find((item) => item.tool_result?.toolCallId === "call_unsettled")?.tool_result).toMatchObject({ ok: false, toolInvocationId: "tool_unsettled" });
		} finally {
			render.mockRestore();
			history.mockRestore();
		}
	});

	it.each([false, true])("applies the final covered-result cut to a real retained NodeResult (covered=%s)", async (covered) => {
		const graph = createGraphFixtureBuilder({ contract: { variables: [], teammate_refs: [{ teammateId: "writer" }] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Write a result.", teammate_ref: { teammateId: "writer" } })
			.end("end").edge("s", "start", "worker").edge("e", "worker", "end").build();
		const f = await redesignFixture(graph, () => "B3_NODE_RESULT", {
			teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "Write precisely.")),
		});
		let stopped = false;
		try {
			await f.run();
			await f.services.agentRuntime.stop();
			stopped = true;
			const previous = f.adapter.requests[0]!.provenance;
			const result = teammateHistory.readTurnResultHandoff(f.db, previous.turn_id!);
			expect(result).toHaveLength(1);
			const resultId = result[0]!.item_id;
			// A later direct-chat Turn of that same Teammate, using real ownership
			// and a real NodeResult from its completed node visit.
			f.db.transaction((tx) => {
				const input = appendAcceptedItemInTx(tx, { conversation_id: previous.conversation_id!, item_kind: "user_input", text_body: "Continue the work." });
				createTurnInTx(tx, { turn_id: "turn_handoff", conversation_id: previous.conversation_id!, actor_id: previous.actor_id!, execution_teammate_id: "writer", input_item_id: input.item_id });
			});
			startTurn(f.db, "turn_handoff");
			const sources = f.db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE conversation_id=? ORDER BY item_ordinal")
				.all(previous.conversation_id!) as Array<{ item_id: string }>;
			startModelCall(f.db, { model_call_id: "turn_handoff_context_compaction", turn_id: "turn_handoff", provider_id: "fake", model_id: "deterministic" });
			completeModelCall(f.db, { model_call_id: "turn_handoff_context_compaction", responses: [{ item_id: "handoff_summary", item_kind: "assistant_output", text_body: "Earlier work" }] });
			publishContextCheckpoint(f.db, { item_id: "checkpoint_handoff", conversation_id: previous.conversation_id!, turn_id: "turn_handoff",
				model_call_id: "turn_handoff_context_compaction", checkpoint_text: "Earlier work", source_item_ids: sources.map((item) => item.item_id),
				retained_item_ids: [resultId], covered_result_ids: covered ? [resultId] : [],
			});
			const handoff = vi.spyOn(teammateHistory, "readTurnResultHandoff");
			const render = vi.spyOn(contextRendering, "renderToolResultFollowups");
			try {
				const request = prepareAINodeModelRequest(f.db, "turn_handoff", { ...storageModelRequest(), input: [],
					provenance: { session_id: f.db.session.session_id, actor_id: previous.actor_id!, conversation_id: previous.conversation_id!, turn_id: "turn_handoff" },
				});
				// The pre-render cut drops the old completion tool result and recovers
				// its NodeResult; only the final public cut decides whether it is covered.
				expect(render).not.toHaveBeenCalled();
				expect(handoff.mock.calls.map(([, turnId]) => turnId)).toContain(previous.turn_id);
				expect(handoff.mock.results.flatMap((value) => value.value).map((item) => item.item_id)).toContain(resultId);
				const kept = request.input.filter((item) => item.provenance?.ref === resultId);
				expect(kept).toHaveLength(covered ? 0 : 1);
				if (!covered) {
					expect(kept[0]!.text).toContain("B3_NODE_RESULT");
					expect(contextItemIsKeptHistory(kept[0]!)).toBe(true);
				}
				expect(request.input.map((item) => item.provenance?.ref)).not.toContain("handoff_summary");
			} finally {
				handoff.mockRestore();
				render.mockRestore();
			}
		} finally {
			if (!stopped) await f.services.agentRuntime.stop();
		}
	});
});
