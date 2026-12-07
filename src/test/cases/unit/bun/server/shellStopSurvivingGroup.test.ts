import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postAgentSpawnStopRoute, postShellProcessStopRoute } from "../../../../../server";
import type { ModelToolCall } from "../../../../../model";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// A real background command whose shell exits on SIGTERM while a subshell in its process group ignores SIGTERM and outlives it.
// Only SIGKILL ends that group, and the kernel removes the group some microseconds after the signal is sent. The page's Stop must
// answer completed, the group must really be gone, and the successful Stop must be written down (end_confirmation).
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const stopBody = (world: AsyncKeepWorld) => ({ client_command_id: world.ids.next("stop"), payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
// The subshell writes the PID file only after its trap is set ($$ is still the command's shell), so the case never stops it unprotected.
const survivingGroupCommand = (name: string) => `(trap '' TERM; echo $$ > ${name}.pid; while [ ! -f ${name}.release ]; do sleep 0.02; done) & wait`;

/** The command's shell is its process group leader (the host spawns it detached), so its PID names the group. */
function groupAlive(pgid: number): boolean {
	try { process.kill(-pgid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
async function groupOf(world: AsyncKeepWorld, name: string): Promise<number> {
	const path = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(path) && readFileSync(path, "utf8").trim() !== "", "the command's shell writes its PID");
	const pgid = Number(readFileSync(path, "utf8").trim());
	expect(groupAlive(pgid)).toBe(true);
	return pgid;
}
/** Test cleanup only: let the subshell end by itself, and kill whatever is left so a failing case leaks nothing. */
async function reap(world: AsyncKeepWorld, name: string, pgid: number | undefined) {
	writeFileSync(join(world.db.session.project_root, `${name}.release`), "release");
	if (pgid === undefined) return;
	if (groupAlive(pgid)) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ } }
	await until(() => !groupAlive(pgid), "the test's process group is reaped");
}
async function processRow(world: AsyncKeepWorld, operationId: string) {
	const page = await world.processes();
	if (page.status !== "ok") throw new Error(`Processes page is unavailable: ${JSON.stringify(page)}`);
	return page.processes.find((entry) => entry.operation_id === operationId);
}

describe("stopping a background command whose process group outlives its shell", () => {
	it("page Stop of the command answers completed, the group is gone, and the successful Stop is recorded", async () => {
		await withAsyncKeepWorld({ tag: "surviving-group-shell", script: (call) => call.index === 0 ? { tools: [tool("shell", "tool:shell.exec", { command: survivingGroupCommand("group"), mode: "background" })] } : { text: "NOTED" } }, async (world) => {
			let pgid: number | undefined;
			try {
				await world.sendCaptain("START COMMAND");
				pgid = await groupOf(world, "group");
				const shell = (await world.tools()).find((row) => row.tool_id === "tool:shell.exec")!;

				const response = await postShellProcessStopRoute(world.context, { sessionId: world.context.sessionId, operationId: shell.tool_invocation_id }, stopBody(world));

				expect(response.body).toMatchObject({ status: "completed" });
				expect(groupAlive(pgid)).toBe(false);
				expect(await processRow(world, shell.tool_invocation_id)).toMatchObject({ state: "stopped", runtime_owner: "released", can_stop: false, end_confirmation: "stop_succeeded" });
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
			} finally { await reap(world, "group", pgid); }
		});
	});

	it("page Stop of the background Teammate that owns such a command answers completed, the group is gone, and the Stop is recorded", async () => {
		await withAsyncKeepWorld({ tag: "surviving-group-teammate", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => {
			if (call.actorId !== "actor_captain") return call.turnRequest === 1 ? { tools: [tool("child_shell", "tool:shell.exec", { command: survivingGroupCommand("child"), mode: "background" })] } : { text: "LATE CHILD" };
			return call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "BACKGROUND-TASK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } })] } : { text: "NOTED" };
		} }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId !== "actor_captain" && call.turnRequest === 2);
			const original = world.sendCaptain("SPAWN BACKGROUND");
			let pgid: number | undefined;
			try {
				const child = await held.entered;
				pgid = await groupOf(world, "child");
				await original;
				const spawn = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!;
				const childShell = (await world.tools(child.request.provenance!.conversation_id!)).find((row) => row.tool_id === "tool:shell.exec")!;

				const response = await postAgentSpawnStopRoute(world.context, { sessionId: world.context.sessionId, agentSpawnId: spawn.tool_invocation_id }, stopBody(world));

				expect(response.body).toMatchObject({ status: "completed" });
				expect(groupAlive(pgid)).toBe(false);
				expect(await processRow(world, childShell.tool_invocation_id)).toMatchObject({ state: "stopped", runtime_owner: "released", can_stop: false, end_confirmation: "stop_succeeded" });
				held.release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			} finally { held.release(); await original; await reap(world, "child", pgid); }
		});
	});
});
