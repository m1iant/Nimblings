import { isAbsolute, relative as relativePath, win32 } from "node:path";

import type { AppServerContext } from "../bootstrap/contextTypes";
import type { OperationPathSummaryDTO } from "../operations/operationRouteContracts";

export function operationPathSummaryDTO(
	value: string | undefined,
	context: AppServerContext,
	fallbackRelativePath?: string,
): OperationPathSummaryDTO | undefined {
	const text = value?.trim();
	if (!text) return undefined;

	const isAbsolutePath = isLocalAbsolutePath(text);
	const projectRoot = context.projectRoot ?? context.db.session.project_root;
	const projectRelative = isAbsolutePath
		? safeProjectRelativePath(text, projectRoot)
		: safeRelativePath(text);
	const fallbackRelative = safeRelativePath(fallbackRelativePath);
	const displayName = pathDisplayName(text);
	return {
		value_kind: isAbsolutePath ? "absolute" : "relative",
		is_absolute: isAbsolutePath,
		inside_project: isAbsolutePath ? projectRelative !== undefined : undefined,
		relative_path: projectRelative ?? fallbackRelative,
		display_name: displayName,
	};
}

function safeProjectRelativePath(
	path: string,
	projectRoot: string | undefined,
): string | undefined {
	if (!projectRoot || !isLocalAbsolutePath(projectRoot)) return undefined;
	const relative =
		isWindowsAbsolutePath(projectRoot) && isWindowsAbsolutePath(path)
			? win32.relative(projectRoot, path)
			: relativePath(projectRoot, path);
	if (relative === "") return ".";
	if (!safeRelativePath(relative)) return undefined;
	return relative;
}

function safeRelativePath(path: string | undefined): string | undefined {
	const text = path?.trim();
	if (!text || isLocalAbsolutePath(text)) return undefined;
	if (text === ".") return ".";
	const segments = text.split(/[\\/]+/);
	if (segments.some((segment) => segment === "..")) return undefined;
	return text;
}

function isLocalAbsolutePath(path: string): boolean {
	return isAbsolute(path) || isWindowsAbsolutePath(path);
}

function isWindowsAbsolutePath(path: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function pathDisplayName(path: string): string | undefined {
	return path
		.split(/[\\/]+/)
		.filter(Boolean)
		.at(-1);
}
