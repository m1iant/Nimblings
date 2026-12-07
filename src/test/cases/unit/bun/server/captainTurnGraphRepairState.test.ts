import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionIntentionalYieldError } from "../../../../../execution";
import type { JsonObject } from "../../../../../core";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

const draft = (bad = false) => createGraphFixtureBuilder().start("start_1")
		.typeScriptNode("work_1", { code: bad ? 'const n: number = "invalid"; return n;' : 'throw new Error("EXPECTED-RUN-FAILURE");' })
		.aiNode("after_1", { initial_prompt: "Complete after preparation", context_mode: "fresh" })
		.end("end_1").edge("in", "start_1", "work_1").edge("middle", "work_1", "after_1").edge("out", "after_1", "end_1").build();
const source = (bad = false, label = "Original") => graphSourceArgs({ name: label,
	execution_profile: { rerun: "safe", recovery: "resume", reason: "isolated acceptance" }, draft_graph: draft(bad),
}).source;
type Cell = "saved-other-tool" | "create-repair" | "wrong-graph" | "saved-update-limit" | "failed-run" | "mixed-preserves-repair";
const cells: Cell[] = ["saved-other-tool", "create-repair", "wrong-graph", "saved-update-limit", "failed-run", "mixed-preserves-repair"];
const tool = (id: string, name: string, args: JsonObject): ModelToolCall => ({ tool_call_id: id, tool_id: `tool:${name}`, arguments_json: args });

describe("Captain graph repair state across a safe entry boundary", () => {
	for (const cell of cells) for (const reenter of [false, true]) it(`${cell}: ${reenter ? "safe reentry" : "continuous"}`, async () => {
		let world!: AsyncKeepWorld, step = 0;
		let failedRunGraph: { graphId: string; graphVersionId: string } | undefined;
		const preview = async () => (await world.context.graphPreviewStore!.listBySession(world.context.sessionId)).at(-1)!;
		const rejected = () => (world.db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations t JOIN operations o ON o.operation_id=t.tool_invocation_id WHERE o.outcome='failure' AND tool_id IN ('tool:graph.create','tool:graph.update') ORDER BY t.rowid DESC LIMIT 1").get() as { tool_invocation_id: string }).tool_invocation_id;
		const reply = async (call: KeepRequest) => {
			if (call.turnId !== world.model.requests[0]!.turnId) return { text: "notice acknowledged" };
			const at = step++;
			if (cell === "failed-run") {
				if (!failedRunGraph) throw new Error("Missing actual saved Flow graph");
				if (at === 0) return { tools: [tool("run", "graph.run", { graph_id: failedRunGraph.graphId, graph_version_id: failedRunGraph.graphVersionId })] };
				if (at === 1) {
					expect(call.request.input.find(item => item.tool_result?.toolCallId === "run")?.tool_result).toMatchObject({ ok: false, structured: { status: "failed" } });
					expect(JSON.stringify(call.request.input)).toContain("EXPECTED-RUN-FAILURE");
					return { tools: [tool("read-after-run", "graph.inspect", { graph_id: failedRunGraph.graphId })] };
				}
				return { text: "Continued after the failed Flow" };
			}
			if (at === 0) return { tools: [cell === "wrong-graph"
				? tool("wrong", "graph.run", { graph_id: "graph_DOES_NOT_EXIST", graph_preview_id: "preview_DOES_NOT_EXIST", preview_hash: "0".repeat(64) })
				: tool("create", "graph.create", { source: source(cell === "create-repair" || cell === "mixed-preserves-repair") })] };
			if (cell === "create-repair" && at === 1 || cell === "mixed-preserves-repair" && at === 2) {
				expect(call.request.input.some(item => item.title === "Unfinished Graph repair")).toBe(true);
				return { tools: [tool("repair", "graph.update", { base: rejected(), source: source() })] };
			}
			if (cell === "mixed-preserves-repair" && at === 1) return { tools: [
				tool("mixed-create", "graph.create", { source: source() }),
				tool("mixed-write", "file.write", { path: "must-not-write.txt", content: "forbidden" }),
			] };
			if (cell === "wrong-graph" && at === 1) {
				expect(call.request.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
				return { tools: [tool("valid-create", "graph.create", { source: source() })] };
			}
			if (cell === "saved-other-tool" && at === 1) return { tools: [tool("after-save-write", "file.write", { path: "must-not-write.txt", content: "forbidden" })] };
			if (cell === "saved-update-limit" && at <= 4) return { tools: [tool(`update-${at}`, "graph.update", { base: (await preview()).graph_preview_id, source: source(false, `Revision ${at}`) })] };
			expect(call.request.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
			return { text: "Finished graph state acceptance" };
		};
		await withAsyncKeepWorld({ tag: `owner-repair-${cell}`, clock: { now: "2026-09-11T00:00:00.000Z", step_ms: 1 }, script: reply }, async current => {
			world = current;
			if (cell === "failed-run") failedRunGraph = await world.saveGraph(draft(), "owner-failed-run");
			const service = world.context.toolInvocationService!, execute = service.execute.bind(service);
			let cut = false;
			if (reenter) service.execute = async input => {
				const result = await execute(input);
				if (!cut) { cut = true; throw new ExecutionIntentionalYieldError("Test-owned safe boundary after committed graph result"); }
				return result;
			};
			const response = await world.sendCaptain("Exercise the graph repair state", "repair-state");
			const turn = world.model.requests[0]!.turnId!;
			if (reenter) {
				expect(cut).toBe(true);
				const recovered = await world.context.captainInteractionService!.recoverTurn!(turn);
				expect(recovered, JSON.stringify(recovered)).toMatchObject({ kind: "terminal", status: "completed" });
			} else expect(response.body.status, JSON.stringify(response.body)).toBe("completed");
			await world.waitForCaptainIdle();
			const calls = world.db.sqlite.prepare("SELECT o.outcome,t.error_json FROM tool_invocations t JOIN operations o ON o.operation_id=t.tool_invocation_id JOIN model_calls m ON m.model_call_id=t.source_model_call_id WHERE m.turn_id=? ORDER BY t.rowid").all(turn) as Array<{ outcome: string; error_json: string | null }>;
			const expected = cell === "saved-other-tool" ? ["success", "invalid"] : cell === "saved-update-limit" ? ["success", "success", "success", "success", "invalid"]
				: cell === "mixed-preserves-repair" ? ["failure", "invalid", "invalid", "success"]
				: ["failure", "success"];
			expect(calls.map(call => call.outcome)).toEqual(expected);
			if (cell === "saved-update-limit" || cell === "saved-other-tool") expect(JSON.parse(calls.at(-1)!.error_json!)).toEqual({
				code: "captain_graph_run_or_reply_required",
				message: cell === "saved-other-tool"
					? "The Graph revision is already saved. No tool handlers ran. To change it, call graph.update alone (3 more allowed in this Turn); to execute it, call graph.run with the exact Graph and version returned by the save (you may first call captain.reminder_set alone to set a check-in for the run); otherwise reply to the user with the saved result."
					: "The Graph revision is already saved, and this Turn's 3 updates after saving are used. No tool handlers ran. To execute it, call graph.run with the exact Graph and version returned by the save (you may first call captain.reminder_set alone to set a check-in for the run); otherwise reply to the user with the saved result and say what you still meant to change.",
				retryable: false,
			});
			if (cell === "failed-run") expect(world.db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "failed" }]);
			expect(existsSync(join(world.db.session.project_root, "must-not-write.txt"))).toBe(false);
			expect(new Set((await world.context.graphPreviewStore!.listBySession(world.context.sessionId)).map(p => p.graph_id)).size).toBe(cell === "failed-run" ? 0 : 1);
		});
	});
});
