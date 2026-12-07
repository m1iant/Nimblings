import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { shellBackgroundDenial } from "../../../../../server/operations/shellNotifyCaller";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { BACKGROUND_NOT_ALLOWED_IN_GRAPH, createAINodeExecutionServices } from "../../../../../execution";
import { generateDurableModel, type AdapterStreamInput, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageModelCallPersistence,
	ensureTeammateConversation,
	ensureCaptainActorConversation,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { createRealShellToolHandlers, ShellProcessSupervisor } from "../../../../../tools";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";

// A background command that asks to be told when it ends is refused when it is called
// from inside a graph node, and from an Agent that node started. The graph, the FlowRun, the NodeRun, the Turns and the
// Teammate are made with the real storage writers (no foreign keys off, no trigger dropped); the call goes through the
// real ToolInvocation service and the real shell tool with the same refusal and notice wiring the product host uses.
// The refusal must come before anything starts: no process, no output file, no notice source.

const tempRoots: string[] = [];
afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class CallSourceAdapter extends FakeProviderAdapter {
	constructor(private readonly call: ModelToolCall) {
		super({ id: "node-shell-source" });
	}
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield { kind: "tool_call_completed", tool_call: this.call };
		yield { kind: "completed", response: { status: "completed", tool_calls: [this.call], stop_reason: "tool_calls" } };
	}
}

type Caller = { actorId: string; conversationId: string; turnId: string; surface: "agent_tool_call" | "ai_node_tool_call" };

async function fixture() {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T03:00:00.000Z", step_ms: 1 });
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: clock.tick() });
	const workdir = mkdtempSync(join(tmpdir(), "nimblings-node-shell-"));
	tempRoots.push(workdir);
	const adapter = new FakeProviderAdapter({ id: "node-shell-unused" });
	const supervisor = new ShellProcessSupervisor();
	const services = createAINodeExecutionServices({
		db,
		adapter,
		model: { provider_id: adapter.id, model_id: "test" },
		ids: createDeterministicIdSource("node-shell"),
		now: () => clock.tick(),
		teammateRegistry: teammateRegistryFor(teammateDefinition("tester", "Tester")),
		teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
		extraHandlers: createRealShellToolHandlers({
			defaultCwd: workdir,
			supervisor,
			backgroundDenial: (context) => shellBackgroundDenial(db, context),
		}),
	});
	createGraphWithSnapshot(db, {
		graph_id: "graph_node_shell",
		graph_snapshot_id: "gv_node_shell",
		graph_json: graphSnapshotDocument(
			createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "tester" }] } })
				.start("start")
				.aiNode("work", { context_mode: "fresh", initial_prompt: "work", teammate_ref: { teammateId: "tester" } })
				.end("end")
				.edge("s_w", "start", "work")
				.edge("w_e", "work", "end")
				.build(),
		),
	});
	let counter = 0;
	const runningTurn = (conversationId: string, actorId: string, extra: { teammateId?: string; nodeRunId?: string; parentTurnId?: string }) => {
		const id = `t${++counter}`;
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, { item_id: `item_${id}`, conversation_id: conversationId, item_kind: "user_input", text_body: `Work ${id}`, created_at: clock.tick() });
			createTurnInTx(tx, {
				turn_id: `turn_${id}`, conversation_id: conversationId, input_item_id: `item_${id}`, actor_id: actorId,
				...(extra.teammateId ? { execution_teammate_id: extra.teammateId } : {}),
				...(extra.nodeRunId ? { node_run_id: extra.nodeRunId } : {}),
				...(extra.parentTurnId ? { parent_turn_id: extra.parentTurnId } : {}),
				created_at: clock.tick(),
			});
		});
		startTurn(db, `turn_${id}`, clock.tick());
		return `turn_${id}`;
	};
	const tester = ensureTeammateConversation(db, { teammate_id: "tester", created_at: clock.tick() });
	/** The Turn of the Teammate that belongs to a visit of the Flow's node "work" (a real running Flow and NodeRun). */
	const nodeCaller = (): Caller => {
		createFlowRun(db, { flow_run_id: "flow_node", graph_snapshot_id: "gv_node_shell", created_at: clock.tick() });
		markFlowRunRunning(db, "flow_node", clock.tick());
		const nodeRun = createNodeRun(db, { flow_run_id: "flow_node", graph_node_id: "work", status: "ready", created_at: clock.tick() });
		startNodeRun(db, nodeRun.node_run_id, clock.tick());
		const turnId = runningTurn(tester.conversation_id, tester.actor_id, { teammateId: "tester", nodeRunId: nodeRun.node_run_id });
		return { actorId: tester.actor_id, conversationId: tester.conversation_id, turnId, surface: "ai_node_tool_call" };
	};
	/** A Nimbling that the node's Turn started: its own Conversation and a Turn under the node's Turn, outside the node itself. */
	const nimblingCaller = (node: Caller): Caller => {
		createActorConversation(db, { actor_id: "actor_nimbling_node", actor_kind: "nimbling", parent_actor_id: node.actorId, conversation_id: "conversation_nimbling_node", created_at: clock.tick() });
		const turnId = runningTurn("conversation_nimbling_node", "actor_nimbling_node", { parentTurnId: node.turnId });
		return { actorId: "actor_nimbling_node", conversationId: "conversation_nimbling_node", turnId, surface: "agent_tool_call" };
	};
	/** The Teammate in a plain chat with no Flow running: the case that is allowed. */
	const chatCaller = (): Caller => {
		const turnId = runningTurn(tester.conversation_id, tester.actor_id, { teammateId: "tester" });
		return { actorId: tester.actor_id, conversationId: tester.conversation_id, turnId, surface: "agent_tool_call" };
	};
	let calls = 0;
	/** The model's response holding the call, then the real ToolInvocation of it. */
	const call = async (caller: Caller, argumentsJson: Record<string, unknown>) => {
		const modelCallId = `call_${++calls}`;
		const toolCall = { tool_call_id: `tc_${calls}`, tool_id: "tool:shell.exec", arguments_json: argumentsJson } as ModelToolCall;
		const source = await generateDurableModel({
			request: {
				model: { provider_id: "node-shell-source", model_id: "source" },
				input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: modelCallId, priority: 7 }],
				provenance: { session_id: db.session.session_id, actor_id: caller.actorId, conversation_id: caller.conversationId, turn_id: caller.turnId },
			},
			adapter: new CallSourceAdapter(toolCall),
			persistence: createStorageModelCallPersistence({ db, now: () => clock.tick() }),
			execution: { model_call_id: modelCallId, operation_id: modelCallId, owner_actor_id: caller.actorId },
		});
		const provenance = { session_id: db.session.session_id, actor_id: caller.actorId, conversation_id: caller.conversationId, turn_id: caller.turnId, model_call_id: modelCallId };
		const savedToolCall = source.tool_calls![0]!;
		return (await services.toolInvocationService.invokeModelToolCall({ tool_call: savedToolCall, surface: caller.surface, effectivePolicy: createCaptainEffectivePolicy(), provenance })).result;
	};
	async function dispose() {
		try {
			await services.agentRuntime.stop();
		} finally {
			for (const processRef of supervisor.listHeldProcessRefs()) {
				const stopped = await supervisor.stop(processRef);
				expect(stopped.status).not.toBe("kill_failed");
			}
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		}
	}
	return { db, workdir, nodeCaller, nimblingCaller, chatCaller, call, dispose };
}

const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const codeOf = (result: unknown) => {
	const value = result as { ok?: boolean; code?: string; error?: { code?: string } };
	return value.ok === false ? (value.code ?? value.error?.code) : undefined;
};

const BACKGROUND_REQUESTS: Array<[string, Record<string, unknown>]> = [
	["mode background", { mode: "background" }],
];

describe("a background command asked for from inside a graph node", () => {
	it.each(BACKGROUND_REQUESTS)("is refused before anything starts for the node's Teammate: %s", async (ignoredLabel, extra) => {
		const env = await fixture();
		try {
			const node = env.nodeCaller();
			const marker = join(env.workdir, "started");
			const result = await env.call(node, { command: `touch ${marker}`, ...extra });
			expect(codeOf(result)).toBe(BACKGROUND_NOT_ALLOWED_IN_GRAPH);
			expect(existsSync(marker)).toBe(false);
			expect(count(env.db, "shell_processes")).toBe(0);
			expect(countNoticeSources(env.db)).toBe(0);
			// The Flow and the node are the real, still running ones; the call was a real, failed ToolInvocation.
			expect(env.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_node'").get()).toEqual({ status: "running" });
			expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()).toEqual({ n: 1 });
		} finally {
			await env.dispose();
		}
	});

	it.each(BACKGROUND_REQUESTS)("is refused before anything starts for an Agent the node started: %s", async (ignoredLabel, extra) => {
		const env = await fixture();
		try {
			const nimbling = env.nimblingCaller(env.nodeCaller());
			const marker = join(env.workdir, "started_by_nimbling");
			const result = await env.call(nimbling, { command: `touch ${marker}`, ...extra });
			expect(codeOf(result)).toBe(BACKGROUND_NOT_ALLOWED_IN_GRAPH);
			expect(existsSync(marker)).toBe(false);
			expect(count(env.db, "shell_processes")).toBe(0);
			expect(countNoticeSources(env.db)).toBe(0);
		} finally {
			await env.dispose();
		}
	});

	it("is accepted for the same Teammate chatting outside any node with no Flow running (the fixture refuses only what it should)", async () => {
		const env = await fixture();
		try {
			const result = await env.call(env.chatCaller(), { command: "exec sleep 60", mode: "background" });
			expect(codeOf(result)).toBeUndefined();
			expect(count(env.db, "shell_processes")).toBe(1);
			expect(countNoticeSources(env.db)).toBe(1);
		} finally {
			await env.dispose();
		}
	});
});

describe("a background call recorded by the code", () => {
	it("registers a notice source", async () => {
		const env = await fixture();
		try {
			expect(codeOf(await env.call(env.chatCaller(), { command: "exec sleep 60", mode: "background" }))).toBeUndefined();
			expect(countNoticeSources(env.db)).toBe(1);
		} finally {
			await env.dispose();
		}
	});
});
