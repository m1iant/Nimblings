import { readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { COVERAGE_SOURCE_ARTIFACT_EXTENSIONS } from "./sourceArtifactRole";
import {
	IMPORT_RE,
	listFiles,
	isInside,
	isTestFileIncludingBareE2e,
	lineOfIndex,
	normalizePath,
} from "./importScanCommon";

export type TestingImportScanInput = {
	root_dir?: string;
	production_dir?: string;
	testing_dir?: string;
	include_tests?: boolean;
	extensions?: string[];
};

export type TestingImportViolation = {
	file: string;
	line: number;
	specifier: string;
	statement: string;
};

export type TestingImportScanResult = {
	ok: boolean;
	scanned_files: number;
	violations: TestingImportViolation[];
};

export function scanProductionImportsForTesting(
	input: TestingImportScanInput = {},
): TestingImportScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const productionDir = resolve(rootDir, input.production_dir ?? "src");
	const testingDir = resolve(rootDir, input.testing_dir ?? "src/test");
	const extensions = new Set(
		input.extensions ?? COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	);
	const files = listFiles(productionDir, testingDir).filter((file) => {
		if (!extensions.has(extname(file))) {
			return false;
		}
		if (isInside(file, testingDir)) {
			return false;
		}
		if (!input.include_tests && isTestFileIncludingBareE2e(file)) {
			return false;
		}
		return true;
	});

	const violations = files.flatMap((file) =>
		scanFile(file, rootDir, testingDir),
	);

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		violations,
	};
}

export function assertNoProductionImportsFromTesting(
	input: TestingImportScanInput = {},
): void {
	const result = scanProductionImportsForTesting(input);
	if (!result.ok) {
		throw new Error(
			`Production files import testing:\n${result.violations.map(formatViolation).join("\n")}`,
		);
	}
}

function scanFile(
	file: string,
	rootDir: string,
	testingDir: string,
): TestingImportViolation[] {
	const source = readFileSync(file, "utf8");
	const violations: TestingImportViolation[] = [];

	for (const match of source.matchAll(IMPORT_RE)) {
		const specifier = match[1] ?? match[2] ?? match[3];
		if (!specifier || !isTestingImport(specifier, file, testingDir)) {
			continue;
		}

		violations.push({
			file: normalizePath(relative(rootDir, file)),
			line: lineOfIndex(source, match.index ?? 0),
			specifier,
			statement: match[0],
		});
	}

	return violations;
}

function isTestingImport(
	specifier: string,
	file: string,
	testingDir: string,
): boolean {
	if (/^(?:src\/test|@\/test|~\/test)(?:\/|$)/.test(specifier)) {
		return true;
	}

	if (!specifier.startsWith(".")) {
		return false;
	}

	const resolved = resolve(dirname(file), specifier);
	return isInside(resolved, testingDir) || resolved === testingDir;
}

function formatViolation(violation: TestingImportViolation): string {
	return `${violation.file}:${violation.line} imports ${violation.specifier}`;
}
