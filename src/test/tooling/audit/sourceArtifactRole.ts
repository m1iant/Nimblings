import { type Dirent, existsSync, lstatSync, readdirSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

export const TEST_ROOT = "src/test";
export const TEST_CASES_ROOT = `${TEST_ROOT}/cases`;
export const TEST_DATA_ROOT = `${TEST_ROOT}/data`;
export const TEST_SUPPORT_ROOT = `${TEST_ROOT}/support`;
export const TEST_TOOLING_ROOT = `${TEST_ROOT}/tooling`;

export const DEFAULT_SOURCE_ARTIFACT_EXTENSIONS = [
	".cjs",
	".cts",
	".js",
	".jsx",
	".mjs",
	".mts",
	".sh",
	".ts",
	".tsx",
] as const;

export const COVERAGE_SOURCE_ARTIFACT_EXTENSIONS = [
	".cjs",
	".cts",
	".js",
	".jsx",
	".mjs",
	".mts",
	".ts",
	".tsx",
] as const;

export type SourceArtifactRole =
	| "production"
	| "test_suite"
	| "test_data"
	| "test_support"
	| "test_tooling";

export type TestExecutionProfile =
	| "node"
	| "bun"
	| "process"
	| "comprehensive"
	| "replay"
	| "e2e";

export type TestSuiteSourceKind =
	| "direct_entry"
	| "imported_definition_fragment";

export type SourceArtifactInventoryEntry = {
	file: string;
	role: SourceArtifactRole;
};

export type TestSuiteInventoryEntry = SourceArtifactInventoryEntry & {
	role: "test_suite";
	profile: TestExecutionProfile;
	source_kind: TestSuiteSourceKind;
};

export type SourceArtifactInventoryInput = {
	root_dir?: string;
	source_dir?: string;
	extensions?: readonly string[];
};

export type TestLayoutViolation = {
	file: string;
	reason: string;
};

type UnsupportedActiveRepositoryEntry = {
	file: string;
	kind: string;
};

type ActiveRepositoryScan = {
	files: string[];
	unsupported_entries: UnsupportedActiveRepositoryEntry[];
};

export type TestLayoutScanResult = {
	ok: boolean;
	files_by_role: Record<Exclude<SourceArtifactRole, "production">, number>;
	suites_by_profile: Record<TestExecutionProfile, number>;
	violations: TestLayoutViolation[];
};

const EXECUTABLE_TEST_BASENAME = /\.(?:test|spec|e2e|cases)(?:\.[^.]+)+$/;
const IMPORTED_TEST_DEFINITION_BASENAME = /\.cases(?:\.[^.]+)+$/;
const TEST_SUPPORT_BASENAME =
	/\.(?:support|fixture|fixtures|mock|mocks|harness)(?:\.[^.]+)+$/;
const MISPLACED_TEST_TOOLING_SUPPORT_BASENAME =
	/(?:\.(?:support|fixture|fixtures|mock|mocks|harness)|-(?:fixture|fixtures|mock|mocks|harness|test-support))(?:\.[^.]+)+$/;
const TEST_SUPPORT_DIRECTORY_NAMES = new Set([
	"__fixtures__",
	"__mocks__",
	"fixture",
	"fixtures",
	"mock",
	"mocks",
	"test-support",
	"test_support",
]);

const TEST_ROLE_ROOTS = [
	[TEST_CASES_ROOT, "test_suite"],
	[TEST_DATA_ROOT, "test_data"],
	[`${TEST_ROOT}/scenario-provenance`, "test_data"],
	[TEST_SUPPORT_ROOT, "test_support"],
	[TEST_TOOLING_ROOT, "test_tooling"],
] as const satisfies ReadonlyArray<
	readonly [string, Exclude<SourceArtifactRole, "production">]
>;

const TEST_EXECUTION_PROFILE_ROOTS = [
	[`${TEST_CASES_ROOT}/unit/node`, "node"],
	[`${TEST_CASES_ROOT}/integration/node`, "node"],
	[`${TEST_CASES_ROOT}/unit/bun`, "bun"],
	[`${TEST_CASES_ROOT}/integration/bun`, "bun"],
	[`${TEST_CASES_ROOT}/integration/process`, "process"],
	[`${TEST_CASES_ROOT}/comprehensive`, "comprehensive"],
	[`${TEST_CASES_ROOT}/replay`, "replay"],
	[`${TEST_CASES_ROOT}/e2e`, "e2e"],
] as const satisfies ReadonlyArray<readonly [string, TestExecutionProfile]>;

const LEGACY_ACTIVE_TEST_ROOTS = [
	"src/testing",
	"src/skills/test-support",
	"test-scenario-recordings",
] as const;

const LEGACY_ROOT_TEST_FILES = [
	"playwright.config.ts",
	"vitest.config.ts",
	"vitest.coverage.config.ts",
	"vitest.coverage-smoke.config.ts",
	"scripts/test-coverage.ts",
	"scripts/replay-all.ts",
	"scripts/replay-author.ts",
	"scripts/replay-record.ts",
	"scripts/replay-run.ts",
	"scripts/replay-watch.ts",
] as const;

const INACTIVE_REPOSITORY_SCAN_ROOTS = [
	".git",
	".nimblings",
	".playwright-mcp",
	"artifacts",
	"coverage",
	"dist",
	"node_modules",
	"test-evidence",
	"src/test/test-results",
] as const;

/**
 * Classifies one repository-relative source path using the target test layout.
 * A test-looking suffix is never sufficient to classify a file as a suite:
 * executable entries must also be under `src/test/cases/**`.
 */
export function classifySourceArtifact(file: string): SourceArtifactRole {
	const normalized = normalizeSourceArtifactPath(file);
	const basename = basenameOf(normalized);
	const declaredRole = declaredTestRole(normalized);
	if (
		declaredRole === "test_tooling" &&
		MISPLACED_TEST_TOOLING_SUPPORT_BASENAME.test(basename)
	) {
		throw new Error(
			`Test support must live under ${TEST_SUPPORT_ROOT}/**: ${normalized}`,
		);
	}

	if (isExecutableTestBasename(basename)) {
		if (declaredRole !== "test_suite") {
			throw new Error(
				`Executable test suite must live under ${TEST_CASES_ROOT}/**: ${normalized}`,
			);
		}
		return "test_suite";
	}

	if (declaredRole === "test_suite") {
		throw new Error(
			`Non-executable artifact cannot live under ${TEST_CASES_ROOT}/**: ${normalized}`,
		);
	}
	if (declaredRole) return declaredRole;
	if (isInsidePath(normalized, TEST_ROOT)) {
		throw new Error(`Unclassified test artifact path: ${normalized}`);
	}

	return "production";
}

export function classifyTestExecutionProfile(
	file: string,
): TestExecutionProfile {
	const normalized = normalizeSourceArtifactPath(file);
	if (classifySourceArtifact(normalized) !== "test_suite") {
		throw new Error(`Not an executable test suite: ${normalized}`);
	}

	const matches = TEST_EXECUTION_PROFILE_ROOTS.filter(([root]) =>
		isInsidePath(normalized, root),
	).map(([, profile]) => profile);
	if (matches.length !== 1) {
		throw new Error(
			`Executable test suite must belong to exactly one execution profile: ${normalized}`,
		);
	}
	return matches[0];
}

export function classifyTestSuiteSourceKind(file: string): TestSuiteSourceKind {
	const normalized = normalizeSourceArtifactPath(file);
	if (classifySourceArtifact(normalized) !== "test_suite") {
		throw new Error(`Not an executable test suite source: ${normalized}`);
	}
	return IMPORTED_TEST_DEFINITION_BASENAME.test(basenameOf(normalized))
		? "imported_definition_fragment"
		: "direct_entry";
}

export function inventorySourceArtifacts(
	input: SourceArtifactInventoryInput = {},
): SourceArtifactInventoryEntry[] {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = resolve(rootDir, input.source_dir ?? "src");
	const extensions = new Set(
		(input.extensions ?? DEFAULT_SOURCE_ARTIFACT_EXTENSIONS).map((extension) =>
			extension.toLowerCase(),
		),
	);

	return listFiles(sourceDir, join(rootDir, "src/test/test-results"))
		.filter((file) => extensions.has(extname(file).toLowerCase()))
		.map((file) => {
			const relativeFile = normalizeSourceArtifactPath(relative(rootDir, file));
			return {
				file: relativeFile,
				role: classifySourceArtifact(relativeFile),
			};
		})
		.sort((left, right) => left.file.localeCompare(right.file));
}

export function inventoryProductionSourceFiles(
	input: SourceArtifactInventoryInput = {},
): string[] {
	return inventorySourceArtifacts(input)
		.filter((entry) => entry.role === "production")
		.map((entry) => entry.file);
}

export function inventoryTestSuites(
	input: SourceArtifactInventoryInput = {},
): TestSuiteInventoryEntry[] {
	return inventorySourceArtifacts(input)
		.filter(
			(entry): entry is SourceArtifactInventoryEntry & { role: "test_suite" } =>
				entry.role === "test_suite",
		)
		.map((entry) => ({
			...entry,
			profile: classifyTestExecutionProfile(entry.file),
			source_kind: classifyTestSuiteSourceKind(entry.file),
		}));
}

export function evaluateTestLayout(
	input: Pick<SourceArtifactInventoryInput, "root_dir" | "source_dir"> = {},
): TestLayoutScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = resolve(rootDir, input.source_dir ?? "src");
	const violations: TestLayoutViolation[] = [];
	const filesByRole: TestLayoutScanResult["files_by_role"] = {
		test_suite: 0,
		test_data: 0,
		test_support: 0,
		test_tooling: 0,
	};
	const suitesByProfile: TestLayoutScanResult["suites_by_profile"] = {
		node: 0,
		bun: 0,
		process: 0,
		comprehensive: 0,
		replay: 0,
		e2e: 0,
	};

	for (const legacyRoot of LEGACY_ACTIVE_TEST_ROOTS) {
		if (existsSync(resolve(rootDir, legacyRoot))) {
			violations.push({
				file: legacyRoot,
				reason: "legacy active test root still exists",
			});
		}
	}
	for (const legacyFile of LEGACY_ROOT_TEST_FILES) {
		if (existsSync(resolve(rootDir, legacyFile))) {
			violations.push({
				file: legacyFile,
				reason: "test-only root entrypoint/config still exists",
			});
		}
	}

	for (const absoluteFile of listFiles(sourceDir, join(rootDir, "src/test/test-results"))) {
		const file = normalizeSourceArtifactPath(relative(rootDir, absoluteFile));
		try {
			const role = classifySourceArtifact(file);
			if (role !== "production") filesByRole[role] += 1;
			if (role === "test_suite") {
				const profile = classifyTestExecutionProfile(file);
				suitesByProfile[profile] += 1;
			}
		} catch (error) {
			violations.push({
				file,
				reason: error instanceof Error ? error.message : String(error),
			});
		}

		if (
			!isInsidePath(file, TEST_ROOT) &&
			looksLikeTestSupportOutsideTestRoot(file)
		) {
			violations.push({
				file,
				reason: `active test support must live under ${TEST_SUPPORT_ROOT}/**`,
			});
		}
	}

	const sourceRoot = normalizeSourceArtifactPath(relative(rootDir, sourceDir));
	const activeRepository = scanActiveRepository(rootDir);
	for (const entry of activeRepository.unsupported_entries) {
		violations.push({
			file: entry.file,
			reason: `active repository layout allows only regular files and directories; found ${entry.kind}`,
		});
	}
	for (const absoluteFile of activeRepository.files) {
		const file = normalizeSourceArtifactPath(relative(rootDir, absoluteFile));
		if (isInsidePath(file, sourceRoot)) continue;
		const basename = basenameOf(file);
		if (isExecutableTestBasename(basename)) {
			violations.push({
				file,
				reason: `Executable test suite must live under ${TEST_CASES_ROOT}/**`,
			});
		}
		if (looksLikeTestSupportOutsideTestRoot(file)) {
			violations.push({
				file,
				reason: `active test support must live under ${TEST_SUPPORT_ROOT}/**`,
			});
		}
	}

	violations.sort(
		(left, right) =>
			left.file.localeCompare(right.file) ||
			left.reason.localeCompare(right.reason),
	);
	return {
		ok: violations.length === 0,
		files_by_role: filesByRole,
		suites_by_profile: suitesByProfile,
		violations,
	};
}

export function assertTestLayout(
	input: Pick<SourceArtifactInventoryInput, "root_dir" | "source_dir"> = {},
): void {
	const result = evaluateTestLayout(input);
	if (result.ok) return;
	throw new Error(
		`Test layout violations:\n${result.violations
			.map((violation) => `${violation.file}: ${violation.reason}`)
			.join("\n")}`,
	);
}

export function normalizeSourceArtifactPath(file: string): string {
	return file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function declaredTestRole(
	file: string,
): Exclude<SourceArtifactRole, "production"> | undefined {
	return TEST_ROLE_ROOTS.find(([root]) => isInsidePath(file, root))?.[1];
}

function isInsidePath(file: string, root: string): boolean {
	return file === root || file.startsWith(`${root}/`);
}

function basenameOf(file: string): string {
	return file.slice(file.lastIndexOf("/") + 1);
}

function isExecutableTestBasename(basename: string): boolean {
	return EXECUTABLE_TEST_BASENAME.test(basename);
}

function looksLikeTestSupportOutsideTestRoot(file: string): boolean {
	const segments = file.split("/");
	const basename = segments.at(-1) ?? file;
	return (
		TEST_SUPPORT_BASENAME.test(basename) ||
		segments.some((segment) => TEST_SUPPORT_DIRECTORY_NAMES.has(segment))
	);
}

function listFiles(dir: string, outputDir: string): string[] {
	if (dir === outputDir) return [];
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) return listFiles(fullPath, outputDir);
		return entry.isFile() ? [fullPath] : [];
	});
}

function scanActiveRepository(rootDir: string): ActiveRepositoryScan {
	function visit(dir: string): ActiveRepositoryScan {
		const result: ActiveRepositoryScan = {
			files: [],
			unsupported_entries: [],
		};
		if (!existsSync(dir)) return result;

		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const fullPath = join(dir, entry.name);
			const repositoryPath = normalizeSourceArtifactPath(
				relative(rootDir, fullPath),
			);
			if (
				entry.isDirectory() &&
				INACTIVE_REPOSITORY_SCAN_ROOTS.some((inactiveRoot) =>
					isInsidePath(repositoryPath, inactiveRoot),
				)
			) {
				continue;
			}
			// Independent reference checkouts own their tests. Loose files remain in scope.
			if (
				entry.isDirectory() &&
				/^\.tmp\/ref-sources\/[^/]+$/u.test(repositoryPath) &&
				lstatSync(join(fullPath, ".git"), { throwIfNoEntry: false })?.isDirectory() &&
				lstatSync(join(fullPath, ".git", "HEAD"), { throwIfNoEntry: false })?.isFile()
			) continue;
			if (entry.isDirectory()) {
				const child = visit(fullPath);
				result.files.push(...child.files);
				result.unsupported_entries.push(...child.unsupported_entries);
				continue;
			}
			if (entry.isFile()) {
				result.files.push(fullPath);
				continue;
			}
			result.unsupported_entries.push({
				file: repositoryPath,
				kind: describeFilesystemEntryKind(entry),
			});
		}

		return result;
	}

	return visit(rootDir);
}

function describeFilesystemEntryKind(entry: Dirent): string {
	if (entry.isSymbolicLink()) return "symbolic link";
	if (entry.isBlockDevice()) return "block device";
	if (entry.isCharacterDevice()) return "teammate device";
	if (entry.isFIFO()) return "FIFO";
	if (entry.isSocket()) return "socket";
	return "unsupported filesystem entry";
}
