import { readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import ts from "typescript";
import {
	listFiles,
	isInside,
	isTestFile,
	normalizePath,
} from "./importScanCommon";

export type AppServerStorageJsonImportScanInput = {
	root_dir?: string;
	app_server_dir?: string;
	storage_dir?: string;
	extensions?: string[];
};

export type AppServerStorageJsonImportViolation = {
	file: string;
	line: number;
	column: number;
	specifier: string;
	imported_name: string;
};

export type AppServerStorageJsonImportScanResult = {
	ok: boolean;
	scanned_files: number;
	violations: AppServerStorageJsonImportViolation[];
};

const STORAGE_JSON_TYPE_NAMES = new Set(["JsonObject", "JsonValue"]);

export function scanAppServerStorageJsonImports(
	input: AppServerStorageJsonImportScanInput = {},
): AppServerStorageJsonImportScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const appServerDir = resolve(
		rootDir,
		input.app_server_dir ?? "src/server",
	);
	const storageDir = resolve(
		rootDir,
		input.storage_dir ?? "src/storage",
	);
	const extensions = new Set(input.extensions ?? [".ts", ".tsx"]);
	const files = listFiles(appServerDir).filter(
		(file) => extensions.has(extname(file)) && !isTestFile(file),
	);
	const violations = files.flatMap((file) =>
		scanFile(file, rootDir, storageDir),
	);

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		violations,
	};
}

export function assertNoAppServerStorageJsonImports(
	input: AppServerStorageJsonImportScanInput = {},
): void {
	const result = scanAppServerStorageJsonImports(input);
	if (result.ok) return;
	throw new Error(
		`AppServer files import storage JSON types instead of core JSON types:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

function scanFile(
	file: string,
	rootDir: string,
	storageDir: string,
): AppServerStorageJsonImportViolation[] {
	const source = readFileSync(file, "utf8");
	const sourceFile = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
	);
	const violations: AppServerStorageJsonImportViolation[] = [];

	for (const statement of sourceFile.statements) {
		if (ts.isImportDeclaration(statement)) {
			scanImportDeclaration(statement, {
				file,
				rootDir,
				storageDir,
				sourceFile,
				violations,
			});
			continue;
		}
		if (ts.isExportDeclaration(statement)) {
			scanExportDeclaration(statement, {
				file,
				rootDir,
				storageDir,
				sourceFile,
				violations,
			});
		}
	}

	return violations;
}

type ScanContext = {
	file: string;
	rootDir: string;
	storageDir: string;
	sourceFile: ts.SourceFile;
	violations: AppServerStorageJsonImportViolation[];
};

function scanImportDeclaration(
	statement: ts.ImportDeclaration,
	context: ScanContext,
): void {
	const specifier = moduleSpecifierText(statement.moduleSpecifier);
	if (!specifier || !isStorageSpecifier(specifier, context)) return;
	const clause = statement.importClause;
	if (!clause) return;
	const namedBindings = clause.namedBindings;
	if (namedBindings && ts.isNamespaceImport(namedBindings)) {
		addViolation(namedBindings.name, specifier, "*", context);
		return;
	}
	if (!namedBindings || !ts.isNamedImports(namedBindings)) return;
	for (const element of namedBindings.elements) {
		const importedName = element.propertyName?.text ?? element.name.text;
		if (!STORAGE_JSON_TYPE_NAMES.has(importedName)) continue;
		addViolation(element.name, specifier, importedName, context);
	}
}

function scanExportDeclaration(
	statement: ts.ExportDeclaration,
	context: ScanContext,
): void {
	const specifier = moduleSpecifierText(statement.moduleSpecifier);
	if (!specifier || !isStorageSpecifier(specifier, context)) return;
	const exportClause = statement.exportClause;
	if (!exportClause) return;
	if (ts.isNamespaceExport(exportClause)) {
		addViolation(exportClause.name, specifier, "*", context);
		return;
	}
	for (const element of exportClause.elements) {
		const importedName = element.propertyName?.text ?? element.name.text;
		if (!STORAGE_JSON_TYPE_NAMES.has(importedName)) continue;
		addViolation(element.name, specifier, importedName, context);
	}
}

function moduleSpecifierText(
	node: ts.Expression | undefined,
): string | undefined {
	return node && ts.isStringLiteral(node) ? node.text : undefined;
}

function isStorageSpecifier(specifier: string, context: ScanContext): boolean {
	if (specifier.startsWith(".")) {
		const resolved = resolve(dirname(context.file), specifier);
		return isInside(resolved, context.storageDir);
	}
	return (
		specifier.includes("src/storage") ||
		specifier.includes("/src/storage")
	);
}

function addViolation(
	node: ts.Node,
	specifier: string,
	importedName: string,
	context: ScanContext,
): void {
	const position = context.sourceFile.getLineAndCharacterOfPosition(
		node.getStart(context.sourceFile),
	);
	context.violations.push({
		file: normalizePath(relative(context.rootDir, context.file)),
		line: position.line + 1,
		column: position.character + 1,
		specifier,
		imported_name: importedName,
	});
}

function formatViolation(
	violation: AppServerStorageJsonImportViolation,
): string {
	return `${violation.file}:${violation.line}:${violation.column} imports ${violation.imported_name} from ${violation.specifier}`;
}
