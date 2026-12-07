import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	assertScenarioManifestTranscriptCoverage,
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	createScenarioEvidenceCapture,
	createScenarioRunRecorder,
	findFreePort,
	javaHttpServerShellCommand,
	writeScenarioArtifact,
} from "../../support";
import { createManagedAsyncRealShellAppServerContext } from "../../support/harnesses/appServerContextVariants";
import {
	cleanupSessionShellProcesses,
	postGraphVersionRunRoute,
} from "../../../server";
import { FakeProviderAdapter } from "../../support/fakes/modelProviderFake";
import {
	listToolInvocationsSync,
	readFlowRun,
} from "../../../storage";
import {
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../support/storage/tempSessionDbHooks";

// A graph node cannot start a background command (background_not_allowed_in_graph, background-call-denial.ts): only Captain and a named
// Teammate outside a Flow can, and what they start outlives any Flow. So the Flow here runs the real Java server inside ONE foreground
// command that starts it, probes it and stops it again; no managed background process is left for the Flow to clean up.
describe("legacy Java integration: Java HTTP server inside one foreground command", () => {
	it("runs, probes, and stops a real Java HTTP server within a foreground shell call of a Flow", async () => {
		const db = await openTempSessionDb();
		const port = await findFreePort();
		await persistGraphVersion(
			db,
			"graph_version_java_managed_async",
			buildManagedAsyncJavaGraph({
				port,
				projectRoot: db.session.project_root,
			}),
		);
		const clock = createDeterministicClock({
			now: "2026-05-18T13:00:00.000Z",
			step_ms: 1,
		});
		const legacyRecorderClock = createDeterministicClock({
			now: "2026-05-18T12:59:00.000Z",
			step_ms: 1,
		});
		// The historical `*_gate` ID and generic ScenarioRunRecorder/scenario_id
		// vocabulary are retained for this legacy integration artifact only.
		const legacyRecorder = createScenarioRunRecorder({
			scenario_id: "java_http_server_managed_async_gate",
			title: "Legacy Java integration: Java HTTP server inside one foreground command",
			now: () => legacyRecorderClock.tick(),
		});
		const evidenceCapture = createScenarioEvidenceCapture({
			scenario_id: "java_http_server_managed_async_gate",
			db,
			project_root: db.session.project_root,
			normalizations: { [String(port)]: "<port>" },
		});
		const context = createManagedAsyncRealShellAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-java-managed-async"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		try {
			const run = await postGraphVersionRunRoute(
				context,
				{
					sessionId: "session_app_server",
					graphVersionId: "graph_version_java_managed_async",
				},
				{
					client_command_id: "client_java_managed_async_run",
					payload: {
						graph_id: testGraphIdForVersion(
							"graph_version_java_managed_async",
						),
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_java_managed_async",
							turn_id: "turn_java_managed_async_captain",
						},
					},
				},
			);
			const flowRunId = flowRunIdFromRun(run.body);
			legacyRecorder.recordStep({
				step_id: "flow.start",
				label: "Explicit command starts Java server FlowRun",
				evidence: [
					{
						kind: "flow_run",
						summary: "GraphVersion run command accepted",
						ref: {
							graph_version_id: "graph_version_java_managed_async",
							flow_run_id: flowRunId,
						},
					},
				],
			});

			await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
				"succeeded",
			);
			await expect(readFlowRun(db, flowRunId)).resolves.toMatchObject({
				status: "succeeded",
				active: false,
			});

			const invocations = await listToolInvocationsSync(db, {
				flow_run_id: flowRunId,
			});
			expect(invocations).toHaveLength(1);
			const serve = requireToolInvocation(invocations, "serve_and_probe");
			expect(serve).toMatchObject({
				tool_id: "tool:shell.exec",
				operation_status: "finished",
				outcome: "success",
			});
			expect(serve.result_json).toEqual(
				expect.objectContaining({
					stdout_preview: expect.stringContaining("JAVA_HTTP_SERVER_RUNTIME_OK"),
				}),
			);
			const capturedServe = await evidenceCapture.captureToolInvocation(
				serve.tool_invocation_id,
			);
			const sourceArtifact = evidenceCapture.captureWorkspaceArtifact(
				"SimpleHttpServer.java",
			);
			// The command stopped its own server (its trap), and nothing is held by the host afterwards.
			expect(readFileSync(join(db.session.project_root, "cleanup.log"), "utf8")).toContain("JAVA_HTTP_SERVER_CLEANUP_OK");
			expect(readFileSync(join(db.session.project_root, "server.log"), "utf8")).toContain("request GET /");
			expect(context.shellSupervisor.listHeldProcessRefs()).toEqual([]);
			legacyRecorder.recordStep({
				step_id: "runtime.foreground_server",
				label: "One foreground shell call starts, probes and stops the Java server",
				evidence: [
					{
						kind: "workspace_artifact",
						summary: "Generated Java source exists",
						ref: {
							path: sourceArtifact.path,
							sha256: sourceArtifact.sha256 ?? "",
						},
					},
					{
						kind: "tool_invocation",
						summary: "Serve-and-probe ToolInvocation",
						ref: {
							tool_invocation_id: capturedServe.tool_invocation_id,
							tool_id: capturedServe.tool_id,
						},
					},
				],
			});

			const transcript = legacyRecorder.complete();
			assertScenarioManifestTranscriptCoverage(
				{
					schema_version: 1,
					scenario_id: "java_http_server_managed_async_gate",
					required_evidence_kinds: [
						"flow_run",
						"workspace_artifact",
						"tool_invocation",
					],
					steps: [
						{ step_id: "flow.start", label: "Start FlowRun" },
						{
							step_id: "runtime.foreground_server",
							label: "Run the Java server inside one foreground shell call",
							required_evidence: ["tool_invocation"],
						},
					],
				},
				transcript,
			);
			const bundle = evidenceCapture.bundle(transcript);
			const artifact = writeScenarioArtifact({
				output_dir: join(
					db.session.project_root,
					".nimblings-scenario-artifacts",
				),
				transcript,
				evidence_bundle: bundle,
			});
			expect(readFileSync(artifact.path, "utf8")).toContain(
				'"scenario_artifact_schema_version": 1',
			);
			expect(bundle).toMatchObject({
				schema_version: 1,
				scenario_id: "java_http_server_managed_async_gate",
				records: {
					tool_invocations: [
						expect.objectContaining({ tool_id: "tool:shell.exec" }),
					],
					workspace_artifacts: [
						expect.objectContaining({ path: "SimpleHttpServer.java" }),
					],
				},
			});
		} finally {
			await cleanupSessionShellProcesses(context).catch(() => undefined);
		}
	});
});

function buildManagedAsyncJavaGraph(input: {
	port: number;
	projectRoot: string;
}) {
	return createGraphFixtureBuilder()
		.start("start")
		.toolNode("serve_and_probe", {
			label: "Write, compile, serve and probe",
			tool_name: "tool:shell.exec",
			input: {
				command: javaHttpServerShellCommand(input.port),
				cwd: input.projectRoot,
				mode: "foreground",
				timeout_ms: 30_000,
			},
		})
		.end("end")
		.edge("e_start_serve", "start", "serve_and_probe")
		.edge("e_serve_end", "serve_and_probe", "end")
		.build();
}

function flowRunIdFromRun(body: unknown): string {
	const result = body as {
		status?: string;
		target_ref?: { kind?: string; flow_run_id?: unknown };
	};
	if (result.status !== "accepted" || result.target_ref?.kind !== "flow_run") {
		throw new Error("Expected GraphVersion run to be accepted.");
	}
	const flowRunId = result.target_ref.flow_run_id;
	if (typeof flowRunId !== "string" || !flowRunId) {
		throw new Error("Expected FlowRun id from GraphVersion run.");
	}
	return flowRunId;
}

function requireToolInvocation(
	rows: Awaited<ReturnType<typeof listToolInvocationsSync>>,
	graphNodeId: string,
) {
	const row = rows.find((item) => item.graph_node_id === graphNodeId);
	if (!row) throw new Error(`Expected ToolInvocation for ${graphNodeId}.`);
	return row;
}
