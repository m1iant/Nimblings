import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { toolOutputByteLimit } from "../../../../../core";
import { fitModelRequestToBudget } from "../../../../../modelContext/requestContextBudget";
import type { ModelRequest } from "../../../../../model";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { withRunningNimbling, nimblingCalls, sendNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import type { AsyncKeepWorld, KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { nimblingHistoryBefore2348d62e } from "../../../../support/fixtures/execution/nimblingHistory2348d62e.support";

// REFACTOR-ASYNC-20261113 / DONE-4-B follow-up. Only provider responses are scripted.
// Old history is frozen from 2348d62e; actual file results, Turns and new requests use product paths.
describe("Nimbling history before and after the shared Teammate renderer", () => {
	it("compares the second call, repeated-read warning and second Turn against 2348d62e", async () => {
		let world!: AsyncKeepWorld, firstTurn!: string;
		const before = new Map<KeepRequest, ModelRequest>(), after = new Map<KeepRequest, ModelRequest>();
		// Use the minimum supported budget: file metadata alone exceeds it even with a short TMPDIR.
		// At 1024 bytes the absolute path length decides whether a partial result or full omission fits.
		await withRunningNimbling("nimbling-history-before-after", "sidebar", async (w, owner, first, release) => {
			world = w; firstTurn = first.turnId!;
			writeFileSync(join(w.db.session.project_root, "history.txt"), "HISTORY-READ-".repeat(600) + "END-OF-REAL-FILE");
			const note = w.db.transaction(tx => appendAcceptedItemInTx(tx, { conversation_id: owner.conversationId,
				item_kind: "system", producer_turn_id: firstTurn, text_body: "SYSTEM HISTORY NOTE", created_at: w.now() }));
			release(); await w.waitForAgentsIdle();
			const firstCalls = nimblingCalls(w, owner);
			expect(firstCalls).toHaveLength(6);
			const second = firstCalls[1]!, repeated = firstCalls[5]!;
			const oldSecond = before.get(second)!, newSecond = after.get(second)!;
			const ref = (request: ModelRequest, id: string) => request.input.find(item => item.provenance?.ref === id)!;
			expect(ref(oldSecond, note.item_id)).toMatchObject({ role_hint: "user", priority: 8, text: "SYSTEM HISTORY NOTE" });
			expect(ref(newSecond, note.item_id)).toMatchObject({ role_hint: "developer", priority: 7, text: "SYSTEM HISTORY NOTE" });
			const oldTool = oldSecond.input.find(item => item.tool_result)!;
			const newTool = newSecond.input.find(item => item.tool_result)!;
			expect(oldTool.tool_result?.toolId).toBe("tool:file.read");
			expect(newTool.provenance?.ref).toBe(oldTool.provenance?.ref);
			expect(newTool.tool_result?.ok, newTool.tool_result?.modelText).toBe(true);
			expect(oldTool.tool_result?.modelText).not.toContain("END-OF-REAL-FILE");
			expect(newTool.tool_result?.modelText).toContain("END-OF-REAL-FILE");
			expect(second.request.input.find(item => item.provenance?.ref === newTool.provenance?.ref)!.tool_result?.modelText).toBe("[Output omitted.]");
			expect(oldTool.tool_result?.modelText?.length).toBeLessThan(newTool.tool_result!.modelText!.length);
			// Both assemblies still pass the same final provider projection; a larger pre-budget
			// history item does not imply an unbounded tool result on the wire.
			const oldProjected = fitModelRequestToBudget(oldSecond).input.find(item => item.tool_result)!;
			const newProjected = fitModelRequestToBudget(newSecond).input.find(item => item.tool_result)!;
			expect(oldProjected.tool_result?.modelText).toBe(newProjected.tool_result?.modelText);
			expect(newProjected.tool_result?.modelText).toBe(second.request.input.find(item => item.tool_result)!.tool_result?.modelText);
			const warning = (request: ModelRequest) => request.input.findIndex(item => item.provenance?.ref === "runtime-tool-read-progress");
			expect(warning(oldSecond)).toBe(-1); expect(warning(newSecond)).toBe(-1);
			const oldRepeated = before.get(repeated)!;
			expect(warning(oldRepeated)).toBeGreaterThan(0);
			expect(warning(oldRepeated)).toBeLessThan(oldRepeated.input.findIndex(item => item.layer === "policy_filtered_abilities"));
			expect(warning(after.get(repeated)!)).toBe(after.get(repeated)!.input.length - 1);
			expect(oldRepeated.input[warning(oldRepeated)]!.text).toBe(after.get(repeated)!.input[warning(after.get(repeated)!)]!.text);
			const sent = await sendNimbling(w, owner, "SECOND NIMBLING TURN", "second-nimbling-turn");
			expect(sent.statusCode).toBe(200); await w.waitForAgentsIdle();
			const next = nimblingCalls(w, owner).at(-1)!;
			expect(next.turnId).not.toBe(firstTurn); expect(next.turnRequest).toBe(1);
			const oldNext = before.get(next)!;
			expect(ref(oldNext, note.item_id)).toMatchObject({ role_hint: "user", priority: 8 });
			expect(ref(after.get(next)!, note.item_id)).toMatchObject({ role_hint: "developer", priority: 7 });
			expect(oldNext.input.filter(item => item.tool_result)).toHaveLength(0);
			expect(oldNext.input.filter(item => item.text.includes('"tool_id":"tool:file.read"'))).toHaveLength(5);
			expect(after.get(next)!.input.filter(item => item.tool_result?.toolId === "tool:file.read")).toHaveLength(5);
			expect(warning(oldNext)).toBe(-1); expect(warning(after.get(next)!)).toBe(-1);
			for (const call of [second, repeated, next]) {
				const old = before.get(call)!, current = after.get(call)!;
				const envelope = (r: ModelRequest) => r.input.filter(item => item.layer !== "owning_actor_history" && item.provenance?.ref !== "runtime-tool-read-progress");
				expect(envelope(old)).toEqual(envelope(current));
				expect(old.tools).toEqual(call.request.tools); expect(old.output_contract).toEqual(call.request.output_contract);
			}
			w.assertSound();
		}, { contextOptions: { modelLimits: { "nimbling-history-before-after": { tool_output_token_limit: 256 } }, extraCapabilities: [{ capability_id: "test.real-files", display_name: "Real files", phase: "phase2", handlers: createFileSystemToolHandlers() }] }, script: call => {
			before.set(call, nimblingHistoryBefore2348d62e(world.db, call.turnId!, call.request, toolOutputByteLimit(call.request.limits!)));
			// Compare both history assembly slots before the common request-budget projection.
			after.set(call, prepareAINodeModelRequest(world.db, call.turnId!, call.request, undefined, "executed"));
			return call.turnId === firstTurn && call.turnRequest <= 5
				? { tools: [{ tool_call_id: `read_${call.turnRequest}`, tool_id: "tool:file.read", arguments_json: { path: join(world.db.session.project_root, "history.txt"), max_bytes: 10_000 } }] }
				: { text: "NIMBLING HISTORY ANSWER" };
		} });
	});
});
