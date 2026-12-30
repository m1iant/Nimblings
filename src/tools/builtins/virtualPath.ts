import { lstatSync } from "node:fs";
import { realTarget } from "./filePathPolicy";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ToolExecutionContext, ToolResult } from "../types";
import { scratchScopeKeyFromProvenance } from "../scratch/scratchDirectoryManager";
import { toolFailure } from "./toolActionResult";

export function safeChild(root: string, path: string) {
	let target = root;
	if (isAbsolute(path) || path.includes("\\") || path.includes(":"))
		throw new Error("Expected a relative file path");
	for (const segment of path.split("/")) {
		if (segment === ".." || segment.includes("\0"))
			throw new Error("Path traversal is forbidden");
		if (!segment || segment === ".") continue;
		target = join(target, segment);
		const stat = lstatSync(target, { throwIfNoEntry: false });
		if (
			stat &&
			(stat.isSymbolicLink() ||
				(!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
		)
			throw new Error("Unsafe file or link");
	}
	return target;
}

export function virtualPath(
	input: { path: string; cwd?: string },
	ctx: ToolExecutionContext,
	write = false,
	options?: { allowRoot?: boolean },
): string | ToolResult | undefined {
	const virtual = /^@(run|scratch)(?:[\\/]|$)/;
	const path = virtual.test(input.path)
		? input.path
		: input.cwd && virtual.test(input.cwd)
			? input.cwd + "/" + input.path
			: undefined;
	if (!path) return;
	try {
		if (!virtual.test(input.path) && isAbsolute(input.path))
			throw new Error("Expected a relative path");
		if (path.includes("\\"))
			throw new Error("Use forward slashes in @scratch/ and @run/ paths");
		const [kind, ...parts] = path.split("/");
		const key = scratchScopeKeyFromProvenance(ctx.provenance);
		if (!key || !ctx.scratchManager)
			throw new Error("No active Turn or NodeRun for this path");
		if (
			ctx.scratchManager.lookupScope(key) &&
			!ctx.scratchManager.verifyActiveScope(key)
		)
			throw new Error("Inactive or replaced temporary directory");
		const scope = ctx.scratchManager.ensureScope(key);
		if (kind === "@scratch") {
			const rel = parts.filter((segment) => segment.length > 0 && segment !== ".").join("/");
			if (!options?.allowRoot && !rel)
				throw new Error("Specify a file path under @scratch/");
			return safeChild(scope.scratchDir, parts.join("/"));
		}
		const side = parts.shift();
		if (kind !== "@run" || !scope.runDir || (side !== "in" && side !== "out"))
			throw new Error("Use @run/in/ or @run/out/ inside a NodeRun");
		if (write && side === "in")
			throw new Error("@run/in/ is read-only. Write to @run/out/ instead.");
		const rel = parts.filter((segment) => segment.length > 0 && segment !== ".").join("/");
		if (!options?.allowRoot && !rel)
			throw new Error(`Specify a file path under @run/${side}/`);
		return safeChild(join(scope.runDir, side), parts.join("/"));
	} catch (error) {
		return toolFailure(
			"virtual_path_denied",
			error instanceof Error ? error.message : String(error),
		);
	}
}

/** Only the current execution's verified directories are independent of workspace file grants. */
export async function managedAccess(
	ctx: ToolExecutionContext | undefined,
	path: string,
	action: "read" | "write",
) {
	const manager = ctx?.scratchManager;
	if (!manager) return "workspace";
	try {
		const real = await realTarget(path);
		const base = await realTarget(manager.baseDir);
		const rel = relative(base, real);
		if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
			return "workspace";
		const segments = rel.split(sep);
		const [, , kind, side] = segments.map((s) => s.toLowerCase());
		if (
			action === "write" &&
			(kind === "spill" || (kind === "run" && side === "in"))
		)
			return "denied";
		const key = scratchScopeKeyFromProvenance(
			ctx.provenance,
			ctx.tool_invocation_id,
		);
		const scope = key && manager.lookupScope(key);
		if (!scope) return "denied";
		const roots = [scope.scratchDir];
		if (action === "read") roots.push(scope.spillDir);
		if (scope.runDir) {
			roots.push(join(scope.runDir, "out"));
			if (action === "read") roots.push(join(scope.runDir, "in"));
		}
		for (const root of roots) {
			const resolved = await realTarget(root);
			if (real !== resolved && !real.startsWith(resolved + sep)) continue;
			if (!manager.verifyActiveScope(scope.scopeKey)) return "denied";
			const stat = lstatSync(real, { throwIfNoEntry: false });
			if (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
				return "denied";
			return "allowed";
		}
		return "denied";
	} catch {
		return "denied";
	}
}
