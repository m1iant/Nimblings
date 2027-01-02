import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectCodexChatGptAuth } from "../../codexAccount";
import {
	isConfigRecord,
	resolveEnvKeyAdmission,
	resolveLocalOAuthAdmission,
} from "../../config";
import type { DetectedLocalAccessDTO } from "./setupContracts";

function inspectClaudeOAuthReadOnly(
	userHome: string | undefined,
): { status: "ready" | "expired" | "missing" } {
	const credPath = join(
		userHome ?? homedir(),
		".claude",
		".credentials.json",
	);
	if (!existsSync(credPath)) return { status: "missing" };
	try {
		const parsed = JSON.parse(readFileSync(credPath, "utf8")) as {
			claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
		};
		const token =
			typeof parsed.claudeAiOauth?.accessToken === "string"
				? parsed.claudeAiOauth.accessToken.trim()
				: "";
		if (!token) return { status: "missing" };
		const expiresAt = parsed.claudeAiOauth?.expiresAt;
		if (
			typeof expiresAt === "number" &&
			Number.isFinite(expiresAt) &&
			expiresAt <= Date.now()
		) {
			return { status: "expired" };
		}
		return { status: "ready" };
	} catch {
		return { status: "missing" };
	}
}

function readProviderAuthSource(
	config: unknown,
	providerId: "openai" | "anthropic",
): { authSource?: string; apiKeyEnv?: string; baseUrl?: string } {
	if (!isConfigRecord(config)) return {};
	const models = config.models;
	if (!isConfigRecord(models)) return {};
	const providers = models.providers;
	if (!isConfigRecord(providers)) return {};
	const entry = providers[providerId];
	if (!isConfigRecord(entry)) return {};
	return {
		authSource:
			typeof entry.auth_source === "string" ? entry.auth_source : undefined,
		apiKeyEnv:
			typeof entry.api_key_env === "string" ? entry.api_key_env : undefined,
		baseUrl: typeof entry.base_url === "string" ? entry.base_url : undefined,
	};
}

export function discoverLocalAccess(input: {
	userHome?: string;
	codexHome?: string;
	readEnv: (name: string) => string | undefined;
	globalConfig: unknown;
	effectiveConfig: unknown;
	globalConfigExists: boolean;
}): DetectedLocalAccessDTO[] {
	const codexHome =
		input.codexHome ??
		(input.userHome ? join(input.userHome, ".codex") : undefined);
	const codex = inspectCodexChatGptAuth(
		codexHome ? { codexHome } : {},
	);
	const codexStatus: DetectedLocalAccessDTO["status"] =
		codex.status === "ready"
			? "ready"
			: codex.reason === "access_token_expired"
				? "expired"
				: "missing";
	const codexAdmitted = resolveLocalOAuthAdmission({
		providerId: "openai",
		globalConfig: input.globalConfig,
		effectiveConfig: input.effectiveConfig,
		globalConfigExists: input.globalConfigExists,
	}).admitted;

	const claude = inspectClaudeOAuthReadOnly(input.userHome);
	const claudeAdmitted = resolveLocalOAuthAdmission({
		providerId: "anthropic",
		globalConfig: input.globalConfig,
		effectiveConfig: input.effectiveConfig,
		globalConfigExists: input.globalConfigExists,
	}).admitted;

	const openaiKeyPresent = Boolean(input.readEnv("OPENAI_API_KEY")?.trim());
	const openaiGlobalCfg = readProviderAuthSource(input.globalConfig, "openai");
	const openaiEnvAdmitted = resolveEnvKeyAdmission({
		providerId: "openai",
		apiKeyEnv: "OPENAI_API_KEY",
		baseUrl: openaiGlobalCfg.baseUrl,
		globalConfig: input.globalConfig,
	}).admitted;

	const anthropicKeyPresent = Boolean(
		input.readEnv("ANTHROPIC_API_KEY")?.trim(),
	);
	const anthropicGlobalCfg = readProviderAuthSource(
		input.globalConfig,
		"anthropic",
	);
	const anthropicEnvAdmitted = resolveEnvKeyAdmission({
		providerId: "anthropic",
		apiKeyEnv: "ANTHROPIC_API_KEY",
		baseUrl: anthropicGlobalCfg.baseUrl,
		globalConfig: input.globalConfig,
	}).admitted;

	return [
		{
			id: "codex_chatgpt",
			kind: "local_oauth",
			provider_id: "openai",
			auth_source: "codex_chatgpt",
			label: "Codex (ChatGPT login)",
			description:
				"Reuse your local Codex CLI sign-in for OpenAI models without configuring a separate API key.",
			status: codexStatus,
			detected: codexStatus !== "missing",
			admitted: codexAdmitted,
			recommended: codexStatus === "ready",
			...(codexStatus === "expired"
				? { note: "Local Codex session expired. Run `codex login` then click Re-detect." }
				: {}),
		},
		{
			id: "openai_api_key_env",
			kind: "api_key_env",
			provider_id: "openai",
			auth_source: "api_key_env",
			label: "OpenAI API Key (OPENAI_API_KEY)",
			description:
				"Use the OPENAI_API_KEY environment variable from the Nimblings host process (billed via OpenAI API).",
			status: openaiKeyPresent ? "ready" : "missing",
			detected: openaiKeyPresent,
			admitted: openaiEnvAdmitted && openaiKeyPresent,
			env_var: "OPENAI_API_KEY",
		},
		{
			id: "anthropic_api_key_env",
			kind: "api_key_env",
			provider_id: "anthropic",
			auth_source: "api_key_env",
			label: "Anthropic API Key (ANTHROPIC_API_KEY)",
			description:
				"Use the ANTHROPIC_API_KEY environment variable from the Nimblings host process (billed via Anthropic API).",
			status: anthropicKeyPresent ? "ready" : "missing",
			detected: anthropicKeyPresent,
			admitted: anthropicEnvAdmitted && anthropicKeyPresent,
			env_var: "ANTHROPIC_API_KEY",
		},
		{
			id: "claude_oauth",
			kind: "local_oauth",
			provider_id: "anthropic",
			auth_source: "claude_oauth",
			label: "Claude Code (local OAuth)",
			description:
				"Local Claude Code credentials detected on this host. For third-party tools, an Anthropic API key is recommended.",
			status: claude.status,
			detected: claude.status !== "missing",
			admitted: claudeAdmitted,
			note:
				claude.status === "expired"
					? "Local Claude Code token is expired."
					: "Anthropic recommends using an API key for third-party integrations.",
		},
	];
}
