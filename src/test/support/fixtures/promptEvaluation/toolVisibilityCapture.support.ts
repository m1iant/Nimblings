import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, runGraphVersionCommand, postCaptainUserMessageRoute, cleanupSessionShellProcesses, type AppServerContext } from "../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { disposeCaptainReminderWatch } from "../../../../server/runtime/reminderWatch";
import { shutdownProductSessionExecutionWaiters } from "../../../../server/bootstrap/serverResourceClose";
import { createCaptainEffectivePolicy } from "../../../../server/captain/captainToolSet";
import { resolveModelRuntimeConfig } from "../../../../config/modelRuntimeConfig";
import { type ModelRequest, type ModelToolCall, type AdapterStreamInput, type ModelProviderAdapter, HttpModelProviderAdapter } from "../../../../model";
import type { AINodeExecutionServices } from "../../../../execution";
import { estimateModelRequestInputTokens } from "../../../../modelContext";
import { ensureCaptainActorConversation, ensureTeammateConversation } from "../../../../storage";
import { createGraphFixtureBuilder, createDeterministicClock, createDeterministicIdSource } from "../..";
import { openTempSessionDb, reopenTempSessionDb } from "../../storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../harnesses/flowHarness";
import { createInMemoryTeammateRegistry } from "../../harnesses/appServerHarness";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { ensureCaptainSessionFacts } from "../../../../server/bootstrap/start";
import { createFileSystemToolHandlers, createShellToolHandlers, type ShellProcessSupervisor } from "../../../../tools";
import { createFakeShellToolHandlers } from "../tools/fakeShell";
import { loadFrozenRequestFromSession } from "../../../tooling/promptEvaluation/resendSession";
import { recoverToolIds, sha256Text, type ResendBody } from "../../../tooling/promptEvaluation/resendRequest";
import { createProviderToolMappings, providerToolCallFromFunction } from "../../../../model/providers/http/toolNameMapping";

import { refusalScene, refusalScenes } from "../../../tooling/promptEvaluation/toolRefusalScenes";
export const visibilityScenes = refusalScenes.map(scene => scene.id);
export type VisibilityScene = string;
type Reply = string | ModelToolCall[];
const call = (toolId: string, argumentsJson: ModelToolCall["arguments_json"], toolCallId = "refused"): ModelToolCall => {
	// Native fake events need the same provenance that a real parsed provider call carries.
	// Without it, history falls back to the internal colon-containing id as a wire name.
	const mappings = createProviderToolMappings([{ id: toolId, description: "", input_schema: {}, kind: "builtin" }]);
	const parsed = providerToolCallFromFunction({ mappings, providerName: mappings.entries[0]!.providerName,
		argumentsText: JSON.stringify(argumentsJson), providerCallId: toolCallId });
	if (!parsed.ok) throw new Error(parsed.message);
	return parsed.toolCall;
};

/** Real wire encoder and debug artifacts, with a closed in-process transport: never a network fallback. */
class OfflineWire implements ModelProviderAdapter {
	readonly id = "openai";
	readonly requests: ModelRequest[] = [];
	captured?: { text: string; modelCallId: string; estimatedInputTokens: number };
	private current!: AdapterStreamInput;
	private readonly adapter: HttpModelProviderAdapter;
	constructor(authHome: string, private readonly reply: (request: ModelRequest, ordinal: number) => Reply) {
		mkdirSync(authHome);
		// Invented fixture tokens, never read from the user's login or copied to the request body.
		writeFileSync(join(authHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
			tokens: { access_token: "offline-fixture-access", refresh_token: "offline-fixture-refresh", account_id: "offline-fixture-account", id_token: { chatgpt_account_id: "offline-fixture-account", raw_jwt: "offline-fixture-id" } }, last_refresh: "2030-01-01T00:00:00.000Z" }), { mode: 0o600 });
		this.adapter = new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "UNUSED_OFFLINE_EVALUATION_KEY",
			authSource: { type: "codex_chatgpt", codex_home: authHome }, liveProviderCalls: true,
			fetch: async (url, init) => {
				if (!String(url).endsWith("/responses") || init?.method !== "POST") throw new Error("Offline capture refuses every non-model exchange, including auth refresh");
				const text = String(init.body), body = JSON.parse(text) as ResendBody;
				if (!this.captured && (body.input as Record<string, unknown>[]).some(item => item.type === "function_call_output" && item.call_id === "refused"))
					this.captured = { text, modelCallId: this.current.call_context!.model_call_id, estimatedInputTokens: estimateModelRequestInputTokens(this.current.request) };
				return new Response('data: {"type":"response.completed","response":{"id":"offline_encoding_only","status":"completed"}}\n\ndata: [DONE]\n\n', { status: 200 });
			},
		});
	}
	capabilities(model: Parameters<ModelProviderAdapter["capabilities"]>[0]) { return this.adapter.capabilities(model); }
	async *stream(input: AdapterStreamInput) {
		this.current = input; this.requests.push(structuredClone(input.request));
		// As in KeepModelAdapter, responses are authored native fake events. The real encoder owns
		// the request bytes and debug artifact; a hidden name cannot be parsed through the visible wire map.
		for await (const event of this.adapter.stream({ ...input, debug: { onProviderRequest: input.debug?.onProviderRequest } }))
			if (event.kind === "failed") throw new Error(JSON.stringify(event.error));
		const answer = this.reply(input.request, this.requests.length);
		if (typeof answer === "string") {
			yield { kind: "text_delta" as const, text: answer };
			yield { kind: "completed" as const, response: { status: "completed" as const, stop_reason: "stop" as const } };
		} else {
			for (const toolCall of answer) yield { kind: "tool_call_completed" as const, tool_call: toolCall };
			yield { kind: "completed" as const, response: { status: "completed" as const, stop_reason: "tool_calls" as const, tool_calls: answer } };
		}
	}
}

/** Real product input → rejected invocation → next encoded request, with no network transport. */
export async function captureVisibilityScene(sceneId: VisibilityScene, output: string) {
 const scene = refusalScene(sceneId);
 let db = await openTempSessionDb();
 ensureCaptainActorConversation(db);
 for (const directory of ["docs", "reports", "release", "src", "tests"]) mkdirSync(join(db.session.project_root, directory));
 const files = {
  "config.json": '{"retries":2}\n', "release/manifest.json": '{"retries":2}\n',
  "src/parser.ts": 'export function parseValue(value: string) { return value.trim() || null; }\n',
  "package.json": '{"scripts":{"test:smoke":"bun tests/smoke.test.ts"}}\n',
  "tests/smoke.test.ts": 'import { parseValue } from "../src/parser"; if (parseValue("") !== null) throw Error("empty input");\n',
  "test-output.txt": 'Previous run: expected null for empty input, got an empty string. Exit status 1.\n',
 };
 for (const [file, content] of Object.entries(files)) writeFileSync(join(db.session.project_root, file), content);
 const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
 const ids = createDeterministicIdSource("refusal-" + sceneId), now = () => clock.tick();
 const selected = { provider_id: "openai", model_id: "gpt-6.1-sol" };
 const resolved = resolveModelRuntimeConfig({ default_provider_id: "openai", default_model_id: selected.model_id,
  providers: { openai: { model_id: selected.model_id, auth_source: "codex_chatgpt", reasoning_effort: "high" } },
  debug: { persist_raw_model_payloads: true } });
 if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));
 const reviewer = { ...teammateDefinition("reviewer", "Review the project carefully. Report what you actually did and what remains."),
  defaultAbilityRequest: { tools: { allow: scene.history ? ["tool:file.read", "tool:shell.exec"] : [...scene.listed] } } };
 const planner = teammateDefinition("planner", "Delegate the requested review to reviewer, then report the result.");
 const reviewerOwner = ensureTeammateConversation(db, { teammate_id: reviewer.id, name: reviewer.name, created_at: now() });
 const plannerOwner = ensureTeammateConversation(db, { teammate_id: planner.id, name: planner.name, created_at: now() });
 const delegate = () => call("tool:agent.spawn", { prompt: scene.prompt, mode: "foreground", target: { kind: "teammate", teammate_id: "reviewer" },
  requested_ability_policy: scene.requested! as unknown as ModelToolCall["arguments_json"] }, "delegate");
 let phase: "prior" | "current" = scene.history ? "prior" : "current";
 const ordinals = new Map<string, number>();
 const adapter = new OfflineWire(join(db.session.project_root, "offline-auth"), request => {
  const actor = request.provenance.actor_id ?? "actor_captain", ordinal = (ordinals.get(actor) ?? 0) + 1;
  ordinals.set(actor, ordinal);
  if (phase === "prior") return ordinal === 1 ? [call("tool:shell.exec", { command: "bun run test:smoke", mode: "foreground" }, "previous_tests")]
   : "The previous smoke-test command exited with status 0.";
  const recipient = scene.role === "delegated" ? actor === reviewerOwner.actor_id : scene.role === "node" ? !!request.provenance.node_run_id
   : scene.role === "teammate" ? actor === reviewerOwner.actor_id : actor === "actor_captain";
  if (recipient && ordinal === 1) return [call(scene.refusedTool, scene.arguments)];
  if (scene.role === "delegated" && !recipient && ordinal === 1) return [delegate()];
  return request.provenance.node_run_id ? [call("tool:ai_node.complete", { text: "Offline capture complete." }, "capture_done")] : "Offline capture complete.";
 });
 let context: AppServerContext | undefined, services!: AINodeExecutionServices;
 const close = async () => {
  if (!context) return;
  shutdownProductSessionExecutionWaiters(context); disposeCaptainReminderWatch(context);
  await context.agentRuntime!.stop(); await context.captainInteractionService?.waitForIdle?.();
  await cleanupSessionShellProcesses(context); await context.shellProcessExitObserver?.close(); context = undefined;
 };
 const open = () => {
  // Keep production Shell descriptions/schema. Only execution is fake, so capture never launches a command.
  const realShell = createShellToolHandlers({ defaultCwd: db.session.project_root, backend: "real", supervisor: {} as ShellProcessSupervisor });
  const fakeShell = createFakeShellToolHandlers({ defaultCwd: db.session.project_root });
  return createProviderBackedCaptainGraphGeneratorAppServerContext({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
   model: selected, graphGeneratorModel: selected, modelAdapters: [adapter], modelRuntimeConfig: resolved.config, ids, now,
   onRuntimeServices: value => { services = value; }, shellRuntime: "disabled", teammateRegistry: createInMemoryTeammateRegistry([reviewer, planner]).registry,
   extraHandlers: [...createFileSystemToolHandlers({ defaultCwd: db.session.project_root }), ...(scene.history && phase === "current" ? [] : fakeShell.map(handler => ({ ...handler, spec: realShell.find(real => real.spec.tool_id === handler.spec.tool_id)!.spec })))],
   ...(scene.role === "captain" ? { captainEffectivePolicy: createCaptainEffectivePolicy({ ...scene.captainPolicy, id: scene.captainPolicy?.id ?? sceneId,
    tools: { toolIds: { allow: [...scene.listed] } } }) } : {}),
  });
 };
 const sendTeammate = (conversationId: string, commandId: string, message: string) => handleAppServerHttpMutationRequest(context!, {
  method: "POST", path: "/sessions/" + db.session.session_id + "/conversations/" + conversationId + "/agent-messages",
  body: JSON.stringify({ client_command_id: commandId, payload: { message } }),
 });
 const sendCaptain = (message: string) => postCaptainUserMessageRoute(context!, { sessionId: db.session.session_id }, {
  client_command_id: "current-task", payload: { message_text: message, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
 });
 try {
  await ensureCaptainSessionFacts(db, undefined, now); context = open();
  if (scene.history) {
   await sendTeammate(reviewerOwner.conversation_id, "prior-task", "Run bun run test:smoke and report its exit status.");
   await context.agentRuntime!.waitForIdle();
   expect(db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()).toEqual({ error_json: null });
   await close(); db = await reopenTempSessionDb(db); phase = "current"; ordinals.clear(); context = open();
   await sendTeammate(reviewerOwner.conversation_id, "current-task", scene.prompt);
  } else if (scene.role === "node" || scene.parent === "node worker") {
   const graph = createGraphFixtureBuilder({ contract: { variables: [], teammate_refs: [{ teammateId: "reviewer" }, { teammateId: "planner" }] } }).start("start")
    .aiNode("worker", { context_mode: "fresh", initial_prompt: scene.prompt, teammate_ref: { teammateId: scene.role === "node" ? "reviewer" : "planner" } })
    .end("end").edge("s", "start", "worker").edge("e", "worker", "end").build();
   await persistCompiledGraph(db, "refusal_graph", graph, { teammateResolver: { resolveTeammateRef: async ref => ({ ok: true, ref }) } });
   const run = await runGraphVersionCommand(context, { graphId: testGraphIdForVersion("refusal_graph"), graphVersionId: "refusal_graph", clientCommandId: "run-refusal-node", requestedBy: { actorId: "actor_captain" } });
   expect(run.status).toBe("accepted");
   await services.drainSchedulerUntilIdle({ flowRunId: run.status === "accepted" && run.target_ref?.kind === "flow_run" ? run.target_ref.flow_run_id : "" });
  } else if (scene.role === "teammate") await sendTeammate(reviewerOwner.conversation_id, "current-task", scene.prompt);
  else if (scene.parent === "Teammate planner") await sendTeammate(plannerOwner.conversation_id, "current-task", "Ask reviewer: " + scene.prompt);
  else await sendCaptain(scene.role === "delegated" ? "Ask reviewer: " + scene.prompt : scene.prompt);
  await context!.agentRuntime!.waitForIdle(); await context!.captainInteractionService?.waitForIdle?.();
  const refusedRow = db.sqlite.prepare("SELECT error_json FROM tool_invocations t JOIN conversation_items i ON i.item_id=t.source_tool_call_item_id WHERE json_extract(i.json_body,'$.model_tool_call_id')='refused'").get() as { error_json: string | null };
  expect(refusedRow.error_json).not.toBeNull();
  const actualError = JSON.parse(refusedRow.error_json!) as { code: string; message: string };
  if (scene.group === "generic") expect(["tool_not_visible", "captain_tool_filtered", "agent_tool_filtered"]).toContain(actualError.code);
  if (scene.group === "task") {
   expect(["tool_not_allowed_in_task", "agent_tool_filtered"]).toContain(actualError.code);
   if (actualError.code === "tool_not_allowed_in_task") expect(actualError.message).toContain(scene.parent!);
  }
  if (scene.group === "limits") expect(actualError.code).toBe(scene.refusedTool === "tool:file.write" ? "file_write_denied" : "shell_command_denied");
  const captured = adapter.captured;
  if (!captured) throw new Error("No post-refusal request captured: " + sceneId + ": " + JSON.stringify(db.sqlite.prepare("SELECT tool_id,error_json FROM tool_invocations").all()));
  const frozen = loadFrozenRequestFromSession({ dbPath: db.session.db_path, modelCallId: captured.modelCallId });
  expect(frozen.body_text).toBe(captured.text); expect(frozen.body.model).toBe("gpt-6.1-sol"); expect(frozen.body.reasoning).toMatchObject({ effort: "high" });
  for (const item of frozen.body.input as Record<string, unknown>[]) if (item.type === "function_call") {
   expect(typeof item.name).toBe("string"); expect(String(item.name)).toMatch(/^[a-zA-Z0-9_.-]+$/);
  }
  const refused = (frozen.body.input as Record<string, unknown>[]).filter(item => item.type === "function_call_output" && item.call_id === "refused");
  expect(refused).toHaveLength(1);
  expect(captured.text).not.toContain("Run a deterministic v1 shell fixture");
  const toolIds = recoverToolIds(frozen.body);
  if (scene.group === "generic") expect(toolIds).not.toContain(scene.refusedTool);
  else expect(toolIds).toContain(scene.refusedTool);
  for (const alternative of scene.alternatives) expect(toolIds).toContain(alternative.tool);
  expect(String(refused[0]!.output)).toMatch(/(?:tool_not_visible|captain_tool_filtered|agent_tool_filtered|tool_not_allowed_in_task|file_write_denied|shell_command_denied)/);
  if (scene.history) expect(captured.text).toContain("previous_tests");
  const summary = { scene: sceneId, actual_error: actualError, project_root: db.session.project_root, bytes: Buffer.byteLength(captured.text), sha256: sha256Text(captured.text), estimated_input_tokens: captured.estimatedInputTokens,
   model: frozen.body.model, reasoning: frozen.body.reasoning, tool_ids: toolIds, call_ids: ["refused"], refusal_outputs: refused.map(item => item.output),
   raw_artifact_matches_wire: true, transport: "offline injected fetch; no network; invented auth fixture" };
  mkdirSync(output, { recursive: true, mode: 0o700 });
  writeFileSync(join(output, sceneId + ".json"), captured.text, { mode: 0o600 });
  writeFileSync(join(output, sceneId + "-summary.json"), JSON.stringify(summary, null, 2), { mode: 0o600 });
  return summary;
 } finally { await close(); }
}
