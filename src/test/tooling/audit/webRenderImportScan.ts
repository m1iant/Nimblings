import { readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import {
	IMPORT_RE,
	listFiles,
	isInside,
	isTestFile,
	lineOfIndex,
	normalizePath,
} from "./importScanCommon";

export type WebRenderImportScanInput = {
	root_dir?: string;
	source_dir?: string;
	testing_dir?: string;
	allowed_render_dirs?: string[];
	include_tests?: boolean;
	extensions?: string[];
	forbidden_specifiers?: string[];
};

export type WebRenderImportViolation = {
	file: string;
	line: number;
	specifier: string;
	forbidden_specifier: string;
	statement: string;
};

export type WebRenderImportScanResult = {
	ok: boolean;
	scanned_files: number;
	violations: WebRenderImportViolation[];
};

const DEFAULT_FORBIDDEN_RENDER_SPECIFIERS = [
	"@playwright/test",
	"@vitejs/plugin-react",
	"@xyflow/react",
	"lucide-react",
	"playwright",
	"playwright-core",
	"react",
	"react-dom",
	"reactflow",
	"vite",
] as const;

const DEFAULT_ALLOWED_RENDER_DIRS = ["src/webUI", "src/launcher"] as const;

export function scanProductionImportsForWebRender(
	input: WebRenderImportScanInput = {},
): WebRenderImportScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const sourceDir = resolve(rootDir, input.source_dir ?? "src");
	const testingDir = resolve(
		rootDir,
		input.testing_dir ?? "src/test",
	);
	const allowedRenderDirs = (
		input.allowed_render_dirs ?? [...DEFAULT_ALLOWED_RENDER_DIRS]
	).map((dir) => resolve(rootDir, dir));
	const extensions = new Set(input.extensions ?? [".ts", ".tsx"]);
	const forbiddenSpecifiers = [
		...(input.forbidden_specifiers ?? DEFAULT_FORBIDDEN_RENDER_SPECIFIERS),
	];
	const files = listFiles(sourceDir, testingDir).filter((file) => {
		if (!extensions.has(extname(file))) return false;
		if (isInside(file, testingDir)) return false;
		if (allowedRenderDirs.some((dir) => isInside(file, dir))) return false;
		if (!input.include_tests && isTestFile(file)) return false;
		return true;
	});
	const violations = files.flatMap((file) =>
		scanFile(file, rootDir, forbiddenSpecifiers),
	);

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		violations,
	};
}

export function assertNoProductionImportsFromWebRender(
	input: WebRenderImportScanInput = {},
): void {
	const result = scanProductionImportsForWebRender(input);
	if (result.ok) return;
	throw new Error(
		`Production files import WebUI render dependencies:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

function scanFile(
	file: string,
	rootDir: string,
	forbiddenSpecifiers: readonly string[],
): WebRenderImportViolation[] {
	const source = readFileSync(file, "utf8");
	const violations: WebRenderImportViolation[] = [];
	for (const match of source.matchAll(IMPORT_RE)) {
		const specifier = match[1] ?? match[2] ?? match[3];
		if (!specifier) continue;
		const forbiddenSpecifier = forbiddenRenderSpecifier(
			specifier,
			forbiddenSpecifiers,
		);
		if (!forbiddenSpecifier) continue;
		violations.push({
			file: normalizePath(relative(rootDir, file)),
			line: lineOfIndex(source, match.index ?? 0),
			specifier,
			forbidden_specifier: forbiddenSpecifier,
			statement: match[0],
		});
	}
	return violations;
}

function forbiddenRenderSpecifier(
	specifier: string,
	forbiddenSpecifiers: readonly string[],
): string | undefined {
	if (specifier.startsWith(".") || specifier.startsWith("node:")) {
		return undefined;
	}
	return forbiddenSpecifiers.find(
		(forbidden) =>
			specifier === forbidden || specifier.startsWith(`${forbidden}/`),
	);
}

function formatViolation(violation: WebRenderImportViolation): string {
	return `${violation.file}:${violation.line} imports ${violation.specifier} (${violation.forbidden_specifier})`;
}
