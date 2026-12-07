import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ConfigDiagnostic } from "./configDiagnostic";

export type ConfigFileInput = {
	projectRoot: string;
	configPath?: string;
	globalConfigPath?: string;
};

export function configFilePaths(input: ConfigFileInput) {
	return {
		global: resolve(
			input.globalConfigPath ??
				process.env.NIMBLINGS_GLOBAL_CONFIG_PATH ??
				join(homedir(), ".nimblings", "config.json"),
		),
		project: resolve(
			input.configPath ?? join(input.projectRoot, ".nimblings", "config.json"),
		),
	};
}

export function isConfigRecord(
	value: unknown,
): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Scope objects merge recursively; arrays and scalar values replace inherited values. */
export function mergeConfigRecords(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const result = { ...base };
	for (const [key, value] of Object.entries(override)) {
		Object.defineProperty(result, key, {
			value:
				isConfigRecord(value) && isConfigRecord(base[key])
					? mergeConfigRecords(base[key], value)
					: structuredClone(value),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return result;
}

export async function readConfigFile(
	path: string,
	scope: "global" | "project",
) {
	const diagnostics: ConfigDiagnostic[] = [];
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return {
				path,
				exists: false,
				revision: "missing",
				value: {} as Record<string, unknown>,
				diagnostics,
			};
		}
		diagnostics.push({
			code: `${scope}_config.unreadable`,
			message: `${scope === "global" ? "Global" : "Project"} config could not be read.`,
			path,
		});
		return {
			path,
			exists: true,
			revision: "unreadable",
			value: undefined,
			diagnostics,
		};
	}
	const revision = createHash("sha256").update(text).digest("hex");
	try {
		const value: unknown = JSON.parse(text);
		if (!isConfigRecord(value)) {
			diagnostics.push({
				code: `${scope}_config.root_invalid`,
				message: "Config must be a JSON object.",
				path,
			});
			return { path, exists: true, revision, value: undefined, diagnostics };
		}
		return { path, exists: true, revision, value, diagnostics };
	} catch {
		diagnostics.push({
			code: `${scope}_config.json_invalid`,
			message: `${scope === "global" ? "Global" : "Project"} config JSON is invalid.`,
			path,
		});
		return { path, exists: true, revision, value: undefined, diagnostics };
	}
}

export async function readLayeredConfig(input: ConfigFileInput) {
	const paths = configFilePaths(input);
	const [global, project] = await Promise.all([
		readConfigFile(paths.global, "global"),
		readConfigFile(paths.project, "project"),
	]);
	return {
		global,
		project,
		value: mergeConfigRecords(global.value ?? {}, project.value ?? {}),
		diagnostics: [...global.diagnostics, ...project.diagnostics],
	};
}
