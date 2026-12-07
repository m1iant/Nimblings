import { existsSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import {
	findSourcePackage,
	isInside,
	listFiles,
	normalizePath,
} from "./importScanCommon";
import { SOURCE_PACKAGES, type SourcePackage } from "./sourcePackages";

export type SourcePackageListScanInput = {
	root_dir?: string;
	packages?: readonly SourcePackage[];
};

export type SourcePackageListViolation =
	| { kind: "missing_dir"; dir: string }
	| { kind: "duplicate_dir"; dir: string }
	| { kind: "unknown_may_import"; dir: string; target: string }
	| { kind: "unlisted_file"; file: string };

export type SourcePackageListScanResult = {
	ok: boolean;
	scanned_files: number;
	violations: SourcePackageListViolation[];
};

const PRODUCTION_EXTENSIONS = new Set([".ts", ".tsx"]);

/**
 * Checks the package list against src/: every listed dir is a directory, no dir
 * is listed twice, every may_import names a listed package, and every
 * production .ts/.tsx file below a subdirectory of src/ (outside src/test)
 * belongs to a package. Files directly in src/ are not package members.
 */
export function scanSourcePackageList(
	input: SourcePackageListScanInput = {},
): SourcePackageListScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = resolve(rootDir, "src");
	const testingDir = resolve(rootDir, "src/test");
	const packages = input.packages ?? SOURCE_PACKAGES;
	const violations: SourcePackageListViolation[] = [];

	const seen = new Set<string>();
	for (const pkg of packages) {
		if (seen.has(pkg.dir)) {
			violations.push({ kind: "duplicate_dir", dir: pkg.dir });
		}
		seen.add(pkg.dir);
		const dirPath = resolve(sourceDir, pkg.dir);
		if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
			violations.push({ kind: "missing_dir", dir: pkg.dir });
		}
	}
	for (const pkg of packages) {
		for (const target of pkg.may_import ?? []) {
			if (!seen.has(target)) {
				violations.push({ kind: "unknown_may_import", dir: pkg.dir, target });
			}
		}
	}

	const files = listFiles(sourceDir, testingDir).filter(
		(file) =>
			PRODUCTION_EXTENSIONS.has(extname(file)) &&
			!isInside(file, testingDir) &&
			normalizePath(relative(sourceDir, file)).includes("/"),
	);
	for (const file of files) {
		if (!findSourcePackage(file, sourceDir, packages)) {
			violations.push({
				kind: "unlisted_file",
				file: normalizePath(relative(rootDir, file)),
			});
		}
	}

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		violations,
	};
}
