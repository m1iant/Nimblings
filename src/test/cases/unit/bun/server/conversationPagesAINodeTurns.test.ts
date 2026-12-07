import { describe, expect, it } from "vitest";

import { readConversationPage, readFlowRunPage } from "../../../../../server";
import { readConversationTurnPage } from "../../../../../server/conversations/conversationTurnPages";
import { CONVERSATION_ITEM_PREVIEW_CHARS } from "../../../../../server/conversations/conversationPages";
import { DEFAULT_RUNTIME_LIMITS } from "../../../../../execution";
import {
	completeAINodeTurn,
	createAINodeTurn,
	createGuardRepairAttemptInTx,
	failAINodeGuardAttempt,
	recordGuardFactsInTx,
	startNodeRun,
	startTurn,
} from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import {
	buildPromptAINodeDraftGraph,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";

const at = (second: number) =>
	new Date(Date.UTC(2026, 8, 15, 10, 0, second)).toISOString();

const PRIVATE_PATH = "/Users/someone/private/spec.md";
const GUARD_REASON = `Output must end with a full stop. See ${PRIVATE_PATH}`;
const REPAIR_PROMPT =
	"Guard: output_guard Revise AINode ai_write so node output accepts the result.";
const FINAL_SENTENCE = "A puppy runs happily in the sunshine.";

function buildGuardedAINodeGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_write", {
			context_mode: "fresh",
			label: "Write sentence",
			initial_prompt: "Write one sentence about a puppy.",
			output_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "regex",
						input: { kind: "control_handoff" },
						pattern: "。$",
					},
				},
			},
		})
		.end("end")
		.edge("e_start_write", "start", "ai_write")
		.edge("e_write_end", "ai_write", "end")
		.build();
}

describe("Conversation page AINode Turn projections", () => {
	it("projects the Guard rejection, the repair context and the final result onto the right Turns", async () => {
		const { db, context } = await freshConversationContext();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_repair",
			flowRunId: "flow_repair",
			nodeRunId: "node_write_1",
			graphNodeId: "ai_write",
			draft: buildGuardedAINodeGraph(),
			createdAt: at(0),
		});
		createAINodeTurn(db, {
			node_run_id: "node_write_1",
			prompt: "Write one sentence about a puppy.",
			conversation_id: "conversation_write",
			input_item_id: "input_write_1",
			turn_id: "turn_write_1",
			created_at: at(1),
		});
		// The same writer path the AINode runtime uses for a rejected candidate:
		// the failed OutputGuard fact, the failed attempt and the linked repair Turn.
		failAINodeGuardAttempt(db, {
			turn_id: "turn_write_1",
			node_run_id: "node_write_1",
			error: { guard_id: "output_guard", message: GUARD_REASON },
			terminal_at: at(2),
			record_guard_facts: (tx, createdAt) => {
				recordGuardFactsInTx(tx, {
					node_run_id: "node_write_1",
					guard_check_id: "guard_write_1",
					guard_id: "output_guard",
					outcome: "failed",
					result: {
						ok: false,
						reason: GUARD_REASON,
						expected: "。$",
						actual: "A puppy runs happily in the sunshine",
						repair: {
							selected: true,
							kind: "repair_current_node",
							target_graph_node_id: "ai_write",
							source_graph_node_id: "ai_write",
							repair_attempt: 1,
						},
					},
					created_at: createdAt,
				});
			},
			continue_with_repair: (tx, createdAt) => {
				createGuardRepairAttemptInTx(tx, {
					flow_run_id: "flow_repair",
					plan: {
						source_node_run_id: "node_write_1",
						source_graph_node_id: "ai_write",
						repair_attempt: 1,
					},
					guard_check_id: "guard_write_1",
					prompt: REPAIR_PROMPT,
					node_run_id: "node_write_2",
					input_item_id: "input_write_2",
					turn_id: "turn_write_2",
					created_at: createdAt,
				});
			},
		});
		startNodeRun(db, "node_write_2", at(3));
		startTurn(db, "turn_write_2", at(3));
		completeAINodeTurn(db, {
			turn_id: "turn_write_2",
			node_run_id: "node_write_2",
			result: { text: FINAL_SENTENCE },
			terminal_at: at(4),
		});

		const page = await readConversationPage(context, "conversation_write");
		if (page?.status !== "ok") throw new Error("Missing AINode Conversation page");
		expect(page.recent_turns.map((turn) => turn.turn_id)).toEqual([
			"turn_write_1",
			"turn_write_2",
		]);
		const [rejected, repaired] = page.recent_turns;

		expect(rejected).toMatchObject({
			status: "failed",
			node_run_id: "node_write_1",
			failure: {
				category: "output_guard",
				recovery_hint: "Adjust the guard or send guidance.",
			},
		});
		expect(rejected?.failure?.message).toContain("Output must end with a full stop.");
		expect(rejected?.failure?.message).toContain(PRIVATE_PATH);
		expect(rejected?.final_result_preview).toBeUndefined();
		expect(rejected?.repair_context).toBeUndefined();

		expect(repaired).toMatchObject({
			status: "completed",
			node_run_id: "node_write_2",
			parent_turn_id: "turn_write_1",
			input_item: { item_kind: "system", body: { kind: "text", text: REPAIR_PROMPT } },
			repair_context: {
				guard_id: "output_guard",
				target_label: "Write sentence",
				source_label: "Write sentence",
				expected: "。$",
				actual: "A puppy runs happily in the sunshine",
				repair_attempt: 1,
				max_repair_attempts: DEFAULT_RUNTIME_LIMITS.maxRepairAttemptsPerNode,
			},
			final_result_preview: {
				text: FINAL_SENTENCE,
				truncated: false,
				omitted_chars: 0,
			},
		});
		expect(repaired?.repair_context?.reason).toContain("Output must end with a full stop.");
		expect(repaired?.repair_context?.reason).toContain(PRIVATE_PATH);
		expect(repaired?.failure).toBeUndefined();

		const turnPage = await readConversationTurnPage(context, "conversation_write", "turn_write_2");
		if (turnPage?.status !== "ok") throw new Error("Missing AINode Turn page");
		expect(turnPage.turn).toMatchObject({
			repair_context: { guard_id: "output_guard", repair_attempt: 1 },
			final_result_preview: { text: FINAL_SENTENCE },
		});
	});

	it("previews a long result from its text and data and says how much it left out", async () => {
		const { db, context } = await freshConversationContext();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_long_result",
			flowRunId: "flow_long_result",
			nodeRunId: "node_review_1",
			graphNodeId: "ai_write",
			draft: buildGuardedAINodeGraph(),
			createdAt: at(0),
		});
		createAINodeTurn(db, {
			node_run_id: "node_review_1",
			prompt: "Review the draft.",
			conversation_id: "conversation_review",
			input_item_id: "input_review_1",
			turn_id: "turn_review_1",
			created_at: at(1),
		});
		// Keys in stored order (sorted), so the expected block is exactly what is stored.
		const data = { issues: Array.from({ length: 300 }, (_, index) => ({ fix: "Replace the missing input with a real one.", id: `ISSUE-${index}` })), verdict: "REVISE" };
		completeAINodeTurn(db, {
			turn_id: "turn_review_1",
			node_run_id: "node_review_1",
			result: { text: "REVISE — see the issues.", data },
			terminal_at: at(3),
		});
		const page = await readConversationPage(context, "conversation_review");
		if (page?.status !== "ok") throw new Error("Missing AINode Conversation page");
		const turn = page.recent_turns.find((item) => item.turn_id === "turn_review_1");
		const whole = `REVISE — see the issues.\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;
		expect(turn?.final_result_preview).toEqual({
			text: whole.slice(0, CONVERSATION_ITEM_PREVIEW_CHARS),
			truncated: true,
			omitted_chars: whole.length - CONVERSATION_ITEM_PREVIEW_CHARS,
			max_chars: CONVERSATION_ITEM_PREVIEW_CHARS,
		});
		expect(turn?.final_result_ref?.flow_run_id).toBe("flow_long_result");
		expect(turn?.final_result_ref?.node_result_id).toEqual(expect.any(String));
	});
});
