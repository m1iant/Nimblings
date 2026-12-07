import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	cancelFlowRunCommand,
	pauseFlowRunCommand,
	resumeFlowRunCommand,
} from "../../../../../server/flowRuns/flowCommandHandlers";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import {
	keepPidAlive,
	withAsyncKeepWorld,
	type AsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";

const control = (world: AsyncKeepWorld, flowRunId: string) => ({
	flowRunId: flowRunId,
	clientCommandId: world.ids.next("control"),
	requestedBy: { actorId: "actor_captain" },
});

describe("Flow Pause with a parked AINode and a later ShellNode release", () => {
	it("settles the parked AINode and the Flow to paused after the parallel ShellNode succeeds, and Continue finishes the Flow", async () => {
		await withAsyncKeepWorld({
			tag: "flow-pause-parallel-shell-release",
			script: (call) => call.request.provenance?.node_run_id
				? { tools: [{
					tool_call_id: "complete",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "AI-BRANCH-DONE" },
				}] }
				: { text: "NOTED" },
		}, async (world) => {
			const until = (check: () => boolean | Promise<boolean>, label: string) =>
				waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
			const pidPath = join(world.db.session.project_root, "parallel_shell.pid");
			const releasePath = join(world.db.session.project_root, "parallel_shell.release");
			const releaseShell = () => writeFileSync(releasePath, "release");
			const draft = createGraphFixtureBuilder().start("start")
				.typeScriptNode("fork", { code: 'return JSON.stringify({ a: "go", b: "go" });' })
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Complete the AI branch." })
				.shellNode("shell", {
					command: "echo $$ > parallel_shell.pid; while [ ! -f parallel_shell.release ]; do sleep 0.02; done; printf 'SHELL-BRANCH-DONE'",
				})
				.typeScriptNode("join", { code: 'return ctx.inputs.a.text + "\\n" + ctx.inputs.b.text;' })
				.end("end")
				.edge("s", "start", "fork")
				.edge("fa", "fork", "worker").edge("fb", "fork", "shell")
				.edge("ja", "worker", "join", { input_name: "a" })
				.edge("jb", "shell", "join", { input_name: "b" })
				.edge("e", "join", "end").build();
			const held = world.model.holdRequest((call) => call.request.provenance?.graph_node_id === "worker");
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({
				...saved,
				clientCommandId: world.ids.next("run"),
				requestedBy: { actorId: "actor_captain" },
			});
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			const flowRunId = started.flowRunId;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await until(() => existsSync(pidPath) && world.model.requests.some((call) =>
					call.request.provenance?.graph_node_id === "worker"), "both parallel branches start");
				const first = await held.entered;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				const pid = Number(readFileSync(pidPath, "utf8").trim());
				expect(keepPidAlive(pid)).toBe(true);
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId)))
					.toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");

				// Park after the admitted model response, without an AINode foreground
				// tool: its dependency recomputation must not mask this release race.
				held.release();
				await until(() => world.db.sqlite.prepare(`
					SELECT 1 FROM model_calls model
					JOIN operations operation ON operation.operation_id=model.model_call_id
					WHERE model.turn_id=? AND operation.operation_status='finished'
					  AND operation.outcome='success'
				`).get(first.turnId!) !== null, "the admitted AINode model response finishes before ShellNode release");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "running" });
				expect(await world.tools(conversationId)).toEqual([]);
				expect(keepPidAlive(pid)).toBe(true);

				releaseShell();
				await until(() => !keepPidAlive(pid), "the later ShellNode command exits naturally");
				await until(async () => (await world.flowRun(flowRunId))?.nodes.some((node) =>
					node.graph_node_id === "shell" && node.status === "succeeded") === true, "the later ShellNode finishes its node");
				try {
					await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused",
						"the Flow settles to paused after the parked AINode and later ShellNode release");
				} catch (error) {
					const page = await world.flowRun(flowRunId);
					console.error("Parallel pause boundary:", JSON.stringify({
						flow_status: page?.flow_status,
						nodes: page?.nodes.map((node) => ({ graph_node_id: node.graph_node_id, status: node.status })),
						turn_status: (await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status,
						ai_tools: (await world.tools(conversationId)).map((tool) => tool.tool_id),
					}));
					throw error;
				}
				const paused = await world.flowRun(flowRunId);
				expect(paused?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect(await world.tools(conversationId)).toEqual([]);
				expect(paused?.node_results.find((result) => result.graph_node_id === "shell")?.result_preview.text)
					.toContain("SHELL-BRANCH-DONE");

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId)))
					.toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded",
					"Continue completes both branches and their join");
				const done = await world.flowRun(flowRunId);
				expect(done?.nodes.filter((node) => node.graph_node_id === "worker").map((node) =>
					[node.node_run_id, node.status])).toEqual([[nodeRunId, "succeeded"]]);
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status)
					.toBe("completed");
				expect(done?.node_results.find((result) => result.graph_node_id === "join")?.result_preview.text)
					.toContain("AI-BRANCH-DONE\nSHELL-BRANCH-DONE");
			} finally {
				held.release();
				releaseShell();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) {
					await cancelFlowRunCommand(world.context, control(world, flowRunId));
				}
				await running;
			}
		});
	});
});
