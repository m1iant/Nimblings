import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Stopping a background Agent must end the foreground Shell command the
// Agent is running, not only its durable Turn. A real normalized Nimbling (or a Teammate's Nimblings) runs a real foreground
// `shell.exec` that waits on a barrier file; Captain stops the spawn; the OS process must be gone, the command must never get
// past the barrier, and the drain must end by itself. Only the model is faked.

type Round = { text: string } | { toolCalls: ModelToolCall[] };
type Info = { role: "captain" | "nimbling" | "teammate"; input: string; call: number; turnId: string };

class RoleAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	private readonly calls = new Map<string, number>();
	constructor(private readonly db: SessionDbHandle, private readonly respond: (info: Info) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const turnId = input.request.provenance?.turn_id ?? "";
		const call = (this.calls.get(turnId) ?? 0) + 1;
		this.calls.set(turnId, call);
		const actor = this.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(input.request.provenance?.actor_id ?? "") as { actor_kind: string } | undefined;
		const row = this.db.sqlite.prepare(`SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text FROM turns turn
			JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?`).get(turnId) as { text: string | null } | undefined;
		const role = actor?.actor_kind === "captain" ? "captain" : actor?.actor_kind === "nimbling" ? "nimbling" : "teammate";
		const round = await this.respond({ role, input: row?.text ?? "", call, turnId });
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

const spawn = (id: string, prompt: string, mode: "foreground" | "background", target: Record<string, unknown>): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:agent.spawn",
	arguments_json: { prompt, mode, target } as ModelToolCall["arguments_json"],
});
const stopCall = (id: string, agentSpawnId: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.stop", arguments_json: { agent_spawn_id: agentSpawnId } });
const shellCall = (id: string, command: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, timeout_ms: 60_000 } });

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return await Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
}

/** A command that records its pid, waits for the barrier file, and only then writes the sentinel (the side effect a Stop must prevent). */
function barrierCommand(dir: string, tag: string): string {
	return `sh -c 'echo $$ > ${dir}/${tag}.pid; while [ ! -f ${dir}/barrier ]; do sleep 0.05; done; echo late > ${dir}/${tag}.sentinel'`;
}

const pidOf = (dir: string, tag: string): number => Number(readFileSync(join(dir, `${tag}.pid`), "utf8").trim());

// Captain's agent.stop stamps the stop with the real clock, so the Session's clock starts in the past (as in captain-stop.test.ts).
async function appContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string) {
	const clock = createDeterministicClock({ now: "2026-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`agent-stop-fg-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `agent-stop-fg-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `agent-stop-fg-${suffix}` },
		modelAdapters: [adapter],
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
	});
}
type Context = Awaited<ReturnType<typeof appContext>>;

function submit(context: Context, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: { message_text: message, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

const spawnIdOf = (db: SessionDbHandle, prompt: string) => (db.sqlite.prepare(`SELECT spawn.agent_spawn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')=?`).get(prompt) as { agent_spawn_id: string }).agent_spawn_id;
const turnStatus = (db: SessionDbHandle, prompt: string) => (db.sqlite.prepare(`SELECT child.status FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')=?`).get(prompt) as { status: string } | undefined)?.status;

describe("agent.stop ends the foreground Shell command of the stopped Agent", () => {
	async function stoppedNimbling(options: { stopAsSoonAsToolStarts: boolean }) {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-agent-stop-fg-"));
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "captain") {
				if (info.input.includes("CAPTAIN-START")) return info.call === 1 ? { toolCalls: [spawn("spawn_mini", "NIMBLING-TASK", "background", { kind: "new" })] } : { text: "Started." };
				if (info.input.includes("CAPTAIN-STOP")) return info.call === 1 ? { toolCalls: [stopCall("stop_mini", spawnIdOf(db, "NIMBLING-TASK"))] } : { text: "Stopped." };
				return { text: "ok" };
			}
			return info.call === 1 ? { toolCalls: [shellCall("fg_shell", barrierCommand(dir, "a"))] } : { text: "The command finished." };
		});
		const context = await appContext(db, adapter, options.stopAsSoonAsToolStarts ? "race" : "single");
		let pid: number | undefined;
		try {
			expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
			if (options.stopAsSoonAsToolStarts) {
				await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()), "the shell call to be recorded");
			} else {
				await until(() => existsSync(join(dir, "a.pid")), "the command to start");
			}
			expect((await submit(context, "second", "CAPTAIN-STOP")).body).toMatchObject({ status: "completed" });
			await until(() => turnStatus(db, "NIMBLING-TASK") === "cancelled", "the Nimbling to be stopped");
			// The command never gets to run on: the OS process ends while the barrier is still closed, and the drain ends by itself.
			if (existsSync(join(dir, "a.pid"))) pid = pidOf(dir, "a");
			if (pid !== undefined) await until(() => !alive(pid!), "the foreground command's process to end", 5_000);
			expect(await settlesWithin(context.agentRuntime!.waitForIdle(), 5_000)).toBe(true);
			writeFileSync(join(dir, "barrier"), "open");
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(existsSync(join(dir, "a.sentinel"))).toBe(false);
			return { db, dir };
		} finally {
			writeFileSync(join(dir, "barrier"), "open");
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("kills the running command of a Nimbling stopped by Captain, so it never passes the barrier", async () => {
		const { db } = await stoppedNimbling({ stopAsSoonAsToolStarts: false });
		const row = db.sqlite.prepare("SELECT operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:shell.exec'").get() as { outcome: string };
		expect(row.outcome).toBe("cancelled");
	});

	it("does not start, or kills at once, a command whose call was being admitted when the Stop arrived", async () => {
		await stoppedNimbling({ stopAsSoonAsToolStarts: true });
	});

	it("kills the commands of a batch of waiting spawns a background Teammate made, when Captain stops the Teammate's round", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-agent-stop-fg-batch-"));
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "captain") {
				if (info.input.includes("CAPTAIN-START")) return info.call === 1 ? { toolCalls: [spawn("spawn_char", "CHAR-TASK", "background", { kind: "teammate", teammate_id: "reviewer" })] } : { text: "Started." };
				if (info.input.includes("CAPTAIN-STOP")) return info.call === 1 ? { toolCalls: [stopCall("stop_char", spawnIdOf(db, "CHAR-TASK"))] } : { text: "Stopped." };
				return { text: "ok" };
			}
			if (info.role === "teammate") {
				return info.call === 1
					? { toolCalls: [spawn("wait_a", "WAIT-A", "foreground", { kind: "new" }), spawn("wait_b", "WAIT-B", "foreground", { kind: "new" })] }
					: { text: "Both finished." };
			}
			if (info.input.includes("WAIT-A")) return info.call === 1 ? { toolCalls: [shellCall("shell_a", barrierCommand(dir, "a"))] } : { text: "a done" };
			return info.call === 1 ? { toolCalls: [shellCall("shell_b", barrierCommand(dir, "b"))] } : { text: "b done" };
		});
		const context = await appContext(db, adapter, "batch");
		const pids: number[] = [];
		try {
			expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
			await until(() => existsSync(join(dir, "a.pid")) && existsSync(join(dir, "b.pid")), "both commands to start", 15_000);
			pids.push(pidOf(dir, "a"), pidOf(dir, "b"));
			expect((await submit(context, "second", "CAPTAIN-STOP")).body).toMatchObject({ status: "completed" });
			await until(() => turnStatus(db, "CHAR-TASK") === "cancelled", "the Teammate's round to be stopped");
			await until(() => pids.every((pid) => !alive(pid)), "both processes to end", 5_000);
			expect(await settlesWithin(context.agentRuntime!.waitForIdle(), 5_000)).toBe(true);
			writeFileSync(join(dir, "barrier"), "open");
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(existsSync(join(dir, "a.sentinel"))).toBe(false);
			expect(existsSync(join(dir, "b.sentinel"))).toBe(false);
		} finally {
			writeFileSync(join(dir, "barrier"), "open");
			for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
