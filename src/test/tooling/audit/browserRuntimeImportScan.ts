import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { relative, resolve, sep } from "node:path";
import ts from "typescript";

export type BrowserRuntimeImportViolation = {
	file: string;
	line: number;
	specifier: string;
	kind: "node_builtin" | "unresolved_source";
	import_chain: string[];
};

/** Check repository runtime dependencies; Vite owns third-party browser resolution. */
export function scanBrowserRuntimeImports(input: {
	root_dir?: string;
	entry_file?: string;
} = {}): {
	ok: boolean;
	scanned_files: number;
	violations: BrowserRuntimeImportViolation[];
} {
	const root = resolve(input.root_dir ?? process.cwd());
	const entry = resolve(root, input.entry_file ?? "src/webUI/main.tsx");
	const configPath = resolve(root, "tsconfig.json");
	const options: ts.CompilerOptions = existsSync(configPath)
		? ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, root).options
		: { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
	const cache = ts.createModuleResolutionCache(root, (name) => name, options);
	const display = (file: string) => relative(root, file).split(sep).join("/");
	const queue = [{ file: entry, chain: [display(entry)] }];
	const visited = new Set<string>();
	const violations: BrowserRuntimeImportViolation[] = [];
	for (let index = 0; index < queue.length; index += 1) {
		const { file, chain } = queue[index]!;
		if (visited.has(file)) continue;
		visited.add(file);
		const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		for (const literal of runtimeModuleSpecifiers(source)) {
			const specifier = literal.text;
			const violation = (kind: BrowserRuntimeImportViolation["kind"]) => violations.push({
				file: display(file),
				line: source.getLineAndCharacterOfPosition(literal.getStart(source)).line + 1,
				specifier,
				kind,
				import_chain: [...chain, specifier],
			});
			if (isBuiltin(specifier) || specifier.startsWith("node:")) {
				violation("node_builtin");
				continue;
			}
			// Styles, images, JSON and ?raw/?url modules are data, not executable source.
			if (/\?(?:raw|url)(?:&|$)/.test(specifier)) continue;
			const extension = /\.[^/.]+$/.exec(specifier)?.[0];
			if (extension && !/^\.(?:[cm]?[jt]sx?)$/.test(extension)) continue;
			const target = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule;
			if (!target) {
				if (specifier.startsWith(".") || specifier.startsWith("/")) violation("unresolved_source");
				continue;
			}
			if (target.isExternalLibraryImport || /\.d\.[cm]?ts$/.test(target.resolvedFileName)) continue;
			const next = resolve(target.resolvedFileName);
			if (!relative(root, next).startsWith(`..${sep}`)) queue.push({ file: next, chain: [...chain, display(next)] });
		}
	}
	return { ok: violations.length === 0, scanned_files: visited.size, violations };
}

function runtimeModuleSpecifiers(source: ts.SourceFile): ts.StringLiteralLike[] {
	const result: ts.StringLiteralLike[] = [];
	function visit(node: ts.Node): void {
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			if (clause?.isTypeOnly) return;
			const bindings = clause?.namedBindings;
			if (!clause?.name && bindings && ts.isNamedImports(bindings)
				&& bindings.elements.length > 0 && bindings.elements.every((item) => item.isTypeOnly)) return;
			if (ts.isStringLiteralLike(node.moduleSpecifier)) result.push(node.moduleSpecifier);
			return;
		}
		if (ts.isExportDeclaration(node)) {
			if (node.isTypeOnly) return;
			const clause = node.exportClause;
			if (clause && ts.isNamedExports(clause)
				&& clause.elements.length > 0 && clause.elements.every((item) => item.isTypeOnly)) return;
			if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) result.push(node.moduleSpecifier);
			return;
		}
		if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly
			&& ts.isExternalModuleReference(node.moduleReference)) {
			const expression = node.moduleReference.expression;
			if (expression && ts.isStringLiteralLike(expression)) result.push(expression);
			return;
		}
		if (ts.isCallExpression(node)
			&& (node.expression.kind === ts.SyntaxKind.ImportKeyword
				|| (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
			const argument = node.arguments[0];
			if (argument && ts.isStringLiteralLike(argument)) result.push(argument);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return result;
}
