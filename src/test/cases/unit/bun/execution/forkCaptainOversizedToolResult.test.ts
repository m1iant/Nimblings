import { describe, expect, it } from "vitest";

import { createGraphRevisionService } from "../../../../../server/graphs/graphRevisionService";
import {
	assertNoGraphAuthorityInSelectedContext,
	readForkCaptainContextForGraphSnapshot,
} from "../../../../../turnLoop/aiNodeContextOrigin";
import type { ModelRequest } from "../../../../../model";
import {
	applyQueuedCommand,
	completeModelCall,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	stableJson,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";
import { readNormalizedToolResultItemSync } from "../../../../../storage/operations/toolResultItemReader";
import {
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import { storageEchoToolHandler } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// These private production budgets are defined in conversations/ai-node-context-origin.ts.
const MAX_SELECTED_CAPTAIN_ITEM_BYTES = 20_000;
const MAX_SELECTED_CAPTAIN_CONTEXT_BYTES = 64_000;
const BEGIN = "FORK_CAPTAIN_OVERSIZED_EVIDENCE_BEGIN:";
const END = ":FORK_CAPTAIN_OVERSIZED_EVIDENCE_END";

describe("fork_captain oversized ordinary ToolResult", () => {
	it("delivers the real retained result, truncated within the Captain history budgets, to the AINode adapter", async () => {
		const db = await openTempSessionDb("session_fork_captain_oversized");
		const clock = createDeterministicClock({ now: "2026-11-14T03:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		const captainConversation = ensureCaptainActorConversation(db, {
			actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: now(),
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_captain_evidence", command_type: "captain.send_message",
			conversation_id: captainConversation.conversation_id,
			input: { text: "INITIAL_CAPTAIN_REQUIREMENT: use the evidence already gathered." },
			server_ids: { command_id: "command_captain_evidence", input_item_id: "item_captain_evidence" },
			now: now(),
		});
		expect(accepted.kind).toBe("accepted");
		applyQueuedCommand(db, "command_captain_evidence", { turn_id: "turn_captain_evidence" }, now());
		startTurn(db, "turn_captain_evidence", now());

		// Enough older facts to exercise the total budget as well as per-item truncation.
		for (let index = 0; index < 8; index += 1) {
			db.transaction(tx => appendAcceptedItemInTx(tx, {
				item_id: `item_earlier_fact_${index}`, item_kind: "assistant_output",
				conversation_id: captainConversation.conversation_id, producer_turn_id: "turn_captain_evidence",
				text_body: `EARLIER_FACT_${index}: ${"y".repeat(22_000)}`, created_at: now(),
			}));
		}

		const toolInput = { text: "Loaded retained ordinary evidence." };
		startModelCall(db, {
			model_call_id: "model_captain_evidence", turn_id: "turn_captain_evidence",
			provider_id: "fake", model_id: "deterministic", created_at: now(),
		});
		completeModelCall(db, {
			model_call_id: "model_captain_evidence",
			responses: [{ item_kind: "tool_call", json_body: {
				model_tool_call_id: "call_ordinary_evidence", tool_id: "tool:fake.echo", arguments_json: toolInput,
			} }], stop_reason: "tool_calls", terminal_at: now(),
		});
		const value = `${BEGIN}${"x".repeat(200 * 1024)}${END}`;
		const evidence = Array.from({ length: 6 }, (_, ordinal) => ({ ordinal, value }));
		const tools = createToolInvocationService({
			registry: createToolRegistry([{
				...storageEchoToolHandler(),
				execute(input) { return { ok: true, summary: input.text, structured: { evidence } }; },
			}]),
			persistence: createStorageToolInvocationPersistence({ db, now }),
		});
		const execution = await tools.execute({
			tool_id: "tool:fake.echo", input: toolInput, surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_ordinary_evidence", operation_id: "tool_invocation_ordinary_evidence",
			model_tool_call_id: "call_ordinary_evidence",
			provenance: {
				session_id: db.session.session_id, actor_id: captainConversation.actor_id, conversation_id: captainConversation.conversation_id,
				turn_id: "turn_captain_evidence", model_call_id: "model_captain_evidence",
			},
		});
		expect(execution.result.ok).toBe(true);
		// Settling the foreground tool readies its parent; dispatch it before authoring/ending the Turn.
		startTurn(db, "turn_captain_evidence", now());
		const stored = db.sqlite.prepare(`
			SELECT item.item_id, item.text_body, item.json_body, artifact.size_bytes, artifact.storage_kind
			FROM tool_invocations invocation
			JOIN conversation_items item ON item.item_id=invocation.result_item_id
			JOIN artifact_links link ON link.conversation_item_id=item.item_id
			  AND link.role='tool.result.normalized' AND link.ordinal=0
			JOIN artifacts artifact ON artifact.artifact_id=link.artifact_id
			WHERE invocation.tool_invocation_id=?
		`).get("tool_invocation_ordinary_evidence") as {
			item_id: string; text_body: string | null; json_body: string | null; size_bytes: number; storage_kind: string;
		};
		expect(stored).toMatchObject({ text_body: null, json_body: null, storage_kind: "file" });
		expect(stored.size_bytes).toBeGreaterThan(MAX_INLINE_OUTPUT_PAYLOAD_BYTES);
		const normalized = stableJson(readNormalizedToolResultItemSync(db, stored.item_id));
		expect(Buffer.byteLength(normalized, "utf8")).toBeGreaterThan(MAX_INLINE_OUTPUT_PAYLOAD_BYTES);
		expect(() => assertNoGraphAuthorityInSelectedContext(normalized)).not.toThrow();

		// Use production Graph compilation/publication, with the durable Captain authoring cutoff.
		const draft = createGraphFixtureBuilder().start("start")
			.aiNode("fork_captain", { context_mode: "fork_captain", initial_prompt: "Complete the task using the gathered evidence." })
			.end("end").edge("start_fork", "start", "fork_captain").edge("fork_end", "fork_captain", "end").build();
		const created = await createGraphRevisionService({ db, projectRoot: db.session.project_root, now }).create({
			revision: {
				name: "Retained evidence", execution_profile: { rerun: "safe", recovery: "restart", reason: "Deterministic evidence check." },
				draft_graph: draft,
			},
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 2, model_tool_call_ordinal: 1 },
			requester: {
				kind: "captain_tool", captain_conversation_id: captainConversation.conversation_id,
				captain_turn_id: "turn_captain_evidence", tool_invocation_id: "tool_invocation_graph_create",
			},
			actor: { actor_id: captainConversation.actor_id, actor_kind: "captain", captain_capability: true },
		});
		const snapshotId = created.preview.graph_snapshot_id!;
		terminalizeTurn(db, { turn_id: "turn_captain_evidence", status: "completed", terminal_at: now() });

		const requests: ModelRequest[] = [];
		const services = createCurrentTestFlowServices({
			db, ids: createDeterministicIdSource("fork-captain-oversized"), now,
			modelCompletion: ({ request }) => { requests.push(request); return "Evidence checked."; },
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: created.graph.graph_id, graphVersionId: snapshotId,
			clientCommandId: "client_run_fork_captain", requestedBy: { actorId: captainConversation.actor_id },
		});
		expect(started.status).toBe("accepted");
		await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		expect(requests).toHaveLength(1);
		const request = requests[0]!;
		expect(request.provenance.graph_node_id).toBe("fork_captain");
		const nodeTasks = request.input.find(item => item.layer === "node_tasks");
		expect(nodeTasks?.role_hint).toBe("user");
		// This is the behavior assertion that must fail on the pre-publication implementation.
		expect(nodeTasks?.text, "the adapter must receive the oversized ordinary result from Captain history").toContain(BEGIN);
		expect(nodeTasks?.text).toContain(END);
		expect(nodeTasks?.text).toMatch(/\[\d+ characters omitted from this Captain item\]/);
		expect(nodeTasks?.text).not.toContain("x".repeat(MAX_SELECTED_CAPTAIN_ITEM_BYTES));

		// Time one additional real read, including Artifact loading, authority checks and truncation.
		const measuredAt = performance.now();
		const selected = readForkCaptainContextForGraphSnapshot(db, snapshotId);
		const contextReadMs = performance.now() - measuredAt;
		expect(nodeTasks?.text?.endsWith(selected)).toBe(true);
		expect(Buffer.byteLength(selected, "utf8")).toBeLessThanOrEqual(MAX_SELECTED_CAPTAIN_CONTEXT_BYTES);
		const renderedItems = selected.split("\n\n").filter(text => /^(USER|ASSISTANT|TOOL): /.test(text));
		for (const rendered of renderedItems) {
			const body = rendered.replace(/^(USER|ASSISTANT|TOOL): /, "");
			expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(MAX_SELECTED_CAPTAIN_ITEM_BYTES);
		}
		expect(renderedItems.filter(text => text.startsWith("TOOL: ") && text.includes(BEGIN))).toHaveLength(1);
		expect(selected).toContain("INITIAL_CAPTAIN_REQUIREMENT:");
		expect(selected).toContain("EARLIER_FACT_7:");
		expect(selected).not.toContain("EARLIER_FACT_0:");
		expect(selected).toMatch(/\[\d+ earlier Captain history items omitted from this request/);
		expect(request.tools?.some(tool => tool.id.startsWith("tool:graph."))).toBe(false);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId))
			.toMatchObject({ status: "succeeded" });
		process.stdout.write(`fork_captain_oversized_measurement ${JSON.stringify({
			normalized_bytes: stored.size_bytes, selected_bytes: Buffer.byteLength(selected, "utf8"),
			rendered_items: renderedItems.length, context_read_ms: contextReadMs,
			db_path: db.session.db_path, workspace: db.session.project_root,
		})}\n`);
	});
});
