import { readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import {
	IMPORT_RE,
	resolveImportTarget,
	findSourcePackage,
	isPackageEntryPoint,
	findInternalLayer,
	listFiles,
	isInside,
	isTestFileIncludingBareE2e,
	lineOfIndex,
	normalizePath,
} from "./importScanCommon";
import { SOURCE_PACKAGES, type SourcePackage } from "./sourcePackages";

export type ComponentImportBoundaryScanInput = {
	root_dir?: string;
	source_dir?: string;
	testing_dir?: string;
	packages?: readonly SourcePackage[];
	include_tests?: boolean;
	extensions?: string[];
};

type ComponentImportReference = {
	file: string;
	line: number;
	specifier: string;
	source_component: string;
	target_component: string;
	statement: string;
};

/**
 * An entry-point violation carries no `rule` field; a package's `may_import` or
 * `internal_layers` rule adds one.
 */
export type ComponentImportBoundaryViolation =
	| ComponentImportReference
	| (ComponentImportReference & { rule: "may_import" })
	| (ComponentImportReference & {
			rule: "internal_layer";
			source_layer: string;
			target_layer: string;
	  });

export type ComponentImportBoundaryScanResult = {
	ok: boolean;
	scanned_files: number;
	violations: ComponentImportBoundaryViolation[];
};

export function scanProductionImportsForComponentInternalBoundaries(
	input: ComponentImportBoundaryScanInput = {},
): ComponentImportBoundaryScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = resolve(rootDir, input.source_dir ?? "src");
	const testingDir = resolve(
		rootDir,
		input.testing_dir ?? "src/test",
	);
	const extensions = new Set(input.extensions ?? [".ts", ".tsx"]);
	const packages = input.packages ?? SOURCE_PACKAGES;
	const files = listFiles(sourceDir, testingDir).filter((file) => {
		if (!extensions.has(extname(file))) return false;
		if (isInside(file, testingDir)) return false;
		if (!input.include_tests && isTestFileIncludingBareE2e(file)) return false;
		return findSourcePackage(file, sourceDir, packages) !== undefined;
	});
	const violations = files.flatMap((file) =>
		scanFile(file, rootDir, sourceDir, packages),
	);

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		violations,
	};
}

export function assertNoProductionComponentInternalImports(
	input: ComponentImportBoundaryScanInput = {},
): void {
	const result = scanProductionImportsForComponentInternalBoundaries(input);
	if (result.ok) return;
	throw new Error(
		`Production files import other components' internals:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

function scanFile(
	file: string,
	rootDir: string,
	sourceDir: string,
	packages: readonly SourcePackage[],
): ComponentImportBoundaryViolation[] {
	const sourcePackage = findSourcePackage(file, sourceDir, packages);
	if (!sourcePackage) return [];

	const source = readFileSync(file, "utf8");
	const violations: ComponentImportBoundaryViolation[] = [];
	for (const match of source.matchAll(IMPORT_RE)) {
		const specifier = match[1] ?? match[2] ?? match[3];
		if (!specifier) continue;

		const target = resolveImportTarget(specifier, file, rootDir);
		if (!target) continue;

		const targetPackage = findSourcePackage(target, sourceDir, packages);
		if (!targetPackage) continue;

		const reference: ComponentImportReference = {
			file: normalizePath(relative(rootDir, file)),
			line: lineOfIndex(source, match.index ?? 0),
			specifier,
			source_component: sourcePackage.dir,
			target_component: targetPackage.dir,
			statement: match[0],
		};
		if (targetPackage.dir === sourcePackage.dir) {
			const sourceLayer = findInternalLayer(file, sourceDir, sourcePackage);
			const targetLayer = findInternalLayer(target, sourceDir, sourcePackage);
			if (
				sourceLayer &&
				targetLayer &&
				sourceLayer.dir !== targetLayer.dir &&
				sourceLayer.group >= targetLayer.group
			) {
				violations.push({
					...reference,
					rule: "internal_layer",
					source_layer: sourceLayer.dir,
					target_layer: targetLayer.dir,
				});
			}
			continue;
		}
		if (
			sourcePackage.may_import &&
			!sourcePackage.may_import.includes(targetPackage.dir)
		) {
			violations.push({ ...reference, rule: "may_import" });
		}
		if (!isPackageEntryPoint(target, sourceDir, targetPackage)) {
			violations.push(reference);
		}
	}
	return violations;
}

function formatViolation(violation: ComponentImportBoundaryViolation): string {
	const rule = "rule" in violation ? ` [${violation.rule}]` : "";
	return `${violation.file}:${violation.line} imports ${violation.specifier} (${violation.source_component} -> ${violation.target_component})${rule}`;
}
