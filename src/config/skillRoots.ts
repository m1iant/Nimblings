import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ConfigDiagnostic } from "./configDiagnostic";
import { isConfigRecord } from "./configFiles";
import { optionalBoolean } from "./configFieldReaders";
import {
	resolveGlobalNimblingsPaths,
	resolveProjectControlPaths,
} from "./nimblingsPaths";

export type AuthoredSkillCaptainConfig = {
	roots?: readonly string[];
	global_skills_enabled?: boolean;
	project_skills_enabled?: boolean;
	codex_compatible_roots_enabled?: boolean;
	fixture_roots?: readonly string[];
};

export type ResolvedSkillRootSource =
	| "project_config"
	| "nimblings_project_local"
	| "nimblings_project"
	| "nimblings_global"
	| "codex_compatible_local"
	| "fixture";

export type ResolvedSkillRoot = {
	root_id: string;
	source: ResolvedSkillRootSource;
	absolute_path: string;
	precedence: number;
	phase: "phase1" | "phase2";
	project_relative_path?: string;
};

export type ResolvedSkillCaptainConfig = {
	projectRoot: string;
	cwd?: string;
	roots: ResolvedSkillRoot[];
	defaultPaths: { global: string; projectLocal: string; project: string };
	globalSkillsEnabled: boolean;
	projectSkillsEnabled: boolean;
	codexCompatibleRootsEnabled: boolean;
	diagnostics: ConfigDiagnostic[];
};

export type ResolveSkillCaptainConfigInput = {
	projectRoot: string;
	cwd?: string;
	config?: AuthoredSkillCaptainConfig;
	userHome?: string;
	nimblingsHome?: string;
};

export function authoredSkillCaptainConfigFromRecord(
	value: Record<string, unknown>,
	diagnostics: ConfigDiagnostic[],
): AuthoredSkillCaptainConfig | undefined {
	const section = value.skills;
	if (section === undefined) return undefined;
	if (!isConfigRecord(section)) {
		diagnostics.push({
			code: "project_config.skills_invalid",
			message: "Project config skills section must be an object.",
			path: "skills",
		});
		return undefined;
	}
	const output: AuthoredSkillCaptainConfig = {};
	for (const key of Object.keys(section)) {
		if (
			key !== "roots" &&
			key !== "fixture_roots" &&
			key !== "global_skills_enabled" &&
			key !== "project_skills_enabled" &&
			key !== "codex_compatible_roots_enabled"
		) {
			diagnostics.push({
				code: "project_config.skills_unknown_field",
				message: `Unknown skills config field: ${key}`,
				path: `skills.${key}`,
			});
		}
	}
	const roots = optionalStringArray(section.roots, "skills.roots", diagnostics);
	if (roots) output.roots = roots;
	const fixtureRoots = optionalStringArray(
		section.fixture_roots,
		"skills.fixture_roots",
		diagnostics,
	);
	if (fixtureRoots) output.fixture_roots = fixtureRoots;
	for (const key of ["global_skills_enabled", "project_skills_enabled"] as const) {
		const enabled = optionalBoolean(section[key], `skills.${key}`, diagnostics, "project_config.boolean_invalid");
		if (enabled !== undefined) output[key] = enabled;
	}
	const codexCompatibleEnabled = optionalBoolean(
		section.codex_compatible_roots_enabled,
		"skills.codex_compatible_roots_enabled",
		diagnostics,
		"project_config.boolean_invalid",
	);
	if (codexCompatibleEnabled !== undefined)
		output.codex_compatible_roots_enabled = codexCompatibleEnabled;
	return output;
}

/** Default folders are independent of the optional config-file location overrides. */
export function resolveDefaultSkillPaths(input: {
	projectRoot: string;
	userHome?: string;
	nimblingsHome?: string;
}): ResolvedSkillCaptainConfig["defaultPaths"] {
	return {
		global: resolveGlobalNimblingsPaths({
			nimblingsHome: input.nimblingsHome,
			userHome: input.userHome,
		}).skillsDir,
		projectLocal: resolveProjectControlPaths(input.projectRoot).skillsLocalDir,
		project: resolveProjectControlPaths(input.projectRoot).skillsDir,
	};
}

export function resolveSkillCaptainConfig(
	input: ResolveSkillCaptainConfigInput,
): ResolvedSkillCaptainConfig {
	const diagnostics: ConfigDiagnostic[] = [];
	const projectRoot = resolve(input.projectRoot);
	if (!isAbsolute(input.projectRoot)) {
		diagnostics.push({
			code: "skill_root.project_root_relative",
			message: "Skill captain config projectRoot should be absolute.",
			path: input.projectRoot,
		});
	}
	const cwd = input.cwd
		? resolveConfiguredPath(projectRoot, input.cwd, "cwd", diagnostics)
		: undefined;
	const config = input.config ?? {};
	const defaultPaths = resolveDefaultSkillPaths(input);
	const globalSkillsEnabled = config.global_skills_enabled ?? true;
	const projectSkillsEnabled = config.project_skills_enabled ?? true;
	const codexCompatibleRootsEnabled =
		config.codex_compatible_roots_enabled ?? false;
	const roots: ResolvedSkillRoot[] = [];
	const seen = new Set<string>();

	addConfiguredRoots({
		projectRoot,
		paths: config.fixture_roots ?? [],
		source: "fixture",
		phase: "phase1",
		basePrecedence: 0,
		diagnostics,
		roots,
		seen,
	});
	addConfiguredRoots({
		projectRoot,
		paths: config.roots ?? [],
		source: "project_config",
		phase: "phase2",
		basePrecedence: 100,
		diagnostics,
		roots,
		seen,
	});
	if (projectSkillsEnabled) {
		addRoot({
			projectRoot,
			path: defaultPaths.projectLocal,
			source: "nimblings_project_local",
			phase: "phase2",
			precedence: 350,
			diagnostics,
			roots,
			seen,
		});
		addRoot({
			projectRoot,
			path: defaultPaths.project,
			source: "nimblings_project",
			phase: "phase2",
			precedence: 400,
			diagnostics,
			roots,
			seen,
		});
	}
	if (codexCompatibleRootsEnabled) {
		addRoot({
			projectRoot,
			path: join(projectRoot, ".agents", "skills"),
			source: "codex_compatible_local",
			phase: "phase2",
			precedence: 500,
			diagnostics,
			roots,
			seen,
		});
	}
	if (globalSkillsEnabled) {
		addRoot({
			projectRoot,
			path: defaultPaths.global,
			source: "nimblings_global",
			phase: "phase2",
			precedence: 600,
			diagnostics,
			roots,
			seen,
			allowOutsideProject: true,
		});
	}

	return {
		projectRoot,
		cwd,
		roots,
		defaultPaths,
		globalSkillsEnabled,
		projectSkillsEnabled,
		codexCompatibleRootsEnabled,
		diagnostics,
	};
}

function addConfiguredRoots(input: {
	projectRoot: string;
	paths: readonly string[];
	source: ResolvedSkillRootSource;
	phase: "phase1" | "phase2";
	basePrecedence: number;
	diagnostics: ConfigDiagnostic[];
	roots: ResolvedSkillRoot[];
	seen: Set<string>;
}): void {
	input.paths.forEach((path, index) => {
		addRoot({
			projectRoot: input.projectRoot,
			path,
			source: input.source,
			phase: input.phase,
			precedence: input.basePrecedence + index,
			diagnostics: input.diagnostics,
			roots: input.roots,
			seen: input.seen,
		});
	});
}

function addRoot(input: {
	projectRoot: string;
	path: string;
	source: ResolvedSkillRootSource;
	phase: "phase1" | "phase2";
	precedence: number;
	diagnostics: ConfigDiagnostic[];
	roots: ResolvedSkillRoot[];
	seen: Set<string>;
	allowOutsideProject?: boolean;
}): void {
	const absolute = resolveConfiguredPath(
		input.projectRoot,
		input.path,
		`${input.source}:${input.precedence}`,
		input.diagnostics,
		{ allowOutsideProject: input.allowOutsideProject },
	);
	if (!absolute) return;
	if (input.seen.has(absolute)) return;
	input.seen.add(absolute);
	input.roots.push({
		root_id: `${input.source}_${input.roots.length + 1}`,
		source: input.source,
		absolute_path: absolute,
		precedence: input.precedence,
		phase: input.phase,
		project_relative_path: pathWithinProject(input.projectRoot, absolute),
	});
}

function resolveConfiguredPath(
	projectRoot: string,
	value: string,
	label: string,
	diagnostics: ConfigDiagnostic[],
	options: { allowOutsideProject?: boolean } = {},
): string | undefined {
	if (value.length === 0 || value.includes("\0")) {
		diagnostics.push({
			code: "skill_root.path_invalid",
			message: "Skill root path must be non-empty and must not contain NUL.",
			path: value,
		});
		return undefined;
	}
	if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)) {
		diagnostics.push({
			code: "skill_root.path_scheme_unsupported",
			message: "Skill root paths must be local filesystem paths.",
			path: value,
		});
		return undefined;
	}
	const absolute = isAbsolute(value)
		? resolve(value)
		: resolve(projectRoot, value);
	if (!options.allowOutsideProject && !isInsideOrSame(projectRoot, absolute)) {
		diagnostics.push({
			code: "skill_root.path_outside_project",
			message: `Skill root path ${label} must stay inside the project root.`,
			path: value,
		});
		return undefined;
	}
	return absolute;
}

function isInsideOrSame(root: string, value: string): boolean {
	const rel = relative(root, value);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function pathWithinProject(
	projectRoot: string,
	absolutePath: string,
): string | undefined {
	if (!isInsideOrSame(projectRoot, absolutePath)) return undefined;
	return relative(projectRoot, absolutePath).split(sep).join("/");
}

function optionalStringArray(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		diagnostics.push({
			code: "project_config.string_array_invalid",
			message: `${path} must be an array of strings.`,
			path,
		});
		return undefined;
	}
	return value;
}
