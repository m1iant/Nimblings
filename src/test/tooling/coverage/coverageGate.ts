import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	classifySourceArtifact,
	COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	inventoryProductionSourceFiles,
	normalizeSourceArtifactPath,
} from "../audit/sourceArtifactRole";

export type CoverageMetricName = "lines" | "functions";

export type CoverageThresholds = Record<CoverageMetricName, number>;

export type CoverageMetricSummary = {
	total: number;
	covered: number;
	pct: number;
	skipped?: number;
};

export type CoverageFileSummary = Record<
	CoverageMetricName,
	CoverageMetricSummary
>;

export type CoverageSummaryJson = {
	total: CoverageFileSummary;
	[file: string]: CoverageFileSummary;
};

type IstanbulLocation = {
	start: { line: number; column: number };
	end: { line: number; column: number };
};

export type IstanbulCoverageFile = {
	path?: string;
	statementMap: Record<string, IstanbulLocation>;
	fnMap: Record<
		string,
		{
			name?: string;
			decl?: IstanbulLocation;
			loc?: IstanbulLocation;
		}
	>;
	branchMap: Record<
		string,
		{
			type?: string;
			loc?: IstanbulLocation;
			locations?: IstanbulLocation[];
		}
	>;
	s: Record<string, number>;
	f: Record<string, number>;
	b: Record<string, number[]>;
};

export type CoverageFinalJson = Record<string, IstanbulCoverageFile>;

export type ComponentCoverageResult = {
	component: string;
	file_count: number;
	metrics: CoverageThresholds;
	thresholds?: CoverageThresholds;
};

export type CoverageFileGap = {
	file: string;
	fully_uncovered: boolean;
	uncovered_functions: Array<{ name: string; line: number }>;
	uncovered_lines: number[];
};

export type CoverageGateViolation = {
	scope:
		| "report"
		| "source_inventory"
		| "component_registry"
		| "global"
		| "component"
		| "graph_adjacency"
		| "storage_source_of_truth";
	component?: string;
	metric?: CoverageMetricName;
	actual?: number;
	required?: number;
	message: string;
};

export type CoverageGateResult = {
	ok: boolean;
	report: {
		expected_production_file_count: number;
		summary_file_count: number;
		final_file_count: number;
		missing_summary_files: string[];
		missing_final_files: string[];
		unexpected_summary_files: string[];
		unexpected_final_files: string[];
		contaminated_files: string[];
	};
	global: ComponentCoverageResult;
	components: ComponentCoverageResult[];
	fully_uncovered_files: string[];
	gaps: CoverageFileGap[];
	graph_adjacency: {
		ok: boolean;
		test_file: string;
		required_markers: string[];
		missing_markers: string[];
	};
	storage_source_of_truth: {
		ok: boolean;
		files: Array<{
			test_file: string;
			required_markers: string[];
			missing_markers: string[];
		}>;
	};
	violations: CoverageGateViolation[];
};

export type CoverageGateInput = {
	root_dir?: string;
	coverage_summary_path?: string;
	coverage_final_path?: string;
	graph_adjacency_test_file?: string;
	component_thresholds?: Record<string, CoverageThresholds>;
	global_thresholds?: CoverageThresholds;
};

const METRICS: CoverageMetricName[] = ["lines", "functions"];

export const NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS: CoverageThresholds = {
	lines: 86,
	functions: 91,
};

/** Existing ratchets are preserved. New component ratchets are added only after
 * the report-only baseline is captured during TEST-COVERAGE-GATE-001. */
export const NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS: Record<
	string,
	CoverageThresholds
> = {
	agents: { lines: 78, functions: 72 },
	server: { lines: 89, functions: 93 },
	blocks: { lines: 75, functions: 100 },
	config: { lines: 82, functions: 86 },
	"turnLoop": { lines: 85, functions: 94 },
	core: { lines: 91, functions: 84 },
	execution: { lines: 87, functions: 96 },
	graph: { lines: 88, functions: 90 },
	"graphCanvas": {
		lines: 95,
		functions: 98,
	},
	"abilityPolicy": { lines: 76, functions: 88 },
	guards: { lines: 76, functions: 88 },
	introspection: { lines: 58, functions: 100 },
	"modelContext": { lines: 93, functions: 91 },
	mcp: { lines: 82, functions: 86 },
	model: { lines: 87, functions: 93 },
	"codexAccount": {
		lines: 80,
		functions: 90,
	},
	launcher: { lines: 0, functions: 0 },
	skills: { lines: 80, functions: 84 },
	storage: { lines: 92, functions: 96 },
	tools: { lines: 87, functions: 91 },
	"typescriptExecution": { lines: 77, functions: 83 },
	webUI: { lines: 50, functions: 48 },
};

export const NIMBLINGS_GRAPH_ADJACENCY_REQUIRED_MARKERS = [
	"topologyMatrixCases",
	"matrixNodeKinds",
	"valid linear control chain covers StartNode -> AINode -> EndNode",
	"valid DecisionNode control fan-out covers case and default branches",
	"valid wait-only dependency fan-out covers multiple successors",
	"valid data fan-in preserves named producer dependencies",
	"valid wait-only fan-in gates a ToolNode without data input",
	"valid bounded DecisionNode retry loop has a visible exit",
	"invalid self-loop is rejected before adjacency can imply a successor",
	"invalid dependency cycle is rejected even when isolated from the terminal path",
	"invalid mixed incoming edge kinds are rejected",
	"invalid mixed outgoing edge kinds are rejected",
	"valid productive Control edge into OutputNode",
	"invalid EndNode predecessor and StartNode successor pairs are rejected by degree rules",
] as const;

export const NIMBLINGS_STORAGE_SOURCE_OF_TRUTH_REQUIRED_MARKERS = [
	{
		test_file: "src/test/cases/unit/bun/storage/coreRuns.test.ts",
		required_markers: [
			"publishes Graph, Snapshot and Flow lifecycle facts through their exact owners",
			"keeps current Command idempotency independent of the Event history",
			"does not expose retired projection rebuild or Event mutation as current core authority",
			"createGraphWithSnapshot",
			"createFlowRun",
			"markFlowRunRunning",
			"terminalizeFlowRun",
			"submitCommand",
			'expect(storage).not.toHaveProperty("rebuildProjections")',
		],
	},
	{
		test_file:
			"src/test/cases/unit/bun/storage/aiNodeUserMessageQueue.test.ts",
		required_markers: [
			"uses normalized AINode Commands and Conversation transcript across apply, cancel, and physical reopen",
			"readConversationTranscriptPage",
			"reopenTempSessionDb",
		],
	},
] as const;

const DEFAULT_COVERAGE_DIRECTORY = "coverage/nimblings";
const DEFAULT_COVERAGE_SUMMARY_PATH = `${DEFAULT_COVERAGE_DIRECTORY}/coverage-summary.json`;
const DEFAULT_COVERAGE_FINAL_PATH = `${DEFAULT_COVERAGE_DIRECTORY}/coverage-final.json`;
const DEFAULT_GRAPH_ADJACENCY_TEST_FILE =
	"src/test/cases/unit/bun/graph/graph.test.ts";

export function evaluateNimblingsCoverageGate(
	input: CoverageGateInput = {},
): CoverageGateResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const summaryPath = resolve(
		rootDir,
		input.coverage_summary_path ?? DEFAULT_COVERAGE_SUMMARY_PATH,
	);
	const finalPath = resolve(
		rootDir,
		input.coverage_final_path ?? DEFAULT_COVERAGE_FINAL_PATH,
	);
	const thresholds =
		input.component_thresholds ?? NIMBLINGS_COVERAGE_COMPONENT_THRESHOLDS;
	const globalThresholds =
		input.global_thresholds ?? NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS;
	const summary = readJsonFile<CoverageSummaryJson>(summaryPath, "summary");
	const final = readJsonFile<CoverageFinalJson>(finalPath, "full JSON");
	const expectedFiles = inventoryProductionSourceFiles({
		root_dir: rootDir,
		extensions: COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	});
	const expected = new Set(expectedFiles);
	const summaryEntries = normalizeSummaryEntries(rootDir, summary);
	const finalEntries = normalizeFinalEntries(rootDir, final);
	const summaryFiles = new Set(summaryEntries.keys());
	const finalFiles = new Set(finalEntries.keys());
	const missingSummaryFiles = difference(expected, summaryFiles);
	const missingFinalFiles = difference(expected, finalFiles);
	const unexpectedSummaryFiles = difference(summaryFiles, expected);
	const unexpectedFinalFiles = difference(finalFiles, expected);
	const contaminatedFiles = [
		...new Set([...unexpectedSummaryFiles, ...unexpectedFinalFiles]),
	]
		.filter(
			(file) =>
				file.startsWith("src/") &&
				classifySourceArtifact(file) !== "production",
		)
		.sort();
	const reportViolations = validateCoverageReports({
		summary,
		summaryEntries,
		finalEntries,
		expectedFiles,
		missingSummaryFiles,
		missingFinalFiles,
		unexpectedSummaryFiles,
		unexpectedFinalFiles,
		contaminatedFiles,
	});
	const currentComponents = componentFileInventory(expectedFiles);
	const globalAggregate = aggregateSummaryMetrics(
		expectedFiles.flatMap((file) => {
			const metrics = summaryEntries.get(file);
			return metrics ? [metrics] : [];
		}),
	);
	const global: ComponentCoverageResult = {
		component: "total",
		file_count: expectedFiles.length,
		metrics: coverageMetrics(globalAggregate),
		thresholds: globalThresholds,
	};
	const components = [...currentComponents]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([component, files]) => ({
			component,
			file_count: files.length,
			metrics: coverageMetrics(
				aggregateSummaryMetrics(
					files.flatMap((file) => {
						const metrics = summaryEntries.get(file);
						return metrics ? [metrics] : [];
					}),
				),
			),
			thresholds: thresholds[component],
		}));
	const componentRegistryViolations = evaluateComponentRegistry(
		currentComponents,
		thresholds,
	);
	const gaps = expectedFiles.map((file) =>
		coverageGapForFile(file, summaryEntries.get(file), finalEntries.get(file)),
	);
	const fullyUncoveredFiles = gaps
		.filter((gap) => gap.fully_uncovered)
		.map((gap) => gap.file);
	const graphAdjacency = evaluateGraphAdjacencyCoverage({
		rootDir,
		testFile:
			input.graph_adjacency_test_file ?? DEFAULT_GRAPH_ADJACENCY_TEST_FILE,
	});
	const storageSourceOfTruth = evaluateStorageSourceOfTruthCoverage(rootDir);
	const violations = [
		...reportViolations,
		...componentRegistryViolations,
		...thresholdViolations("global", global),
		...components.flatMap((component) =>
			component.thresholds ? thresholdViolations("component", component) : [],
		),
		...graphAdjacency.missing_markers.map(
			(marker): CoverageGateViolation => ({
				scope: "graph_adjacency",
				message: `Graph adjacency coverage marker is missing from ${graphAdjacency.test_file}: ${marker}`,
			}),
		),
		...storageSourceOfTruth.files.flatMap((file) =>
			file.missing_markers.map(
				(marker): CoverageGateViolation => ({
					scope: "storage_source_of_truth",
					message: `Storage source-of-truth coverage marker is missing from ${file.test_file}: ${marker}`,
				}),
			),
		),
	];

	return {
		ok: violations.length === 0,
		report: {
			expected_production_file_count: expectedFiles.length,
			summary_file_count: summaryEntries.size,
			final_file_count: finalEntries.size,
			missing_summary_files: missingSummaryFiles,
			missing_final_files: missingFinalFiles,
			unexpected_summary_files: unexpectedSummaryFiles,
			unexpected_final_files: unexpectedFinalFiles,
			contaminated_files: contaminatedFiles,
		},
		global,
		components,
		fully_uncovered_files: fullyUncoveredFiles,
		gaps,
		graph_adjacency: graphAdjacency,
		storage_source_of_truth: storageSourceOfTruth,
		violations,
	};
}

export function assertNimblingsCoverageGate(input: CoverageGateInput = {}): void {
	const result = evaluateNimblingsCoverageGate(input);
	if (result.ok) return;
	throw new Error(formatCoverageGateViolations(result.violations));
}

export function formatCoverageGateViolations(
	violations: readonly CoverageGateViolation[],
): string {
	return violations.map((violation) => violation.message).join("\n");
}

export function formatCoverageGateReport(result: CoverageGateResult): string {
	const lines = [
		`Coverage gate: ${result.ok ? "PASS" : "FAIL"}`,
		`Production files: ${result.report.expected_production_file_count} expected / ${result.report.summary_file_count} summary / ${result.report.final_file_count} full JSON`,
		`Global: ${formatMetricRow(result.global.metrics)} (required ${formatMetricRow(result.global.thresholds ?? NIMBLINGS_COVERAGE_GLOBAL_THRESHOLDS)})`,
		"Components:",
		...result.components.map(
			(component) =>
				`  ${component.component} (${component.file_count} files): ${formatMetricRow(component.metrics)} (required ${component.thresholds ? formatMetricRow(component.thresholds) : "UNREGISTERED"})`,
		),
		`Fully uncovered production files (${result.fully_uncovered_files.length}):`,
		...result.fully_uncovered_files.map((file) => `  ${file}`),
		"Largest uncovered-function gaps:",
		...rankCoverageGaps(result.gaps, "functions")
			.slice(0, 25)
			.map(
				(gap) =>
					`  ${gap.file}: ${gap.uncovered_functions.length} functions (${gap.uncovered_functions.map((entry) => `${entry.name}@${entry.line}`).join(", ") || "none"})`,
			),
		"Largest uncovered-line gaps:",
		...rankCoverageGaps(result.gaps, "lines")
			.slice(0, 25)
			.map(
				(gap) =>
					`  ${gap.file}: ${gap.uncovered_lines.length} lines (${gap.uncovered_lines.join(", ") || "none"})`,
			),
	];
	if (result.violations.length > 0) {
		lines.push(
			`Violations (${result.violations.length}):`,
			...result.violations.map((violation) => `  ${violation.message}`),
		);
	}
	return lines.join("\n");
}

export function rankCoverageGaps(
	gaps: readonly CoverageFileGap[],
	metric: "functions" | "lines",
): CoverageFileGap[] {
	const count = (gap: CoverageFileGap) => {
		if (metric === "functions") return gap.uncovered_functions.length;
		return gap.uncovered_lines.length;
	};
	return [...gaps]
		.filter((gap) => count(gap) > 0)
		.sort(
			(left, right) =>
				count(right) - count(left) || left.file.localeCompare(right.file),
		);
}

function readJsonFile<T>(path: string, kind: string): T {
	if (!existsSync(path)) {
		throw new Error(`Coverage ${kind} not found at ${path}.`);
	}
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		throw new Error(
			`Coverage ${kind} at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function normalizeSummaryEntries(
	rootDir: string,
	summary: CoverageSummaryJson,
): Map<string, CoverageFileSummary> {
	const entries = new Map<string, CoverageFileSummary>();
	for (const [file, metrics] of Object.entries(summary ?? {})) {
		if (file === "total") continue;
		const normalized = coveragePathToRepository(rootDir, file);
		if (entries.has(normalized)) {
			throw new Error(
				`Coverage summary contains duplicate path: ${normalized}`,
			);
		}
		entries.set(normalized, metrics);
	}
	return entries;
}

function normalizeFinalEntries(
	rootDir: string,
	final: CoverageFinalJson,
): Map<string, IstanbulCoverageFile> {
	const entries = new Map<string, IstanbulCoverageFile>();
	for (const [file, coverage] of Object.entries(final ?? {})) {
		const normalized = coveragePathToRepository(rootDir, coverage.path ?? file);
		if (entries.has(normalized)) {
			throw new Error(
				`Coverage full JSON contains duplicate path: ${normalized}`,
			);
		}
		entries.set(normalized, coverage);
	}
	return entries;
}

function coveragePathToRepository(rootDir: string, file: string): string {
	const absolute = resolve(rootDir, file);
	return normalizeSourceArtifactPath(relative(rootDir, absolute));
}

function validateCoverageReports(input: {
	summary: CoverageSummaryJson;
	summaryEntries: Map<string, CoverageFileSummary>;
	finalEntries: Map<string, IstanbulCoverageFile>;
	expectedFiles: string[];
	missingSummaryFiles: string[];
	missingFinalFiles: string[];
	unexpectedSummaryFiles: string[];
	unexpectedFinalFiles: string[];
	contaminatedFiles: string[];
}): CoverageGateViolation[] {
	const violations: CoverageGateViolation[] = [];
	if (input.summaryEntries.size === 0) {
		violations.push({ scope: "report", message: "Coverage summary is empty." });
	}
	if (input.finalEntries.size === 0) {
		violations.push({
			scope: "report",
			message: "Coverage full JSON is empty.",
		});
	}
	if (!input.summary?.total) {
		violations.push({
			scope: "report",
			message: "Coverage summary is missing total metrics.",
		});
	}
	for (const [scope, metrics] of [
		["total", input.summary?.total],
		...input.summaryEntries,
	] as Array<[string, CoverageFileSummary | undefined]>) {
		if (!metrics) continue;
		for (const metric of METRICS) {
			const value = metrics[metric];
			if (!isValidMetric(value)) {
				violations.push({
					scope: "report",
					metric,
					message: `Coverage ${scope} ${metric} is invalid or Unknown.`,
				});
			} else if (Math.abs(value.pct - metricPct(value)) > 0.01) {
				violations.push({
					scope: "report",
					metric,
					message: `Coverage ${scope} ${metric} percentage does not match its covered/total counts.`,
				});
			}
		}
	}
	for (const [file, summaryMetrics] of input.summaryEntries) {
		const finalCoverage = input.finalEntries.get(file);
		if (!finalCoverage) continue;
		const finalMetrics = coverageFileSummaryFromFinal(finalCoverage);
		for (const metric of METRICS) {
			if (
				summaryMetrics[metric]?.total !== finalMetrics[metric].total ||
				summaryMetrics[metric]?.covered !== finalMetrics[metric].covered
			) {
				violations.push({
					scope: "report",
					metric,
					message: `Coverage summary/full JSON mismatch for ${file} ${metric}.`,
				});
			}
		}
	}
	for (const file of input.missingSummaryFiles) {
		violations.push({
			scope: "source_inventory",
			message: `Production source is missing from coverage summary: ${file}`,
		});
	}
	for (const file of input.missingFinalFiles) {
		violations.push({
			scope: "source_inventory",
			message: `Production source is missing from coverage full JSON: ${file}`,
		});
	}
	for (const file of input.unexpectedSummaryFiles) {
		violations.push({
			scope: "source_inventory",
			message: `Unexpected source is present in coverage summary: ${file}`,
		});
	}
	for (const file of input.unexpectedFinalFiles) {
		violations.push({
			scope: "source_inventory",
			message: `Unexpected source is present in coverage full JSON: ${file}`,
		});
	}
	for (const file of input.contaminatedFiles) {
		violations.push({
			scope: "source_inventory",
			message: `Test/support source contaminated the production denominator: ${file}`,
		});
	}

	if (input.summary?.total) {
		const aggregate = aggregateSummaryMetrics(
			input.expectedFiles.flatMap((file) => {
				const metrics = input.summaryEntries.get(file);
				return metrics ? [metrics] : [];
			}),
		);
		for (const metric of METRICS) {
			const declared = input.summary.total[metric];
			const actual = aggregate[metric];
			if (
				isValidMetric(declared) &&
				(declared.total !== actual.total || declared.covered !== actual.covered)
			) {
				violations.push({
					scope: "report",
					metric,
					message: `Coverage total ${metric} does not equal the complete production file aggregate.`,
				});
			}
		}
	}
	return violations;
}

function isValidMetric(value: CoverageMetricSummary | undefined): boolean {
	return Boolean(
		value &&
			Number.isFinite(value.total) &&
			Number.isFinite(value.covered) &&
			Number.isFinite(value.pct) &&
			value.total >= 0 &&
			value.covered >= 0 &&
			value.covered <= value.total &&
			value.pct >= 0 &&
			value.pct <= 100,
	);
}

function coverageFileSummaryFromFinal(
	coverage: IstanbulCoverageFile,
): CoverageFileSummary {
	const functionCounts = Object.values(coverage.f ?? {});
	const lineCounts = new Map<number, number>();
	for (const [id, count] of Object.entries(coverage.s ?? {})) {
		const line = coverage.statementMap?.[id]?.start.line;
		if (!line) continue;
		lineCounts.set(line, Math.max(lineCounts.get(line) ?? 0, count));
	}
	return {
		lines: summaryFromCounts([...lineCounts.values()]),
		functions: summaryFromCounts(functionCounts),
	};
}

function summaryFromCounts(counts: readonly number[]): CoverageMetricSummary {
	const total = counts.length;
	const covered = counts.filter(
		(count) => Number.isFinite(count) && count > 0,
	).length;
	return { total, covered, pct: metricPct({ total, covered, pct: 0 }) };
}

function componentFileInventory(
	files: readonly string[],
): Map<string, string[]> {
	const components = new Map<string, string[]>();
	for (const file of files) {
		const component = componentNameForProductionFile(file);
		const componentFiles = components.get(component) ?? [];
		componentFiles.push(file);
		components.set(component, componentFiles);
	}
	return components;
}

export function componentNameForProductionFile(file: string): string {
	const normalized = normalizeSourceArtifactPath(file);
	const match = /^src\/([^/]+)\//.exec(normalized);
	return match?.[1] ?? "captain";
}

function evaluateComponentRegistry(
	components: Map<string, string[]>,
	thresholds: Record<string, CoverageThresholds>,
): CoverageGateViolation[] {
	const violations: CoverageGateViolation[] = [];
	for (const component of [...components.keys()].sort()) {
		if (!thresholds[component]) {
			violations.push({
				scope: "component_registry",
				component,
				message: `Coverage component has production source but no registered threshold: ${component}`,
			});
		}
	}
	for (const component of Object.keys(thresholds).sort()) {
		if (!components.has(component)) {
			violations.push({
				scope: "component_registry",
				component,
				message: `Coverage component threshold is stale because it has no production source: ${component}`,
			});
		}
		for (const metric of METRICS) {
			const value = thresholds[component]?.[metric];
			if (!Number.isFinite(value) || value < 0 || value > 100) {
				violations.push({
					scope: "component_registry",
					component,
					metric,
					message: `Coverage component ${component} has an invalid ${metric} threshold.`,
				});
			}
		}
	}
	return violations;
}

function aggregateSummaryMetrics(
	files: readonly CoverageFileSummary[],
): Record<CoverageMetricName, CoverageMetricSummary> {
	const aggregate = emptyCoverageMetricAggregate();
	for (const file of files) {
		for (const metric of METRICS) {
			aggregate[metric].total += file[metric]?.total ?? 0;
			aggregate[metric].covered += file[metric]?.covered ?? 0;
		}
	}
	return aggregate;
}

function emptyCoverageMetricAggregate(): Record<
	CoverageMetricName,
	CoverageMetricSummary
> {
	return {
		lines: { total: 0, covered: 0, pct: 100 },
		functions: { total: 0, covered: 0, pct: 100 },
	};
}

function coverageMetrics(
	metrics: Record<CoverageMetricName, CoverageMetricSummary>,
): CoverageThresholds {
	return {
		lines: metricPct(metrics.lines),
		functions: metricPct(metrics.functions),
	};
}

function metricPct(metric: CoverageMetricSummary): number {
	if (metric.total === 0) return 100;
	return Math.floor((metric.covered / metric.total) * 10_000) / 100;
}

function thresholdViolations(
	scope: "global" | "component",
	result: ComponentCoverageResult,
): CoverageGateViolation[] {
	if (!result.thresholds) return [];
	return METRICS.flatMap((metric) => {
		const required = result.thresholds?.[metric];
		const actual = result.metrics[metric];
		if (required === undefined || actual + 0.001 >= required) return [];
		const component =
			scope === "component" ? ` component ${result.component}` : "";
		return [
			{
				scope,
				component: result.component,
				metric,
				actual,
				required,
				message: `Coverage${component} ${metric} is ${actual}%, below required ${required}%.`,
			},
		];
	});
}

function coverageGapForFile(
	file: string,
	summary: CoverageFileSummary | undefined,
	coverage: IstanbulCoverageFile | undefined,
): CoverageFileGap {
	if (!coverage) {
		return {
			file,
			fully_uncovered: false,
			uncovered_functions: [],
			uncovered_lines: [],
		};
	}
	const uncoveredFunctions = Object.entries(coverage.f ?? {}).flatMap(
		([id, count]) => {
			if (count > 0) return [];
			const metadata = coverage.fnMap?.[id];
			return [
				{
					name: metadata?.name || `(anonymous:${id})`,
					line: metadata?.decl?.start.line ?? metadata?.loc?.start.line ?? 0,
				},
			];
		},
	);
	const lineCounts = new Map<number, number>();
	for (const [id, count] of Object.entries(coverage.s ?? {})) {
		const line = coverage.statementMap?.[id]?.start.line;
		if (!line) continue;
		lineCounts.set(line, Math.max(lineCounts.get(line) ?? 0, count));
	}
	const uncoveredLines = [...lineCounts]
		.filter(([, count]) => count === 0)
		.map(([line]) => line)
		.sort((left, right) => left - right);
	const fullyUncovered = Boolean(
		summary &&
			METRICS.some((metric) => summary[metric].total > 0) &&
			METRICS.every((metric) => summary[metric].covered === 0),
	);
	return {
		file,
		fully_uncovered: fullyUncovered,
		uncovered_functions: uncoveredFunctions,
		uncovered_lines: uncoveredLines,
	};
}

function difference(left: Set<string>, right: Set<string>): string[] {
	return [...left].filter((entry) => !right.has(entry)).sort();
}

function formatMetricRow(metrics: CoverageThresholds): string {
	return `lines=${metrics.lines}% functions=${metrics.functions}%`;
}

function evaluateGraphAdjacencyCoverage(input: {
	rootDir: string;
	testFile: string;
}): CoverageGateResult["graph_adjacency"] {
	const testFile = normalizeSourceArtifactPath(input.testFile);
	const path = resolve(input.rootDir, testFile);
	const source = existsSync(path) ? readFileSync(path, "utf8") : "";
	const missing = NIMBLINGS_GRAPH_ADJACENCY_REQUIRED_MARKERS.filter(
		(marker) => !source.includes(marker),
	);
	return {
		ok: missing.length === 0,
		test_file: testFile,
		required_markers: [...NIMBLINGS_GRAPH_ADJACENCY_REQUIRED_MARKERS],
		missing_markers: missing,
	};
}

function evaluateStorageSourceOfTruthCoverage(
	rootDir: string,
): CoverageGateResult["storage_source_of_truth"] {
	const files = NIMBLINGS_STORAGE_SOURCE_OF_TRUTH_REQUIRED_MARKERS.map(
		(evidence) => {
			const testFile = normalizeSourceArtifactPath(evidence.test_file);
			const path = resolve(rootDir, testFile);
			const source = existsSync(path) ? readFileSync(path, "utf8") : "";
			const missing = evidence.required_markers.filter(
				(marker) => !source.includes(marker),
			);
			return {
				test_file: testFile,
				required_markers: [...evidence.required_markers],
				missing_markers: missing,
			};
		},
	);
	return {
		ok: files.every((file) => file.missing_markers.length === 0),
		files,
	};
}

if (isCliEntrypoint()) {
	const result = evaluateNimblingsCoverageGate({
		coverage_summary_path: process.argv[2] ?? DEFAULT_COVERAGE_SUMMARY_PATH,
		coverage_final_path: process.argv[3] ?? DEFAULT_COVERAGE_FINAL_PATH,
	});
	console.log(formatCoverageGateReport(result));
	if (!result.ok) process.exitCode = 1;
}

function isCliEntrypoint(): boolean {
	const invokedPath = process.argv[1];
	if (!invokedPath) return false;
	const normalizedInvokedPath = normalizeSourceArtifactPath(
		resolve(invokedPath),
	);
	const normalizedModulePath = normalizeSourceArtifactPath(
		fileURLToPath(import.meta.url),
	);
	return (
		normalizedInvokedPath === normalizedModulePath ||
		normalizedInvokedPath.endsWith("/coverage-gate.ts") ||
		normalizedInvokedPath.endsWith("/coverage-gate.js")
	);
}
