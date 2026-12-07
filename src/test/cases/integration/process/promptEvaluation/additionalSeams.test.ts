import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as app from "../../../../../server";
import * as storage from "../../../../../storage";
import {
	RecordedProviderAdapter,
	type ModelProviderAdapter,
	type ModelRequest,
} from "../../../../../model";
import {
	ShellProcessSupervisor,
	type ProcessSupervisorObservedChild,
} from "../../../../../tools/shell/processSupervisor";
import { GraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import {
	createCaptainGraphGeneratorRecording,
	createCaptainGraphGeneratorFollowupRecording,
} from "../../../../support/builders/captainGraphGenerator";
import { getEvaluationCase } from "../../../../tooling/promptEvaluation/caseCatalog";
import {
	createObservedSupervisor,
	observeTypeScriptChildren,
} from "../../../../tooling/promptEvaluation/processObservation";
import {
	confirmAndRunGraph,
	snapshotWorkspace,
} from "../../../../tooling/promptEvaluation/run";
import { probeDataInputContract } from "../../../../tooling/promptEvaluation/guardContract";
import {
	scoreEvaluation,
	type EvaluationEvidence,
} from "../../../../tooling/promptEvaluation/scoring";
import { testTime } from "../../../../support/common/testTime";

describe("additional real evaluation seams (offline model responses only)", () => {
	it.each(["data", "shell", "input"] as const)(
		"runs the actual %s Graph path",
		async (kind) => {
			const root = resolve(
				`artifacts/prompt-evaluation/offline-extra-${kind}-${process.pid}`,
			);
			mkdirSync(root, { recursive: true });
			const workspace = join(root, "workspace");
			mkdirSync(workspace);
			const beforeFiles = snapshotWorkspace(workspace);
			const children = observeTypeScriptChildren(root);
			const shells: ProcessSupervisorObservedChild[] = [];
			const supervisor = createObservedSupervisor(ShellProcessSupervisor, (child) =>
				shells.push(child),
			);
			const { db } = await storage.openSessionDb({
				session_id: `offline_extra_${kind}`,
				project_root: workspace,
				state_dir: join(root, "state"),
			});
			let context: app.AppServerContext | undefined;
			try {
				await app.ensureCaptainSessionFacts(db, undefined, undefined);
				const builder = new GraphFixtureBuilder()
					.start("start_1")
					.outputNode("out_1")
					.end("end_1")
					.edge("finish", "out_1", "end_1");
				if (kind === "data")
					builder
						.typeScriptNode("fork_1", {
							code: 'return JSON.stringify({ left: "left", right: "right" })',
						})
						.typeScriptNode("left_1", {
							code: "return JSON.stringify({left:21})",
						})
						.typeScriptNode("right_1", {
							code: "return JSON.stringify({right:34})",
						})
						.typeScriptNode("join_1", {
							code: "const left = JSON.parse(ctx.inputs.left.text).left; const right = JSON.parse(ctx.inputs.right.text).right; return JSON.stringify({left,right,total:left+right})",
						})
						.edge("s", "start_1", "fork_1")
						.edge("a", "fork_1", "left_1")
						.edge("b", "fork_1", "right_1")
						.edge("e", "join_1", "out_1")
						.edge("l", "left_1", "join_1", { input_name: "left" })
						.edge("r", "right_1", "join_1", { input_name: "right" });
				if (kind === "shell")
					builder
						.shellNode("shell_1", { command: "printf 'shell-node-ok\\n'" })
						.edge("a", "start_1", "shell_1")
						.edge("b", "shell_1", "out_1");
				if (kind === "input")
					builder
						.inputNode("input_1", { prompt: "Enter an integer" })
						.typeScriptNode("double_1", {
							code: 'return JSON.stringify({doubled:Number(JSON.parse(ctx.handoffText ?? "null"))*2})',
						})
						.edge("a", "start_1", "input_1")
						.edge("b", "input_1", "double_1")
						.edge("c", "double_1", "out_1");
				const adapter = new RecordedProviderAdapter({
					id: "recorded",
					recordings: [
						createCaptainGraphGeneratorRecording({
							recordingId: "create",
							requestMatchKey: "create",
							toolCallId: "graph_call",
							graphName: kind,
							executionProfile: {
								rerun: "safe",
								recovery: "restart",
								reason: "Offline product seam",
							},
							draftGraph: builder.build(),
						}),
						createCaptainGraphGeneratorFollowupRecording({
							recordingId: "done",
							requestMatchKey: "done",
							assistantMessage: "Ready",
						}),
					],
				});
				context = app.createProviderBackedCaptainGraphGeneratorAppServerContext({
					sessionId: db.session.session_id,
					projectRoot: workspace,
					db,
					adapter,
					shellSupervisor: supervisor,
					model: { provider_id: "recorded", model_id: "fixture" },
					graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
					recordingRequestMatchKey: (input) =>
						input.toolResultFollowups?.length ? "done" : "create",
				});
				const command = await app.postCaptainUserMessageRoute(
					context,
					{ sessionId: db.session.session_id },
					{
						client_command_id: "create_graph",
						payload: {
							message_text: "Create the test Graph",
							conversation_id: "conversation_captain",
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_captain",
							},
						},
					},
				);
				expect(
					command.body.status,
					JSON.stringify(await storage.listToolInvocationsSync(db)),
				).toBe("completed");
				await confirmAndRunGraph({
					context,
					captainCommand: command,
					app,
					storage,
					deadline: Date.now() + 30_000,
					inputAnswer: kind === "input" ? "23" : undefined,
				});
				const runs = await storage.listFlowRuns(db);
				expect(
					runs[0]?.status,
					JSON.stringify({
						tools: await storage.listToolInvocationsSync(db),
						nodes: runs[0]
							? await storage.listNodeRunsSync(db, runs[0].flow_run_id)
							: [],
					}),
				).toBe("succeeded");
				const outputs = (await storage.listAllOutputNodeEmissions(db)).map(
					(item) => item.output_text.trim(),
				);
				if (kind === "shell") expect(outputs).toEqual(["shell-node-ok"]);
				else
					expect(outputs.map((value) => JSON.parse(value))).toEqual([
						kind === "data"
							? { left: 21, right: 34, total: 55 }
							: { doubled: 46 },
					]);
				const evidence: EvaluationEvidence = {
					answer: "",
					files: snapshotWorkspace(workspace),
					beforeFiles,
					outputs,
					captainCommands: [{ status: command.body.status }],
					graphVersions: await storage.listGraphVersions(db),
					tools: await storage.listToolInvocationsSync(db),
					flowRuns: runs,
					guardChecks: await storage.listGuardChecksSync(db, runs[0]!.flow_run_id),
					typeScriptExecutions: await storage.listTypeScriptExecutionsSync(
						db,
						runs[0]!.flow_run_id,
					),
					nodeResults: await storage.listNodeResultsSync(db, runs[0]!.flow_run_id),
					nodeRuns: await storage.listNodeRunsSync(db, runs[0]!.flow_run_id),
					inputRequests: await storage.listInputRequestsSync(
						db,
						runs[0]!.flow_run_id,
					),
				};
				const entry = getEvaluationCase(
					kind === "data"
						? "graph-data-join"
						: kind === "shell"
							? "graph-shellnode"
							: "graph-input-transform",
				);
				evidence.dataProbeChecks = await probeDataInputContract(
					resolve(import.meta.dirname, "../../../../../.."),
					entry,
					evidence,
				);
				const scored = scoreEvaluation(entry, evidence);
				expect(scored.success, JSON.stringify(scored)).toBe(true);
			} finally {
				await context?.agentRuntime?.stop({ timeoutMs: 5000 });
				for (const child of shells) await child.stop();
				await children.stop();
				process.stdout.write(
					`${JSON.stringify({ kind: `offline_extra_${kind}`, runner_pid: process.pid, owned_root: root, typescript: children.snapshot(), shell_pids: shells.map((child) => child.pid), provider_calls: 0 })}\n`,
				);
				children.restore();
				await storage.closeSessionDb(db);
				rmSync(root, { recursive: true, force: true });
			}
		},
		testTime(60_000),
	);

	it("uses the public threshold to compact actual Captain history and persists a checkpoint without tool calls", async () => {
		const root = resolve(
			`artifacts/prompt-evaluation/offline-compaction-${process.pid}`,
		);
		mkdirSync(root, { recursive: true });
		const { db } = await storage.openSessionDb({
			session_id: "offline_compaction",
			project_root: root,
			state_dir: join(root, "state"),
		});
		let context: app.AppServerContext | undefined;
		try {
			await app.ensureCaptainSessionFacts(db, undefined, undefined);
			const specimen = new RecordedProviderAdapter({
				id: "recorded",
				recordings: [],
			});
			const compactions: ModelRequest[] = [];
			let messages = 0;
			const adapter: ModelProviderAdapter = {
				id: "recorded",
				capabilities: (model) => specimen.capabilities(model),
				async *stream(input) {
					const compacting = input.call_context?.model_call_id.includes(
						"_context_compaction_",
					);
					if (compacting) compactions.push(input.request);
					else messages += 1;
					const text = compacting
						? `Checkpoint from actual history: ${JSON.stringify(input.request.input.filter((item) => item.kind === "history"))}`
						: messages === 1
							? "Recorded"
							: messages === 2
								? "Corrected"
								: JSON.stringify(
										getEvaluationCase("captain-compaction").expectedAnswer,
									);
					yield { kind: "text_delta", text };
					yield { kind: "completed", response: { status: "completed" } };
				},
			};
			const entry = getEvaluationCase("captain-compaction");
			context = app.createProviderBackedCaptainGraphGeneratorAppServerContext({
				sessionId: db.session.session_id,
				projectRoot: root,
				db,
				adapter,
				model: { provider_id: "recorded", model_id: "fixture" },
				graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
				captainContextCompactionThresholdTokens: entry.compactionThresholdTokens,
			});
			for (const [index, prompt] of entry.prompts.entries()) {
				const result = await app.postCaptainUserMessageRoute(
					context,
					{ sessionId: db.session.session_id },
					{
						client_command_id: `captain_${index}`,
						payload: {
							message_text: prompt,
							conversation_id: "conversation_captain",
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_captain",
							},
						},
					},
				);
				expect(result.body.status).toBe("completed");
			}
			expect(compactions.length).toBeGreaterThan(0);
			expect(
				compactions.every((request) => request.tool_choice === "none"),
			).toBe(true);
			const turns = await storage.listConversationTurns(db, {
				conversation_id: "conversation_captain",
			});
			const transcripts = await Promise.all(
				turns.map((turn) =>
					storage.readConversationTurnTranscript(
						db,
						"conversation_captain",
						turn.turn_id,
					),
				),
			);
			const checkpoints = transcripts
				.flatMap((turn) => turn?.produced_items ?? [])
				.filter(
					(item) =>
						(item.json_body as { checkpoint_kind?: string } | undefined)
							?.checkpoint_kind === "contextCheckpoint",
				);
			expect(checkpoints).toHaveLength(compactions.length);
			expect(await storage.listToolInvocationsSync(db)).toHaveLength(0);
			process.stdout.write(
				`${JSON.stringify({ kind: "offline_compaction", runner_pid: process.pid, owned_root: root, checkpoints: checkpoints.length, provider_calls: 0 })}\n`,
			);
		} finally {
			await context?.agentRuntime?.stop({ timeoutMs: 5000 });
			await storage.closeSessionDb(db);
			rmSync(root, { recursive: true, force: true });
		}
	}, testTime(60_000));
});
