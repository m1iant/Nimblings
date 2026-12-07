import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
	classifySourceArtifact,
	DEFAULT_SOURCE_ARTIFACT_EXTENSIONS,
	inventorySourceArtifacts,
	normalizeSourceArtifactPath,
	type SourceArtifactRole,
} from "./sourceArtifactRole";

export { DEFAULT_SOURCE_ARTIFACT_EXTENSIONS } from "./sourceArtifactRole";
export type { SourceArtifactRole } from "./sourceArtifactRole";

export type SourceArtifactLineCountScanInput = {
	root_dir?: string;
	source_dir?: string;
	extensions?: string[];
	/** Applies one limit pair to every source role; primarily useful in focused tests. */
	recommended_max_lines?: number;
	hard_max_lines?: number;
	largest_files_limit?: number;
};

export type SourceArtifactLineLimitGateInput = SourceArtifactLineCountScanInput;

export type SourceArtifactLineLimits = Record<
	SourceArtifactRole,
	{ recommended_max_lines: number; hard_max_lines: number }
>;

export type SourceArtifactLineCount = {
	file: string;
	lines: number;
};

export type SourceArtifactLineCountScanResult = {
	ok: boolean;
	scanned_files: number;
	line_limits: SourceArtifactLineLimits;
	excluded_generated_files: Array<{ file: string; generator: string }>;
	hard_violations: SourceArtifactLineCount[];
	recommended_violations: SourceArtifactLineCount[];
	largest_files: SourceArtifactLineCount[];
};

export type SourceArtifactLineLimitGateResult =
	SourceArtifactLineCountScanResult;

export const DEFAULT_SOURCE_ARTIFACT_LINE_LIMITS: SourceArtifactLineLimits = {
	production: { recommended_max_lines: 1000, hard_max_lines: 2000 },
	test_suite: { recommended_max_lines: 2500, hard_max_lines: 4000 },
	test_data: { recommended_max_lines: 5000, hard_max_lines: 8000 },
	test_support: { recommended_max_lines: 5000, hard_max_lines: 8000 },
	test_tooling: { recommended_max_lines: 5000, hard_max_lines: 8000 },
};
const DEFAULT_LARGEST_FILES_LIMIT = 20;
const GENERATED_HEADER_LINE_LIMIT = 5;
const GENERATED_MARKER = /@generated\s+by\s+([^\s*]+)/i;

export function scanSourceArtifactLineCounts(
	input: SourceArtifactLineCountScanInput = {},
): SourceArtifactLineCountScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = input.source_dir ?? "src";
	const lineLimits = resolveLineLimits(input);
	const largestFilesLimit =
		input.largest_files_limit ?? DEFAULT_LARGEST_FILES_LIMIT;

	const files = inventorySourceArtifacts({
		root_dir: rootDir,
		source_dir: sourceDir,
		extensions: input.extensions ?? DEFAULT_SOURCE_ARTIFACT_EXTENSIONS,
	});
	const excludedGeneratedFiles: Array<{ file: string; generator: string }> = [];
	const counts = files
		.flatMap((entry) => {
			const absoluteFile = resolve(rootDir, entry.file);
			const source = readFileSync(absoluteFile, "utf8");
			const generated = resolveGeneratedSource(rootDir, absoluteFile, source);
			if (generated) {
				excludedGeneratedFiles.push(generated);
				return [];
			}
			return [
				{
					file: entry.file,
					lines: countLines(source),
				},
			];
		})
		.sort(compareLineCounts);

	const hardViolations = counts.filter(
		(entry) =>
			entry.lines >
			lineLimits[classifySourceArtifact(entry.file)].hard_max_lines,
	);
	const recommendedViolations = counts.filter((entry) => {
		const limits = lineLimits[classifySourceArtifact(entry.file)];
		return entry.lines > limits.recommended_max_lines;
	});

	return {
		ok: hardViolations.length === 0,
		scanned_files: counts.length,
		line_limits: lineLimits,
		excluded_generated_files: excludedGeneratedFiles.sort((left, right) =>
			left.file.localeCompare(right.file),
		),
		hard_violations: hardViolations,
		recommended_violations: recommendedViolations,
		largest_files: counts.slice(0, largestFilesLimit),
	};
}

export function evaluateSourceArtifactLineLimitGate(
	input: SourceArtifactLineLimitGateInput = {},
): SourceArtifactLineLimitGateResult {
	return scanSourceArtifactLineCounts(input);
}

export function assertSourceArtifactLineLimitGate(
	input: SourceArtifactLineLimitGateInput = {},
): void {
	const result = evaluateSourceArtifactLineLimitGate(input);
	if (result.ok) return;

	throw new Error(
		`Source files exceed their role-specific hard limits:\n${formatLineCounts(
			result.hard_violations,
			result.line_limits,
		)}`,
	);
}

function resolveLineLimits(
	input: SourceArtifactLineCountScanInput,
): SourceArtifactLineLimits {
	if (
		input.recommended_max_lines === undefined &&
		input.hard_max_lines === undefined
	) {
		return DEFAULT_SOURCE_ARTIFACT_LINE_LIMITS;
	}

	return Object.fromEntries(
		Object.entries(DEFAULT_SOURCE_ARTIFACT_LINE_LIMITS).map(
			([role, limits]) => [
				role,
				{
					recommended_max_lines:
						input.recommended_max_lines ?? limits.recommended_max_lines,
					hard_max_lines: input.hard_max_lines ?? limits.hard_max_lines,
				},
			],
		),
	) as SourceArtifactLineLimits;
}

function resolveGeneratedSource(
	rootDir: string,
	file: string,
	source: string,
): { file: string; generator: string } | undefined {
	const header = source.split("\n", GENERATED_HEADER_LINE_LIMIT).join("\n");
	const generator = header.match(GENERATED_MARKER)?.[1];
	if (!generator || generator.startsWith("/") || generator.includes("\\")) {
		return undefined;
	}

	const generatorPath = resolve(rootDir, generator);
	const relativeGenerator = normalizeSourceArtifactPath(
		relative(rootDir, generatorPath),
	);
	if (
		relativeGenerator.startsWith("../") ||
		generatorPath === file ||
		!existsSync(generatorPath) ||
		!statSync(generatorPath).isFile()
	) {
		return undefined;
	}

	return {
		file: normalizeSourceArtifactPath(relative(rootDir, file)),
		generator: relativeGenerator,
	};
}

function countLines(source: string): number {
	if (source.length === 0) {
		return 0;
	}

	const newlineCount = source.match(/\n/g)?.length ?? 0;
	return source.endsWith("\n") ? newlineCount : newlineCount + 1;
}

function compareLineCounts(
	left: SourceArtifactLineCount,
	right: SourceArtifactLineCount,
): number {
	return right.lines - left.lines || left.file.localeCompare(right.file);
}

function formatLineCounts(
	entries: SourceArtifactLineCount[],
	lineLimits: SourceArtifactLineLimits,
): string {
	return entries
		.map((entry) => {
			const role = classifySourceArtifact(entry.file);
			return `${entry.file}: ${entry.lines} (${role} hard limit ${lineLimits[role].hard_max_lines})`;
		})
		.join("\n");
}
