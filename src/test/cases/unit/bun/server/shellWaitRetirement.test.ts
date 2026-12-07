import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import * as reattachModule from "../../../../../server/captain/captainFlowRunReattach";
import * as storageModule from "../../../../../storage";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	ensureTeammateConversation,
	materializeToolResult,
	readNormalizedToolResultItemSync,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendRunningModelToolFixture } from "../../../../support/harnesses/storageHarness";
import { testTime } from "../../../../support/common/testTime";

// shell.wait is not a tool. No model request offers it (Captain or Teammate), a call to it is refused like any unknown tool, and a call of
// it left open in the history gets no special treatment at startup: recovery marks it unknown like any other unfinished call.
// Real Captain/Teammate context and storage; the model's answers are scripted; the open call is written through the storage fixture the
// other tool-call tests use, because no running version can start one. Fixture facts are stamped in the past.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number, request: ModelRequest) => Round = () => ({ text: "Noted." })) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.requests.length;
		this.requests.push(structuredClone(input.request));
		const round = this.respond(index, input.request);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `call_${index}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

let clockMs = Date.parse("2026-01-01T05:00:00.000Z");
const stamp = () => new Date(clockMs += 1000).toISOString();

async function setup(program: Program, withTeammate = false) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: withTeammate ? "2030-01-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "shell-wait-retired" };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`shell-wait-retired-${db.session.db_path}`), model, graphGeneratorModel: model,
		modelAdapters: [program],
		...(withTeammate ? { now: () => clock.tick(), teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")) } : {}),
	});
	return { db, context };
}

function submit(context: AppServerContext, text: string, id: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

let counter = 0;
/** Captain's Turn has an open shell.wait call on a process, the way a former version left it at a restart. */
async function openLegacyShellWait(db: SessionDbHandle, processRef = "process_tool_before_restart") {
	const n = ++counter;
	const turnId = `turn_shell_legacy_${n}`;
	submitCommand(db, {
		client_command_id: `user_shell_legacy_${n}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: "wait for the job" }, server_ids: { command_id: `command_shell_legacy_${n}`, input_item_id: `input_shell_legacy_${n}` }, now: stamp(),
	});
	applyQueuedCommand(db, `command_shell_legacy_${n}`, { turn_id: turnId }, stamp());
	startTurn(db, turnId, stamp());
	await appendRunningModelToolFixture(db, {
		model_call_id: `model_shell_legacy_${n}`, model_tool_call_id: `call_shell_legacy_${n}`, tool_invocation_id: `tool_shell_legacy_${n}`, tool_id: "tool:shell.wait",
		arguments_json: { process_ref: processRef, wait_timeout_ms: 600_000 },
		provenance: { session_id: db.session.session_id, conversation_id: "conversation_captain", turn_id: turnId, actor_id: "actor_captain" } as never,
		occurred_at: stamp(),
	});
	return { tool: `tool_shell_legacy_${n}`, turn: turnId, processRef };
}

const toolResult = (db: SessionDbHandle, toolInvocationId: string) => {
	const row = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(toolInvocationId) as { result_item_id: string | null };
	return row.result_item_id ? materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) : undefined;
};
const operationStatus = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(id) as { operation_status: string }).operation_status;

const statusOf = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(id) as { status: string }).status;

const toolIds = (request: ModelRequest) => (request.tools ?? []).map((tool) => tool.id);

describe("shell.wait is not a tool any more", () => {
	it("is absent from every registered tool and from the text of every tool description, while shell.exec stays", async () => {
		const { context } = await setup(new Program());
		const ids = context.toolRuntimeManifest?.tool_ids ?? [];
		expect(ids).toContain("tool:shell.exec");
		expect(ids).not.toContain("tool:shell.wait");
		for (const id of ids) {
			const spec = context.toolInvocationService?.getSpec(id);
			expect(JSON.stringify(spec), id).not.toContain("shell.wait");
			expect(JSON.stringify(spec), id).not.toContain("wait_timeout_ms");
		}
	}, testTime(30_000));

	it("is not offered to Captain's model, and nothing in the request mentions it", async () => {
		const program = new Program();
		const { context } = await setup(program);
		expect((await submit(context, "hello", "shell_wait_gone_1")).body).toMatchObject({ status: "completed" });
		const ids = toolIds(program.requests[0]!);
		expect(ids).toContain("tool:shell.exec");
		expect(ids).not.toContain("tool:shell.wait");
		expect(JSON.stringify(program.requests[0])).not.toContain("shell.wait");
	}, testTime(30_000));

	it("is not offered to a Teammate either", async () => {
		const requests: ModelRequest[] = [];
		const program = new Program((ignoredIndex, request) => { if (request.provenance?.actor_id !== "actor_captain") requests.push(structuredClone(request)); return { text: "Noted." }; });
		const { db, context } = await setup(program, true);
		const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: "2029-12-31T23:59:00.000Z" });
		submitAgentDirectMessage({ db, conversationId, clientCommandId: "chat_shell_wait_gone", text: "hello reviewer", at: "2029-12-31T23:59:00.000Z" });
		void context.agentRuntime?.drainReadyTurns();
		await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: testTime(10_000), interval: 10 });
		await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		expect(toolIds(requests[0]!)).toContain("tool:shell.exec");
		expect(toolIds(requests[0]!)).not.toContain("tool:shell.wait");
		expect(JSON.stringify(requests[0])).not.toContain("shell.wait");
	}, testTime(30_000));

	it("refuses a call to tool:shell.wait like any unknown tool and lets the Turn go on", async () => {
		const program = new Program((index) => index === 0
			? { tool: "tool:shell.wait", args: { process_ref: "process_x", wait_timeout_ms: 1000 } } : { text: "Understood." });
		const { db, context } = await setup(program);
		expect((await submit(context, "wait for it", "shell_wait_gone_2")).body).toMatchObject({ status: "completed" });
		expect(program.requests).toHaveLength(2);
		const invocation = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.wait'").get() as { tool_invocation_id: string };
		expect(toolResult(db, invocation.tool_invocation_id)).toMatchObject({ ok: false, error: { code: "tool_not_found" } });
		expect(operationStatus(db, invocation.tool_invocation_id)).toBe("finished");
	}, testTime(30_000));

	it("tells the model that a background command reports its own end, without naming a wait tool", async () => {
		const program = new Program();
		const { context } = await setup(program);
		const spec = JSON.stringify(context.toolInvocationService?.getSpec("tool:shell.exec"));
		expect(spec).toContain("notifies you automatically");
		expect(spec).toContain("reminder");
		expect(spec).toContain("end your Turn");
	}, testTime(30_000));
});

describe("a shell.wait call left open by a former version gets no special treatment", () => {
	it("an open shell.wait call is an ordinary unfinished call: recovery marks it unknown and interrupts its Turn, and the host has no settlement for it", async () => {
		const { db } = await setup(new Program());
		const call = await openLegacyShellWait(db);
		const recovery = recoverSessionStartup({ db });
		expect(recovery.crashedOperationIds).toContain(call.tool);
		expect(recovery.interruptedTurnIds).toContain(call.turn);
		expect(statusOf(db, call.turn)).toBe("interrupted");
		expect(Object.keys(reattachModule).filter((name) => /shellwait/i.test(name))).toEqual([]);
		expect(Object.keys(storageModule).filter((name) => /shellwait/i.test(name))).toEqual([]);
	}, testTime(30_000));
});
