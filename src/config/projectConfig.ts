import { resolveMcpServers } from "./mcpServers";
import {
	mergeProjectMcpServers,
	readProjectMcpJsonFile,
} from "./projectMcpFile";
import type { McpServerConfig } from "../mcp";
import { configFilePaths, isConfigRecord, readLayeredConfig } from "./configFiles";
import {
	normalizeEndpointUrl,
	type ScopedCredentials,
} from "./credentialsStore";
import {
	DEFAULT_IMAGE_API_BASE_URL,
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
import {
	applyProviderAccessPolicy,
	resolveLocalOAuthAdmission,
} from "./providerAccess";
import { resolveSetupConfig, type ResolvedSetupConfig } from "./setupConfig";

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
	projectLocalConfigPath?: string;
	globalConfigPath?: string;
	credentialsPath?: string;
	nimblingsHome?: string;
	userHome?: string;
};

export type ResolvedProjectConfig = {
	skills: ResolvedSkillCaptainConfig;
	models: ResolvedModelsSection;
	localOAuthAdmissions?: { openai: boolean; anthropic: boolean };
	runtimeLimits: ResolvedRuntimeLimitsConfig;
	imageGeneration: ResolvedImageGenerationConfig;
	mcpServers: McpServerConfig[];
	setup: ResolvedSetupConfig;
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
	"attachments",
	"image_generation",
	"mcp",
	"setup",
]);

export async function loadProjectConfig(
	input: LoadProjectConfigInput,
): Promise<LoadProjectConfigResult> {
	const projectRoot = resolve(input.projectRoot);
	const configPath = configFilePaths(input).project;
	const diagnostics: ConfigDiagnostic[] = [];
	const layered = await readLayeredConfig(input);
	diagnostics.push(...layered.diagnostics);
	const read = {
		found: layered.project.exists || layered.projectLocal.exists,
		value: layered.value,
	};
	const source = {
		projectRoot,
		configPath,
		found: read.found,
		revisions: {
			global: layered.revisions.global,
			project: layered.revisions.project,
		},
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
		nimblingsHome: input.nimblingsHome,
	});
	skillDiagnostics.push(...resolvedSkills.diagnostics);
	diagnostics.push(...skillDiagnostics);

	const rawModelSection = resolveModelsSection(authored);
	diagnostics.push(...rawModelSection.diagnostics);
	const accessPolicyContext = {
		globalConfig: layered.globalValue,
		effectiveConfig: layered.value,
		globalConfigExists: layered.global.exists,
	};
	const modelSection: ResolvedModelsSection =
		rawModelSection.configured && rawModelSection.ok
			? {
					...rawModelSection,
					config: applyProviderAccessPolicy(
						rawModelSection.config,
						accessPolicyContext,
					),
				}
			: rawModelSection;
	const localOAuthAdmissions = {
		openai: resolveLocalOAuthAdmission({
			providerId: "openai",
			...accessPolicyContext,
		}).admitted,
		anthropic: resolveLocalOAuthAdmission({
			providerId: "anthropic",
			...accessPolicyContext,
		}).admitted,
	};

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
	if (
		isProjectImageEndpointAuthBlocked({
			effectiveImageApiBaseUrl: imageGeneration.config.apiBaseUrl,
			globalValue: layered.globalValue,
			projectMergedFiles: layered.projectMergedFiles,
			projectEffectiveValue: layered.projectEffectiveValue,
			workspaceCredentials: layered.credentials.workspace,
		})
	) {
		imageGeneration.config = {
			...imageGeneration.config,
			authBlocked: true,
		};
	}
	const mcp = resolveMcpServers(authored.mcp, projectRoot);
	diagnostics.push(...mcp.diagnostics);
	const projectConfigExplicitlySetMcpServers =
		(isConfigRecord(layered.project.value?.mcp) &&
			layered.project.value.mcp.servers !== undefined) ||
		(isConfigRecord(layered.projectLocal.value?.mcp) &&
			layered.projectLocal.value.mcp.servers !== undefined);
	const projectMcpFile = projectConfigExplicitlySetMcpServers
		? { found: false, path: "", servers: [], diagnostics: [] }
		: await readProjectMcpJsonFile(projectRoot);
	diagnostics.push(...projectMcpFile.diagnostics);
	const mcpServers = mergeProjectMcpServers({
		layeredServers: mcp.servers,
		projectConfigExplicitlySetMcpServers,
		projectMcpFileServers: projectMcpFile.servers,
	});

	const setup = resolveSetupConfig(authored.setup);
	diagnostics.push(...setup.diagnostics);

	return {
		config: {
			skills: {
				...resolvedSkills,
				diagnostics: skillDiagnostics,
			},
			models: modelSection,
			localOAuthAdmissions,
			runtimeLimits: resolvedRuntimeLimits.limits,
			imageGeneration: imageGeneration.config,
			mcpServers,
			setup: setup.config,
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

function isProjectImageEndpointAuthBlocked(input: {
	effectiveImageApiBaseUrl: string;
	globalValue: Record<string, unknown>;
	projectMergedFiles: Record<string, unknown>;
	projectEffectiveValue: Record<string, unknown>;
	workspaceCredentials?: ScopedCredentials | undefined;
}): boolean {
	const effectiveImageUrl =
		normalizeEndpointUrl(input.effectiveImageApiBaseUrl) ||
		DEFAULT_IMAGE_API_BASE_URL;
	const globalImage = isConfigRecord(input.globalValue.image_generation)
		? input.globalValue.image_generation
		: undefined;
	const globalImageUrl =
		globalImage && typeof globalImage.api_base_url === "string"
			? normalizeEndpointUrl(globalImage.api_base_url) ||
				DEFAULT_IMAGE_API_BASE_URL
			: DEFAULT_IMAGE_API_BASE_URL;
	const projectImage = isConfigRecord(input.projectMergedFiles.image_generation)
		? input.projectMergedFiles.image_generation
		: undefined;
	const projectImageUrl =
		projectImage && typeof projectImage.api_base_url === "string"
			? normalizeEndpointUrl(projectImage.api_base_url)
			: "";

	const globalModels = isConfigRecord(input.globalValue.models)
		? input.globalValue.models
		: undefined;
	const globalOpenAi =
		globalModels &&
		isConfigRecord(globalModels.providers) &&
		isConfigRecord(globalModels.providers.openai)
			? globalModels.providers.openai
			: undefined;
	const globalOpenAiBaseUrl =
		globalOpenAi && typeof globalOpenAi.base_url === "string"
			? normalizeEndpointUrl(globalOpenAi.base_url)
			: "";

	const projectModels = isConfigRecord(input.projectMergedFiles.models)
		? input.projectMergedFiles.models
		: undefined;
	const projectOpenAi =
		projectModels &&
		isConfigRecord(projectModels.providers) &&
		isConfigRecord(projectModels.providers.openai)
			? projectModels.providers.openai
			: undefined;
	const projectOpenAiBaseUrl =
		projectOpenAi && typeof projectOpenAi.base_url === "string"
			? normalizeEndpointUrl(projectOpenAi.base_url)
			: "";

	const projectEffectiveModels = isConfigRecord(
		input.projectEffectiveValue.models,
	)
		? input.projectEffectiveValue.models
		: undefined;
	const projectEffectiveOpenAi =
		projectEffectiveModels &&
		isConfigRecord(projectEffectiveModels.providers) &&
		isConfigRecord(projectEffectiveModels.providers.openai)
			? projectEffectiveModels.providers.openai
			: undefined;

	const hasProjectBoundKey =
		typeof projectEffectiveOpenAi?.api_key === "string" &&
		projectEffectiveOpenAi.api_key.trim().length > 0;
	if (hasProjectBoundKey) {
		const workspaceBoundTarget =
			normalizeEndpointUrl(
				input.workspaceCredentials?.targets?.providers?.openai?.base_url ?? "",
			) ||
			projectOpenAiBaseUrl ||
			DEFAULT_IMAGE_API_BASE_URL;
		return effectiveImageUrl !== workspaceBoundTarget;
	}

	const hasProjectExplicitEnv =
		projectOpenAi?.auth_source !== "api_key" &&
		projectOpenAi?.auth_source !== "codex_chatgpt" &&
		typeof projectOpenAi?.api_key_env === "string" &&
		projectOpenAi.api_key_env.trim().length > 0;
	if (hasProjectExplicitEnv) {
		const projectEnvTarget =
			projectOpenAiBaseUrl || globalOpenAiBaseUrl || DEFAULT_IMAGE_API_BASE_URL;
		return effectiveImageUrl !== projectEnvTarget;
	}

	if (
		projectImageUrl &&
		projectImageUrl !== DEFAULT_IMAGE_API_BASE_URL &&
		projectImageUrl !== globalImageUrl
	) {
		return true;
	}

	if (
		projectOpenAiBaseUrl &&
		projectOpenAiBaseUrl !== (globalOpenAiBaseUrl || DEFAULT_IMAGE_API_BASE_URL)
	) {
		return true;
	}

	return false;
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
