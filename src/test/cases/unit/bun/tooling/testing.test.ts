import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileGraph } from "../../../../../graph";
import {
	generateDurableModel,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	closeSessionDb,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	openSessionDb,
	startTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import {
	assertJavaHttpServerScenarioGraphCoverage,
	assertScenarioTranscriptCoverage,
	buildJavaHttpServerScenarioCoverage,
	buildJavaHttpServerScenarioDraftGraph,
	buildJavaHttpServerWrongLoopDraftGraph,
	buildLinearGoldenGraphFixture,
	buildOutputGoldenGraphFixture,
	sortedJsonStringify,
	COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	assertSourceArtifactLineLimitGate,
	createDeterministicClock,
	createDeterministicIdSource,
	createScenarioEvidenceCapture,
	createScenarioRunRecorder,
	evaluateProductionComponentDependencyCycleGate,
	evaluateSourceArtifactLineLimitGate,
	evaluateTestLayout,
	inventoryProductionSourceFiles,
	preflightJavaHttpServerToolchain,
	runJavaHttpServerEvidence,
	scanAppServerOperationDetailBodyFields,
	scanAppServerPublicDtoLocalPathFields,
	scanAppServerPublicDtoRawBodyTextFields,
	scanAppServerPublicDtoRawJsonFields,
	scanAppServerStorageJsonImports,
	scanAppServerSummaryDtoBodyFields,
	scanBrowserRuntimeImports,
	scanProductionImportsForComponentInternalBoundaries,
	scanProductionImportsForWebRender,
	scanProductionImportsForTesting,
	scanSourceArtifactLineCounts,
} from "../../../../support/index";
import {
	captureEchoToolHandler,
	findDuplicateTestTitles,
	readFixture,
	repeatLines,
	captainActor,
} from "../../../../support/testingTestSupport";
import { scanSourcePackageList } from "../../../../tooling/audit/sourcePackageListScan";
import { testTime } from "../../../../support/common/testTime";

describe("testing public API", () => {
	it("builds the Wave 1 linear graph fixture", () => {
		const fixture = buildLinearGoldenGraphFixture();

		expect(fixture.graph.nodes.map((node) => node.kind)).toEqual([
			"StartNode",
			"AINode",
			"EndNode",
		]);
		expect(fixture.graph.edges.map((edge) => edge.kind)).toEqual([
			"execution",
			"execution",
		]);
		expect(fixture.expected.fake_ai_completion_fixture_id).toBe(
			"linear.ai_complete.fake_completion",
		);
	});

	it("builds the Wave 1 output graph fixture with one sequential node-result handoff", () => {
		const fixture = buildOutputGoldenGraphFixture();
		const outputInputs = fixture.graph.edges.filter(
			(edge) => edge.kind === "execution" && edge.to.graph_node_id === "output",
		);

		expect(fixture.graph.nodes.map((node) => node.kind)).toEqual([
			"StartNode",
			"AINode",
			"OutputNode",
			"EndNode",
		]);
		expect(outputInputs).toHaveLength(1);
		expect(outputInputs[0]).toMatchObject({
			from: { graph_node_id: "ai_complete" },
			to: { graph_node_id: "output" },
		});
	});

	it("keeps checked-in golden graph JSON generated from builders", () => {
		expect(readFixture("golden/graphs/baseline/linear.json")).toBe(
			sortedJsonStringify(buildLinearGoldenGraphFixture()),
		);
		expect(readFixture("golden/graphs/baseline/output.json")).toBe(
			sortedJsonStringify(buildOutputGoldenGraphFixture()),
		);
	});

	it("produces deterministic ids and clocks", () => {
		const ids = createDeterministicIdSource("fixture-seed");
		const clock = createDeterministicClock({
			now: "2026-05-16T01:02:03.000Z",
			step_ms: 10,
		});

		expect(ids.next("node_result")).toBe("node_result_453dcbabfa23");
		expect(ids.next("model_call")).toBe("model_call_17bcf5262bd7");
		expect(clock.nowIso()).toBe("2026-05-16T01:02:03.000Z");
		expect(clock.tick()).toBe("2026-05-16T01:02:03.010Z");
	});

	it("records deterministic scenario transcripts with required evidence coverage", async () => {
		const clock = createDeterministicClock({
			now: "2026-05-16T02:00:00.000Z",
			step_ms: 5,
		});
		const recorder = createScenarioRunRecorder({
			scenario_id: "scenario_java_http",
			title: "Java HTTP server headless gate",
			now: () => clock.tick(),
		});

		const previewId = await recorder.runStep({
			step_id: "root.initial_preview",
			label: "Captain prompt creates a graph preview",
			run(step) {
				step.addEvidence({
					kind: "user_prompt",
					summary: "Initial Java HTTP server request",
					ref: { conversation_id: "conversation_captain" },
				});
				step.addEvidence({
					kind: "model_recording",
					summary: "Recorded Captain GraphGenerator response",
					ref: { recording_id: "recording_initial" },
				});
				step.addEvidence({
					kind: "graph_preview",
					summary: "DraftGraph preview",
					ref: { graph_preview_id: "graph_preview_java" },
				});
				return "graph_preview_java";
			},
		});
		expect(previewId).toBe("graph_preview_java");
		recorder.recordStep({
			step_id: "runtime.replay",
			label: "Projection replay remains equivalent",
			evidence: [
				{
					kind: "replay",
					summary: "Append and rebuild states match",
					ref: { replay_label: "java-http-rebuild" },
				},
			],
		});

		const transcript = recorder.complete();
		expect({
			scenario_schema_version: transcript.scenario_schema_version,
			scenario_id: transcript.scenario_id,
			status: transcript.status,
			steps: transcript.steps.map((step) => ({
				step_id: step.step_id,
				status: step.status,
				evidence_kinds: step.evidence.map((evidence) => evidence.kind),
			})),
		}).toEqual({
			scenario_schema_version: 1,
			scenario_id: "scenario_java_http",
			status: "passed",
			steps: [
				{
					step_id: "root.initial_preview",
					status: "passed",
					evidence_kinds: ["user_prompt", "model_recording", "graph_preview"],
				},
				{
					step_id: "runtime.replay",
					status: "passed",
					evidence_kinds: ["replay"],
				},
			],
		});
		expect(() =>
			assertScenarioTranscriptCoverage(transcript, {
				status: "passed",
				required_step_ids: ["root.initial_preview", "runtime.replay"],
				required_evidence_kinds: [
					"user_prompt",
					"model_recording",
					"graph_preview",
					"replay",
				],
				required_step_evidence: {
					"root.initial_preview": ["user_prompt", "model_recording"],
				},
			}),
		).not.toThrow();
		expect(() =>
			assertScenarioTranscriptCoverage(transcript, {
				required_evidence_kinds: ["tool_invocation"],
			}),
		).toThrow("missing evidence kind tool_invocation");
	});

	it("captures failed scenario steps without hiding the original failure", async () => {
		const recorder = createScenarioRunRecorder({
			scenario_id: "scenario_failure",
			now: createDeterministicClock("2026-05-16T03:00:00.000Z").tick,
		});

		await expect(
			recorder.runStep({
				step_id: "tool.compile",
				label: "Compile generated source",
				run(step) {
					step.addEvidence({
						kind: "workspace_artifact",
						summary: "Generated source exists",
						ref: { path: "SimpleHttpServer.java" },
					});
					throw new Error("javac failed");
				},
			}),
		).rejects.toThrow("javac failed");
		expect(recorder.complete()).toMatchObject({
			status: "failed",
			steps: [
				{
					step_id: "tool.compile",
					status: "failed",
					error: { name: "Error", message: "javac failed" },
				},
			],
		});
	});

	it("captures normalized scenario evidence from storage rows and workspace artifacts", async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), "nimblings-evidence-"));
		let db: Awaited<ReturnType<typeof openSessionDb>>["db"] | undefined;
		try {
			writeFileSync(
				join(workspaceDir, "SimpleHttpServer.java"),
				"// run on port 8080\nclass SimpleHttpServer {}\n",
			);
			db = (
				await openSessionDb({
					session_id: "session_evidence_capture",
					project_root: workspaceDir,
				})
			).db;
			const clock = createDeterministicClock({
				now: "2026-05-16T04:00:00.000Z",
				step_ms: 1,
			});
			ensureCaptainActorConversation(db, {
				actor_id: "actor_evidence_capture",
				conversation_id: "conversation_evidence_capture",
				created_at: clock.tick(),
			});
			db.transaction((tx) => {
				appendAcceptedItemInTx(tx, {
					item_id: "item_evidence_capture",
					conversation_id: "conversation_evidence_capture",
					item_kind: "user_input",
					text_body: "Capture current Model and Tool facts.",
					created_at: clock.tick(),
				});
				createTurnInTx(tx, {
					turn_id: "turn_evidence_capture",
					conversation_id: "conversation_evidence_capture",
					input_item_id: "item_evidence_capture",
					actor_id: "actor_evidence_capture",
					created_at: clock.tick(),
				});
			});
			startTurn(db, "turn_evidence_capture", clock.tick());
			await generateDurableModel({
				request: {
					model: { provider_id: "fake", model_id: "deterministic" },
					input: [
						{
							kind: "instruction",
							layer: "base_instructions",
							role_hint: "user",
							text: "Capture current Model facts.",
							priority: 1,
						},
					],
					provenance: {
						session_id: "session_evidence_capture",
						actor_id: "actor_evidence_capture",
						conversation_id: "conversation_evidence_capture",
						turn_id: "turn_evidence_capture",
					},
				},
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "evidence_capture",
							events: [
								{ kind: "text_delta", text: "Evaluation passed." },
								{
									kind: "completed",
									response_patch: { stop_reason: "stop" },
								},
							],
						},
					],
				}),
				persistence: createStorageModelCallPersistence({ db }),
				execution: {
					model_call_id: "model_call_capture",
					operation_id: "model_call_capture",
				},
			});
			const service = createToolInvocationService({
				registry: createToolRegistry([captureEchoToolHandler()]),
				persistence: createStorageToolInvocationPersistence({ db }),
			});
			const result = await service.execute({
				tool_id: "tool:fake.capture_echo",
				input: { text: "compiled on 8080" },
				surface: "test",
				tool_invocation_id: "tool_invocation_capture",
				operation_id: "tool_invocation_capture",
				provenance: {
					session_id: "session_evidence_capture",
					actor_id: "actor_evidence_capture",
					conversation_id: "conversation_evidence_capture",
					turn_id: "turn_evidence_capture",
				},
			});
			expect(result.result.ok).toBe(true);

			const capture = createScenarioEvidenceCapture({
				scenario_id: "scenario_capture",
				db,
				project_root: workspaceDir,
				max_preview_chars: 80,
				normalizations: { "8080": "<port>" },
			});
			const artifact = capture.captureWorkspaceArtifact(
				"SimpleHttpServer.java",
			);
			const modelCall = await capture.captureModelCall("model_call_capture");
			const toolInvocation = await capture.captureToolInvocation(
				"tool_invocation_capture",
			);
			expect(artifact).toMatchObject({
				path: "SimpleHttpServer.java",
				exists: true,
				preview_text: expect.stringContaining("<port>"),
			});
			expect(modelCall).toMatchObject({
				model_call_id: "model_call_capture",
				operation_id: "model_call_capture",
				provider_id: "fake",
				operation_status: "finished",
				outcome: "success",
				response_first_item_id: expect.stringMatching(/^item_/),
			});
			expect(toolInvocation).toMatchObject({
				tool_invocation_id: "tool_invocation_capture",
				operation_id: "tool_invocation_capture",
				tool_id: "tool:fake.capture_echo",
				operation_status: "finished",
				outcome: "success",
				artifact_ids: [expect.stringMatching(/^artifact_/)],
			});
			expect(capture.bundle()).toMatchObject({
				schema_version: 1,
				scenario_id: "scenario_capture",
				records: {
					model_calls: [
						expect.objectContaining({ model_call_id: "model_call_capture" }),
					],
					tool_invocations: [
						expect.objectContaining({
							tool_invocation_id: "tool_invocation_capture",
						}),
					],
					workspace_artifacts: [expect.objectContaining({ exists: true })],
					replay_checks: [],
				},
			});
			expect(() => capture.captureWorkspaceArtifact("../outside.txt")).toThrow(
				"outside project root",
			);
		} finally {
			if (db) await closeSessionDb(db);
			rmSync(workspaceDir, { recursive: true, force: true });
		}
	});

	it("finds no production imports from testing in the current tree", () => {
		const result = scanProductionImportsForTesting({ root_dir: process.cwd() });
		const productionFiles = inventoryProductionSourceFiles({
			root_dir: process.cwd(),
			extensions: COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBe(productionFiles.length);
	});

	it("keeps every active test artifact in one declared layout role", () => {
		const result = evaluateTestLayout({ root_dir: process.cwd() });

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(
			Object.values(result.suites_by_profile).reduce(
				(total, count) => total + count,
				0,
			),
		).toBe(result.files_by_role.test_suite);
	});

	it("finds no production imports from WebUI render dependencies", () => {
		const result = scanProductionImportsForWebRender({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
	});

	it("finds no AppServer public DTO raw JSON fields", () => {
		const result = scanAppServerPublicDtoRawJsonFields({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
		expect(result.scanned_declarations).toBeGreaterThan(0);
	});

	it("detects raw JSON fields in exported AppServer DTO contracts", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-server-dto-"));
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "route-contracts.ts"),
				[
					"export type InternalRow = { result_json?: unknown };",
					"export type CleanDTO = { result: { has_result: boolean } };",
					"export type RawDTO = {",
					"  result_json?: unknown;",
					"  providerResponseJson?: unknown;",
					"  nested?: { raw_draft_graph_json?: unknown };",
					"};",
					"export type RawDetailView = { error_json?: unknown };",
				].join("\n"),
			);

			const result = scanAppServerPublicDtoRawJsonFields({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "RawDTO",
					field_name: "result_json",
					field_path: "result_json",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "RawDTO",
					field_name: "providerResponseJson",
					field_path: "providerResponseJson",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "RawDTO",
					field_name: "raw_draft_graph_json",
					field_path: "nested.raw_draft_graph_json",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "RawDetailView",
					field_name: "error_json",
					field_path: "error_json",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no AppServer storage JSON type imports", () => {
		const result = scanAppServerStorageJsonImports({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
	});

	it("detects AppServer storage JSON type imports", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-server-json-"));
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "detail-dtos.ts"),
				[
					'import type { ConversationRow, JsonValue } from "../storage";',
					'import { type JsonObject as StorageJsonObject } from "../storage";',
					'export type { JsonValue as LeakyJsonValue } from "../storage";',
					'import type { JsonValue as CoreJsonValue } from "../core";',
					"export type CleanDTO = { value?: CoreJsonValue };",
				].join("\n"),
			);

			const result = scanAppServerStorageJsonImports({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/detail-dtos.ts",
					imported_name: "JsonValue",
					specifier: "../storage",
				}),
				expect.objectContaining({
					file: "src/server/detail-dtos.ts",
					imported_name: "JsonObject",
					specifier: "../storage",
				}),
				expect.objectContaining({
					file: "src/server/detail-dtos.ts",
					imported_name: "JsonValue",
					specifier: "../storage",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no AppServer public DTO local path fields", () => {
		const result = scanAppServerPublicDtoLocalPathFields({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
		expect(result.scanned_declarations).toBeGreaterThan(0);
	});

	it("detects local path fields in exported AppServer public DTO contracts", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-server-path-dto-"));
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "route-contracts.ts"),
				[
					"export type InternalInput = { projectRoot?: string };",
					"export type CleanDTO = {",
					"  project_relative_path?: string;",
					"  relative_path?: string;",
					"  has_absolute_path: boolean;",
					"};",
					"export type LeakyDTO = {",
					"  project_root?: string;",
					"  nested?: { cwd?: string; dbPath?: string; source_path?: string };",
					"};",
					"export type LeakyDetailView = { absolutePath?: string; cwd?: string };",
				].join("\n"),
			);

			const result = scanAppServerPublicDtoLocalPathFields({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDTO",
					field_name: "project_root",
					field_path: "project_root",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDTO",
					field_name: "cwd",
					field_path: "nested.cwd",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDTO",
					field_name: "dbPath",
					field_path: "nested.dbPath",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDTO",
					field_name: "source_path",
					field_path: "nested.source_path",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDetailView",
					field_name: "absolutePath",
					field_path: "absolutePath",
				}),
				expect.objectContaining({
					file: "src/server/route-contracts.ts",
					declaration: "LeakyDetailView",
					field_name: "cwd",
					field_path: "cwd",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no AppServer public DTO detail-view raw body fields", () => {
		const result = scanAppServerOperationDetailBodyFields({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
		expect(result.scanned_declarations).toBeGreaterThan(0);
	});

	it("detects raw body fields in exported AppServer public DTO detail-view contracts", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-server-body-dto-"));
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "operation-route-contracts.ts"),
				[
					"export type TeammateDetailDTO = { prompt: string };",
					"export type CleanOperationDetailView = {",
					"  has_prompt: boolean;",
					"  prompt_chars?: number;",
					"  result_summary?: string;",
					"};",
					"export type LeakyToolDetailView = {",
					"  resultText?: string;",
					"};",
					"export type LeakyOperationDetailView = {",
					"  prompt?: string;",
					"  nested?: { answer_text?: string; outputText?: string };",
					"};",
				].join("\n"),
			);

			const result = scanAppServerOperationDetailBodyFields({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/operation-route-contracts.ts",
					declaration: "LeakyToolDetailView",
					field_name: "resultText",
					field_path: "resultText",
				}),
				expect.objectContaining({
					file: "src/server/operation-route-contracts.ts",
					declaration: "LeakyOperationDetailView",
					field_name: "prompt",
					field_path: "prompt",
				}),
				expect.objectContaining({
					file: "src/server/operation-route-contracts.ts",
					declaration: "LeakyOperationDetailView",
					field_name: "answer_text",
					field_path: "nested.answer_text",
				}),
				expect.objectContaining({
					file: "src/server/operation-route-contracts.ts",
					declaration: "LeakyOperationDetailView",
					field_name: "outputText",
					field_path: "nested.outputText",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no AppServer public DTO summary raw body fields", () => {
		const result = scanAppServerSummaryDtoBodyFields({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
		expect(result.scanned_declarations).toBeGreaterThan(0);
	});

	it("detects raw body fields in exported AppServer public DTO summaries", () => {
		const rootDir = mkdtempSync(
			join(tmpdir(), "nimblings-server-summary-body-dto-"),
		);
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "conversation-contracts.ts"),
				[
					"export type GraphPreviewDTO = { prompt_text?: string };",
					"export type CleanSummaryDTO = {",
					"  prompt_preview?: { text: string; truncated: boolean };",
					"  has_feedback: boolean;",
					"};",
					"export type LeakySummaryDTO = {",
					"  prompt_text?: string;",
					"  nested?: { feedback?: string; contentText?: string };",
					"};",
				].join("\n"),
			);

			const result = scanAppServerSummaryDtoBodyFields({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/conversation-contracts.ts",
					declaration: "LeakySummaryDTO",
					field_name: "prompt_text",
					field_path: "prompt_text",
				}),
				expect.objectContaining({
					file: "src/server/conversation-contracts.ts",
					declaration: "LeakySummaryDTO",
					field_name: "feedback",
					field_path: "nested.feedback",
				}),
				expect.objectContaining({
					file: "src/server/conversation-contracts.ts",
					declaration: "LeakySummaryDTO",
					field_name: "contentText",
					field_path: "nested.contentText",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no AppServer public DTO raw body text fields", () => {
		const result = scanAppServerPublicDtoRawBodyTextFields({
			root_dir: process.cwd(),
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
		expect(result.scanned_declarations).toBeGreaterThan(0);
	});

	it("detects raw body text fields in exported AppServer public DTO contracts", () => {
		const rootDir = mkdtempSync(
			join(tmpdir(), "nimblings-server-public-body-dto-"),
		);
		const appServerDir = join(rootDir, "src/server");
		try {
			mkdirSync(appServerDir, { recursive: true });
			writeFileSync(
				join(appServerDir, "graph-preview-contracts.ts"),
				[
					"export type GraphPreviewRoutePayload = { prompt_text?: string };",
					"export type CleanDTO = {",
					"  prompt_preview?: { text: string; truncated: boolean };",
					"  feedback_preview?: { text: string; truncated: boolean };",
					"};",
					"export type GraphPreviewDTO = {",
					"  prompt_text?: string;",
					"  feedback?: string;",
					"  nested?: { contentText?: string; result_text?: string };",
					"};",
				].join("\n"),
			);

			const result = scanAppServerPublicDtoRawBodyTextFields({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/graph-preview-contracts.ts",
					declaration: "GraphPreviewDTO",
					field_name: "prompt_text",
					field_path: "prompt_text",
				}),
				expect.objectContaining({
					file: "src/server/graph-preview-contracts.ts",
					declaration: "GraphPreviewDTO",
					field_name: "feedback",
					field_path: "feedback",
				}),
				expect.objectContaining({
					file: "src/server/graph-preview-contracts.ts",
					declaration: "GraphPreviewDTO",
					field_name: "contentText",
					field_path: "nested.contentText",
				}),
				expect.objectContaining({
					file: "src/server/graph-preview-contracts.ts",
					declaration: "GraphPreviewDTO",
					field_name: "result_text",
					field_path: "nested.result_text",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("keeps exact test titles unique across Nimblings tests", () => {
		const duplicates = findDuplicateTestTitles(join(process.cwd(), "src"));

		expect(duplicates).toEqual([]);
	});

	it("keeps Node builtins out of the WebUI runtime import graph", () => {
		const result = scanBrowserRuntimeImports({ root_dir: process.cwd() });
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
	});

	it("follows browser runtime reexports, side effects and dynamic imports while ignoring type-only edges", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-browser-import-"));
		try {
			mkdirSync(join(rootDir, "src/webUI"), { recursive: true });
			mkdirSync(join(rootDir, "src/shared"), { recursive: true });
			writeFileSync(join(rootDir, "src/shared/server.ts"), 'import { join } from "node:path"; export const value = join("a", "b"); export type T = string;');
			writeFileSync(join(rootDir, "src/shared/index.ts"), 'export { value } from "./server";');
			writeFileSync(join(rootDir, "src/webUI/main.tsx"), [
				'import type { T } from "../shared/server";',
				'import { type T as U } from "../shared/server";',
				'export type { T } from "../shared/server";',
				'export { type T as V } from "../shared/server";',
				'type W = import("../shared/server").T;',
				'// import "node:fs";',
			].join("\n"));
			expect(scanBrowserRuntimeImports({ root_dir: rootDir })).toMatchObject({ ok: true, scanned_files: 1 });
			// Each form must expose the actual transitive Node import, rather than
			// merely banning filenames or checking the entry's direct imports.
			for (const statement of [
				'import { value } from "../shared";',
				'export * from "../shared";',
				'import "../shared";',
				'void import("../shared");',
				'const shared = require("../shared");',
			]) {
				writeFileSync(join(rootDir, "src/webUI/main.tsx"), statement);
				const result = scanBrowserRuntimeImports({ root_dir: rootDir });
				expect(result.violations).toEqual([{
					file: "src/shared/server.ts", line: 1, specifier: "node:path", kind: "node_builtin",
					import_chain: ["src/webUI/main.tsx", "src/shared/index.ts", "src/shared/server.ts", "node:path"],
				}]);
			}
			writeFileSync(join(rootDir, "src/webUI/main.tsx"), 'import "./missing";');
			expect(scanBrowserRuntimeImports({ root_dir: rootDir }).violations).toEqual([
				expect.objectContaining({ kind: "unresolved_source", specifier: "./missing" }),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("finds no production imports from other component internals", () => {
		const result = scanProductionImportsForComponentInternalBoundaries({
			root_dir: process.cwd(),
		});

		expect(result.ok, JSON.stringify(result.violations)).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.scanned_files).toBeGreaterThan(0);
	});

	const FLOW_AND_STORAGE_PACKAGES = [
		{ dir: "flow", entry_points: ["index"] },
		{ dir: "storage", entry_points: ["index"] },
	];

	it("allows production imports through other component public entrypoints", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-component-import-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(join(sourceDir, "flow"), { recursive: true });
			mkdirSync(join(sourceDir, "storage"), { recursive: true });
			writeFileSync(join(sourceDir, "storage/index.ts"), "export {};\n");
			writeFileSync(
				join(sourceDir, "flow/runtime.ts"),
				"import '../storage';\nexport { type Db } from '../storage/index';\n",
			);

			const result = scanProductionImportsForComponentInternalBoundaries({
				root_dir: rootDir,
				packages: FLOW_AND_STORAGE_PACKAGES,
			});

			expect(result.ok).toBe(true);
			expect(result.violations).toEqual([]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("detects production imports from another component's internal files", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-component-import-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(join(sourceDir, "flow"), { recursive: true });
			mkdirSync(join(sourceDir, "storage/repositories"), { recursive: true });
			writeFileSync(join(sourceDir, "storage/index.ts"), "export {};\n");
			writeFileSync(
				join(sourceDir, "storage/repositories/flow.ts"),
				"export const internal = true;\n",
			);
			writeFileSync(
				join(sourceDir, "flow/runtime.ts"),
				"import '../storage/repositories/flow';\nexport const ok = true;\n",
			);

			const result = scanProductionImportsForComponentInternalBoundaries({
				root_dir: rootDir,
				packages: FLOW_AND_STORAGE_PACKAGES,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/flow/runtime.ts",
					line: 1,
					specifier: "../storage/repositories/flow",
					source_component: "flow",
					target_component: "storage",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("keeps production component dependencies acyclic", () => {
		const result = evaluateProductionComponentDependencyCycleGate({
			root_dir: process.cwd(),
		});

		expect(result.ok, JSON.stringify(result.unexpected_cycles)).toBe(true);
		expect(result.truncated).toBe(false);
		expect(result.unexpected_cycles).toEqual([]);
		expect(result.stale_allowed_cycle_keys).toEqual([]);
		expect(result.cycles).toEqual([]);
	});

	it("detects a new production component dependency cycle", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-component-cycle-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(join(sourceDir, "flow"), { recursive: true });
			mkdirSync(join(sourceDir, "storage"), { recursive: true });
			writeFileSync(
				join(sourceDir, "flow/index.ts"),
				"import '../storage';\nexport const flow = true;\n",
			);
			writeFileSync(
				join(sourceDir, "storage/index.ts"),
				"import '../flow';\nexport const storage = true;\n",
			);

			const result = evaluateProductionComponentDependencyCycleGate({
				root_dir: rootDir,
				packages: FLOW_AND_STORAGE_PACKAGES,
			});

			expect(result.ok).toBe(false);
			expect(result.unexpected_cycles).toEqual([
				{
					key: "flow -> storage -> flow",
					components: ["flow", "storage", "flow"],
				},
			]);
			expect(result.stale_allowed_cycle_keys).toEqual([]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("detects stale reviewed component dependency cycle entries", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-component-cycle-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(join(sourceDir, "flow"), { recursive: true });
			mkdirSync(join(sourceDir, "storage"), { recursive: true });
			writeFileSync(
				join(sourceDir, "flow/index.ts"),
				"import '../storage';\nexport const flow = true;\n",
			);
			writeFileSync(join(sourceDir, "storage/index.ts"), "export {};\n");

			const result = evaluateProductionComponentDependencyCycleGate({
				root_dir: rootDir,
				packages: FLOW_AND_STORAGE_PACKAGES,
				allowed_cycle_keys: ["flow -> storage -> flow"],
			});

			expect(result.ok).toBe(false);
			expect(result.unexpected_cycles).toEqual([]);
			expect(result.stale_allowed_cycle_keys).toEqual([
				"flow -> storage -> flow",
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	const withSourceTree = (
		files: Record<string, string>,
		check: (rootDir: string) => void,
	) => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-source-packages-"));
		try {
			for (const [path, content] of Object.entries(files)) {
				mkdirSync(join(rootDir, path, ".."), { recursive: true });
				writeFileSync(join(rootDir, path), content);
			}
			check(rootDir);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	};

	it("keeps the source package list in step with the src directories", () => {
		const result = scanSourcePackageList({ root_dir: process.cwd() });

		expect(result.violations).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.scanned_files).toBeGreaterThan(0);
	});

	it("reports missing, duplicate, unknown and unlisted source package entries", () => {
		withSourceTree(
			{
				"src/flow/index.ts": "export {};\n",
				"src/storage/index.ts": "export {};\n",
				"src/unlisted/thing.ts": "export {};\n",
				"src/unlisted/notes.md": "not source\n",
				"src/empty-assets/logo.svg": "<svg/>\n",
				"src/root-entry.ts": "export {};\n",
				"src/test/support/helper.ts": "export {};\n",
			},
			(rootDir) => {
				const result = scanSourcePackageList({
					root_dir: rootDir,
					packages: [
						{ dir: "flow", entry_points: ["index"], may_import: ["storage", "kernel"] },
						{ dir: "storage", entry_points: ["index"] },
						{ dir: "storage", entry_points: ["index"] },
						{ dir: "gone", entry_points: ["index"] },
						{ dir: "root-entry.ts", entry_points: ["index"] },
					],
				});

				expect(result.ok).toBe(false);
				expect(result.scanned_files).toBe(3);
				expect(result.violations).toEqual([
					{ kind: "duplicate_dir", dir: "storage" },
					{ kind: "missing_dir", dir: "gone" },
					{ kind: "missing_dir", dir: "root-entry.ts" },
					{ kind: "unknown_may_import", dir: "flow", target: "kernel" },
					{ kind: "unlisted_file", file: "src/unlisted/thing.ts" },
				]);
			},
		);
	});

	it("assigns source files to the longest whole-segment package directory", () => {
		withSourceTree(
			{
				"src/runtime/index.ts": "import './flow/inner';\nimport './flow-extra/inner';\n",
				"src/runtime/flow/index.ts": "export {};\n",
				"src/runtime/flow/inner.ts": "import '../index';\nimport '../../graph-focus/inner';\n",
				"src/runtime/flow-extra/inner.ts": "export {};\n",
				"src/graph/index.ts": "import '../graph-focus/inner';\n",
				"src/graph-focus/inner.ts": "export {};\n",
				"src/root-entry.ts": "import './runtime/flow/inner';\n",
			},
			(rootDir) => {
				const packages = [
					{ dir: "runtime", entry_points: ["index"] },
					{ dir: "runtime/flow", entry_points: ["index"] },
					{ dir: "graph", entry_points: ["index"] },
					{ dir: "graph-focus", entry_points: ["index"] },
				];
				const result = scanProductionImportsForComponentInternalBoundaries({
					root_dir: rootDir,
					packages,
				});

				expect(result.scanned_files).toBe(6);
				expect(
					result.violations
						.map((violation) => [
							violation.file,
							violation.specifier,
							violation.source_component,
							violation.target_component,
						])
						.sort(),
				).toEqual([
					["src/graph/index.ts", "../graph-focus/inner", "graph", "graph-focus"],
					["src/runtime/flow/inner.ts", "../../graph-focus/inner", "runtime/flow", "graph-focus"],
					["src/runtime/index.ts", "./flow/inner", "runtime", "runtime/flow"],
				]);
				expect(
					evaluateProductionComponentDependencyCycleGate({
						root_dir: rootDir,
						packages,
					}).cycles,
				).toEqual([
					{
						// normalizeCycle starts at the localeCompare-smallest name, which puts "runtime/flow" first.
						key: "runtime/flow -> runtime -> runtime/flow",
						components: ["runtime/flow", "runtime", "runtime/flow"],
					},
				]);
			},
		);
	});

	it("admits only declared package entry points, including a second entry point", () => {
		withSourceTree(
			{
				"src/server/index.ts": "export {};\n",
				"src/server/contracts/index.ts": "export {};\n",
				"src/server/contracts/private.ts": "export {};\n",
				"src/server/contracts/index-extra.ts": "export {};\n",
				"src/webUI/main.ts": [
					"import '../server';",
					"import '../server/index.ts';",
					"import '../server/contracts';",
					"import '../server/contracts/index';",
					"import '../server/contracts/index.tsx';",
					"import '../server/contracts/private';",
					"import '../server/contracts/index-extra';",
					"",
				].join("\n"),
			},
			(rootDir) => {
				const result = scanProductionImportsForComponentInternalBoundaries({
					root_dir: rootDir,
					packages: [
						{ dir: "server", entry_points: ["index", "contracts/index"] },
						{ dir: "webUI", entry_points: ["index"] },
					],
				});

				expect(result.violations).toEqual([
					expect.objectContaining({ line: 6, specifier: "../server/contracts/private" }),
					expect.objectContaining({ line: 7, specifier: "../server/contracts/index-extra" }),
				]);
				expect(result.violations[0]).not.toHaveProperty("rule");
			},
		);
	});

	it("reports may_import violations even through a public entry point", () => {
		withSourceTree(
			{
				"src/open/index.ts": "import '../model';\nimport '../model-context';\n",
				"src/closed/index.ts": "import './local';\nimport '../model';\n",
				"src/closed/local.ts": "export {};\n",
				"src/allowed/index.ts": "import '../model';\nimport '../model-context/inner';\n",
				"src/model/index.ts": "import '../closed';\n",
				"src/model-context/index.ts": "export {};\n",
				"src/model-context/inner.ts": "export {};\n",
			},
			(rootDir) => {
				const result = scanProductionImportsForComponentInternalBoundaries({
					root_dir: rootDir,
					packages: [
						{ dir: "open", entry_points: ["index"] },
						{ dir: "closed", entry_points: ["index"], may_import: [] },
						{ dir: "allowed", entry_points: ["index"], may_import: ["model"] },
						{ dir: "model", entry_points: ["index"] },
						{ dir: "model-context", entry_points: ["index"] },
					],
				});

				expect(
					result.violations
						.map((violation) => [
							violation.file,
							violation.specifier,
							"rule" in violation ? violation.rule : "entry_point",
						])
						.sort(),
				).toEqual([
					["src/allowed/index.ts", "../model-context/inner", "entry_point"],
					["src/allowed/index.ts", "../model-context/inner", "may_import"],
					["src/closed/index.ts", "../model", "may_import"],
				]);
				const cycleGate = evaluateProductionComponentDependencyCycleGate({
					root_dir: rootDir,
					packages: [
						{ dir: "closed", entry_points: ["index"], may_import: [] },
						{ dir: "model", entry_points: ["index"] },
					],
				});
				expect(
					cycleGate.edges.map((edge) => `${edge.source_component} -> ${edge.target_component}`),
				).toEqual(["closed -> model", "model -> closed"]);
				expect(cycleGate.unexpected_cycles).toEqual([
					{ key: "closed -> model -> closed", components: ["closed", "model", "closed"] },
				]);
			},
		);
	});

	it("enforces declared internal layer direction inside a package", () => {
		withSourceTree(
			{
				"src/storage/index.ts": "import './read/a';\n",
				"src/storage/read/a.ts": "import './b';\nimport '../sqlite/conn';\nimport '../schema/s';\n",
				"src/storage/read/b.ts": "export {};\n",
				"src/storage/commands/c.ts": "import '../read/a';\nimport '../sqlite/conn';\n",
				"src/storage/sqlite/conn.ts": "import '../read/b';\nimport '../schema/s';\nimport '../loose/x';\n",
				"src/storage/schema/s.ts": "import '../sqlite/conn';\n",
				"src/storage/loose/x.ts": "import '../read/a';\n",
			},
			(rootDir) => {
				const result = scanProductionImportsForComponentInternalBoundaries({
					root_dir: rootDir,
					packages: [
						{
							dir: "storage",
							entry_points: ["index"],
							internal_layers: [["read", "commands"], ["sqlite", "schema"]],
						},
					],
				});

				expect(
					result.violations
						.map((violation) =>
							"rule" in violation && violation.rule === "internal_layer"
								? [violation.file, violation.source_layer, violation.target_layer]
								: ["unexpected", violation.file, violation.specifier],
						)
						.sort(),
				).toEqual([
					["src/storage/commands/c.ts", "commands", "read"],
					["src/storage/schema/s.ts", "schema", "sqlite"],
					["src/storage/sqlite/conn.ts", "sqlite", "read"],
					["src/storage/sqlite/conn.ts", "sqlite", "schema"],
				]);
			},
		);
	});

	it("detects WebUI render imports outside the WebUI source root", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-web-render-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(join(sourceDir, "server"), { recursive: true });
			mkdirSync(join(sourceDir, "webUI"), { recursive: true });
			writeFileSync(
				join(sourceDir, "server/page.ts"),
				"import { createRoot } from 'react-dom/client';\nexport const ok = createRoot;\n",
			);
			writeFileSync(
				join(sourceDir, "webUI/app.tsx"),
				"import { createRoot } from 'react-dom/client';\nexport const ok = createRoot;\n",
			);
			writeFileSync(
				join(sourceDir, "server/page.e2e.test.ts"),
				"import { test } from '@playwright/test';\ntest('ok', () => {});\n",
			);

			const result = scanProductionImportsForWebRender({
				root_dir: rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: "src/server/page.ts",
					line: 1,
					specifier: "react-dom/client",
					forbidden_specifier: "react-dom",
				}),
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("enforces Nimblings source artifact line-count limits", () => {
		const result = evaluateSourceArtifactLineLimitGate({
			root_dir: process.cwd(),
		});

		expect(result.hard_violations).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.line_limits.test_support).toEqual({
			recommended_max_lines: 5000,
			hard_max_lines: 8000,
		});
		expect(result.largest_files.some((entry) => entry.file === "total")).toBe(
			false,
		);
	});

	it("reports advisory violations without failing the gate", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-line-advisory-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(sourceDir, { recursive: true });
			writeFileSync(join(sourceDir, "large.ts"), repeatLines(6));

			const result = evaluateSourceArtifactLineLimitGate({
				root_dir: rootDir,
				recommended_max_lines: 5,
				hard_max_lines: 10,
			});

			expect(result.ok).toBe(true);
			expect(result.recommended_violations).toEqual([
				{ file: "src/large.ts", lines: 6 },
			]);
			expect(() =>
				assertSourceArtifactLineLimitGate({
					root_dir: rootDir,
					recommended_max_lines: 5,
					hard_max_lines: 10,
				}),
			).not.toThrow();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("excludes generated source only with a real declared generator", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-line-generated-"));
		const sourceDir = join(rootDir, "src");
		const scriptsDir = join(rootDir, "scripts");
		try {
			mkdirSync(sourceDir, { recursive: true });
			mkdirSync(scriptsDir, { recursive: true });
			writeFileSync(join(scriptsDir, "generate.ts"), "export {};\n");
			writeFileSync(
				join(sourceDir, "valid.ts"),
				`// @generated by scripts/generate.ts\n${repeatLines(12)}`,
			);
			writeFileSync(
				join(sourceDir, "missing-generator.ts"),
				`// @generated by scripts/missing.ts\n${repeatLines(12)}`,
			);
			writeFileSync(join(sourceDir, "missing-marker.ts"), repeatLines(12));

			const result = scanSourceArtifactLineCounts({
				root_dir: rootDir,
				recommended_max_lines: 5,
				hard_max_lines: 10,
			});

			expect(result.excluded_generated_files).toEqual([
				{ file: "src/valid.ts", generator: "scripts/generate.ts" },
			]);
			expect(result.hard_violations.map(({ file }) => file)).toEqual([
				"src/missing-generator.ts",
				"src/missing-marker.ts",
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("counts source artifact lines per file instead of using aggregate totals", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-line-count-"));
		const sourceDir = join(rootDir, "src");
		try {
			mkdirSync(sourceDir, { recursive: true });
			writeFileSync(join(sourceDir, "a.ts"), repeatLines(6));
			writeFileSync(join(sourceDir, "b.ts"), repeatLines(6));

			const result = scanSourceArtifactLineCounts({
				root_dir: rootDir,
				recommended_max_lines: 5,
				hard_max_lines: 10,
			});

			expect(result.scanned_files).toBe(2);
			expect(result.hard_violations).toEqual([]);
			expect(result.recommended_violations).toEqual([
				{ file: "src/a.ts", lines: 6 },
				{ file: "src/b.ts", lines: 6 },
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("preflights Java toolchain before creating Java evidence workspaces", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "nimblings-java-preflight-"));
		const workspaceDir = join(rootDir, "workspace");
		const commands: string[][] = [];
		const commandRunner = async (command: string[]) => {
			commands.push(command);
			if (command[0] === "javac") {
				return {
					command,
					exit_code: null,
					signal: null,
					stdout: "",
					stderr: "spawn javac ENOENT",
				};
			}
			return {
				command,
				exit_code: 0,
				signal: null,
				stdout: "",
				stderr: 'openjdk version "17-test"',
			};
		};
		try {
			await expect(
				preflightJavaHttpServerToolchain({ commandRunner, javaHome: null }),
			).resolves.toMatchObject({
				status: "blocked",
				executables: null,
				blockers: [{ code: "javac_missing" }],
				attempts: [{ source: "path" }],
			});
			await expect(
				runJavaHttpServerEvidence({
					workspaceDir,
					commandRunner,
					javaHome: null,
				}),
			).rejects.toThrow("toolchain preflight blocked: javac_missing");
			expect(existsSync(workspaceDir)).toBe(false);
			expect(commands).toEqual([
				["javac", "-version"],
				["java", "-version"],
				["javac", "-version"],
				["java", "-version"],
			]);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("falls back to JAVA_HOME when PATH Java tools are unavailable", async () => {
		const javaHome = join(tmpdir(), "nimblings-test-jdk");
		const javacFromJavaHome = join(
			javaHome,
			"bin",
			process.platform === "win32" ? "javac.exe" : "javac",
		);
		const javaFromJavaHome = join(
			javaHome,
			"bin",
			process.platform === "win32" ? "java.exe" : "java",
		);
		const commands: string[][] = [];
		const commandRunner = async (command: string[]) => {
			commands.push(command);
			if (command[0] === "javac") {
				return {
					command,
					exit_code: null,
					signal: null,
					stdout: "",
					stderr: "spawn javac ENOENT",
				};
			}
			return {
				command,
				exit_code: 0,
				signal: null,
				stdout: "",
				stderr: 'openjdk version "17-test"',
			};
		};

		await expect(
			preflightJavaHttpServerToolchain({ commandRunner, javaHome }),
		).resolves.toMatchObject({
			status: "ready",
			executables: {
				source: "java_home",
				java_home: javaHome,
				javac: javacFromJavaHome,
				java: javaFromJavaHome,
			},
			commands: {
				javac: { command: [javacFromJavaHome, "-version"], exit_code: 0 },
				java: { command: [javaFromJavaHome, "-version"], exit_code: 0 },
			},
			attempts: [
				{ source: "path", status: "blocked" },
				{ source: "java_home", status: "ready" },
			],
		});
		expect(commands).toEqual([
			["javac", "-version"],
			["java", "-version"],
			[javacFromJavaHome, "-version"],
			[javaFromJavaHome, "-version"],
		]);
	});

	it("runs a real Java HTTP server evidence fixture with compile, probe, request log, and cleanup", async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), "nimblings-java-http-"));
		try {
			const evidence = await runJavaHttpServerEvidence({
				workspaceDir,
				pageText: "Nimblings Java HTTP server evidence",
				timeoutMs: 10_000,
			});
			const selectedToolchain = evidence.toolchain.executables;
			if (selectedToolchain === null) {
				throw new Error("expected Java evidence to select a toolchain");
			}

			expect(existsSync(evidence.cloud_md_path)).toBe(true);
			expect(existsSync(evidence.source_path)).toBe(true);
			expect(existsSync(evidence.class_file_path)).toBe(true);
			expect(readFileSync(evidence.source_path, "utf8")).toContain(
				"HttpServer.create",
			);
			expect(evidence.compile).toMatchObject({
				command: [selectedToolchain.javac, "SimpleHttpServer.java"],
				exit_code: 0,
			});
			expect(evidence.toolchain).toMatchObject({
				status: "ready",
				executables: {
					javac: selectedToolchain.javac,
					java: selectedToolchain.java,
				},
				commands: {
					javac: {
						command: [selectedToolchain.javac, "-version"],
						exit_code: 0,
					},
					java: { command: [selectedToolchain.java, "-version"], exit_code: 0 },
				},
			});
			expect(["path", "java_home"]).toContain(selectedToolchain.source);
			expect(evidence.probe.status_code).toBe(200);
			expect(evidence.probe.body).toContain(
				"Nimblings Java HTTP server evidence",
			);
			expect(evidence.server.stdout).toContain(`READY ${evidence.port}`);
			expect(evidence.server.stdout).toContain("request GET /");
			expect(evidence.server.stopped).toBe(true);
			expect(evidence.server.stop_signal).toBe("SIGTERM");
			expect(evidence.server.stop_command?.command).toEqual([
				"kill",
				"-TERM",
				String(evidence.server.pid),
			]);
			expect(evidence.server.stop_command?.exit_code).toBe(0);
		} finally {
			rmSync(workspaceDir, { recursive: true, force: true });
		}
	}, testTime(15_000));

	it("builds and compiles the Java HTTP server scenario graph with the required repair loop", async () => {
		const graph = buildJavaHttpServerScenarioDraftGraph();

		assertJavaHttpServerScenarioGraphCoverage(graph);
		expect(buildJavaHttpServerScenarioCoverage(graph)).toMatchObject({
			has_bounded_repair_loop: true,
			fail_branch_target: "implementation",
		});
		expect(graph.nodes.map((node) => [node.graph_node_id, node.kind])).toEqual([
			["start", "StartNode"],
			["research", "AINode"],
			["implementation", "AINode"],
			["test", "ShellNode"],
			["test_message", "TypeScriptNode"],
			["evaluation", "AINode"],
			["decision", "DecisionNode"],
			["end", "EndNode"],
		]);

		const compiled = await compileGraph({
			draft: graph,
			actor: captainActor,
			projectRoot: process.cwd(),
		});
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) return;
		expect(
			compiled.compiled.edges
				.filter((edge) => edge.from.graph_node_id === "decision")
				.map((edge) => edge.edge_id),
		).toEqual(["e_decision_end", "e_decision_repair"]);
	});

	it("rejects the Java HTTP server scenario coverage when the fail branch loops to research", () => {
		const graph = buildJavaHttpServerWrongLoopDraftGraph();

		expect(() => assertJavaHttpServerScenarioGraphCoverage(graph)).toThrow(
			"fail branch must return to implementation",
		);
		expect(buildJavaHttpServerScenarioCoverage(graph)).toMatchObject({
			has_bounded_repair_loop: false,
			fail_branch_target: "research",
		});
	});
});
