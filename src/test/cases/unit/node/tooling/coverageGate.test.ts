import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	classifyTestExecutionProfile,
	classifySourceArtifact,
	classifyTestSuiteSourceKind,
	COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	evaluateTestLayout,
	inventoryProductionSourceFiles,
	inventoryTestSuites,
} from "../../../../tooling/audit/sourceArtifactRole";
import { scanProductionImportsForTesting } from "../../../../tooling/audit/productionImportScan";
import {
	assertDefaultCoverageProfilesPresent,
	buildNimblingsCoverageTestPortfolio,
	NIMBLINGS_COVERAGE_PROFILES,
	parseCoverageProfileSelection,
} from "../../../../tooling/coverage/coverageTestPortfolio";
import { e2eCoverageVitePlugins } from "../../../../support/coverage/e2eCoverage.support";
import { sortedJson } from "../../../../../core/index";
import { createCoverageMap, type CoverageMapData } from "istanbul-lib-coverage";
import { validateNativeNodeReport } from "../../../../tooling/coverage/nativeCoverage";
import {
	NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS,
	NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS,
	NIMBLINGS_GRAPH_ADJACENCY_REQUIRED_MARKERS,
	NIMBLINGS_STORAGE_SOURCE_OF_TRUTH_REQUIRED_MARKERS,
	evaluateNimblingsCoverageGate,
	type CoverageFileSummary,
	type CoverageFinalJson,
	type CoverageSummaryJson,
	type CoverageThresholds,
	type IstanbulCoverageFile,
} from "../../../../tooling/coverage/coverageGate";

describe("Nimblings coverage gate", () => {
	it("accepts native reports only after all requested tests pass", () => {
		const input = nativeReportFixture();
		expect(Object.keys(validateNativeNodeReport(input))).toEqual([
			"lines",
			"functions",
		]);
		input.tests.testResults[0].assertionResults[0].status = "pending";
		expect(() => validateNativeNodeReport(input)).toThrow("no skips");
	});

	it("rejects stale, missing, duplicate and empty test results", () => {
		for (const mutate of [
			(input: ReturnType<typeof nativeReportFixture>) => {
				input.tests.startTime = 0;
			},
			(input: ReturnType<typeof nativeReportFixture>) => {
				input.tests.testResults = [];
			},
			(input: ReturnType<typeof nativeReportFixture>) => {
				input.tests.testResults.push(input.tests.testResults[0]);
			},
			(input: ReturnType<typeof nativeReportFixture>) => {
				input.tests.testResults[0].assertionResults = [];
			},
		]) {
			const input = nativeReportFixture();
			mutate(input);
			expect(() => validateNativeNodeReport(input)).toThrow(
				"complete passing tests",
			);
		}
	});

	it("rejects incomplete, empty or inconsistent native measurements", () => {
		const missing = nativeReportFixture();
		missing.productionFiles.push("src/other.ts");
		expect(() => validateNativeNodeReport(missing)).toThrow(
			"production inventory",
		);
		const zero = nativeReportFixture(false);
		expect(() => validateNativeNodeReport(zero)).toThrow("positive, valid");
		const mismatch = nativeReportFixture();
		mismatch.summary.total.functions.covered = 0;
		expect(() => validateNativeNodeReport(mismatch)).toThrow(
			"match the measured map",
		);
	});

	it("uses only line and function coverage for acceptance", () => {
		const fixture = createCoverageGateFixture();
		try {
			const reports = completeReports(fixture);
			for (const file of Object.values(reports.final)) {
				for (const id of Object.keys(file.b))
					file.b[id] = file.b[id].map(() => 0);
			}
			writeReports(fixture, reports);
			const result = evaluateNimblingsCoverageGate(fixture);
			expect(result.ok).toBe(true);
			expect(Object.keys(result.global.metrics).sort()).toEqual([
				"functions",
				"lines",
			]);
			expect(Object.keys(NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS).sort()).toEqual([
				"functions",
				"lines",
			]);
		} finally {
			fixture.cleanup();
		}
	});

	it("refuses the old browser transform before starting a server", () => {
		const previous = process.env.NIMBLINGS_E2E_COVERAGE_DIRECTORY;
		try {
			process.env.NIMBLINGS_E2E_COVERAGE_DIRECTORY = tmpdir();
			expect(() => e2eCoverageVitePlugins()).toThrow(
				"source-counter instrumentation was disabled",
			);
		} finally {
			if (previous === undefined)
				delete process.env.NIMBLINGS_E2E_COVERAGE_DIRECTORY;
			else process.env.NIMBLINGS_E2E_COVERAGE_DIRECTORY = previous;
		}
	});

	it("executes application code without source-counter globals", () => {
		expect(sortedJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
		const globals = globalThis as typeof globalThis & {
			__coverage__?: unknown;
			__VITEST_COVERAGE__?: unknown;
		};
		expect(globals.__coverage__).toBeUndefined();
		expect(globals.__VITEST_COVERAGE__).toBeUndefined();
	});

	it("passes complete, numeric, internally consistent coverage", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeCompleteReports(fixture);
			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(true);
			expect(result.report.expected_production_file_count).toBe(
				Object.keys(NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS).length,
			);
			expect(result.report.missing_final_files).toEqual([]);
			expect(result.report.contaminated_files).toEqual([]);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails when one expected production file is missing", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeProductionSource(fixture, "src/core/missing.ts");
			writeCompleteReports(fixture, { omit: ["src/core/missing.ts"] });

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.report.missing_summary_files).toContain(
				"src/core/missing.ts",
			);
			expect(result.report.missing_final_files).toContain(
				"src/core/missing.ts",
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("counts a newly added unexecuted production file at zero", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeProductionSource(fixture, "src/core/unexecuted.ts");
			writeCompleteReports(fixture, {
				uncovered: ["src/core/unexecuted.ts"],
			});

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.report.missing_final_files).toEqual([]);
			expect(result.global.metrics.lines).toBeLessThan(100);
			expect(result.fully_uncovered_files).toContain("src/core/unexecuted.ts");
		} finally {
			fixture.cleanup();
		}
	});

	it("fails when a test or support file contaminates the denominator", () => {
		const fixture = createCoverageGateFixture();
		try {
			const contamination = "src/test/support/coverage-leak.ts";
			writeFixture(
				fixture.rootDir,
				contamination,
				"export const leak = true;\n",
			);
			writeCompleteReports(fixture, { unexpected: [contamination] });

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.report.contaminated_files).toEqual([contamination]);
			expect(result.violations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ scope: "source_inventory" }),
				]),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails closed on an empty summary and full JSON report", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeJson(fixture.summaryPath, {
				total: emptyCoverageFileSummary(),
			});
			writeJson(fixture.finalPath, {});

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.violations.map((violation) => violation.message)).toEqual(
				expect.arrayContaining([
					"Coverage summary is empty.",
					"Coverage full JSON is empty.",
				]),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails when a production component has no registered threshold", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeProductionSource(fixture, "src/new-component/index.ts");
			writeCompleteReports(fixture);

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual(
				expect.objectContaining({
					scope: "component_registry",
					component: "new-component",
				}),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("fails when a registered component has no production source", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeCompleteReports(fixture);
			const componentThresholds = {
				...NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS,
				stale: fullThresholds(),
			};

			const result = evaluateNimblingsCoverageGate({
				...fixture,
				component_thresholds: componentThresholds,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual(
				expect.objectContaining({
					scope: "component_registry",
					component: "stale",
				}),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("rejects Unknown or otherwise invalid percentages", () => {
		const fixture = createCoverageGateFixture();
		try {
			const reports = completeReports(fixture);
			(reports.summary.total.lines as { pct: unknown }).pct = "Unknown";
			writeReports(fixture, reports);

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual(
				expect.objectContaining({ scope: "report", metric: "lines" }),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("rejects a high summary paired with uncovered full JSON", () => {
		const fixture = createCoverageGateFixture();
		try {
			const reports = completeReports(fixture);
			const firstFile = Object.keys(reports.final)[0];
			if (!firstFile) throw new Error("fixture coverage is unexpectedly empty");
			reports.final[firstFile] = istanbulCoverage(false, firstFile);
			writeReports(fixture, reports);

			const result = evaluateNimblingsCoverageGate(fixture);

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual(
				expect.objectContaining({
					scope: "report",
					message: expect.stringContaining("summary/full JSON mismatch"),
				}),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("keeps ordinary test commands on direct Bun with unchanged selection", () => {
		const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
			scripts: Record<string, string>;
		};
		const prefix =
			"sh scripts/with-localhost-no-proxy.sh bun node_modules/vitest/vitest.mjs run --config src/test/tooling/config/vitest.config.ts ";
		const selections = {
			test: "src/test/cases/unit/node src/test/cases/unit/bun src/test/cases/integration/node src/test/cases/integration/process src/test/cases/comprehensive && bun run test:erd",
			"test:full-discovery":
				"src/test/cases --exclude='src/test/cases/replay/**' --exclude='src/test/cases/e2e/**' --exclude='src/test/cases/integration/bun/tooling/databaseErd.test.ts'",
			"test:audit":
				"src/test/cases/unit/bun/tooling/testing.test.ts --fileParallelism=false",
			"test:replay-host":
				"src/test/cases/replay/engine/runtime.test.ts src/test/cases/replay/engine/replayRequestExport.test.ts src/test/cases/replay/engine/flowNoticeAuthoring.test.ts src/test/cases/replay/engine/productHost.test.ts src/test/cases/replay/engine/authorCheckpoint.test.ts --fileParallelism=false --maxWorkers=1",
			"test:unit":
				"src/test/cases/unit/node src/test/cases/unit/bun && bun run test:erd",
			"test:comprehensive":
				"src/test/cases/comprehensive --fileParallelism=false",
			"test:bun": "src/test/cases/unit/bun",
		};
		for (const [name, selection] of Object.entries(selections)) {
			expect(packageJson.scripts[name], name).toBe(prefix + selection);
		}
		expect(packageJson.scripts["test:all"]).toContain("bun run test:replay-unit && bun run test:replay-host");
		for (const [name, command] of Object.entries(packageJson.scripts)) {
			expect(command, name).not.toContain("bunx --bun");
		}
	});

	it("keeps the formal command on Node with exact matching versions", () => {
		const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
			scripts: Record<string, string>;
			devDependencies: Record<string, string>;
		};
		const coverageConfig = readFileSync(
			"src/test/tooling/config/vitest.coverage.config.ts",
			"utf8",
		);
		const ordinaryConfig = readFileSync(
			"src/test/tooling/config/vitest.config.ts",
			"utf8",
		);
		const formalCommand = packageJson.scripts["test:coverage"];
		const reportCommand = packageJson.scripts["test:coverage:report"];
		const smokeCommand = packageJson.scripts["test:coverage:smoke"];

		expect(packageJson.devDependencies.vitest).toBe("4.1.12");
		expect(packageJson.devDependencies["@vitest/coverage-v8"]).toBe("4.1.12");
		expect(packageJson.devDependencies["istanbul-lib-coverage"]).toBe("3.2.2");
		for (const command of [formalCommand, reportCommand, smokeCommand]) {
			expect(command).toContain(" node ");
			expect(command).not.toContain("bunx");
			expect(command).not.toContain("--bun");
		}
		expect(formalCommand).not.toContain("vitest run src");
		expect(coverageConfig).toContain("testTimeout: testTime(15_000)");
		expect(coverageConfig).toContain('provider: "v8"');
		expect(coverageConfig).not.toContain('provider: "istanbul"');
		const smokeConfig = readFileSync(
			"src/test/tooling/config/vitest.coverageSmoke.config.ts",
			"utf8",
		);
		expect(smokeConfig).toContain('provider: "v8"');
		expect(smokeConfig).not.toContain('provider: "istanbul"');
		// Ordinary projects inherit the user-approved defaults; coverage retains
		// its own timeout above and its exact Node/package-version contract.
		expect(ordinaryConfig).toContain("testTimeout: testTime(30_000)");
		expect(ordinaryConfig).toContain("hookTimeout: testTime(60_000)");
	});

	it("shares directory-aware source roles without suffix-only suite guesses", () => {
		expect(
			classifySourceArtifact(
				"src/test/support/harnesses/storageHarness.ts",
			),
		).toBe("test_support");
		expect(() =>
			classifySourceArtifact("src/webUI/invalid-placement.e2e.ts"),
		).toThrow("must live under src/test/cases");
		expect(classifySourceArtifact("src/mcp/fixture-manager.ts")).toBe(
			"production",
		);
		expect(
			classifySourceArtifact("src/tools/builtins/filesystemToolSupport.ts"),
		).toBe("production");
		expect(() =>
			classifySourceArtifact(
				"src/test/tooling/replay/example-harness.support.ts",
			),
		).toThrow("Test support must live under src/test/support");
		expect(() =>
			classifySourceArtifact(
				"src/test/tooling/replay/example-production-fixture.ts",
			),
		).toThrow("Test support must live under src/test/support");
	});

	it("finds an executable suite anywhere outside the declared cases root", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeFixture(
				fixture.rootDir,
				"scripts/undeclared-profile.test.ts",
				"export const misplaced = true;\n",
			);

			const result = evaluateTestLayout({ root_dir: fixture.rootDir });

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual({
				file: "scripts/undeclared-profile.test.ts",
				reason: "Executable test suite must live under src/test/cases/**",
			});
		} finally {
			fixture.cleanup();
		}
	});

	it("rejects non-TypeScript production imports from the test tree", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeFixture(
				fixture.rootDir,
				"src/test/support/non-ts-import-target.cjs",
				"module.exports = true;\n",
			);
			writeFixture(
				fixture.rootDir,
				"src/runtime-entry.cjs",
				'require("./test/support/non-ts-import-target.cjs");\n',
			);

			const result = scanProductionImportsForTesting({
				root_dir: fixture.rootDir,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toContainEqual(
				expect.objectContaining({
					file: "src/runtime-entry.cjs",
					specifier: "./test/support/non-ts-import-target.cjs",
				}),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("excludes generated test output before traversal without exempting similarly named source paths", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeFixture(fixture.rootDir, "src/test/test-results/run/generated.test.ts", "invalid TypeScript fixture");
			symlinkSync("missing-target", join(fixture.rootDir, "src/test/test-results/run/dangling"));
			expect(evaluateTestLayout({ root_dir: fixture.rootDir }).ok).toBe(true);
			expect(inventoryProductionSourceFiles({ root_dir: fixture.rootDir }).some(path => path.includes("test-results"))).toBe(false);
			expect(scanProductionImportsForTesting({ root_dir: fixture.rootDir }).ok).toBe(true);
			writeFixture(fixture.rootDir, "src/test/test-results-other/misplaced.test.ts", "export {};\n");
			expect(evaluateTestLayout({ root_dir: fixture.rootDir }).violations).toContainEqual(expect.objectContaining({
				file: "src/test/test-results-other/misplaced.test.ts",
			}));
		} finally {
			fixture.cleanup();
		}
	});

	it("scans loose tests beside independent reference checkouts", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeFixture(fixture.rootDir, ".tmp/ref-sources/reference/.git/HEAD", "ref: refs/heads/main\n");
			writeFixture(fixture.rootDir, ".tmp/ref-sources/reference/external.test.ts", "export {};");
			expect(evaluateTestLayout({ root_dir: fixture.rootDir }).ok).toBe(true);
			const file = ".tmp/ref-sources/loose/misplaced.test.ts";
			writeFixture(fixture.rootDir, file, "export {};");
			expect(evaluateTestLayout({ root_dir: fixture.rootDir }).violations).toContainEqual(expect.objectContaining({ file }));
		} finally {
			fixture.cleanup();
		}
	});

	it("rejects regular and dangling symbolic links in the active layout", () => {
		const fixture = createCoverageGateFixture();
		try {
			writeFixture(
				fixture.rootDir,
				"src/test/support/real-helper.ts",
				"export const helper = true;\n",
			);
			symlinkSync(
				"real-helper.ts",
				join(fixture.rootDir, "src/test/support/helper-alias.ts"),
			);
			symlinkSync(
				"missing-scenario-root",
				join(fixture.rootDir, "test-scenario-recordings"),
			);

			const result = evaluateTestLayout({ root_dir: fixture.rootDir });

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual(
				expect.arrayContaining([
					{
						file: "src/test/support/helper-alias.ts",
						reason:
							"active repository layout allows only regular files and directories; found symbolic link",
					},
					{
						file: "test-scenario-recordings",
						reason:
							"active repository layout allows only regular files and directories; found symbolic link",
					},
				]),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it("classifies every current suite exactly once and fails a new unknown profile", () => {
		expect(classifySourceArtifact("src/test/scenario-provenance/example-2-art-gallery.json")).toBe("test_data");
		const result = evaluateTestLayout({ root_dir: process.cwd() });
		const suites = inventoryTestSuites({ root_dir: process.cwd() });

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.files_by_role.test_suite).toBe(suites.length);
		for (const count of Object.values(result.files_by_role)) {
			expect(count).toBeGreaterThan(0);
		}
		expect(Object.keys(result.suites_by_profile).sort()).toEqual([
			"bun", "comprehensive", "e2e", "node", "process", "replay",
		]);
		for (const [profile, count] of Object.entries(result.suites_by_profile)) {
			expect(count, profile).toBe(suites.filter((suite) => suite.profile === profile).length);
		}
		expect(() =>
			classifyTestExecutionProfile(
				"src/test/cases/unknown/new-behavior.test.ts",
			),
		).toThrow("exactly one execution profile");
	});

	it("keeps imported case definitions out of direct coverage entry claims", () => {
		const portfolio = buildNimblingsCoverageTestPortfolio(process.cwd());
		const suites = inventoryTestSuites({ root_dir: process.cwd() });
		const decisions = Object.values(portfolio.profiles).flatMap((profile) => profile.decisions);
		expect(decisions.map((decision) => decision.file).sort()).toEqual(suites.map((suite) => suite.file).sort());
		for (const profile of Object.values(portfolio.profiles)) {
			expect(profile.test_files.filter((file) => /\.cases\.[^.]+$/.test(file))).toEqual([]);
			expect(new Set(profile.test_files).size).toBe(profile.test_files.length);
		}
		expect(portfolio.profiles.node.imported_definition_fragments).toEqual([]);
		expect(portfolio.profiles.node.test_files).toContain("src/test/cases/unit/node/turnLoop/modelTurnLoop.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/execution/agentOwnerErrors.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/nodeRunNowCleanup.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/assistantCompletionWhitespace.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/providerDebug.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/reminderCancelHttp.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/execution/agentQuestionnaireBatch.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/turnDriver.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/turnRequestCapture.test.ts");
		expect(portfolio.profiles.bun.test_files).toContain("src/test/cases/unit/bun/server/turnRequestEntryScenes.test.ts");
		expect(portfolio.total_direct_test_file_count).toBe(suites.filter((suite) => suite.source_kind === "direct_entry").length);
		expect(portfolio.total_imported_definition_fragment_count).toBe(suites.filter((suite) => suite.source_kind === "imported_definition_fragment").length);
		expect(portfolio.total_suite_source_count).toBe(suites.length);
		expect(portfolio.bun_erd_validation).toMatchObject({
			file: "src/test/cases/integration/bun/tooling/databaseErd.test.ts",
			action: "validate_separately",
		});
		expect(portfolio.profiles["replay-offline"].decisions.map((decision) => decision.file).sort()).toEqual(
			suites.filter((suite) => suite.profile === "replay").map((suite) => suite.file).sort(),
		);
		expect(portfolio.profiles["replay-offline"].test_files).toEqual(
			expect.arrayContaining([
				"src/test/cases/replay/engine/captainCommand.test.ts",
				"src/test/cases/replay/engine/replayLedger.test.ts",
				"src/test/cases/replay/engine/replayModelProvider.test.ts",
				"src/test/cases/replay/engine/replayWatchTeammates.test.ts",
			]),
		);
		expect(
			portfolio.profiles["replay-offline"].decisions.find((decision) =>
				decision.file.endsWith("scenarioInput.test.ts"),
			),
		).toMatchObject({ action: "execute" });
		expect(
			portfolio.profiles["replay-offline"].decisions.find((decision) =>
				decision.file.endsWith("replayResourceCore.test.ts"),
			)?.reason,
		).toContain(
			"task-owned real local child processes and dynamically allocated 127.0.0.1 listeners",
		);
		expect(
			portfolio.profiles["replay-offline"].decisions.find((decision) =>
				decision.file.endsWith("replayResourceGitWorktree.test.ts"),
			)?.reason,
		).toContain(
			"task-owned temporary repositories and real local Git commands",
		);
		expect(portfolio.formal_replay_exclusions.map((item) => item.file)).toEqual(
			[
				"src/test/cases/replay/engine/asyncDeskRuntime.test.ts",
				"src/test/cases/replay/engine/authorCheckpoint.test.ts",
				"src/test/cases/replay/engine/flowNoticeAuthoring.test.ts",
				"src/test/cases/replay/engine/productHost.test.ts",
				"src/test/cases/replay/engine/replayRequestExport.test.ts",
				"src/test/cases/replay/engine/runtimeExecution.cases.ts",
				"src/test/cases/replay/engine/runtime.test.ts",
			],
		);
		expect(
			portfolio.additional_replay_exclusions.map((item) => item.file),
		).toEqual([
			"src/test/cases/replay/engine/auditFraming.test.ts",
			"src/test/cases/replay/engine/replayResourceSandboxBackend.test.ts",
		]);
		expect(new Set(portfolio.all_replay_exclusions)).toEqual(new Set([
			...portfolio.formal_replay_exclusions,
			...portfolio.additional_replay_exclusions,
		]));
		expect(portfolio.profiles["e2e-general"].test_files).toEqual([
			"src/test/cases/e2e/webUI/attachments.e2e.ts",
			"src/test/cases/e2e/webUI/filePreviewAndAttachmentJump.e2e.ts",
			"src/test/cases/e2e/webUI/realMediaStreamingPreview.e2e.ts",
			"src/test/cases/e2e/webUI/agentTurnSteer.e2e.ts",
			"src/test/cases/e2e/webUI/backgroundRowLayout.e2e.ts",
			"src/test/cases/e2e/webUI/recordingPageIssues.e2e.ts",
			"src/test/cases/e2e/webUI/canvasStatusMarks.e2e.ts",
			"src/test/cases/e2e/webUI/teammateDefinitionPeek.e2e.ts",
			"src/test/cases/e2e/webUI/complexRuntimeBrowser.e2e.ts",
			"src/test/cases/e2e/webUI/conversationFollow.e2e.ts",
			"src/test/cases/e2e/webUI/conversationTurnEnd.e2e.ts",
			"src/test/cases/e2e/webUI/flowRunBlockers.e2e.ts",
			"src/test/cases/e2e/webUI/flowRunPause.e2e.ts",
			"src/test/cases/e2e/webUI/flowReopen.e2e.ts",
			"src/test/cases/e2e/webUI/graphAINodeEditor.e2e.ts",
			"src/test/cases/e2e/webUI/graphFlowCompact.e2e.ts",
			"src/test/cases/e2e/webUI/flowRunBlocking.e2e.ts",
			"src/test/cases/e2e/webUI/folderTransferAndConcurrency.e2e.ts",
			"src/test/cases/e2e/webUI/identityAvatar.e2e.ts",
			"src/test/cases/e2e/webUI/inputVisibility.e2e.ts",
			"src/test/cases/e2e/webUI/liveReconnectTree.e2e.ts",
			"src/test/cases/e2e/webUI/nodeConversationInterrupt.e2e.ts",
			"src/test/cases/e2e/webUI/operationDetailRecovery.e2e.ts",
			"src/test/cases/e2e/webUI/productHostSmoke.e2e.ts",
			"src/test/cases/e2e/webUI/questionnaireInspector.e2e.ts",
			"src/test/cases/e2e/webUI/reopenControls.e2e.ts",
			"src/test/cases/e2e/webUI/reopenReport.e2e.ts",
			"src/test/cases/e2e/webUI/routeLifecycle.e2e.ts",
			"src/test/cases/e2e/webUI/sessionBackground.e2e.ts",
			"src/test/cases/e2e/webUI/sessionStopControls.e2e.ts",
			"src/test/cases/e2e/webUI/shellConsoleOutput.e2e.ts",
			"src/test/cases/e2e/webUI/subgraphCanvas.e2e.ts",
			"src/test/cases/e2e/webUI/toolCallMoveToBackground.e2e.ts",
			"src/test/cases/e2e/webUI/uiAcceptanceTail.e2e.ts",
			"src/test/cases/e2e/webUI/uiControlsTabsSearch.e2e.ts",
			"src/test/cases/e2e/webUI/uiPresentationBatch.e2e.ts",
			"src/test/cases/e2e/webUI/uiStabilization.e2e.ts",
			"src/test/cases/e2e/webUI/uiStatusDelegation.e2e.ts",
			"src/test/cases/e2e/webUI/webui.e2e.ts",
			"src/test/cases/e2e/webUI/lifecycleManagement.e2e.ts",
			"src/test/cases/e2e/webUI/workspaceFiles.e2e.ts",
		]);
		expect(
			classifyTestSuiteSourceKind(
				"src/test/cases/unit/node/example-execution.cases.ts",
			),
		).toBe("imported_definition_fragment");
		expect(
			classifyTestSuiteSourceKind("src/test/cases/unit/node/example.test.ts"),
		).toBe("direct_entry");
	});

	it("parses exact default and selectable coverage profiles fail-closed", () => {
		expect(parseCoverageProfileSelection(["e2e-general"])).toEqual(["e2e-general"]);
		expect(() =>
			assertDefaultCoverageProfilesPresent({
				default_selection: true,
				observed_profiles: NIMBLINGS_COVERAGE_PROFILES.filter(
					(profile) => profile !== "e2e-general",
				),
			}),
		).toThrow("e2e-general");
		expect(parseCoverageProfileSelection([])).toEqual(
			NIMBLINGS_COVERAGE_PROFILES,
		);
		expect(parseCoverageProfileSelection(["node,bun"])).toEqual([
			"node",
			"bun",
		]);
		expect(parseCoverageProfileSelection(["process", "e2e-general"])).toEqual([
			"process",
			"e2e-general",
		]);
		expect(() => parseCoverageProfileSelection(["node,node"])).toThrow(
			"Duplicate coverage profile",
		);
		expect(() => parseCoverageProfileSelection(["node,,bun"])).toThrow(
			"empty profile",
		);
		expect(() => parseCoverageProfileSelection(["formal-replay"])).toThrow(
			"Unknown coverage profile",
		);
		expect(() =>
			assertDefaultCoverageProfilesPresent({
				default_selection: true,
				observed_profiles: ["node", "bun"],
			}),
		).toThrow("missing shards");
		expect(() =>
			assertDefaultCoverageProfilesPresent({
				default_selection: false,
				observed_profiles: ["node", "bun"],
			}),
		).not.toThrow();
	});

});

type Fixture = ReturnType<typeof createCoverageGateFixture>;

function createCoverageGateFixture() {
	const rootDir = mkdtempSync(join(tmpdir(), "nimblings-coverage-gate-"));
	for (const component of Object.keys(NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS)) {
		writeProductionSource({ rootDir }, `src/${component}/index.ts`);
	}
	writeGraphAdjacencyTest(rootDir);
	writeStorageSourceOfTruthTests(rootDir);
	return {
		root_dir: rootDir,
		rootDir,
		coverage_summary_path: "coverage/coverage-summary.json",
		coverage_final_path: "coverage/coverage-final.json",
		graph_adjacency_test_file: "src/test/cases/unit/bun/graph/graph.test.ts",
		summaryPath: join(rootDir, "coverage/coverage-summary.json"),
		finalPath: join(rootDir, "coverage/coverage-final.json"),
		cleanup() {
			removeExactPath(rootDir);
		},
	};
}

function writeCompleteReports(
	fixture: Fixture,
	options: {
		omit?: string[];
		uncovered?: string[];
		unexpected?: string[];
	} = {},
): void {
	writeReports(fixture, completeReports(fixture, options));
}

function completeReports(
	fixture: Fixture,
	options: {
		omit?: string[];
		uncovered?: string[];
		unexpected?: string[];
	} = {},
): { summary: CoverageSummaryJson; final: CoverageFinalJson } {
	const productionFiles = inventoryProductionSourceFiles({
		root_dir: fixture.rootDir,
		extensions: COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	});
	const files = [
		...productionFiles.filter((file) => !options.omit?.includes(file)),
		...(options.unexpected ?? []),
	];
	const fileSummaries = Object.fromEntries(
		files.map((file) => [
			join(fixture.rootDir, file),
			coverageFileSummary(!options.uncovered?.includes(file)),
		]),
	);
	const final = Object.fromEntries(
		files.map((file) => {
			const absoluteFile = join(fixture.rootDir, file);
			return [
				absoluteFile,
				istanbulCoverage(!options.uncovered?.includes(file), absoluteFile),
			];
		}),
	);
	return {
		summary: {
			total: aggregateCoverageFileSummaries(Object.values(fileSummaries)),
			...fileSummaries,
		},
		final,
	};
}

function writeReports(
	fixture: Fixture,
	reports: { summary: CoverageSummaryJson; final: CoverageFinalJson },
): void {
	writeJson(fixture.summaryPath, reports.summary);
	writeJson(fixture.finalPath, reports.final);
}

function writeProductionSource(
	fixture: { rootDir: string },
	file: string,
): void {
	writeFixture(fixture.rootDir, file, "export const covered = true;\n");
}

function writeGraphAdjacencyTest(rootDir: string): void {
	writeFixture(
		rootDir,
		"src/test/cases/unit/bun/graph/graph.test.ts",
		NIMBLINGS_GRAPH_ADJACENCY_REQUIRED_MARKERS.join("\n"),
	);
}

function writeStorageSourceOfTruthTests(rootDir: string): void {
	for (const evidence of NIMBLINGS_STORAGE_SOURCE_OF_TRUTH_REQUIRED_MARKERS) {
		writeFixture(
			rootDir,
			evidence.test_file,
			evidence.required_markers.join("\n"),
		);
	}
}

function writeFixture(
	rootDir: string,
	relativePath: string,
	body: string,
): void {
	const path = join(rootDir, relativePath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body, "utf8");
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
}

function coverageFileSummary(covered: boolean): CoverageFileSummary {
	const metric = { total: 1, covered: covered ? 1 : 0, pct: covered ? 100 : 0 };
	return {
		lines: { ...metric },
		functions: { ...metric },
	};
}

function emptyCoverageFileSummary(): CoverageFileSummary {
	const metric = { total: 0, covered: 0, pct: 100 };
	return {
		lines: { ...metric },
		functions: { ...metric },
	};
}

function aggregateCoverageFileSummaries(
	files: CoverageFileSummary[],
): CoverageFileSummary {
	const result = emptyCoverageFileSummary();
	for (const metric of ["lines", "functions"] as const) {
		result[metric].total = files.reduce(
			(total, file) => total + file[metric].total,
			0,
		);
		result[metric].covered = files.reduce(
			(total, file) => total + file[metric].covered,
			0,
		);
		result[metric].pct = istanbulPercentage(
			result[metric].covered,
			result[metric].total,
		);
	}
	return result;
}

function nativeReportFixture(covered = true) {
	const root = process.cwd();
	const file = join(root, "src/example.ts");
	const coverage = {
		[file]: istanbulCoverage(covered, file),
	} as CoverageMapData;
	return {
		root,
		files: ["src/test/example.test.ts"],
		productionFiles: ["src/example.ts"],
		started: 1,
		tests: {
			success: true,
			startTime: 2,
			numTotalTests: 1,
			numPassedTests: 1,
			numFailedTests: 0,
			numPendingTests: 0,
			numTodoTests: 0,
			numFailedTestSuites: 0,
			numPendingTestSuites: 0,
			testResults: [
				{
					name: join(root, "src/test/example.test.ts"),
					status: "passed",
					assertionResults: [{ status: "passed" }],
				},
			],
		},
		coverage,
		summary: {
			total: createCoverageMap(coverage).getCoverageSummary().toJSON(),
		},
	};
}

function istanbulCoverage(
	covered: boolean,
	absolutePath: string,
): IstanbulCoverageFile {
	const count = covered ? 1 : 0;
	const location = {
		start: { line: 1, column: 0 },
		end: { line: 1, column: 1 },
	};
	return {
		path: absolutePath,
		statementMap: { "0": location },
		fnMap: { "0": { name: "covered", decl: location, loc: location } },
		branchMap: { "0": { type: "if", loc: location, locations: [location] } },
		s: { "0": count },
		f: { "0": count },
		b: { "0": [count] },
	};
}

function istanbulPercentage(covered: number, total: number): number {
	return total === 0 ? 100 : Math.floor((covered / total) * 10_000) / 100;
}

function fullThresholds(): CoverageThresholds {
	return { lines: 100, functions: 100 };
}

function removeExactPath(path: string): void {
	rmSync(path, { recursive: true, force: true });
}

expect(NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS).toEqual({
	lines: 86,
	functions: 91,
});
