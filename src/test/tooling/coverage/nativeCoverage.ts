import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import coverageLibrary, { type CoverageMapData } from "istanbul-lib-coverage";

import {
	COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	inventoryProductionSourceFiles,
} from "../audit/sourceArtifactRole";
import {
	parseCoverageProfileSelection,
	validateNimblingsCoverageTestPortfolio,
} from "./coverageTestPortfolio";
import { NATIVE_COVERAGE_LIMITATION } from "./nativeCoveragePolicy";

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	await main();
}

async function main(): Promise<void> {
	const args = process.argv.slice(2).filter((value) => value !== "--");
	const mode = args.shift();
	if (mode === "--help") {
		console.log(
			`${NATIVE_COVERAGE_LIMITATION}\nAvailable: --report-only --profiles=node (Vitest V8, explicitly partial).`,
		);
		return;
	}
	if (mode !== "--gate" && mode !== "--report-only") {
		throw new Error("Expected --gate or --report-only.");
	}
	const values = args.map((arg) => {
		if (!arg.startsWith("--profiles=")) {
			throw new Error(`Unknown coverage argument: ${arg}`);
		}
		return arg.slice("--profiles=".length);
	});
	const profiles = parseCoverageProfileSelection(values);
	if (
		mode !== "--report-only" ||
		profiles.length !== 1 ||
		profiles[0] !== "node"
	) {
		console.error(NATIVE_COVERAGE_LIMITATION);
		console.error(
			"Use bun run test:coverage:node for a partial native report.",
		);
		process.exitCode = 1;
		return;
	}
	if (!process.versions.v8 || process.versions.bun) {
		throw new Error("The native Node profile must execute under Node/V8.");
	}
	const root = process.cwd();
	const files =
		validateNimblingsCoverageTestPortfolio(root).profiles.node.test_files;
	const productionFiles = inventoryProductionSourceFiles({
		root_dir: root,
		extensions: COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	});
	const outputRoot = resolve(
		root,
		process.env.NIMBLINGS_COVERAGE_DIRECTORY ?? "coverage/native-node",
	);
	mkdirSync(outputRoot, { recursive: true });
	// Each attempt owns fresh output; an old successful report cannot be reused.
	const directory = mkdtempSync(resolve(outputRoot, "run-"));
	const started = Date.now();
	console.log(
		`Native V8: ${files.length} Node suites; ${productionFiles.length} production files. This is a partial Node report, not full-project coverage.`,
	);
	const command = [
		resolve(root, "node_modules/vitest/vitest.mjs"),
		"run",
		"--config",
		"src/test/tooling/config/vitest.coverage.config.ts",
		...files,
		"--reporter=default",
		"--reporter=json",
		`--outputFile=${resolve(directory, "test-results.json")}`,
	];
	const exitCode = await new Promise<number>((resolveExit, reject) => {
		const child = spawn(process.execPath, command, {
			cwd: root,
			stdio: "inherit",
			env: { ...process.env, NIMBLINGS_COVERAGE_DIRECTORY: directory },
		});
		console.log(`Native Node runner PID: ${child.pid}`);
		const interrupt = () => child.kill("SIGINT");
		const terminate = () => child.kill("SIGTERM");
		process.once("SIGINT", interrupt);
		process.once("SIGTERM", terminate);
		child.once("error", reject);
		child.once("close", (code) => {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", terminate);
			resolveExit(code ?? 1);
		});
	});
	let reportComplete = false;
	let metrics: unknown = null;
	let validationError: string | null = null;
	if (exitCode === 0) {
		try {
			metrics = validateNativeNodeReport({
				root,
				files,
				productionFiles,
				started,
				tests: JSON.parse(
					readFileSync(resolve(directory, "test-results.json"), "utf8"),
				),
				coverage: JSON.parse(
					readFileSync(resolve(directory, "coverage-final.json"), "utf8"),
				),
				summary: JSON.parse(
					readFileSync(resolve(directory, "coverage-summary.json"), "utf8"),
				),
			});
			reportComplete = true;
			console.log(
				`Native Node line/function coverage: ${JSON.stringify(metrics)}`,
			);
		} catch (error) {
			validationError = error instanceof Error ? error.message : String(error);
			console.error(validationError);
		}
	}
	writeFileSync(
		resolve(directory, "native-coverage-status.json"),
		`${JSON.stringify(
			{
				provider: "v8",
				source_counter_instrumentation: false,
				scope: "node-only",
				full_project_coverage: false,
				selected_suite_count: files.length,
				production_file_count: productionFiles.length,
				complete_production_inventory: reportComplete,
				all_selected_tests_passed: reportComplete,
				validation_error: validationError,
				metrics,
				exit_code: exitCode,
				wall_seconds: (Date.now() - started) / 1000,
				limitation: NATIVE_COVERAGE_LIMITATION,
			},
			null,
			2,
		)}\n`,
	);
	if (exitCode !== 0 || !reportComplete) {
		console.error("Native Node collection failed; no accepted partial report.");
		process.exitCode = exitCode || 1;
	}
}

/** Validate native observations, never rewrite or execute application source. */
export function validateNativeNodeReport(input: {
	root: string;
	files: string[];
	productionFiles: string[];
	started: number;
	tests: unknown;
	coverage: CoverageMapData;
	summary: unknown;
}) {
	const sameFiles = (expected: string[], actual: string[]) => {
		const normalize = (paths: string[]) =>
			paths.map((path) => resolve(input.root, path)).sort();
		return (
			expected.length > 0 &&
			new Set(normalize(actual)).size === actual.length &&
			JSON.stringify(normalize(expected)) === JSON.stringify(normalize(actual))
		);
	};
	const tests = input.tests as {
		success: boolean;
		startTime: number;
		numTotalTests: number;
		numPassedTests: number;
		numFailedTests: number;
		numPendingTests: number;
		numTodoTests: number;
		numFailedTestSuites: number;
		numPendingTestSuites: number;
		testResults: {
			name: string;
			status: string;
			assertionResults: { status: string }[];
		}[];
	};
	if (
		!tests ||
		tests.success !== true ||
		!Number.isFinite(tests.startTime) ||
		tests.startTime < input.started ||
		!Array.isArray(tests.testResults) ||
		!sameFiles(
			input.files,
			tests.testResults.map((file) => file.name),
		) ||
		[
			tests.numFailedTests,
			tests.numPendingTests,
			tests.numTodoTests,
			tests.numFailedTestSuites,
			tests.numPendingTestSuites,
		].some((count) => count !== 0) ||
		!Number.isInteger(tests.numTotalTests) ||
		tests.numTotalTests <= 0 ||
		tests.numTotalTests !== tests.numPassedTests ||
		tests.testResults.some(
			(file) =>
				file.status !== "passed" ||
				!Array.isArray(file.assertionResults) ||
				file.assertionResults.length === 0 ||
				file.assertionResults.some((test) => test.status !== "passed"),
		) ||
		tests.testResults.reduce(
			(sum, file) => sum + file.assertionResults.length,
			0,
		) !== tests.numTotalTests
	) {
		throw new Error(
			"Native Node report requires fresh, complete passing tests with no skips.",
		);
	}
	if (!sameFiles(input.productionFiles, Object.keys(input.coverage))) {
		throw new Error(
			"Native Node report is missing the exact production inventory.",
		);
	}
	const actual = coverageLibrary
		.createCoverageMap(input.coverage)
		.getCoverageSummary();
	const summary = input.summary as { total: typeof actual };
	for (const metric of ["lines", "functions"] as const) {
		const measured = actual[metric];
		if (
			!Number.isInteger(measured.total) ||
			measured.total <= 0 ||
			!Number.isInteger(measured.covered) ||
			measured.covered <= 0 ||
			measured.covered > measured.total ||
			typeof measured.pct !== "number" ||
			!Number.isFinite(measured.pct) ||
			measured.pct < 0 ||
			measured.pct > 100 ||
			!summary?.total?.[metric] ||
			(["total", "covered", "skipped", "pct"] as const).some(
				(key) => summary.total[metric][key] !== measured[key],
			)
		) {
			throw new Error(
				`Native Node ${metric} coverage must be positive, valid and match the measured map.`,
			);
		}
	}
	return { lines: actual.lines, functions: actual.functions };
}
