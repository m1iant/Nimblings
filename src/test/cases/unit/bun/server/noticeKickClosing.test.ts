import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ExecutionIntentionalYieldError, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../../../../execution";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { type AsyncKeepWorld, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// While the host is closing, starting a queue for a newly queued notice is refused with the Session-closing yield. That is expected,
// not a failure: the notice stays queued for the next start. Every notice kind must stay silent about it, as the background-child
// notices already do (async-behavior-table.md K26; docs/runtime-design.md says all are silent). The refusal is the real closing
// yield, given by the queue starters the context carries; what is observed is the host's error output and the queued notice.

afterEach(() => { vi.restoreAllMocks(); });

const shell = (command: string): ModelToolCall => ({
	tool_call_id: "bg", tool_id: "tool:shell.exec", arguments_json: { command, mode: "background" } as ModelToolCall["arguments_json"],
});
const until = (condition: () => boolean | Promise<boolean>, label: string) => waitUntil(condition, label, { timeoutMs: 15_000 });
/** Waits for its gate file, then prints; gives up on its own after 60 s. */
const gated = (gate: string) => `sh -c 'i=0; while [ ! -f ${gate} ]; do i=$((i+1)); [ $i -gt 1200 ] && exit 3; sleep 0.05; done; echo done'`;
const openGate = (world: AsyncKeepWorld, gate: string) => writeFileSync(join(world.db.session.project_root, gate), "open");

/** From now on, starting Captain's queue and the Agent runtime's queues answers as a closing host does; returns how often it was asked. */
function refuseQueueStartsAsClosing(world: AsyncKeepWorld): { calls: number } {
	const seen = { calls: 0 };
	const closing = () => {
		seen.calls++;
		return Promise.reject(new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE));
	};
	const captainService = world.context.captainInteractionService!;
	world.context.captainInteractionService = { ...captainService, kickCaptainQueue: closing } as typeof captainService;
	world.context.agentRuntime!.drainReadyTurns = closing;
	return seen;
}
/** Lets the refused start's rejection handler run before the log is read. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const queuedNotices = (world: AsyncKeepWorld, conversationId: string) => (world.db.sqlite.prepare(
	"SELECT COUNT(*) AS n FROM commands WHERE status='queued' AND target_conversation_id=?",
).get(conversationId) as { n: number }).n;
const loggedQueueFailures = (spy: ReturnType<typeof vi.spyOn>) =>
	spy.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => /queue did not start/.test(line));

describe("notice queue starts refused because the host is closing are silent", () => {
	it("Captain command notice: queued, and no error is logged for the refused queue start", async () => {
		await withAsyncKeepWorld({ tag: "kick-closing-captain-shell", script: (call) => call.index === 0 ? { tools: [shell(gated("gate-captain"))] } : { text: "ok" } }, async (world) => {
			await world.sendCaptain("start a job");
			await until(async () => (await world.turns())[0]?.status === "completed", "Captain's Turn ended");
			const errors = vi.spyOn(console, "error");
			const refused = refuseQueueStartsAsClosing(world);
			// The command ends only now, with the closing answer and the log observer in place.
			openGate(world, "gate-captain");
			await until(() => queuedNotices(world, "conversation_captain") === 1 && refused.calls > 0, "the notice queued for Captain and its queue start refused");
			await settled();
			expect(loggedQueueFailures(errors)).toEqual([]);
		});
	});

	it("Teammate command notice: queued, and no error is logged for the refused queue start", async () => {
		await withAsyncKeepWorld({
			tag: "kick-closing-teammate-shell", teammates: [teammateDefinition("alpha", "You work.")],
			script: (call) => call.turnRequest === 1 && call.index === 0 ? { tools: [shell(gated("gate-alpha"))] } : { text: "ok" },
		}, async (world) => {
			const alpha = world.teammates.get("alpha")!.conversationId;
			await world.sendTeammate("alpha", "start a job");
			await until(async () => (await world.turns(alpha))[0]?.status === "completed", "alpha's Turn ended");
			const errors = vi.spyOn(console, "error");
			const refused = refuseQueueStartsAsClosing(world);
			openGate(world, "gate-alpha");
			await until(() => queuedNotices(world, alpha) === 1 && refused.calls > 0, "the notice queued for alpha and its queue start refused");
			await settled();
			expect(loggedQueueFailures(errors)).toEqual([]);
		});
	});

	it("Flow end notice: queued, and no error is logged for the refused queue start", async () => {
		await withAsyncKeepWorld({ tag: "kick-closing-flow-end", script: () => ({ text: "ok" }) }, async (world) => {
			const version = "version_kick_closing";
			await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
				.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 20_000, command: "sleep 0.3" })
				.end("end").edge("in", "start", "work").edge("out", "work", "end").build());
			const errors = vi.spyOn(console, "error");
			const refused = refuseQueueStartsAsClosing(world);
			const started = await world.context.flowRunService!.startGraphVersionRun({
				graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: "run_kick_closing", requestedBy: { actorId: "user" },
			});
			await drainAppServerRuntime(world.context, started.flowRunId!);
			await until(() => queuedNotices(world, "conversation_captain") === 1 && refused.calls > 0, "the Flow end queued for Captain and its queue start refused");
			await settled();
			expect(loggedQueueFailures(errors)).toEqual([]);
		});
	});
});
