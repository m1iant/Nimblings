import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { cleanupSessionShellProcesses, type AppServerContext } from "../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { disposeCaptainReminderWatch } from "../../../../server/runtime/reminderWatch";
import { shutdownProductSessionExecutionWaiters } from "../../../../server/bootstrap/start";
import { applyHostModelLimits } from "../../../../core";
import { estimateModelRequestInputTokens, estimateTextTokens } from "../../../../modelContext";
import type { ModelRequest, ModelStreamEvent, ModelToolCall } from "../../../../model";
import * as storage from "../../../../storage";
import { readTurnSteersSync } from "../../../../storage/conversations/turnSteerState";
import { fileReadHandler } from "../../../../tools/builtins/filesystemTools";
import { createGraphFixtureBuilder } from "../..";
import { createInMemoryTeammateRegistry } from "../../harnesses/appServerHarness";
import { persistCompiledGraph } from "../../harnesses/flowHarness";
import { openTempSessionDb } from "../../storage/tempSessionDbHooks";
import { ORDERED_INPUT_PNG, stageOrderedInputFixture } from "../orderedInput.support";
import { admitSteer, SteerAdapter, steerCaptainContext, steerSend } from "../steerRuntime.support";
import { steerTeammate } from "./agentTurnSteer.support";

export type GuideCompactionOwner = "Captain" | "Agent" | "anonymous node" | "Teammate node";
export const COMPACTION_GUIDE = "GUIDE_61: replace the old answer with the corrected answer";
export const CORRECTED_ANSWER = "GUIDED_FINAL_61";
export const isGuideCompaction = (request: ModelRequest) => request.input.some(item => item.provenance?.ref === "context-compaction-request");
type World = {
	db: storage.SessionDbHandle;
	turnId: string;
	guide: ReturnType<typeof readTurnSteersSync>[number];
	requests: ModelRequest[];
	images: string[][];
	compactions: Array<{ request: ModelRequest; guideStatus: string }>;
	completions: Array<Parameters<typeof storage.completeTurnWithAssistantOutput>[1]>;
};

export function expectGuideOnlyOnOrdinaryRequest(world: World): void {
	const { db, turnId, guide, requests, compactions, images } = world;
	expect(compactions).toHaveLength(1);
	for (const sample of compactions) {
		expect(sample.guideStatus).toBe("pending");
		expect(sample.request.input.some(item => item.provenance?.ref === guide.input_item_id)).toBe(false);
		expect(JSON.stringify(sample.request)).not.toContain(COMPACTION_GUIDE);
		expect(images[requests.indexOf(sample.request)]).toEqual([]);
	}
	const next = requests.slice(requests.indexOf(compactions[0]!.request) + 1).find(request => !isGuideCompaction(request));
	expect(next).toBeDefined();
	const entries = next!.input.filter(item => item.provenance?.ref === guide.input_item_id);
	expect(entries).toHaveLength(1);
	expect(entries[0]!.content).toEqual(guide.parts);
	expect(entries[0]!.text).toBe(guide.text);
	expect(images[requests.indexOf(next!)]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
	expect(guide.status).toBe("applied");
	expect(guide.application?.model_call_id).not.toContain("_context_compaction");
	expect(db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 1 });
	expect(db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get()).toEqual({ n: 1 });
	expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "completed" });
}

/** Real file.read, durable old reply, Guide admitted at the real terminal entry,
 * and enough old assistant history to trigger threshold compaction on reentry. */
export async function withLateGuideCompaction(owner: GuideCompactionOwner, check: (world: World) => Promise<void> | void, maxTurns = 20, beforeReply = false): Promise<void> {
	const limits = { "image-model": { context_window: 128_000, compact_percent: 20 } };
	const db = await openTempSessionDb();
	writeFileSync(join(db.session.project_root, "guide-61.txt"), "ACTUAL_FILE_RESULT_61\n".repeat(300));
	const imageInput = await stageOrderedInputFixture(db);
	let turnId: string | undefined;
	let accepted = false;
	let context: AppServerContext | undefined;
	const compactions: World["compactions"] = [];
	const node = owner.endsWith("node");
	function guideAtCompletion(id: string) {
		if (id !== turnId || accepted) return;
		admitSteer(db, id, "late-guide-61", { parts: [{ type: "text", text: COMPACTION_GUIDE }, ...imageInput.parts] });
		accepted = true;
	}
	const complete = storage.completeTurnWithAssistantOutput;
	const nodeComplete = storage.completeAINodeTurn;
	const finish = vi.spyOn(storage, "completeTurnWithAssistantOutput").mockImplementation((handle, input) => {
		if (input.status === "completed") guideAtCompletion(input.turn_id);
		return complete(handle, input);
	});
	const finishNode = vi.spyOn(storage, "completeAINodeTurn").mockImplementation((handle, input) => {
		guideAtCompletion(input.turn_id);
		return nodeComplete(handle, input);
	});
	const adapter = new SteerAdapter(async function* ({ request }): AsyncIterable<ModelStreamEvent> {
		if (request.provenance.node_run_id || owner === "Captain" || request.provenance.actor_id !== "actor_captain") turnId ??= request.provenance.turn_id;
		const compact = isGuideCompaction(request);
		if (compact && request.provenance.turn_id === turnId) compactions.push({ request, guideStatus: readTurnSteersSync(db, turnId!)[0]?.status ?? "absent" });
		const read = db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get() as { n: number };
		const text = compact ? "CHECKPOINT_61" : accepted ? CORRECTED_ANSWER : "OLD_FINAL_61".repeat(12_000);
		const tool: ModelToolCall | undefined = !compact && !read.n
			? { tool_call_id: "read_61", tool_id: "tool:file.read", arguments_json: { path: "guide-61.txt" } }
			: !compact && node && request.provenance.node_run_id
				? { tool_call_id: accepted ? "guided_complete_61" : "old_complete_61", tool_id: "tool:ai_node.complete", arguments_json: { text: accepted ? CORRECTED_ANSWER : "OLD_NODE_RESULT_61" } } : undefined;
		if (beforeReply && !compact && read.n && !accepted) guideAtCompletion(turnId!);
		if (!tool || tool.tool_id === "tool:ai_node.complete") yield { kind: "text_delta", text };
		if (tool) yield { kind: "tool_call_completed", tool_call: tool };
		yield { kind: "completed", response: { status: "completed", stop_reason: tool ? "tool_calls" : "stop", ...(tool ? { tool_calls: [tool] } : {}),
			usage: { input_tokens: estimateModelRequestInputTokens(request), output_tokens: tool ? 1 : estimateTextTokens(text) } } };
	});
	async function idle() {
		await context?.captainInteractionService?.waitForIdle?.();
		await context?.agentRuntime?.waitForIdle();
		await context?.captainInteractionService?.waitForIdle?.();
	}
	try {
		applyHostModelLimits(limits);
		context = await steerCaptainContext(db, adapter, { modelLimits: limits,
			teammateRegistry: createInMemoryTeammateRegistry([steerTeammate(maxTurns)]).registry,
			extraCapabilities: [{ capability_id: "runtime.guide_61.files", phase: "phase2", handlers: [fileReadHandler({ defaultCwd: db.session.project_root })] }],
		});
		if (owner === "Captain") await steerSend(context, "initial-61", "Read the file and answer the task");
		else if (owner === "Agent") {
			const teammate = storage.ensureTeammateConversation(db, { teammate_id: "reviewer", name: "Reviewer" });
			await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${context.sessionId}/conversations/${teammate.conversation_id}/agent-messages`,
				body: JSON.stringify({ client_command_id: "initial-61", payload: { message: "Read the file and answer the task" } }) });
		} else {
			const named = owner === "Teammate node";
			const graph = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Read the file and answer the task", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			await persistCompiledGraph(db, "snapshot_61", graph, { teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } } });
			const run = await context.flowRunService.startGraphVersionRun({ graphVersionId: "snapshot_61", clientCommandId: "initial-61", requestedBy: { actorId: "actor_captain" } });
			await context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
		}
		await idle();
		const indices = adapter.requests.flatMap((request, index) => request.provenance.turn_id === turnId ? [index] : []);
		await check({ db, turnId: turnId!, guide: readTurnSteersSync(db, turnId!)[0]!, requests: indices.map(index => adapter.requests[index]!),
			images: indices.map(index => adapter.images[index]!), compactions, completions: finish.mock.calls.flatMap(([, input]) => input.turn_id === turnId ? [input] : []) });
	} finally {
		try {
			await idle();
			if (context) {
				shutdownProductSessionExecutionWaiters(context); disposeCaptainReminderWatch(context);
				await context.agentRuntime?.stop(); await cleanupSessionShellProcesses(context);
				await context.shellProcessExitObserver?.close(); context.captainInteractionService?.dispose?.();
			}
		} finally { finish.mockRestore(); finishNode.mockRestore(); applyHostModelLimits(undefined); }
	}
}
