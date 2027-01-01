import { describe, expect, it } from "vitest";
import {
	buildContextCompactionRequestFrom,
	compactionCheckpointText,
	contextCheckpointHistoryItem,
	CONTEXT_CHECKPOINT_TITLE,
} from "../../../../../turnLoop/contextCompaction";
import { middleTruncateWithStats } from "../../../../../modelContext/toolResultProjection";
import { getTurnSteerSelection, resolveModelLimits, setTurnSteerSelection } from "../../../../../core";
import { openAiResponsesRequestBody } from "../../../../../model/providers/openai/responsesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import type { ModelInputItem, ModelRequest } from "../../../../../modelContext";

const history: ModelInputItem[] = [
	{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "Implement the CLI.", priority: 8, provenance: { component: "messages", ref: "item_1" } },
	{ kind: "reasoning", role_hint: "assistant", layer: "owning_actor_history", text: "", priority: 8, provenance: { component: "messages", ref: "item_rs" },
		reasoning: { item_id: "rs_1", summary: ["plan"], encrypted_content: "enc", provider_id: "openai", model_id: "gpt-5.6" } },
	{ kind: "history", role_hint: "assistant", layer: "owning_actor_history", text: "Reading the project first.", priority: 8, provenance: { component: "messages", ref: "item_2" } },
];

describe("shared context compaction", () => {
	it("leaves selected Guide text and dispatch metadata out of the checkpoint sample", () => {
		const normal: ModelRequest = { model: { provider_id: "fixture", model_id: "fixture" },
			provenance: { session_id: "s", conversation_id: "c", turn_id: "t", actor_id: "a" },
			input: [...history, { kind: "history", role_hint: "user", layer: "owning_actor_history", text: "PENDING GUIDE", priority: 7, provenance: { component: "messages", ref: "item_pending" } }],
		};
		const selection = { turn_id: "t", command_ids: ["command_pending"], input_item_ids: ["item_pending"] };
		setTurnSteerSelection(normal, selection);
		const compact = buildContextCompactionRequestFrom(normal);
		expect(compact.input.some(item => item.provenance?.ref === "item_pending")).toBe(false);
		expect(getTurnSteerSelection(compact)).toBeUndefined();
		expect(normal.input.at(-1)!.text).toBe("PENDING GUIDE");
	});

	it("builds the compaction request as the next normal request plus a final checkpoint request", () => {
		const limits = resolveModelLimits({ provider_id: "openai", model_id: "gpt-5.6" });
		const normal = {
			model: { provider_id: "openai", model_id: "gpt-5.6" }, limits,
			input: [
				{ kind: "instruction", role_hint: "system", layer: "base_instructions", title: "Nimblings base instructions", text: "Base.", priority: 1 },
				{ kind: "context", role_hint: "user", layer: "session_project_context", title: "Project", text: "Project notes.", priority: 3 },
				...history,
				{ kind: "context", role_hint: "user", layer: "owning_actor_history", text: "Reminder", priority: 9, provenance: { component: "llm-context", ref: "runtime-tool-read-progress" } },
			],
			tools: [{ id: "tool:file.read", kind: "builtin", description: "Read a file.", input_schema: { type: "object" } }],
			provenance: { session_id: "s", conversation_id: "c", turn_id: "t", actor_id: "a" },
			inference: { reasoning_effort: "high" },
		} as unknown as ModelRequest;
		const request = buildContextCompactionRequestFrom(normal);
		// Same tools, instructions and history (reasoning included) in the same order: only the end differs.
		expect(request.tools).toBe(normal.tools);
		expect(request.tool_choice).toBe("none");
		expect(request.limits).toBe(limits);
		expect(request.inference).toEqual({ reasoning_effort: "high", max_tokens: 16_384 });
		expect(request.input.slice(0, -1)).toEqual(normal.input.slice(0, -1));
		expect(request.input.at(-1)).toMatchObject({ role_hint: "user", title: "Context checkpoint request" });
		expect(request.input.at(-1)?.text).toContain("your Teammate definition, the project Teammate catalog, and Context update diffs for project instructions, your Teammate definition, or the project Teammate catalog");
		expect(request.input.at(-1)?.text).not.toContain("all Context update messages");
		const tools = createProviderToolMappings(request.tools);
		const before = openAiResponsesRequestBody({ request: normal } as never, tools, { requireInstructions: true });
		const body = openAiResponsesRequestBody({ request } as never, tools, { requireInstructions: true });
		expect(body.instructions).toBe(before.instructions);
		expect(body.tools).toEqual(before.tools);
		expect(body.tool_choice).toBe("none");
		expect((body.input as unknown[]).slice(0, -1)).toEqual((before.input as unknown[]).slice(0, -1));
	});

	it("re-enters later requests as one user message that names itself a checkpoint", () => {
		const item = contextCheckpointHistoryItem({ turnId: "turn_1", itemId: "item_ck", checkpointText: "  Done: hello.ts exists.  " });
		expect(item).toMatchObject({ turnId: "turn_1", itemId: "item_ck", role: "user" });
		expect(item.text.startsWith(`${CONTEXT_CHECKPOINT_TITLE}\n\n`)).toBe(true);
		expect(item.text.endsWith("Done: hello.ts exists.")).toBe(true);
	});

	it("accepts only completed text-only compaction responses", () => {
		expect(compactionCheckpointText({ status: "completed", assistant_text: " checkpoint " })).toBe("checkpoint");
		expect(() => compactionCheckpointText({ status: "failed", assistant_text: "x" })).toThrow(/ended failed/);
		expect(() => compactionCheckpointText({ status: "completed", assistant_text: "x", tool_calls: [{}] })).toThrow(/may not call tools/);
		expect(() => compactionCheckpointText({ status: "completed", assistant_text: "   " })).toThrow(/no checkpoint text/);
	});

	it("keeps the head and tail of command output around an explicit omission marker", () => {
		const text = `${"HEAD-".repeat(2_000)}MIDDLE${"-TAIL".repeat(2_000)}`;
		const cut = middleTruncateWithStats(text, 4_000).text;
		expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(4_000);
		expect(cut.startsWith("HEAD-HEAD-")).toBe(true);
		expect(cut.endsWith("-TAIL-TAIL")).toBe(true);
		expect(cut).toMatch(/\n\.\.\. \d+ bytes omitted \.\.\.\n/);
		expect(cut).not.toContain("MIDDLE");
		expect(middleTruncateWithStats("short", 4_000).text).toBe("short");
		// Multi-byte boundaries stay intact on both sides of the cut.
		const cjk = "あいうえ".repeat(3_000);
		const cjkCut = middleTruncateWithStats(cjk, 3_001).text;
		expect(cjkCut).not.toContain("�");
		expect(Buffer.byteLength(cjkCut, "utf8")).toBeLessThanOrEqual(3_001);
	});
});
