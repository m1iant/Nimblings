import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { SourcePackage } from "./sourcePackages";

/** Static import/export, dynamic import() and require() specifiers, matched as text. */
export const IMPORT_RE =
	/\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Every regular file under `dir`; when `excludedDir` is given, that directory is skipped. */
export function listFiles(dir: string, excludedDir?: string): string[] {
	if (dir === excludedDir) return [];
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((entry) => {
		const fullPath = join(dir, entry);
		const stat = statSync(fullPath);
		if (stat.isDirectory()) return listFiles(fullPath, excludedDir);
		return stat.isFile() ? [fullPath] : [];
	});
}

export function isInside(file: string, dir: string): boolean {
	const relativePath = relative(dir, file);
	return (
		relativePath === "" ||
		(!relativePath.startsWith("..") && !relativePath.includes(`..${sep}`))
	);
}

/** Test file names, counting `.e2e.ts` as well as `.e2e.test.ts`. */
export function isTestFileIncludingBareE2e(file: string): boolean {
	return /\.(test|spec|integration\.test|e2e(?:\.test)?)\.tsx?$/.test(file);
}

/** Test file names, counting only `.e2e.test.ts` for end-to-end files. */
export function isTestFile(file: string): boolean {
	return /\.(test|spec|integration\.test|e2e\.test)\.tsx?$/.test(file);
}

export function lineOfIndex(source: string, index: number): number {
	return source.slice(0, index).split("\n").length;
}

export function normalizePath(path: string): string {
	return path.split(sep).join("/");
}

/** Relative specifiers resolve from the importing file; others only when they contain `src/`. */
export function resolveImportTarget(
	specifier: string,
	file: string,
	rootDir: string,
): string | undefined {
	if (specifier.startsWith(".")) {
		return resolve(dirname(file), specifier);
	}
	const marker = "src/";
	const markerIndex = specifier.indexOf(marker);
	if (markerIndex === -1) return undefined;
	return resolve(rootDir, specifier.slice(markerIndex));
}

/**
 * The package a file or resolved import target belongs to: among packages whose
 * dir equals the path or is a whole-segment prefix of it, the longest dir.
 */
export function findSourcePackage(
	path: string,
	sourceDir: string,
	packages: readonly SourcePackage[],
): SourcePackage | undefined {
	const relativePath = normalizePath(relative(sourceDir, path));
	let found: SourcePackage | undefined;
	for (const pkg of packages) {
		if (relativePath !== pkg.dir && !relativePath.startsWith(`${pkg.dir}/`)) {
			continue;
		}
		if (!found || pkg.dir.length > found.dir.length) found = pkg;
	}
	return found;
}

/**
 * Entry point `X` admits `<dir>/X`, `<dir>/X.ts` and `<dir>/X.tsx`; when `X` is
 * `index` or ends in `/index`, it also admits the directory that holds it.
 */
export function isPackageEntryPoint(
	resolved: string,
	sourceDir: string,
	pkg: SourcePackage,
): boolean {
	return pkg.entry_points.some((entry) => {
		const entryPath = resolve(sourceDir, pkg.dir, entry);
		if (
			resolved === entryPath ||
			resolved === `${entryPath}.ts` ||
			resolved === `${entryPath}.tsx`
		) {
			return true;
		}
		return (
			(entry === "index" || entry.endsWith("/index")) &&
			resolved === dirname(entryPath)
		);
	});
}

/** The listed layer directory that holds `path` inside `pkg`, with the index of its group. */
export function findInternalLayer(
	path: string,
	sourceDir: string,
	pkg: SourcePackage,
): { dir: string; group: number } | undefined {
	const relativePath = normalizePath(relative(resolve(sourceDir, pkg.dir), path));
	let found: { dir: string; group: number } | undefined;
	(pkg.internal_layers ?? []).forEach((group, groupIndex) => {
		for (const dir of group) {
			if (relativePath !== dir && !relativePath.startsWith(`${dir}/`)) continue;
			if (!found || dir.length > found.dir.length) {
				found = { dir, group: groupIndex };
			}
		}
	});
	return found;
}
