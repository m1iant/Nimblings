import { resolveMcpServers } from "./mcpServers";
import type { McpServerConfig } from "../mcp";
import { configFilePaths, isConfigRecord, readLayeredConfig } from "./configFiles";
import {
	resolveImageGenerationConfig,
	type ResolvedImageGenerationConfig,
} from "./imageGeneration";
import { resolve } from "node:path";

import {
	type ResolvedModelsSection,
	resolveModelsSection,
} from "./modelRuntimeConfig";
import {
	type AuthoredRuntimeLimitsConfig,
	type ResolvedRuntimeLimitsConfig,
	resolveRuntimeLimitsConfig,
} from "./runtimeLimits";
import {
	type ResolvedSkillCaptainConfig,
	resolveSkillCaptainConfig,
	authoredSkillCaptainConfigFromRecord,
} from "./skillRoots";
import type { ConfigDiagnostic } from "./configDiagnostic";

export type { ResolvedModelsSection } from "./modelRuntimeConfig";

export type ProjectSkillCaptainConfigSourceInfo = {
	projectRoot: string;
	configPath: string;
	found: boolean;
};

export type ProjectConfigSourceInfo = ProjectSkillCaptainConfigSourceInfo & {
	revisions?: { global: string; project: string };
};

export type LoadProjectConfigInput = {
	projectRoot: string;
	cwd?: string;
	configPath?: string;
	globalConfigPath?: string;
	userHome?: string;
};

export type ResolvedProjectConfig = {
	skills: ResolvedSkillCaptainConfig;
	models: ResolvedModelsSection;
	runtimeLimits: ResolvedRuntimeLimitsConfig;
	imageGeneration: ResolvedImageGenerationConfig;
	mcpServers: McpServerConfig[];
};

export type LoadProjectConfigResult = {
	config: ResolvedProjectConfig;
	source: ProjectConfigSourceInfo;
	diagnostics: ConfigDiagnostic[];
};

export type LoadProjectSkillCaptainConfigResult = {
	skills: ResolvedSkillCaptainConfig;
	source: ProjectSkillCaptainConfigSourceInfo;
	diagnostics: ConfigDiagnostic[];
};

const CONFIG_SECTION_KEYS = new Set([
	"skills",
	"models",
	"runtime_limits",
	"image_generation",
	"mcp",
]);

export async function loadProjectConfig(
	input: LoadProjectConfigInput,
): Promise<LoadProjectConfigResult> {
	const projectRoot = resolve(input.projectRoot);
	const configPath = configFilePaths(input).project;
	const diagnostics: ConfigDiagnostic[] = [];
	const layered = await readLayeredConfig(input);
	diagnostics.push(...layered.diagnostics);
	const read = { found: layered.project.exists, value: layered.value };
	const source = {
		projectRoot,
		configPath,
		found: read.found,
		revisions: { global: layered.global.revision, project: layered.project.revision },
	};
	const authored = checkConfigSections(read.value, diagnostics, {
		reportUnknownSections: true,
	});

	const skillDiagnostics: ConfigDiagnostic[] = [];
	const authoredSkills = authoredSkillCaptainConfigFromRecord(
		authored,
		skillDiagnostics,
	);
	const resolvedSkills = resolveSkillCaptainConfig({
		projectRoot,
		cwd: input.cwd,
		config: authoredSkills,
		userHome: input.userHome,
	});
	skillDiagnostics.push(...resolvedSkills.diagnostics);
	diagnostics.push(...skillDiagnostics);

	const modelSection = resolveModelsSection(authored);
	diagnostics.push(...modelSection.diagnostics);

	const runtimeLimitDiagnostics: ConfigDiagnostic[] = [];
	const authoredRuntimeLimits = authoredRuntimeLimitsConfigFromRecord(
		authored,
		runtimeLimitDiagnostics,
	);
	const resolvedRuntimeLimits = resolveRuntimeLimitsConfig(
		authoredRuntimeLimits,
	);
	runtimeLimitDiagnostics.push(...resolvedRuntimeLimits.diagnostics);
	diagnostics.push(...runtimeLimitDiagnostics);
	const imageGeneration = resolveImageGenerationConfig(
		authored.image_generation,
	);
	diagnostics.push(...imageGeneration.diagnostics);
	const mcp = resolveMcpServers(authored.mcp, projectRoot);
	diagnostics.push(...mcp.diagnostics);

	return {
		config: {
			skills: {
				...resolvedSkills,
				diagnostics: skillDiagnostics,
			},
			models: modelSection,
			runtimeLimits: resolvedRuntimeLimits.limits,
			imageGeneration: imageGeneration.config,
			mcpServers: mcp.servers,
		},
		source,
		diagnostics,
	};
}

function authoredRuntimeLimitsConfigFromRecord(
	value: Record<string, unknown>,
	diagnostics: ConfigDiagnostic[],
): AuthoredRuntimeLimitsConfig | undefined {
	const section = value.runtime_limits;
	if (section === undefined) return undefined;
	if (!isConfigRecord(section)) {
		diagnostics.push({
			code: "project_config.runtime_limits_invalid",
			message: "Project config runtime_limits section must be an object.",
			path: "runtime_limits",
		});
		return undefined;
	}
	return section as AuthoredRuntimeLimitsConfig;
}

function checkConfigSections(
	value: Record<string, unknown>,
	diagnostics: ConfigDiagnostic[],
	options: { reportUnknownSections?: boolean } = {},
): Record<string, unknown> {
	if (options.reportUnknownSections) {
		for (const key of Object.keys(value)) {
			if (CONFIG_SECTION_KEYS.has(key)) continue;
			diagnostics.push({
				code: "project_config.unknown_section",
				message: `Unknown project config section: ${key}`,
				path: key,
			});
		}
	}
	return value;
}
