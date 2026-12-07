import { readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import {
	IMPORT_RE,
	resolveImportTarget,
	findSourcePackage,
	listFiles,
	isInside,
	isTestFile,
	lineOfIndex,
	normalizePath,
} from "./importScanCommon";
import { SOURCE_PACKAGES, type SourcePackage } from "./sourcePackages";

export type ComponentDependencyCycleScanInput = {
	root_dir?: string;
	source_dir?: string;
	testing_dir?: string;
	packages?: readonly SourcePackage[];
	include_tests?: boolean;
	extensions?: string[];
	max_cycles?: number;
};

export type ComponentDependencyEdgeReference = {
	file: string;
	line: number;
	specifier: string;
};

export type ComponentDependencyEdge = {
	source_component: string;
	target_component: string;
	references: ComponentDependencyEdgeReference[];
};

export type ComponentDependencyCycle = {
	key: string;
	components: string[];
};

export type ComponentDependencyCycleScanResult = {
	scanned_files: number;
	edges: ComponentDependencyEdge[];
	cycles: ComponentDependencyCycle[];
	truncated: boolean;
};

export type ComponentDependencyCycleGateInput =
	ComponentDependencyCycleScanInput & {
		allowed_cycle_keys?: string[];
	};

export type ComponentDependencyCycleGateResult =
	ComponentDependencyCycleScanResult & {
		ok: boolean;
		unexpected_cycles: ComponentDependencyCycle[];
		stale_allowed_cycle_keys: string[];
	};

const DEFAULT_MAX_CYCLES = 500;

export function scanProductionComponentDependencyCycles(
	input: ComponentDependencyCycleScanInput = {},
): ComponentDependencyCycleScanResult {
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
		if (!input.include_tests && isTestFile(file)) return false;
		return findSourcePackage(file, sourceDir, packages) !== undefined;
	});
	const edgeReferences = collectEdgeReferences(
		files,
		rootDir,
		sourceDir,
		packages,
	);
	const edges = [...edgeReferences.entries()]
		.map(([key, references]) => {
			const [sourceComponent, targetComponent] = key.split("\0");
			return {
				source_component: sourceComponent,
				target_component: targetComponent,
				references,
			};
		})
		.sort(compareEdges);
	const { cycles, truncated } = findSimpleCycles(
		new Set(packages.map((pkg) => pkg.dir)),
		edges,
		input.max_cycles ?? DEFAULT_MAX_CYCLES,
	);

	return {
		scanned_files: files.length,
		edges,
		cycles,
		truncated,
	};
}

export function evaluateProductionComponentDependencyCycleGate(
	input: ComponentDependencyCycleGateInput = {},
): ComponentDependencyCycleGateResult {
	const scan = scanProductionComponentDependencyCycles(input);
	const allowed = new Set(input.allowed_cycle_keys ?? []);
	const cycleKeys = new Set(scan.cycles.map((cycle) => cycle.key));
	const unexpectedCycles = scan.cycles.filter(
		(cycle) => !allowed.has(cycle.key),
	);
	const staleAllowedCycleKeys = [...allowed]
		.filter((key) => !cycleKeys.has(key))
		.sort();

	return {
		...scan,
		ok:
			!scan.truncated &&
			unexpectedCycles.length === 0 &&
			staleAllowedCycleKeys.length === 0,
		unexpected_cycles: unexpectedCycles,
		stale_allowed_cycle_keys: staleAllowedCycleKeys,
	};
}

export function assertNoUnexpectedProductionComponentDependencyCycles(
	input: ComponentDependencyCycleGateInput = {},
): void {
	const result = evaluateProductionComponentDependencyCycleGate(input);
	if (result.ok) return;

	const parts: string[] = [];
	if (result.truncated) {
		parts.push(
			"Cycle scan reached max_cycles before completing; increase max_cycles only after reviewing the graph.",
		);
	}
	if (result.unexpected_cycles.length > 0) {
		parts.push(
			`Unexpected production component dependency cycles:\n${result.unexpected_cycles.map((cycle) => cycle.key).join("\n")}`,
		);
	}
	if (result.stale_allowed_cycle_keys.length > 0) {
		parts.push(
			`Stale allowed component dependency cycles:\n${result.stale_allowed_cycle_keys.join("\n")}`,
		);
	}
	throw new Error(parts.join("\n\n"));
}

function collectEdgeReferences(
	files: string[],
	rootDir: string,
	sourceDir: string,
	packages: readonly SourcePackage[],
): Map<string, ComponentDependencyEdgeReference[]> {
	const edgeReferences = new Map<string, ComponentDependencyEdgeReference[]>();
	for (const file of files) {
		const sourcePackage = findSourcePackage(file, sourceDir, packages);
		if (!sourcePackage) continue;

		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(IMPORT_RE)) {
			const specifier = match[1] ?? match[2] ?? match[3];
			if (!specifier) continue;

			const target = resolveImportTarget(specifier, file, rootDir);
			if (!target) continue;

			const targetPackage = findSourcePackage(target, sourceDir, packages);
			if (!targetPackage || targetPackage.dir === sourcePackage.dir) {
				continue;
			}

			const key = `${sourcePackage.dir}\0${targetPackage.dir}`;
			const references = edgeReferences.get(key) ?? [];
			references.push({
				file: normalizePath(relative(rootDir, file)),
				line: lineOfIndex(source, match.index ?? 0),
				specifier,
			});
			edgeReferences.set(key, references);
		}
	}
	for (const references of edgeReferences.values()) {
		references.sort(compareReferences);
	}
	return edgeReferences;
}

function findSimpleCycles(
	componentDirs: ReadonlySet<string>,
	edges: ComponentDependencyEdge[],
	maxCycles: number,
): { cycles: ComponentDependencyCycle[]; truncated: boolean } {
	const components = [...componentDirs].sort();
	const adjacency = new Map<string, string[]>(
		components.map((component) => [component, []]),
	);
	for (const edge of edges) {
		adjacency.get(edge.source_component)?.push(edge.target_component);
	}
	for (const targets of adjacency.values()) {
		targets.sort();
	}

	const cycles = new Map<string, ComponentDependencyCycle>();
	let truncated = false;
	for (const start of components) {
		visitCycle(start, start, [], new Set());
		if (truncated) break;
	}

	return {
		cycles: [...cycles.values()].sort((left, right) =>
			left.key.localeCompare(right.key),
		),
		truncated,
	};

	function visitCycle(
		start: string,
		current: string,
		path: string[],
		visited: Set<string>,
	): void {
		if (truncated) return;
		const nextPath = [...path, current];
		const nextVisited = new Set(visited);
		nextVisited.add(current);
		for (const target of adjacency.get(current) ?? []) {
			if (target === start && nextPath.length > 1) {
				const cycle = normalizeCycle(nextPath);
				cycles.set(cycle.key, cycle);
				if (cycles.size > maxCycles) {
					truncated = true;
					return;
				}
				continue;
			}
			if (target.localeCompare(start) < 0 || nextVisited.has(target)) {
				continue;
			}
			visitCycle(start, target, nextPath, nextVisited);
			if (truncated) return;
		}
	}
}

function normalizeCycle(components: string[]): ComponentDependencyCycle {
	const rotations = components.map((_, index) => [
		...components.slice(index),
		...components.slice(0, index),
	]);
	rotations.sort((left, right) =>
		left.join("\0").localeCompare(right.join("\0")),
	);
	const normalized = rotations[0];
	return {
		key: [...normalized, normalized[0]].join(" -> "),
		components: [...normalized, normalized[0]],
	};
}

function compareEdges(
	left: ComponentDependencyEdge,
	right: ComponentDependencyEdge,
): number {
	return (
		left.source_component.localeCompare(right.source_component) ||
		left.target_component.localeCompare(right.target_component)
	);
}

function compareReferences(
	left: ComponentDependencyEdgeReference,
	right: ComponentDependencyEdgeReference,
): number {
	return (
		left.file.localeCompare(right.file) ||
		left.line - right.line ||
		left.specifier.localeCompare(right.specifier)
	);
}
