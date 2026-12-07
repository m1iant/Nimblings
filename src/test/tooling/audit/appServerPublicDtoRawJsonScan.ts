import { readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import ts from "typescript";
import {
	listFiles,
	isTestFile,
	normalizePath,
} from "./importScanCommon";

export type AppServerPublicDtoRawJsonScanInput = {
	root_dir?: string;
	app_server_dir?: string;
	extensions?: string[];
	public_declaration_pattern?: RegExp;
};

export type AppServerPublicDtoRawJsonViolation = {
	file: string;
	line: number;
	column: number;
	declaration: string;
	field_name: string;
	field_path: string;
};

export type AppServerPublicDtoRawJsonScanResult = {
	ok: boolean;
	scanned_files: number;
	scanned_declarations: number;
	violations: AppServerPublicDtoRawJsonViolation[];
};

export type AppServerPublicDtoLocalPathScanInput =
	AppServerPublicDtoRawJsonScanInput;

export type AppServerPublicDtoLocalPathViolation =
	AppServerPublicDtoRawJsonViolation;

export type AppServerPublicDtoLocalPathScanResult = Omit<
	AppServerPublicDtoRawJsonScanResult,
	"violations"
> & {
	violations: AppServerPublicDtoLocalPathViolation[];
};

export type AppServerOperationDetailBodyFieldScanInput =
	AppServerPublicDtoRawJsonScanInput;

export type AppServerOperationDetailBodyFieldViolation =
	AppServerPublicDtoRawJsonViolation;

export type AppServerOperationDetailBodyFieldScanResult = Omit<
	AppServerPublicDtoRawJsonScanResult,
	"violations"
> & {
	violations: AppServerOperationDetailBodyFieldViolation[];
};

export type AppServerSummaryBodyFieldScanInput =
	AppServerPublicDtoRawJsonScanInput;

export type AppServerSummaryBodyFieldViolation =
	AppServerPublicDtoRawJsonViolation;

export type AppServerSummaryBodyFieldScanResult = Omit<
	AppServerPublicDtoRawJsonScanResult,
	"violations"
> & {
	violations: AppServerSummaryBodyFieldViolation[];
};

export type AppServerPublicDtoRawBodyTextFieldScanInput =
	AppServerPublicDtoRawJsonScanInput;

export type AppServerPublicDtoRawBodyTextFieldViolation =
	AppServerPublicDtoRawJsonViolation;

export type AppServerPublicDtoRawBodyTextFieldScanResult = Omit<
	AppServerPublicDtoRawJsonScanResult,
	"violations"
> & {
	violations: AppServerPublicDtoRawBodyTextFieldViolation[];
};

const DEFAULT_PUBLIC_DECLARATION_PATTERN = /(?:DTO|Response|DetailView)$/;
const OPERATION_DETAIL_BODY_DECLARATION_PATTERN = /DetailView$/;
const SUMMARY_BODY_DECLARATION_PATTERN = /SummaryDTO$/;
const RAW_JSON_FIELD_RE = /(?:_json|Json)$/;
const LOCAL_PATH_FIELD_NAMES = new Set([
	"absolute_path",
	"absolutePath",
	"cwd",
	"db_path",
	"dbPath",
	"project_root",
	"projectRoot",
	"source_path",
	"sourcePath",
]);
const OPERATION_DETAIL_BODY_FIELD_NAMES = new Set([
	"answer_text",
	"answerText",
	"output_text",
	"outputText",
	"prompt",
	"result_text",
	"resultText",
]);
const SUMMARY_BODY_FIELD_NAMES = new Set([
	"answer_text",
	"answerText",
	"content_text",
	"contentText",
	"feedback",
	"message_text",
	"messageText",
	"output_text",
	"outputText",
	"prompt",
	"prompt_text",
	"promptText",
	"result_text",
	"resultText",
]);
const PUBLIC_DTO_RAW_BODY_TEXT_FIELD_NAMES = new Set([
	"answer_text",
	"answerText",
	"content_text",
	"contentText",
	"feedback",
	"message_text",
	"messageText",
	"output_text",
	"outputText",
	"prompt_text",
	"promptText",
	"result_text",
	"resultText",
]);

export function scanAppServerPublicDtoRawJsonFields(
	input: AppServerPublicDtoRawJsonScanInput = {},
): AppServerPublicDtoRawJsonScanResult {
	return scanAppServerPublicDtoFields(input, (fieldName) =>
		RAW_JSON_FIELD_RE.test(fieldName),
	);
}

export function scanAppServerPublicDtoLocalPathFields(
	input: AppServerPublicDtoLocalPathScanInput = {},
): AppServerPublicDtoLocalPathScanResult {
	return scanAppServerPublicDtoFields(input, (fieldName) =>
		LOCAL_PATH_FIELD_NAMES.has(fieldName),
	);
}

export function scanAppServerOperationDetailBodyFields(
	input: AppServerOperationDetailBodyFieldScanInput = {},
): AppServerOperationDetailBodyFieldScanResult {
	return scanAppServerPublicDtoFields(
		{
			...input,
			public_declaration_pattern:
				input.public_declaration_pattern ??
				OPERATION_DETAIL_BODY_DECLARATION_PATTERN,
		},
		(fieldName) => OPERATION_DETAIL_BODY_FIELD_NAMES.has(fieldName),
	);
}

export function scanAppServerSummaryDtoBodyFields(
	input: AppServerSummaryBodyFieldScanInput = {},
): AppServerSummaryBodyFieldScanResult {
	return scanAppServerPublicDtoFields(
		{
			...input,
			public_declaration_pattern:
				input.public_declaration_pattern ?? SUMMARY_BODY_DECLARATION_PATTERN,
		},
		(fieldName) => SUMMARY_BODY_FIELD_NAMES.has(fieldName),
	);
}

export function scanAppServerPublicDtoRawBodyTextFields(
	input: AppServerPublicDtoRawBodyTextFieldScanInput = {},
): AppServerPublicDtoRawBodyTextFieldScanResult {
	return scanAppServerPublicDtoFields(input, (fieldName) =>
		PUBLIC_DTO_RAW_BODY_TEXT_FIELD_NAMES.has(fieldName),
	);
}

function scanAppServerPublicDtoFields(
	input: AppServerPublicDtoRawJsonScanInput,
	isForbiddenField: (fieldName: string) => boolean,
): AppServerPublicDtoRawJsonScanResult {
	const rootDir = resolve(input.root_dir ?? process.cwd());
	const appServerDir = resolve(
		rootDir,
		input.app_server_dir ?? "src/server",
	);
	const extensions = new Set(input.extensions ?? [".ts", ".tsx"]);
	const publicDeclarationPattern =
		input.public_declaration_pattern ?? DEFAULT_PUBLIC_DECLARATION_PATTERN;
	const files = listFiles(appServerDir).filter((file) => {
		if (!extensions.has(extname(file))) {
			return false;
		}
		return !isTestFile(file);
	});

	let scannedDeclarations = 0;
	const violations = files.flatMap((file) => {
		const scan = scanFile(
			file,
			rootDir,
			publicDeclarationPattern,
			isForbiddenField,
		);
		scannedDeclarations += scan.scanned_declarations;
		return scan.violations;
	});

	return {
		ok: violations.length === 0,
		scanned_files: files.length,
		scanned_declarations: scannedDeclarations,
		violations,
	};
}

export function assertNoAppServerPublicDtoRawJsonFields(
	input: AppServerPublicDtoRawJsonScanInput = {},
): void {
	const result = scanAppServerPublicDtoRawJsonFields(input);
	if (result.ok) {
		return;
	}

	throw new Error(
		`AppServer public DTO/Response/DetailView contracts expose raw *_json fields:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

export function assertNoAppServerPublicDtoLocalPathFields(
	input: AppServerPublicDtoLocalPathScanInput = {},
): void {
	const result = scanAppServerPublicDtoLocalPathFields(input);
	if (result.ok) {
		return;
	}

	throw new Error(
		`AppServer public DTO/Response/DetailView contracts expose local path fields:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

export function assertNoAppServerOperationDetailBodyFields(
	input: AppServerOperationDetailBodyFieldScanInput = {},
): void {
	const result = scanAppServerOperationDetailBodyFields(input);
	if (result.ok) {
		return;
	}

	throw new Error(
		`AppServer detail-view contracts expose raw body fields:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

export function assertNoAppServerSummaryDtoBodyFields(
	input: AppServerSummaryBodyFieldScanInput = {},
): void {
	const result = scanAppServerSummaryDtoBodyFields(input);
	if (result.ok) {
		return;
	}

	throw new Error(
		`AppServer SummaryDTO contracts expose raw body fields:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

export function assertNoAppServerPublicDtoRawBodyTextFields(
	input: AppServerPublicDtoRawBodyTextFieldScanInput = {},
): void {
	const result = scanAppServerPublicDtoRawBodyTextFields(input);
	if (result.ok) {
		return;
	}

	throw new Error(
		`AppServer public DTO/Response/DetailView contracts expose raw body text fields:\n${result.violations.map(formatViolation).join("\n")}`,
	);
}

function scanFile(
	file: string,
	rootDir: string,
	publicDeclarationPattern: RegExp,
	isForbiddenField: (fieldName: string) => boolean,
): Pick<
	AppServerPublicDtoRawJsonScanResult,
	"scanned_declarations" | "violations"
> {
	const source = readFileSync(file, "utf8");
	const sourceFile = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
	);
	let scannedDeclarations = 0;
	const violations: AppServerPublicDtoRawJsonViolation[] = [];

	for (const statement of sourceFile.statements) {
		if (!isPublicDtoDeclaration(statement, publicDeclarationPattern)) {
			continue;
		}
		scannedDeclarations += 1;
		const declaration = statement.name.text;
		if (ts.isInterfaceDeclaration(statement)) {
			scanMembers(statement.members, {
				declaration,
				file,
				rootDir,
				sourceFile,
				isForbiddenField,
				path: [],
				violations,
			});
			continue;
		}
		scanTypeNode(statement.type, {
			declaration,
			file,
			rootDir,
			sourceFile,
			isForbiddenField,
			path: [],
			violations,
		});
	}

	return { scanned_declarations: scannedDeclarations, violations };
}

function isPublicDtoDeclaration(
	node: ts.Statement,
	publicDeclarationPattern: RegExp,
): node is ts.TypeAliasDeclaration | ts.InterfaceDeclaration {
	if (!ts.isTypeAliasDeclaration(node) && !ts.isInterfaceDeclaration(node)) {
		return false;
	}
	return isExported(node) && publicDeclarationPattern.test(node.name.text);
}

function isExported(node: ts.Node): boolean {
	return (
		ts.canHaveModifiers(node) &&
		(node.modifiers?.some(
			(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
		) ??
			false)
	);
}

type ScanContext = {
	declaration: string;
	file: string;
	rootDir: string;
	sourceFile: ts.SourceFile;
	isForbiddenField: (fieldName: string) => boolean;
	path: string[];
	violations: AppServerPublicDtoRawJsonViolation[];
};

function scanTypeNode(typeNode: ts.TypeNode, context: ScanContext): void {
	if (ts.isTypeLiteralNode(typeNode)) {
		scanMembers(typeNode.members, context);
		return;
	}

	if (ts.isArrayTypeNode(typeNode)) {
		scanTypeNode(typeNode.elementType, {
			...context,
			path: appendArrayMarker(context.path),
		});
		return;
	}

	ts.forEachChild(typeNode, (child) => {
		if (ts.isTypeNode(child)) {
			scanTypeNode(child, context);
		}
	});
}

function scanMembers(
	members: ts.NodeArray<ts.TypeElement | ts.ClassElement>,
	context: ScanContext,
): void {
	for (const member of members) {
		if (!ts.isPropertySignature(member)) {
			continue;
		}
		const fieldName = propertyName(member.name);
		if (!fieldName) {
			continue;
		}
		const path = [...context.path, fieldName];
		if (context.isForbiddenField(fieldName)) {
			const position = context.sourceFile.getLineAndCharacterOfPosition(
				member.name.getStart(context.sourceFile),
			);
			context.violations.push({
				file: normalizePath(relative(context.rootDir, context.file)),
				line: position.line + 1,
				column: position.character + 1,
				declaration: context.declaration,
				field_name: fieldName,
				field_path: path.join("."),
			});
		}
		if (member.type) {
			scanTypeNode(member.type, { ...context, path });
		}
	}
}

function propertyName(name: ts.PropertyName): string | undefined {
	if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
		return name.text;
	}
	if (ts.isNumericLiteral(name)) {
		return name.text;
	}
	return undefined;
}

function appendArrayMarker(path: string[]): string[] {
	if (path.length === 0) {
		return ["[]"];
	}
	const next = [...path];
	next[next.length - 1] = `${next[next.length - 1]}[]`;
	return next;
}

function formatViolation(
	violation: AppServerPublicDtoRawJsonViolation,
): string {
	return `${violation.file}:${violation.line}:${violation.column} ${violation.declaration}.${violation.field_path}`;
}
