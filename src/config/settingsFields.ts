import {
	DEFAULT_IMAGE_API_BASE_URL,
	DEFAULT_IMAGE_GENERATION_CONFIG,
} from "./imageGeneration";
import { attachmentSettings } from "./attachmentRetention";
import { DEFAULT_OPENAI_MODEL_ID } from "./modelRuntimeConfig";
import { DEFAULT_PROJECT_RUNTIME_LIMITS } from "./runtimeLimits";
import {
	ANTHROPIC_MODEL_PRESETS,
	effortDisplayName,
	MODEL_PRESETS,
	OPENAI_MODEL_PRESETS,
} from "../core";
import { MODEL_REASONING_EFFORTS } from "../core";

export type SettingsValue = string | number | boolean | string[] | null;

/** Configuration-owned field metadata, independent of transport and saved values. */
export type SettingsFieldDefinition = {
	key: string;
	label: string;
	description: string;
	section: "attachments" | "models" | "images" | "skills" | "runtime" | "mcp";
	type: "secret" | "string" | "number" | "boolean" | "string_list" | "select" | "mcp_servers" | "custom_providers" | "model_proxies" | "model_aliases";
	options?: { value: string; label: string }[];
	default_value?: SettingsValue;
	min?: number;
	max?: number;
	allow_unlimited?: boolean;
};
const models = (
	key: string,
	label: string,
	description: string,
	extra: Partial<SettingsFieldDefinition> = {},
): SettingsFieldDefinition => ({
	key: `models.${key}`,
	label,
	description,
	section: "models",
	type: "string",
	...extra,
});

const PROVIDER_OPTIONS = [
	{ value: "openai", label: "OpenAI" },
	{ value: "anthropic", label: "Anthropic" },
	{ value: "gateway", label: "Custom Gateway (OpenAI-Compatible)" },
];

export const SETTINGS_FIELDS: readonly SettingsFieldDefinition[] = [
	{
		key: "attachments.large_file_threshold_mb", label: "Large file threshold (MiB)",
		description: "Session attachments at or above this size are eligible for cleanup across all workspaces.",
		section: "attachments", type: "number", ...attachmentSettings.large_file_threshold_mb,
	},
	{
		key: "attachments.large_file_retention_days", label: "Large file retention (days)",
		description: "Age is measured from publication. Upload files to the project to keep them indefinitely.",
		section: "attachments", type: "number", ...attachmentSettings.large_file_retention_days,
	},
	{key: "mcp.servers", label: "MCP servers", description: "Shared workspace connections. Project inherits the Global server list unless overridden. Credentials are never returned.", section: "mcp", type: "mcp_servers", default_value: "[]"},
	models(
		"custom_providers",
		"Custom URL providers",
		"OpenAI-Compatible or Anthropic-Compatible gateways with their own Base URL and credentials.",
		{ type: "custom_providers", default_value: "[]" },
	),
	models(
		"proxies",
		"Network proxies",
		"Reusable HTTP/HTTPS and SOCKS5 proxy profiles shared across model providers. Passwords are stored in credentials.json and never returned.",
		{ type: "model_proxies", default_value: "[]" },
	),
	models(
		"default_proxy_id",
		"Global model proxy",
		"Saved proxy used by all model providers unless a provider overrides it or selects Direct.",
	),
	...(["openai", "anthropic"] as const).map((provider) =>
		models(
			`providers.${provider}.local_oauth_enabled`,
			provider === "openai" ? "OpenAI local OAuth" : "Anthropic local OAuth",
			"Allow Nimblings to use the local login for model discovery and requests.",
			{ type: "boolean", default_value: true },
		),
	),
	models(
		"providers.openai.proxy_id",
		"OpenAI proxy",
		"Proxy override for OpenAI (Codex OAuth / API Key). Leave unset to inherit the Global model proxy, or set to direct to bypass proxies.",
	),
	models(
		"providers.anthropic.proxy_id",
		"Anthropic proxy",
		"Proxy override for Anthropic (Claude OAuth / API Key). Leave unset to inherit the Global model proxy, or set to direct to bypass proxies.",
	),
	models(
		"providers.gateway.proxy_id",
		"Custom Gateway proxy",
		"Proxy override for Custom Gateway. Leave unset to inherit the Global model proxy, or set to direct to bypass proxies.",
	),
	models(
		"aliases",
		"Model aliases",
		"Short names mapped to a Provider + Model (+ optional Effort) for quick selection.",
		{ type: "model_aliases", default_value: "[]" },
	),
	models(
		"default_provider_id",
		"Default provider",
		"Provider used when a runtime does not override it.",
		{
			type: "select",
			options: PROVIDER_OPTIONS,
			default_value: "openai",
		},
	),
	models(
		"default_model_id",
		"Default model",
		"Model used by the default provider; reset to use its configured model.",
		{ options: MODEL_PRESETS },
	),
	models(
		"providers.openai.model_id",
		"OpenAI model",
		"OpenAI model identifier.",
		{ default_value: DEFAULT_OPENAI_MODEL_ID, options: OPENAI_MODEL_PRESETS },
	),
	models(
		"providers.openai.local_oauth_enabled",
		"Enable local Codex login",
		"Allow Nimblings to use the locally signed-in Codex (ChatGPT) account.",
		{ type: "boolean" },
	),
	models(
		"providers.openai.auth_source",
		"OpenAI access",
		"Use local Codex OAuth login, or an OpenAI API Key.",
		{
			type: "select",
			options: [
				{ value: "codex_chatgpt", label: "Local OAuth (Codex)" },
				{ value: "api_key", label: "API Key" },
				{ value: "api_key_env", label: "API Key (environment)" },
				{ value: "unavailable", label: "Disabled (Not added)" },
			],
		},
	),
	models(
		"providers.openai.api_key_env",
		"OpenAI key environment variable",
		"Environment variable name only. API key values are never stored here.",
		{ default_value: "OPENAI_API_KEY" },
	),
	models(
		"providers.openai.base_url",
		"OpenAI base URL",
		"Optional OpenAI Responses API base URL. Leave empty to use OPENAI_BASE_URL or https://api.openai.com/v1.",
	),
	models(
		"providers.openai.reasoning_effort",
		"OpenAI reasoning effort",
		"Reasoning effort requested from the selected OpenAI model.",
		{
			type: "select",
			options: MODEL_REASONING_EFFORTS.map((value) => ({
				value,
				label: effortDisplayName(value),
			})),
		},
	),
	models(
		"providers.anthropic.model_id",
		"Anthropic model",
		"Configure a model before selecting Anthropic for a runtime.",
		{ options: ANTHROPIC_MODEL_PRESETS },
	),
	models(
		"providers.anthropic.local_oauth_enabled",
		"Enable local Claude Code login",
		"Allow Nimblings to use local Claude Code OAuth credentials when explicitly added.",
		{ type: "boolean" },
	),
	models(
		"providers.anthropic.auth_source",
		"Anthropic access",
		"Use local Claude Code OAuth login, or an Anthropic API Key.",
		{
			type: "select",
			options: [
				{ value: "claude_oauth", label: "Local OAuth (Claude Code)" },
				{ value: "api_key", label: "API Key" },
				{ value: "api_key_env", label: "API Key (environment)" },
				{ value: "unavailable", label: "Disabled (Not added)" },
			],
		},
	),
	models(
		"providers.anthropic.api_key_env",
		"Anthropic key environment variable",
		"Existing environment variable name containing an Anthropic API key.",
		{ default_value: "ANTHROPIC_API_KEY" },
	),
	models(
		"providers.anthropic.base_url",
		"Anthropic base URL",
		"Optional Anthropic-compatible Messages API base URL. Leave empty to use ANTHROPIC_BASE_URL or https://api.anthropic.com/v1.",
	),
	models(
		"providers.gateway.model_id",
		"Custom Gateway model",
		"Model ID served by your OpenAI-Compatible gateway (e.g. GPT, Gemini, DeepSeek, Qwen from /v1/models).",
		{ options: MODEL_PRESETS },
	),
	models(
		"providers.gateway.auth_source",
		"Custom Gateway access",
		"Authenticate with an API Key or environment variable for your OpenAI-Compatible gateway.",
		{
			type: "select",
			options: [
				{ value: "api_key", label: "API Key" },
				{ value: "api_key_env", label: "API Key (environment)" },
			],
		},
	),
	models(
		"providers.gateway.base_url",
		"Custom Gateway base URL",
		"OpenAI-Compatible Responses API base URL (for example https://gateway.example.com/v1 or https://openrouter.ai/api/v1).",
	),
	models(
		"providers.gateway.api_key_env",
		"Custom Gateway key environment variable",
		"Environment variable name containing your gateway API key (for example GATEWAY_API_KEY).",
		{ default_value: "OPENAI_API_KEY" },
	),
	models(
		"providers.gateway.reasoning_effort",
		"Custom Gateway reasoning effort",
		"Reasoning effort requested from models on the Custom Gateway.",
		{
			type: "select",
			options: MODEL_REASONING_EFFORTS.map((value) => ({
				value,
				label: effortDisplayName(value),
			})),
		},
	),
	...(
		[
			["captain_graph_generator", "Captain"],
			["teammate_default", "Teammate default"],
			["flow_runtime", "Default AINode"],
			["nimbling_agent", "Nimbling agent"],
		] as const
	).flatMap(([slot, label]) => [
		models(
			`${slot}.provider_id`,
			`${label} provider`,
			"Choose the provider for this role.",
			{ type: "select", options: PROVIDER_OPTIONS },
		),
		models(
			`${slot}.model_id`,
			`${label} model`,
			slot === "captain_graph_generator"
				? "Used by Captain."
				: slot === "teammate_default"
					? "Default model used by Teammates unless a Teammate sets its own model."
					: slot === "flow_runtime"
						? "Used by AINodes without a Teammate. An assigned Teammate uses its own settings."
						: "Used by temporary Nimbling Agents spawned during execution.",
			{ options: MODEL_PRESETS },
		),
		models(
			`${slot}.reasoning_effort`,
			`${label} effort`,
			"Reasoning effort for this role. Reset to inherit the provider default.",
			{
				type: "select",
				options: MODEL_REASONING_EFFORTS.map((value) => ({
					value,
					label: effortDisplayName(value),
				})),
			},
		),
	]),
	...(["openai", "anthropic", "gateway"] as const).map((provider) =>
		models(
			`providers.${provider}.api_key`,
			`${provider === "openai" ? "OpenAI" : provider === "anthropic" ? "Anthropic" : "Custom Gateway"} API Key`,
			"Enter a key to save it in your private credentials store (~/.nimblings/credentials.json). Saved keys are never written to project files or returned to the browser.",
			{ type: "secret" },
		),
	),
	{
		key: "image_generation.enabled",
		label: "Image generation",
		description:
			"Enable image generation and editing when an agent uses OpenAI and its login or API Key is available.",
		section: "images",
		type: "boolean",
		default_value: true,
	},
	{
		key: "image_generation.model",
		label: "Image model",
		description:
			"Model identifier served through the OpenAI Images API protocol. PNG/base64 responses and up to five reference images are required.",
		section: "images",
		type: "string",
		default_value: DEFAULT_IMAGE_GENERATION_CONFIG.model,
		options: [{ value: "gpt-image-2", label: "GPT Image 2" }],
	},
	{
		key: "image_generation.api_base_url",
		label: "Image API base URL",
		description:
			"OpenAI Images-compatible API base URL. Custom endpoints require an API Key; Codex login always uses its own backend.",
		section: "images",
		type: "string",
		default_value: DEFAULT_IMAGE_API_BASE_URL,
	},
	{
		key: "skills.global_skills_enabled",
		label: "Global skills",
		description: "Include ~/.nimblings/skills. Enabled by default.",
		section: "skills",
		type: "boolean",
		default_value: true,
	},
	{
		key: "skills.project_skills_enabled",
		label: "Project skills",
		description: "Include .nimblings/skills.local and .nimblings/skills, in that order. Enabled by default.",
		section: "skills",
		type: "boolean",
		default_value: true,
	},
	{
		key: "skills.codex_compatible_roots_enabled",
		label: "Legacy .agents compatibility",
		description:
			"Also search .agents/skills for projects that still use that folder.",
		section: "skills",
		type: "boolean",
		default_value: false,
	},
	{
		key: "skills.roots",
		label: "Additional skill folders",
		description:
			"Optional project-relative folders in addition to the default folders. A scope's list replaces the inherited list.",
		section: "skills",
		type: "string_list",
		default_value: [],
	},

	...(
		[
			["max_model_calls_per_turn", "Model calls per Flow turn", DEFAULT_PROJECT_RUNTIME_LIMITS.maxModelCallsPerTurn, 1],
			["max_tool_invocations_per_turn", "Tool calls per Flow turn", DEFAULT_PROJECT_RUNTIME_LIMITS.maxToolInvocationsPerTurn, 1],
			["max_captain_model_calls_per_turn", "Model calls per Captain turn", DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainModelCallsPerTurn, 1],
			["max_captain_tool_invocations_per_turn", "Tool calls per Captain turn", DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainToolInvocationsPerTurn, 1],
			["max_repair_attempts_per_node", "Repair attempts per node", DEFAULT_PROJECT_RUNTIME_LIMITS.maxRepairAttemptsPerNode, 0],
			["max_node_runs_per_flow_run", "Node visits per FlowRun", DEFAULT_PROJECT_RUNTIME_LIMITS.maxNodeRunsPerFlowRun, 1],
		] as const
	).map(
		([key, label, value, min]): SettingsFieldDefinition => ({
			key: `runtime_limits.${key}`,
			label,
			description: value === null
				? "Optional total limit. Unlimited leaves this total uncapped; repeated-failure and per-node protections still apply."
				: "Maximum automatic Guard repair attempts per node.",
			section: "runtime",
			type: "number",
			default_value: value,
			...(value === null ? { allow_unlimited: true } : {}),
			min,
			max: Number.MAX_SAFE_INTEGER,
		}),
	),
];
