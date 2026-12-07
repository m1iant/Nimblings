import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createAppServerContextWithoutCaptain,
	readFlowRunPage,
	readFlowRunTimeline,
	readGraphVersionPage,
	readOperationDetail,
	readSessionPage,
} from "../../../server";
import { createAINodeExecutionServices } from "../../../execution";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelInputItem,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
	ModelToolSpec,
} from "../../../model";
import {
	closeSessionDb,
	listModelCallsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listShellProcessesSync,
	listToolInvocationsSync,
	openSessionDb,
	readFlowRun,
	readStoredEventsSync,
	type SessionDbHandle,
} from "../../../storage";
import {
	createFileSystemToolHandlers,
	createRealShellToolHandlers,
} from "../../../tools";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../support";
import { noHostProcesses, persistCompiledGraph, shellQuote } from "../../support/harnesses/flowHarness";
import type {
	ReplayResourceAttemptOutcome,
	ReplayResourceFinalReport,
	ReplayResourceOwnedPaths,
	ReplayResourceSocketObservation,
} from "../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../tooling/replay/engine/replayResourceObserver";
import { REPLAY_GIT_CONTROL_OWNER } from "../../tooling/replay/engine/replayResourceGitWorktree";
import {
	attestReplayResourceRuntimeQuiescence,
	claimReplayResourceRuntimeQuiescenceAttestation,
	createReplayResourceRuntimeBinding,
	type ReplayResourceRuntimeBinding,
	type ReplayResourceRuntimeQuiescenceAttestation,
} from "../../tooling/replay/engine/replayResourceRuntimeBinding";
import {
	createReplayResourceScope,
	type ReplayResourceScope,
} from "../../tooling/replay/engine/replayResourceScope";
import { testTime } from "../../support/common/testTime";

const SESSION_ID = "session_comp_http_001";
const GRAPH_VERSION_ID = "graph_version_comp_http_001";
const GRAPH_NODE_ID = "http_iterative_repair";
const ACTOR_ID = "actor_captain";
const CONVERSATION_ID = "conversation_comp_http_001";
const CAPTAIN_TURN_ID = "turn_captain_comp_http_001";
const MODEL = {
	provider_id: "fake",
	model_id: "http-iterative-repair",
} as const;
const START_SERVER_COMMAND = "node server.cjs & wait";
const HANDOFF =
	"HTTP service repaired in place: the first real probe observed the missing-name error defect, the reloaded handler was updated, and the final health/success/error/path probe passed.";
const PROMPT = [
	"Build server.cjs and handler.cjs through File tools, then start one managed HTTP listener.",
	"The listener must bind only 127.0.0.1 and read NIMBLINGS_REPLAY_PORT from the provided environment.",
	"Use a real foreground HTTP probe to expose the deliberately faulty error behavior, repair handler.cjs only after observing that failure, rerun a real probe for health, named success, missing input, and unknown path, then complete only after it passes.",
].join(" ");

const SERVER_SOURCE = `"use strict";
const http = require("node:http");
const path = require("node:path");

for (const name of ["OPENAI_API_KEY", "SSH_AUTH_SOCK", "NIMBLINGS_COMP_HTTP_SECRET"]) {
  if (process.env[name]) {
    process.stderr.write("SCRUB_FAILURE " + name + "\\n");
    process.exit(70);
  }
}

const port = Number(process.env.NIMBLINGS_REPLAY_PORT);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("INVALID_GRANTED_PORT\\n");
  process.exit(71);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const handlerPath = path.join(__dirname, "handler.cjs");
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  process.stdout.write("REQUEST " + (req.method || "GET") + " " + url.pathname + "\\n");
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }
  try {
    const resolved = require.resolve(handlerPath);
    delete require.cache[resolved];
    const loaded = require(resolved);
    Promise.resolve(loaded.handle(req, res)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "handler failed" });
      else res.end();
    });
  } catch {
    if (!res.headersSent) sendJson(res, 500, { error: "handler load failed" });
    else res.end();
  }
});

server.on("error", () => {
  process.stderr.write("SERVER_LISTEN_FAILED\\n");
  process.exit(72);
});
server.listen(port, "127.0.0.1", () => {
  process.stdout.write("ENV_SCRUBBED\\n");
  process.stdout.write("READY 127.0.0.1:" + port + "\\n");
});

function stop() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(73), 1000).unref();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;

const FAULTY_HANDLER_SOURCE = `"use strict";

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

exports.handle = function handle(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/hello") {
    const name = url.searchParams.get("name") || "friend";
    sendJson(res, 200, { message: "Hello, " + name + "!" });
    return;
  }
  sendJson(res, 200, { message: "fallback" });
};
`;

const REPAIRED_HANDLER_SOURCE = `"use strict";

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

exports.handle = function handle(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/hello") {
    const name = url.searchParams.get("name");
    if (!name) {
      sendJson(res, 400, { error: "name is required" });
      return;
    }
    sendJson(res, 200, { message: "Hello, " + name + "!" });
    return;
  }
  sendJson(res, 404, { error: "not found" });
};
`;

const PROBE_SUPPORT = `
const forbidden = ["OPENAI_API_KEY", "SSH_AUTH_SOCK", "NIMBLINGS_COMP_HTTP_SECRET"];
for (const name of forbidden) {
  if (process.env[name]) {
    process.stderr.write("ENVIRONMENT_LEAK " + name + "\\n");
    process.exit(70);
  }
}
const port = Number(process.env.NIMBLINGS_REPLAY_PORT);
if (!Number.isSafeInteger(port)) {
  process.stderr.write("PROBE_PORT_MISSING\\n");
  process.exit(71);
}
const base = "http://127.0.0.1:" + port;
async function checkCase(name, path, expectedStatus, expectedBody) {
  const response = await fetch(base + path);
  const actualBody = await response.text();
  const actualType = (response.headers.get("content-type") || "").split(";", 1)[0];
  const expectedText = JSON.stringify(expectedBody);
  const pass = response.status === expectedStatus && actualType === "application/json" && actualBody === expectedText;
  process.stdout.write([
    "case=" + name,
    "expected_status=" + expectedStatus,
    "actual_status=" + response.status,
    "expected_content_type=application/json",
    "actual_content_type=" + actualType,
    "expected_body=" + expectedText,
    "actual_body=" + actualBody,
    "verdict=" + (pass ? "pass" : "fail"),
  ].join(" ") + "\\n");
  return pass;
}
`;

const FAILING_PROBE_SOURCE = `"use strict";${PROBE_SUPPORT}
(async () => {
  const health = await checkCase("health", "/health", 200, { status: "ok" });
  const named = await checkCase("named_success", "/hello?name=Ada", 200, { message: "Hello, Ada!" });
  const missing = await checkCase("missing_name", "/hello", 400, { error: "name is required" });
  if (!health || !named || missing) {
    process.stderr.write("HTTP_PROBE_UNEXPECTED_INITIAL_CHAIN\\n");
    process.exit(2);
  }
  process.stdout.write("HTTP_PROBE_FAILURE_OBSERVED expected_case=missing_name\\n");
  process.exit(1);
})().catch(() => {
  process.stderr.write("HTTP_PROBE_RUNTIME_ERROR\\n");
  process.exit(90);
});
`;

const PASSING_PROBE_SOURCE = `"use strict";${PROBE_SUPPORT}
(async () => {
  const results = await Promise.all([
    checkCase("health", "/health", 200, { status: "ok" }),
    checkCase("named_success", "/hello?name=Ada", 200, { message: "Hello, Ada!" }),
    checkCase("missing_name", "/hello", 400, { error: "name is required" }),
    checkCase("unknown_path", "/unknown", 404, { error: "not found" }),
  ]);
  if (results.some((value) => !value)) {
    process.stderr.write("HTTP_PROBE_FINAL_FAILURE\\n");
    process.exit(1);
  }
  process.stdout.write("HTTP_PROBE_PASS all_cases=4\\n");
})().catch(() => {
  process.stderr.write("HTTP_PROBE_RUNTIME_ERROR\\n");
  process.exit(90);
});
`;

const FAILING_PROBE_COMMAND = nodeInlineCommand(FAILING_PROBE_SOURCE);
const PASSING_PROBE_COMMAND = nodeInlineCommand(PASSING_PROBE_SOURCE);
const SERVER_SHA256 = sha256(SERVER_SOURCE);
const FAULTY_HANDLER_SHA256 = sha256(FAULTY_HANDLER_SOURCE);
const REPAIRED_HANDLER_SHA256 = sha256(REPAIRED_HANDLER_SOURCE);

const TOOL_CALL_IDS = {
	createServer: "call_comp_http_create_server",
	createHandler: "call_comp_http_create_faulty_handler",
	startServer: "call_comp_http_start_server",
	failingProbe: "call_comp_http_probe_failure",
	repairHandler: "call_comp_http_repair_handler",
	passingProbe: "call_comp_http_probe_pass",
	complete: "call_comp_http_complete",
} as const;

const ORDERED_TOOL_CALL_IDS = [
	TOOL_CALL_IDS.createServer,
	TOOL_CALL_IDS.createHandler,
	TOOL_CALL_IDS.startServer,
	TOOL_CALL_IDS.failingProbe,
	TOOL_CALL_IDS.repairHandler,
	TOOL_CALL_IDS.passingProbe,
	TOOL_CALL_IDS.complete,
] as const;

describe("COMP-HTTP-001 focused HTTP iterative repair", () => {
	it("runs one supervised listener through real failure, File repair, passing probes, Flow cleanup, and scope cleanup", async () => {
		const fixture = createResourceFixture();
		const runtimeCanary = sha256(
			`${SESSION_ID}:${process.pid}:scrubbed-child-environment`,
		);
		let scope: ReplayResourceScope | undefined;
		let binding: ReplayResourceRuntimeBinding | undefined;
		let db: SessionDbHandle | undefined;
		let finalReport: ReplayResourceFinalReport | undefined;
		let retainedEvidence: RetainedRuntimeEvidence | undefined;
		let bodyError: unknown;
		let cleanupError: unknown;
		let outcome: ReplayResourceAttemptOutcome = "failed";

		try {
			const observer = requireNativeReplayResourceObserver();
			scope = await createReplayResourceScope({
				identity: {
					run_id: "comp-http-001",
					attempt_id: "focused-runtime",
				},
				owned_paths: fixture.owned,
				protected_roots: [
					{ root_id: "fixture_sentinel", path: fixture.protectedRoot },
				],
				git_worktree: {
					repository_root: fixture.repositoryRoot,
					excluded_paths: [],
					control: {
						owner: REPLAY_GIT_CONTROL_OWNER,
						timeout_ms: 30_000,
					},
				},
				observer,
			});

			const listener = await allocateLoopbackListenerIdentity();
			scope.declareAndGrantPort({
				...listener,
				environment_variable: "NIMBLINGS_REPLAY_PORT",
			});
			binding = await createReplayResourceRuntimeBinding({
				scope,
				listener,
				observation_interval_ms: 0,
				host_environment: {
					PATH: process.env.PATH,
					LANG: process.env.LANG ?? "C",
					LC_ALL: process.env.LC_ALL,
					TZ: process.env.TZ,
					TERM: process.env.TERM,
					OPENAI_API_KEY: runtimeCanary,
					SSH_AUTH_SOCK: runtimeCanary,
					NIMBLINGS_COMP_HTTP_SECRET: runtimeCanary,
				},
			});
			expect(binding.listener).toEqual(listener);
			expect(binding.tool_environment).toMatchObject({
				HOME: scope.ownedPaths.home,
				TMPDIR: scope.ownedPaths.tmpdir,
				PWD: scope.ownedPaths.workspace,
				NIMBLINGS_REPLAY_PORT: String(listener.port),
			});
			expect(binding.tool_environment).not.toHaveProperty("OPENAI_API_KEY");
			expect(binding.tool_environment).not.toHaveProperty("SSH_AUTH_SOCK");
			expect(binding.tool_environment).not.toHaveProperty(
				"NIMBLINGS_COMP_HTTP_SECRET",
			);
			assertCanaryAbsentFromUnknown("runtime binding", binding, runtimeCanary);
			await expect(
				binding.file_mutation_boundary.resolveMutationPath({
					path: "../outside.cjs",
					cwd: undefined,
					default_cwd: scope.ownedPaths.workspace,
				}),
			).rejects.toMatchObject({ code: "replay_file_path_not_allowed" });

			const opened = await openSessionDb({
				session_id: SESSION_ID,
				project_root: scope.ownedPaths.workspace,
				state_dir: scope.ownedPaths.session,
			});
			db = opened.db;
			await persistCompiledGraph(db, GRAPH_VERSION_ID, buildHttpRepairGraph());

			const adapter = new CausalHttpRepairAdapter({
				workspace: scope.ownedPaths.workspace,
				listener,
				captureResourceEvidence: () =>
					captureServerResourceEvidence(scope!, listener),
			});
			const clock = createDeterministicClock({
				now: "2026-07-21T06:00:00.000Z",
				step_ms: 1,
			});
			const ids = createDeterministicIdSource("comp-http-001");
			const services = createAINodeExecutionServices({
				teammateIdleRuntime: noHostProcesses,
				db,
				ids,
				now: () => clock.tick(),
				model: MODEL,
				adapter,
				extraHandlers: [
					...createFileSystemToolHandlers({
						defaultCwd: scope.ownedPaths.workspace,
						replayMutationBoundary: binding.file_mutation_boundary,
					}),
					...createRealShellToolHandlers({
						defaultCwd: scope.ownedPaths.workspace,
						supervisor: binding.shell_supervisor,
					}),
				],
				shellProcessController: {
					stop: ({ processRef, signal }) =>
						binding!.shell_supervisor.stop(
							processRef,
							(signal ?? "SIGTERM") as NodeJS.Signals,
						),
				},
			});

			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId: GRAPH_VERSION_ID,
				clientCommandId: "client_command_comp_http_001",
				requestedBy: {
					actorId: ACTOR_ID,
					conversationId: CONVERSATION_ID,
					turnId: CAPTAIN_TURN_ID,
				},
			});
			const drained = await services.drainSchedulerUntilIdle({
				flowRunId: started.flowRunId,
			});

			if (drained.terminalStatus !== "succeeded") {
				throw new Error(
					`HTTP repair FlowRun did not succeed: ${JSON.stringify({
						drained,
						flowRun: await readFlowRun(db, started.flowRunId),
						modelCalls: await listModelCallsSync(db, {
							flow_run_id: started.flowRunId,
						}),
						invocations: await listToolInvocationsSync(db, {
							flow_run_id: started.flowRunId,
						}),
					})}`,
				);
			}
			expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
				flow_run_id: started.flowRunId,
				graph_version_id: GRAPH_VERSION_ID,
				status: "succeeded",
				active: false,
			});
			const nodeRuns = await listNodeRunsSync(db, started.flowRunId);
			expect(
				nodeRuns.map((row) => ({
					graph_node_id: row.graph_node_id,
					attempt: row.attempt,
					status: row.status,
				})),
			).toEqual([
				{ graph_node_id: "start", attempt: 1, status: "succeeded" },
				{
					graph_node_id: GRAPH_NODE_ID,
					attempt: 1,
					status: "succeeded",
				},
				{ graph_node_id: "end", attempt: 1, status: "succeeded" },
			]);
			const nodeResults = await listNodeResultsSync(db, started.flowRunId);
			expect(nodeResults).toEqual([
				expect.objectContaining({
					graph_node_id: GRAPH_NODE_ID,
					attempt: 1,
					result_text: HANDOFF,
				}),
			]);

			const modelCalls = await listModelCallsSync(db, {
				flow_run_id: started.flowRunId,
			});
			const invocations = await listToolInvocationsSync(db, {
				flow_run_id: started.flowRunId,
			});
			const aiConversationId = string(modelCalls[0]?.conversation_id);
			expect(modelCalls).toHaveLength(7);
			expect(invocations.map((row) => row.tool_id)).toEqual([
				"tool:file.write",
				"tool:file.write",
				"tool:shell.exec",
				"tool:shell.exec",
				"tool:file.update",
				"tool:shell.exec",
				"tool:ai_node.complete",
			]);
			expect(invocations.map((row) => row.source_model_tool_call_id)).toEqual(
				ORDERED_TOOL_CALL_IDS,
			);
			assertLineage(modelCalls, invocations, started.flowRunId);
			expect(invocations[6]).toMatchObject({
				source_model_call_id: modelCalls[6]?.model_call_id,
				source_model_tool_call_id: TOOL_CALL_IDS.complete,
				tool_id: "tool:ai_node.complete",
			});

			expect(adapter.requests).toHaveLength(7);
			const storedRequests = [...adapter.requests];
			for (const [index, request] of storedRequests.entries()) {
				expect(toolResults(request).map((result) => result.toolCallId)).toEqual(
					ORDERED_TOOL_CALL_IDS.slice(0, index),
				);
			}
			expect(toolResults(storedRequests[4]).at(-1)).toMatchObject({
				toolCallId: TOOL_CALL_IDS.failingProbe,
				toolId: "tool:shell.exec",
				// A finished command is a result; the model reads the exit code from the text.
				ok: true,
				modelText: expect.stringMatching(/^Exit code: 1\n/),
				structured: {
					command_display: FAILING_PROBE_COMMAND,
					exit_code: 1,
					timed_out: false,
				},
			});
			expect(toolResults(storedRequests[4]).at(-1)?.modelText).toContain(
				"HTTP_PROBE_FAILURE_OBSERVED",
			);
			expect(toolResults(storedRequests[6]).at(-1)).toMatchObject({
				toolCallId: TOOL_CALL_IDS.passingProbe,
				toolId: "tool:shell.exec",
				ok: true,
				structured: {
					command_display: PASSING_PROBE_COMMAND,
					exit_code: 0,
					timed_out: false,
				},
			});

			const serverCreateResult = resultRecord(invocations[0]?.result_json);
			const handlerCreateResult = resultRecord(invocations[1]?.result_json);
			const asyncStartResult = resultRecord(invocations[2]?.result_json);
			const failingProbeResult = resultRecord(invocations[3]?.result_json);
			const updateResult = resultRecord(invocations[4]?.result_json);
			const passingProbeResult = resultRecord(invocations[5]?.result_json);
			const serverFile = record(serverCreateResult.structured);
			const handlerFile = record(handlerCreateResult.structured);
			expect(serverFile).toMatchObject({
				created: true,
				path: join(scope.ownedPaths.workspace, "server.cjs"),
				after_hash: SERVER_SHA256,
			});
			expect(handlerFile).toMatchObject({
				created: true,
				path: join(scope.ownedPaths.workspace, "handler.cjs"),
				after_hash: FAULTY_HANDLER_SHA256,
			});
			const serverCreateDiff = string(serverFile.diff_inline);
			const handlerCreateDiff = string(handlerFile.diff_inline);
			expect(serverFile.diff_artifact_id).toBeUndefined();
			expect(handlerFile.diff_artifact_id).toBeUndefined();

			const startStructured = record(asyncStartResult.structured);
			expect(invocations[2]).toMatchObject({ outcome: "success" });
			expect(startStructured).toMatchObject({
				mode: "background",
				command_display: START_SERVER_COMMAND,
				status: "ready",
				timed_out: false,
				readiness: {
					kind: "stdout_regex",
					status: "ready",
					matched: `READY 127.0.0.1:${listener.port}`,
				},
			});
			const processRef = string(startStructured.process_ref);

			expect(invocations[3]).toMatchObject({ outcome: "success" });
			expect(failingProbeResult.ok).toBe(true);
			const failingStructured = record(failingProbeResult.structured);
			expect(failingStructured).toMatchObject({
				mode: "foreground",
				command_display: FAILING_PROBE_COMMAND,
				exit_code: 1,
				timed_out: false,
			});
			const failingDiagnostics = [
				stringOrEmpty(failingStructured.stdout_preview),
				stringOrEmpty(failingStructured.stderr_preview),
			].join("\n");
			for (const expected of [
				"case=health expected_status=200 actual_status=200",
				"case=named_success expected_status=200 actual_status=200",
				"case=missing_name expected_status=400 actual_status=200",
				'expected_body={"error":"name is required"}',
				'actual_body={"message":"Hello, friend!"}',
				"verdict=fail",
				"HTTP_PROBE_FAILURE_OBSERVED expected_case=missing_name",
			]) {
				expect(failingDiagnostics).toContain(expected);
			}
			expect(failingProbeResult.contentRefs).toBeUndefined();

			expect(invocations[4]).toMatchObject({ outcome: "success" });
			const updateStructured = record(updateResult.structured);
			expect(updateStructured).toMatchObject({
				path: join(scope.ownedPaths.workspace, "handler.cjs"),
				replacement_count: 1,
				before_hash: FAULTY_HANDLER_SHA256,
				after_hash: REPAIRED_HANDLER_SHA256,
			});
			const updateDiff = string(updateStructured.diff_inline);
			expect(updateStructured.diff_artifact_id).toBeUndefined();
			expect(updateStructured.before_hash).not.toBe(
				updateStructured.after_hash,
			);

			expect(invocations[5]).toMatchObject({ outcome: "success" });
			expect(passingProbeResult.ok).toBe(true);
			const passingStructured = record(passingProbeResult.structured);
			expect(passingStructured).toMatchObject({
				mode: "foreground",
				command_display: PASSING_PROBE_COMMAND,
				exit_code: 0,
				timed_out: false,
			});
			const passingDiagnostics = stringOrEmpty(
				passingStructured.stdout_preview,
			);
			for (const expected of [
				"case=named_success expected_status=200 actual_status=200",
				"case=missing_name expected_status=400 actual_status=400",
				"case=unknown_path expected_status=404 actual_status=404",
				"HTTP_PROBE_PASS all_cases=4",
			]) {
				expect(passingDiagnostics).toContain(expected);
			}
			expect(passingProbeResult.contentRefs).toBeUndefined();

			expect(invocations[6]).toMatchObject({
				outcome: "success",
			});
			expect(resultRecord(invocations[6]?.result_json)).toMatchObject({
				ok: true,
				structured: {
					kind: "ai_node.complete",
					text: HANDOFF,
				},
			});

			expect(serverCreateDiff).toContain('+const http = require("node:http");');
			expect(handlerCreateDiff).toContain(
				'+    const name = url.searchParams.get("name") || "friend";',
			);
			expect(updateDiff).toContain(
				'-    const name = url.searchParams.get("name") || "friend";',
			);
			expect(updateDiff).toContain(
				'+    const name = url.searchParams.get("name");',
			);
			expect(updateDiff).toContain(
				'+  sendJson(res, 404, { error: "not found" });',
			);
			expect(
				readFileSync(join(scope.ownedPaths.workspace, "server.cjs"), "utf8"),
			).toBe(SERVER_SOURCE);
			expect(
				readFileSync(join(scope.ownedPaths.workspace, "handler.cjs"), "utf8"),
			).toBe(REPAIRED_HANDLER_SOURCE);

			const resourceEvidence = adapter.serverResourceEvidence;
			assert(resourceEvidence, "server resource evidence was not captured");
			expect(resourceEvidence.process_ref).toBe(processRef);
			expect(resourceEvidence.port).toBe(listener.port);
			expect(resourceEvidence.root_pid).toBeGreaterThan(0);
			expect(resourceEvidence.process_group_id).toBe(resourceEvidence.root_pid);
			expect(resourceEvidence.descendant_pids.length).toBeGreaterThan(0);
			expect(resourceEvidence.listener_pids).toEqual(
				expect.arrayContaining(resourceEvidence.descendant_pids),
			);
			expect(resourceEvidence.external_connections).toEqual([]);

			const processRows = await listShellProcessesSync(db, {
				flowRunId: started.flowRunId,
			});
			expect(processRows).toHaveLength(1);
			expect(processRows[0]).toMatchObject({
				process_ref: processRef,
				origin_tool_invocation_id: invocations[2]?.tool_invocation_id,
				operation: {
					operation_id: processRef,
					operation_status: "finished",
					outcome: "cancelled",
				},
				tool_id: "tool:shell.exec",
				command: START_SERVER_COMMAND,
				terminal: { kind: "cancelled" },
				readiness_json: expect.objectContaining({
					kind: "stdout_regex",
					status: "ready",
					matched: `READY 127.0.0.1:${listener.port}`,
				}),
				conversation_id: aiConversationId,
				turn_id: modelCalls[2]?.turn_id,
				flow_run_id: started.flowRunId,
				node_run_id: modelCalls[2]?.node_run_id,
				graph_node_id: GRAPH_NODE_ID,
				model_call_id: modelCalls[2]?.model_call_id,
			});
			expect(processRows[0]?.operation.terminal_at).toEqual(expect.any(String));
			const terminalEvents = readStoredEventsSync(db).filter(
				(event) =>
					event.event_type === "operation.terminal" &&
					event.operation_id === processRef,
			);
			expect(terminalEvents).toHaveLength(1);
			expect(terminalEvents[0]).toMatchObject({
				operation_id: processRef,
				payload: {
					operation_status: "finished",
					outcome: "cancelled",
				},
			});

			// These checks run before ReplayResourceScope.finalize. They prove normal
			// Flow terminal cleanup, not the outer resource fallback, stopped the tree.
			expect(binding.shell_supervisor.snapshot(processRef)).toBeUndefined();
			const postFlowSnapshot = await observer.snapshot([
				{
					pid: resourceEvidence.root_pid,
					process_group_id: resourceEvidence.process_group_id,
				},
			]);
			expect(postFlowSnapshot.processes).toEqual([]);
			expect(postFlowSnapshot.sockets).toEqual([]);
			expect(await observer.isPortReleased(listener.host, listener.port)).toBe(
				true,
			);
			expect(scope.snapshot().violations).toEqual([]);

			const detailContext = createAppServerContextWithoutCaptain({
				sessionId: SESSION_ID,
				db,
				ids: createDeterministicIdSource("comp-http-detail"),
				now: () => clock.tick(),
				model: MODEL,
				adapter,
				projectRoot: scope.ownedPaths.workspace,
				shellRuntime: "disabled",
			});
			const details = await Promise.all(
				invocations
					.slice(0, 6)
					.map((row) => readOperationDetail(detailContext, row.operation_id)),
			);
			expect(details[0]).toMatchObject({
				status: "ok",
				detail_kind: "file_change",
				view: {
					kind: "file_change",
					change_kind: "write",
					created: true,
				},
			});
			expect(details[2]).toMatchObject({
				status: "ok",
				detail_kind: "shell",
				view: {
					kind: "shell",
					command: START_SERVER_COMMAND,
					process: {
						process_ref: processRef,
						operation_status: "finished",
						outcome: "cancelled",
						terminal: { kind: "cancelled" },
					},
				},
			});
			expect(details[3]).toMatchObject({
				status: "ok",
				detail_kind: "shell",
				view: {
					kind: "shell",
					command: FAILING_PROBE_COMMAND,
					process: undefined,
				},
			});
			expect(details[4]).toMatchObject({
				status: "ok",
				detail_kind: "file_change",
				view: {
					kind: "file_change",
					change_kind: "update",
					replacements: 1,
					diff_preview: {
						text: expect.stringContaining(
							'+    const name = url.searchParams.get("name");',
						),
					},
				},
			});
			expect(record(record(details[4]).view).diff_ref).toBeUndefined();
			expect(details[5]).toMatchObject({
				status: "ok",
				detail_kind: "shell",
				view: {
					kind: "shell",
					command: PASSING_PROBE_COMMAND,
					process: undefined,
				},
			});

			const sessionPage = await readSessionPage(detailContext);
			const graphPage = await readGraphVersionPage(
				detailContext,
				GRAPH_VERSION_ID,
			);
			const flowRunPage = await readFlowRunPage(
				detailContext,
				started.flowRunId,
			);
			const timeline = await readFlowRunTimeline(
				detailContext,
				started.flowRunId,
				{ limit: 100 },
			);
			expect(sessionPage).toMatchObject({
				status: "ok",
				session_id: SESSION_ID,
				active_flow_run_ids: [],
			});
			expect(graphPage).toMatchObject({
				status: "ok",
				graph_version_id: GRAPH_VERSION_ID,
			});
			expect(flowRunPage).toMatchObject({
				status: "ok",
				flow_run_id: started.flowRunId,
				flow_status: "succeeded",
			});
			if (flowRunPage?.status !== "ok") {
				throw new Error("Expected FlowRun page DTO");
			}
			expect(timeline.status).toBe("ok");
			if (timeline.status !== "ok") {
				throw new Error("Expected bounded FlowRun timeline DTO");
			}
			expect(timeline.items.length).toBeGreaterThan(0);
			expect(timeline.items.length).toBeLessThanOrEqual(timeline.limit);
			expect(timeline.items.map((item) => item.event_seq)).toEqual(
				[...timeline.items.map((item) => item.event_seq)].sort(
					(left, right) => left - right,
				),
			);

			const compactPublicDtos = {
				sessionPage,
				graphPage,
				flowRunPage: flowRunPage,
				timeline,
			};
			expect(flowRunPage.recent_operations.length).toBeGreaterThan(0);
			assertCompactDtosDoNotExposeRawDetails(
				compactPublicDtos,
				scope.ownedPaths.workspace,
			);
			assertCanaryAbsentFromUnknown(
				"stored requests/results and public DTOs",
				{
					adapterRequests: adapter.requests,
					modelCalls,
					invocations,
					details,
					compactPublicDtos,
					databaseRows: readAllDatabaseRows(db),
				},
				runtimeCanary,
			);

			retainedEvidence = {
				flow_run_id: started.flowRunId,
				node_run_id: string(modelCalls[0]?.node_run_id),
				turn_id: string(modelCalls[0]?.turn_id),
				actor_id: ACTOR_ID,
				conversation_id: aiConversationId,
				causal_chain: modelCalls.map((modelCall, index) => ({
					ordinal: index + 1,
					model_call_id: modelCall.model_call_id,
					model_operation_id: modelCall.operation_id,
					tool_invocation_id: string(invocations[index]?.tool_invocation_id),
					tool_operation_id: string(invocations[index]?.operation_id),
					tool_call_id: string(invocations[index]?.source_model_tool_call_id),
					tool_id: string(invocations[index]?.tool_id),
					outcome: string(invocations[index]?.outcome),
				})),
				port: listener.port,
				process_ref: processRef,
				root_pid: resourceEvidence.root_pid,
				process_group_id: resourceEvidence.process_group_id,
				descendant_pids: resourceEvidence.descendant_pids,
				listener_pids: resourceEvidence.listener_pids,
				external_connections: resourceEvidence.external_connections,
				flow_terminal_operation_status: string(
					processRows[0]?.operation.operation_status,
				),
				flow_terminal_outcome: string(processRows[0]?.operation.outcome),
				flow_terminal_kind: string(processRows[0]?.terminal?.kind),
				flow_terminal_tree_absent: postFlowSnapshot.processes.length === 0,
				flow_terminal_port_released: await observer.isPortReleased(
					listener.host,
					listener.port,
				),
			};
			assertCanaryAbsentFromUnknown(
				"retained result text",
				retainedEvidence,
				runtimeCanary,
			);
			outcome = "succeeded";
		} catch (error) {
			bodyError = error;
		} finally {
			try {
				await binding?.stop_observation();
				if (db) await closeSessionDb(db);
				if (scope) {
					let attestation:
						| ReplayResourceRuntimeQuiescenceAttestation
						| undefined;
					if (binding) {
						attestReplayResourceRuntimeQuiescence(binding);
						attestation =
							claimReplayResourceRuntimeQuiescenceAttestation(binding);
						assert(
							attestation,
							"runtime quiescence attestation was not issued",
						);
					}
					finalReport = await scope.finalize(outcome, attestation);
					assertCleanup(finalReport, fixture);
				}
			} catch (error) {
				cleanupError = error;
			} finally {
				rmSync(fixture.parentRoot, { recursive: true, force: true });
			}
		}

		if (bodyError || cleanupError) {
			throw new AggregateError(
				[bodyError, cleanupError].filter((error) => error !== undefined),
				"COMP-HTTP-001 runtime or cleanup failed",
			);
		}
		expect(finalReport).toMatchObject({
			status: "completed",
			outcome: "succeeded",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				declared: {
					ports: [
						{
							host: "127.0.0.1",
							port: retainedEvidence?.port,
							environment_variable: "NIMBLINGS_REPLAY_PORT",
						},
					],
				},
				granted: {
					ports: [
						{
							host: "127.0.0.1",
							port: retainedEvidence?.port,
							environment_variable: "NIMBLINGS_REPLAY_PORT",
						},
					],
				},
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: retainedEvidence?.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
		expect(retainedEvidence).toMatchObject({
			flow_terminal_tree_absent: true,
			flow_terminal_port_released: true,
		});
		const consoleEvidence = {
			...retainedEvidence,
			scope_processes: finalReport?.ledger.observed.processes.map((row) => ({
				pid: row.pid,
				parent_pid: row.parent_pid,
				process_group_id: row.process_group_id,
				process_ref: row.process_ref,
				role: row.role,
				status: row.status,
			})),
			scope_listener_observations: finalReport?.ledger.observed.sockets
				.filter((row) => row.listening)
				.map((row) => ({
					pid: row.pid,
					host: row.local_host,
					port: row.local_port,
					listening: row.listening,
				})),
			scope_verified: finalReport?.ledger.verified,
			scope_cleanup: finalReport?.cleanup,
			protected_root_changes:
				finalReport?.ledger.observed.protected_root_changes,
			violations: finalReport?.violations,
		};
		console.info(
			`COMP-HTTP-001 resource evidence ${JSON.stringify(consoleEvidence)}`,
		);
	}, testTime(90_000));
});

class CausalHttpRepairAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	serverResourceEvidence?: ServerResourceEvidence;
	private readonly seenChains = new Set<string>();
	private readonly seenModelCallIds = new Set<string>();
	private toolContractSignature?: string;
	private conversationId?: string;

	constructor(
		private readonly input: {
			workspace: string;
			listener: Readonly<{ host: string; port: number }>;
			captureResourceEvidence(): Promise<ServerResourceEvidence>;
		},
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.assertCommonRequest(input);
		const results = toolResults(input.request);
		const chain =
			results.map((result) => result.toolCallId).join("|") || "initial";
		if (this.seenChains.has(chain)) {
			throw new Error(`Duplicate HTTP repair request chain: ${chain}`);
		}
		this.seenChains.add(chain);
		this.requests.push(input.request);

		const toolCall = await this.responseForChain(chain, results);
		yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: [toolCall],
				stop_reason: "tool_calls",
			},
		};
	}

	private assertCommonRequest(input: AdapterStreamInput): void {
		assert(input.call_context, "durable call context is required");
		assert(!this.seenModelCallIds.has(input.call_context.model_call_id));
		this.seenModelCallIds.add(input.call_context.model_call_id);
		assert(input.call_context.operation_id);
		assert.deepEqual(input.request.model, MODEL);
		assert.equal(input.request.provenance.session_id, SESSION_ID);
		assert.equal(input.request.provenance.graph_version_id, GRAPH_VERSION_ID);
		assert.equal(input.request.provenance.graph_node_id, GRAPH_NODE_ID);
		const conversationId = input.request.provenance.conversation_id;
		assert(conversationId);
		this.conversationId ??= conversationId;
		assert.equal(conversationId, this.conversationId);
		assert(input.request.provenance.flow_run_id);
		assert(input.request.provenance.node_run_id);
		assert(input.request.provenance.turn_id);
		assert(input.request.input.some((item) => item.layer === "node_tasks" && item.text.includes(PROMPT)));
		assert.deepEqual(input.request.output_contract, {
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
			result_contract_text:
				"When the task gives a data schema, finish with data that satisfies it and holds every detail (a long one as the path of the file the task names), and text that is a short summary: the outcome, the few points that matter and where the details are. Otherwise text is the complete result: the result itself, then what changed and what remains open.",
		});

		const relevantTools = new Map(
			(input.request.tools ?? []).map((tool) => [tool.id, tool] as const),
		);
		for (const [toolId, kind] of [
			["tool:file.write", "file"],
			["tool:file.update", "file"],
			["tool:shell.exec", "shell"],
			["tool:ai_node.complete", "framework"],
		] as const) {
			const tool = relevantTools.get(toolId);
			assert(tool, `Missing visible tool ${toolId}`);
			assert.equal(tool.kind, kind);
			assert(tool.input_schema && typeof tool.input_schema === "object");
		}
		const shellTool = relevantTools.get("tool:shell.exec");
		assert(shellTool);
		const shellSchema = record(shellTool.input_schema);
		const shellProperties = record(shellSchema.properties);
		const modeSchema = record(shellProperties.mode);
		assert.deepEqual(array(modeSchema.enum), ["foreground", "background"]);

		const signature = stableToolSignature(
			[...relevantTools.values()].filter((tool) =>
				[
					"tool:file.write",
					"tool:file.update",
					"tool:shell.exec",
					"tool:ai_node.complete",
				].includes(tool.id),
			),
		);
		if (this.toolContractSignature === undefined) {
			this.toolContractSignature = signature;
		} else {
			assert.equal(signature, this.toolContractSignature);
		}
	}

	private async responseForChain(
		chain: string,
		results: NonNullable<ModelInputItem["tool_result"]>[],
	): Promise<ModelToolCall> {
		switch (chain) {
			case "initial":
				assert.equal(results.length, 0);
				return {
					tool_call_id: TOOL_CALL_IDS.createServer,
					tool_id: "tool:file.write",
					arguments_json: { path: "server.cjs", content: SERVER_SOURCE, overwrite: false },
				};
			case TOOL_CALL_IDS.createServer:
				this.assertFileCreateResult(results[0], "server.cjs", SERVER_SHA256);
				return {
					tool_call_id: TOOL_CALL_IDS.createHandler,
					tool_id: "tool:file.write",
					arguments_json: { path: "handler.cjs", content: FAULTY_HANDLER_SOURCE, overwrite: false },
				};
			case `${TOOL_CALL_IDS.createServer}|${TOOL_CALL_IDS.createHandler}`:
				this.assertFileCreateResult(results[0], "server.cjs", SERVER_SHA256);
				this.assertFileCreateResult(
					results[1],
					"handler.cjs",
					FAULTY_HANDLER_SHA256,
				);
				return {
					tool_call_id: TOOL_CALL_IDS.startServer,
					tool_id: "tool:shell.exec",
					arguments_json: startServerArguments(),
				};
			case `${TOOL_CALL_IDS.createServer}|${TOOL_CALL_IDS.createHandler}|${TOOL_CALL_IDS.startServer}`:
				this.assertAsyncStartResult(results[2]);
				this.serverResourceEvidence =
					await this.input.captureResourceEvidence();
				return shellToolCall(TOOL_CALL_IDS.failingProbe, FAILING_PROBE_COMMAND);
			case `${TOOL_CALL_IDS.createServer}|${TOOL_CALL_IDS.createHandler}|${TOOL_CALL_IDS.startServer}|${TOOL_CALL_IDS.failingProbe}`:
				this.assertAsyncStartResult(results[2]);
				this.assertFailingProbeResult(results[3]);
				return {
					tool_call_id: TOOL_CALL_IDS.repairHandler,
					tool_id: "tool:file.update",
					arguments_json: {
						path: "handler.cjs",
						expected_sha256: FAULTY_HANDLER_SHA256,
						replacements: [
							{
								old_text: FAULTY_HANDLER_SOURCE,
								new_text: REPAIRED_HANDLER_SOURCE,
								replace_all: false,
							},
						],
					},
				};
			case `${TOOL_CALL_IDS.createServer}|${TOOL_CALL_IDS.createHandler}|${TOOL_CALL_IDS.startServer}|${TOOL_CALL_IDS.failingProbe}|${TOOL_CALL_IDS.repairHandler}`:
				this.assertFailingProbeResult(results[3]);
				this.assertRepairResult(results[4]);
				return shellToolCall(TOOL_CALL_IDS.passingProbe, PASSING_PROBE_COMMAND);
			case `${TOOL_CALL_IDS.createServer}|${TOOL_CALL_IDS.createHandler}|${TOOL_CALL_IDS.startServer}|${TOOL_CALL_IDS.failingProbe}|${TOOL_CALL_IDS.repairHandler}|${TOOL_CALL_IDS.passingProbe}`:
				this.assertRepairResult(results[4]);
				this.assertPassingProbeResult(results[5]);
				return {
					tool_call_id: TOOL_CALL_IDS.complete,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: HANDOFF },
				};
			default:
				throw new Error(`Unexpected HTTP repair request chain: ${chain}`);
		}
	}

	private assertFileCreateResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
		path: "server.cjs" | "handler.cjs",
		hash: string,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:file.write");
		assert.equal(result.ok, true);
		const file = record(result.structured);
		assert.equal(file.path, join(this.input.workspace, path));
		assert.equal(file.created, true);
		assert.equal(file.after_hash, hash);
		assert.equal(typeof file.diff_inline, "string");
		assert.equal(file.diff_artifact_id, undefined);
	}

	private assertAsyncStartResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.equal(result.ok, true);
		assert.deepEqual(result.toolArguments, startServerArguments());
		const structured = record(result.structured);
		assert.equal(structured.mode, "background");
		assert.equal(structured.command_display, START_SERVER_COMMAND);
		assert.equal(structured.status, "ready");
		assert.equal(structured.timed_out, false);
		assert.equal(typeof structured.process_ref, "string");
		const readiness = record(structured.readiness);
		assert.equal(readiness.kind, "stdout_regex");
		assert.equal(readiness.status, "ready");
		assert.equal(
			readiness.matched,
			`READY 127.0.0.1:${this.input.listener.port}`,
		);
	}

	private assertFailingProbeResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.equal(result.ok, true);
		assert.match(result.modelText ?? "", /^Exit code: 1\n/);
		assert.deepEqual(
			result.toolArguments,
			foregroundShellArguments(FAILING_PROBE_COMMAND),
		);
		const structured = record(result.structured);
		assert.equal(structured.exit_code, 1);
		assert.equal(structured.timed_out, false);
		const text = `${stringOrEmpty(structured.stdout_preview)}\n${stringOrEmpty(
			structured.stderr_preview,
		)}`;
		assert(text.includes("case=health expected_status=200 actual_status=200"));
		assert(
			text.includes("case=named_success expected_status=200 actual_status=200"),
		);
		assert(
			text.includes("case=missing_name expected_status=400 actual_status=200"),
		);
		assert(text.includes("HTTP_PROBE_FAILURE_OBSERVED"));
		assert.equal(result.contentRefs?.length ?? 0, 0);
	}

	private assertRepairResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:file.update");
		assert.equal(result.ok, true);
		const structured = record(result.structured);
		assert.equal(structured.path, join(this.input.workspace, "handler.cjs"));
		assert.equal(structured.replacement_count, 1);
		assert.equal(structured.before_hash, FAULTY_HANDLER_SHA256);
		assert.equal(structured.after_hash, REPAIRED_HANDLER_SHA256);
		assert.equal(typeof structured.diff_inline, "string");
		assert.equal(structured.diff_artifact_id, undefined);
	}

	private assertPassingProbeResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.equal(result.ok, true);
		assert.deepEqual(
			result.toolArguments,
			foregroundShellArguments(PASSING_PROBE_COMMAND),
		);
		const structured = record(result.structured);
		assert.equal(structured.exit_code, 0);
		assert.equal(structured.timed_out, false);
		const stdout = stringOrEmpty(structured.stdout_preview);
		for (const text of [
			"case=named_success expected_status=200 actual_status=200",
			"case=missing_name expected_status=400 actual_status=400",
			"case=unknown_path expected_status=404 actual_status=404",
			"HTTP_PROBE_PASS all_cases=4",
		]) {
			assert(stdout.includes(text), `Missing real passing probe text: ${text}`);
		}
	}
}

function buildHttpRepairGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode(GRAPH_NODE_ID, {
			context_mode: "fresh",
			label: "HTTP iterative repair",
			initial_prompt: PROMPT,
		})
		.end("end")
		.edge("e_start_http", "start", GRAPH_NODE_ID)
		.edge("e_http_end", GRAPH_NODE_ID, "end")
		.build();
}

function startServerArguments() {
	return {
		command: START_SERVER_COMMAND,
		mode: "background" as const,
		readiness: {
			kind: "stdout_regex",
			pattern: "READY 127\\.0\\.0\\.1:[0-9]+",
			timeout_ms: 5_000,
		},
		output_limit: {
			max_stdout_bytes: 64 * 1024,
			max_stderr_bytes: 64 * 1024,
		},
	};
}

function shellToolCall(toolCallId: string, command: string): ModelToolCall {
	return {
		tool_call_id: toolCallId,
		tool_id: "tool:shell.exec",
		arguments_json: foregroundShellArguments(command),
	};
}

function foregroundShellArguments(command: string) {
	return {
		command,
		mode: "foreground" as const,
		timeout_ms: 15_000,
		output_limit: {
			max_stdout_bytes: 64 * 1024,
			max_stderr_bytes: 64 * 1024,
		},
	};
}

function toolResults(
	request: ModelRequest,
): NonNullable<ModelInputItem["tool_result"]>[] {
	return request.input.flatMap((item) =>
		item.kind === "tool_result" && item.tool_result ? [item.tool_result] : [],
	);
}

function assertLineage(
	modelCalls: Awaited<ReturnType<typeof listModelCallsSync>>,
	invocations: Awaited<ReturnType<typeof listToolInvocationsSync>>,
	flowRunId: string,
): void {
	const conversationId = string(modelCalls[0]?.conversation_id);
	expect(new Set(modelCalls.map((row) => row.conversation_id))).toEqual(
		new Set([conversationId]),
	);
	const nodeRunIds = new Set(modelCalls.map((row) => row.node_run_id));
	const turnIds = new Set(modelCalls.map((row) => row.turn_id));
	expect(nodeRunIds.size).toBe(1);
	expect(turnIds.size).toBe(1);
	expect(new Set(modelCalls.map((row) => row.model_call_id)).size).toBe(7);
	expect(new Set(modelCalls.map((row) => row.operation_id)).size).toBe(7);
	expect(new Set(invocations.map((row) => row.tool_invocation_id)).size).toBe(
		7,
	);
	expect(new Set(invocations.map((row) => row.operation_id)).size).toBe(7);
	expect(
		new Set([
			...modelCalls.map((row) => row.operation_id),
			...invocations.map((row) => row.operation_id),
		]).size,
	).toBe(14);
	for (const row of modelCalls) {
		expect(row).toMatchObject({
			provider_id: MODEL.provider_id,
			model_id: MODEL.model_id,
			flow_run_id: flowRunId,
			graph_version_id: GRAPH_VERSION_ID,
			graph_node_id: GRAPH_NODE_ID,
			conversation_id: conversationId,
			operation_status: "finished",
			outcome: "success",
		});
	}
	for (const [index, row] of invocations.entries()) {
		expect(row).toMatchObject({
			flow_run_id: flowRunId,
			node_run_id: modelCalls[index]?.node_run_id,
			graph_version_id: GRAPH_VERSION_ID,
			graph_node_id: GRAPH_NODE_ID,
			conversation_id: conversationId,
			turn_id: modelCalls[index]?.turn_id,
			source_model_call_id: modelCalls[index]?.model_call_id,
			source_model_tool_call_id: ORDERED_TOOL_CALL_IDS[index],
			operation_status: "finished",
		});
	}
}

type ServerResourceEvidence = {
	port: number;
	process_ref: string;
	root_pid: number;
	process_group_id: number;
	descendant_pids: number[];
	listener_pids: number[];
	external_connections: ReplayResourceSocketObservation[];
};

type RetainedRuntimeEvidence = ServerResourceEvidence & {
	flow_run_id: string;
	node_run_id: string;
	turn_id: string;
	actor_id: string;
	conversation_id: string;
	causal_chain: Array<{
		ordinal: number;
		model_call_id: string;
		model_operation_id: string;
		tool_invocation_id: string;
		tool_operation_id: string;
		tool_call_id: string;
		tool_id: string;
		outcome: string;
	}>;
	flow_terminal_operation_status: string;
	flow_terminal_outcome: string;
	flow_terminal_kind: string;
	flow_terminal_tree_absent: boolean;
	flow_terminal_port_released: boolean;
};

async function captureServerResourceEvidence(
	scope: ReplayResourceScope,
	listener: Readonly<{ host: string; port: number }>,
): Promise<ServerResourceEvidence> {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		const observation = await scope.observeNow();
		if (observation.status !== "clean") {
			throw new Error("Server resource observation reported a violation");
		}
		const snapshot = scope.snapshot();
		const root = snapshot.ledger.observed.processes.find(
			(row) => row.role === "captain" && row.process_ref !== null,
		);
		if (!root?.process_ref || root.process_group_id === null) {
			await delay(25);
			continue;
		}
		const ownedProcesses = snapshot.ledger.observed.processes.filter(
			(row) => row.process_ref === root.process_ref,
		);
		const descendants = ownedProcesses.filter(
			(row) => row.role === "descendant",
		);
		const listeners = snapshot.ledger.observed.sockets.filter(
			(row) =>
				row.listening &&
				row.local_host === listener.host &&
				row.local_port === listener.port,
		);
		const externalConnections = snapshot.ledger.observed.sockets.filter(
			(row) => !row.listening && row.remote_host !== null,
		);
		if (descendants.length > 0 && listeners.length === 1) {
			const descendantPids = descendants
				.map((row) => row.pid)
				.sort(numberOrder);
			assert(
				listeners.every((row) => descendantPids.includes(row.pid)),
				"granted listener must belong to a supervised descendant",
			);
			assert(
				ownedProcesses.every(
					(row) => row.process_group_id === root.process_group_id,
				),
				"server process tree must retain one process-group identity",
			);
			return {
				port: listener.port,
				process_ref: root.process_ref,
				root_pid: root.pid,
				process_group_id: root.process_group_id,
				descendant_pids: descendantPids,
				listener_pids: [...new Set(listeners.map((row) => row.pid))].sort(
					numberOrder,
				),
				external_connections: externalConnections,
			};
		}
		await delay(25);
	}
	throw new Error(
		"Timed out waiting for the exact supervised root/descendant/listener evidence",
	);
}

function allocateLoopbackListenerIdentity(): Promise<
	Readonly<{ host: string; port: number }>
> {
	return new Promise((resolvePromise, rejectPromise) => {
		const allocator = createServer();
		allocator.unref();
		allocator.once("error", () => {
			rejectPromise(new Error("Task loopback listener allocation failed"));
		});
		allocator.listen(0, "127.0.0.1", () => {
			const address = allocator.address();
			if (!address || typeof address === "string") {
				allocator.close(() =>
					rejectPromise(new Error("Task listener identity is unavailable")),
				);
				return;
			}
			allocator.close((error) => {
				if (error) {
					rejectPromise(new Error("Task listener allocation release failed"));
				} else {
					resolvePromise(
						Object.freeze({ host: "127.0.0.1", port: address.port }),
					);
				}
			});
		});
	});
}

function createResourceFixture(): {
	parentRoot: string;
	repositoryRoot: string;
	protectedRoot: string;
	sentinelPath: string;
	owned: ReplayResourceOwnedPaths;
} {
	const parentRoot = mkdtempSync(join(tmpdir(), "nimblings-comp-http-001-"));
	const protectedRoot = join(parentRoot, "protected");
	mkdirSync(protectedRoot);
	const sentinelPath = join(protectedRoot, "sentinel.txt");
	writeFileSync(sentinelPath, "COMP-HTTP-001 protected sentinel\n", "utf8");
	return {
		parentRoot,
		repositoryRoot: findRepositoryRoot(import.meta.dirname),
		protectedRoot,
		sentinelPath,
		owned: {
			workspace: join(parentRoot, "workspace"),
			session: join(parentRoot, "session"),
			home: join(parentRoot, "home"),
			tmpdir: join(parentRoot, "tmp"),
		},
	};
}

function findRepositoryRoot(start: string): string {
	let current = start;
	while (current !== dirname(current)) {
		if (existsSync(join(current, ".git"))) return current;
		current = dirname(current);
	}
	throw new Error("Could not locate Nimblings repository root");
}

function assertCleanup(
	report: ReplayResourceFinalReport,
	fixture: ReturnType<typeof createResourceFixture>,
): void {
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.ledger.verified.process_scope_empty, true);
	assert.equal(report.ledger.verified.owned_paths_removed, true);
	assert.deepEqual(report.ledger.observed.protected_root_changes, []);
	assert.deepEqual(report.violations, []);
	assert.equal(report.ledger.verified.ports.length, 1);
	assert.equal(report.ledger.verified.ports[0]?.released, true);
	assert.equal(
		readFileSync(fixture.sentinelPath, "utf8"),
		"COMP-HTTP-001 protected sentinel\n",
	);
	for (const path of Object.values(fixture.owned)) {
		assert.equal(existsSync(path), false);
	}
}

function assertCompactDtosDoNotExposeRawDetails(
	value: unknown,
	workspace: string,
): void {
	const serialized = JSON.stringify(value, (key, field) =>
		key === "compact_target" ? undefined : field,
	);
	for (const forbidden of [
		workspace,
		START_SERVER_COMMAND,
		FAILING_PROBE_COMMAND,
		PASSING_PROBE_COMMAND,
		"HTTP_PROBE_FAILURE_OBSERVED",
		"HTTP_PROBE_PASS all_cases=4",
		"case=missing_name expected_status=400 actual_status=200",
		'+const http = require("node:http");',
		'-    const name = url.searchParams.get("name") || "friend";',
	]) {
		assert(
			!serialized.includes(forbidden),
			`Raw operation detail reached a compact public DTO: ${forbidden.slice(0, 80)}`,
		);
	}
}

function readAllDatabaseRows(db: SessionDbHandle): Record<string, unknown[]> {
	return db.transaction((tx) => {
		const tables = (
			tx.sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		const result: Record<string, unknown[]> = {};
		for (const table of tables) {
			if (!/^[A-Za-z0-9_]+$/.test(table)) {
				throw new Error(
					"Unexpected SQLite table identifier during secret scan",
				);
			}
			result[table] = tx.sqlite.prepare(`SELECT * FROM "${table}"`).all();
		}
		return result;
	});
}

function assertCanaryAbsentFromUnknown(
	surface: string,
	value: unknown,
	runtimeCanary: string,
): void {
	const needle = Buffer.from(runtimeCanary, "utf8");
	const seen = new WeakSet<object>();
	const visit = (candidate: unknown): boolean => {
		if (typeof candidate === "string") return candidate.includes(runtimeCanary);
		if (candidate instanceof Uint8Array) {
			return Buffer.from(candidate).includes(needle);
		}
		if (candidate === null || typeof candidate !== "object") return false;
		if (seen.has(candidate)) return false;
		seen.add(candidate);
		if (Array.isArray(candidate)) return candidate.some(visit);
		return Object.values(candidate as Record<string, unknown>).some(visit);
	};
	if (visit(value)) {
		throw new Error(`Runtime-sensitive value reached ${surface}`);
	}
}

function nodeInlineCommand(source: string): string {
	return `node -e ${shellQuote(source)}`;
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function stableToolSignature(tools: ModelToolSpec[]): string {
	return JSON.stringify(
		tools
			.map((tool) => ({
				id: tool.id,
				kind: tool.kind,
				source: tool.source,
				input_schema: tool.input_schema,
			}))
			.sort((left, right) => left.id.localeCompare(right.id)),
	);
}

function resultRecord(value: unknown): Record<string, unknown> {
	const result = record(value);
	assert.equal(typeof result.ok, "boolean");
	return result;
}

function record(value: unknown): Record<string, unknown> {
	assert(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
	assert(Array.isArray(value));
	return value;
}

function string(value: unknown): string {
	assert.equal(typeof value, "string");
	return value as string;
}

function stringOrEmpty(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function numberOrder(left: number, right: number): number {
	return left - right;
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
