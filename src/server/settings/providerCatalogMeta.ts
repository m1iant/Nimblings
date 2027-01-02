import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectCodexChatGptAuth } from "../../codexAccount";
import {
	isConfigRecord,
	resolveBuiltInBaseUrl,
	resolveEffectiveModelProxyForProviderStrict,
	type ResolvedEffectiveModelProxy,
} from "../../config";
import type {
	ProviderCatalogModelDTO,
	ProviderCatalogSource,
	ProviderCatalogState,
} from "./settingsContracts";

export type ProxyDisplayMeta = {
	proxy_mode: "system" | "direct" | "proxy";
	proxy_label: string;
};

export function describeProxyForCatalog(
	globalModelsRaw: unknown,
	providerId: string,
	resolved?: ResolvedEffectiveModelProxy,
): ProxyDisplayMeta {
	const effective =
		resolved ??
		(() => {
			const res = resolveEffectiveModelProxyForProviderStrict(
				globalModelsRaw,
				providerId,
			);
			return res.ok ? res.proxy : undefined;
		})();
	if (!effective || effective.mode === "system") {
		return { proxy_mode: "system", proxy_label: "System env" };
	}
	if (effective.mode === "direct") {
		return { proxy_mode: "direct", proxy_label: "Direct" };
	}
	let label = effective.proxy.id;
	if (isConfigRecord(globalModelsRaw) && Array.isArray(globalModelsRaw.proxies)) {
		const match = globalModelsRaw.proxies.find(
			(item) =>
				isConfigRecord(item) &&
				typeof item.id === "string" &&
				item.id.trim() === effective.proxy.id,
		);
		if (isConfigRecord(match) && typeof match.label === "string" && match.label.trim()) {
			label = match.label.trim();
		}
	}
	return { proxy_mode: "proxy", proxy_label: label };
}

export function isCodexLocalAuthReady(userHome?: string): boolean {
	const codexHome = userHome ? join(userHome, ".codex") : undefined;
	const status = inspectCodexChatGptAuth(codexHome ? { codexHome } : {});
	return status.status === "ready";
}

export function isClaudeLocalAuthReady(userHome?: string): boolean {
	const credPath = join(
		userHome ?? homedir(),
		".claude",
		".credentials.json",
	);
	if (!existsSync(credPath)) return false;
	try {
		const parsed = JSON.parse(readFileSync(credPath, "utf8")) as {
			claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
		};
		const token =
			typeof parsed.claudeAiOauth?.accessToken === "string"
				? parsed.claudeAiOauth.accessToken.trim()
				: "";
		if (!token) return false;
		const expiresAt = parsed.claudeAiOauth?.expiresAt;
		if (
			typeof expiresAt === "number" &&
			Number.isFinite(expiresAt) &&
			expiresAt <= Date.now()
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function catalogStateForOutcome(input: {
	admitted: boolean;
	hasModels: boolean;
	source: ProviderCatalogSource;
	error?: string;
}): ProviderCatalogState {
	if (!input.admitted) return "unavailable";
	if (input.error) {
		return input.hasModels &&
			(input.source === "memory_cache" || input.source === "local_cache")
			? "stale"
			: "error";
	}
	if (input.source === "none") return "idle";
	return "ready";
}

export function parseRefreshProviderTarget(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isConfigRecord(raw)) return undefined;
	if (raw.provider_id === undefined) return undefined;
	if (typeof raw.provider_id !== "string") return "";
	const trimmed = raw.provider_id.trim();
	return /^[A-Za-z0-9._-]{1,64}$/.test(trimmed) ? trimmed : "";
}

const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";

export function anthropicModelsEndpoint(
	rawBaseUrl: unknown,
	readEnv?: (name: string) => string | undefined,
):
	| {
			ok: true;
			baseUrl: string;
			modelsUrl: string;
			isCustom: boolean;
	  }
	| { ok: false } {
	const configured = typeof rawBaseUrl === "string" ? rawBaseUrl.trim() : "";
	const resolved = resolveBuiltInBaseUrl({
		providerId: "anthropic",
		configuredBaseUrl: configured || undefined,
		readEnv,
	});
	try {
		const parsed = new URL(resolved);
		const protocol = parsed.protocol.toLowerCase();
		if (protocol !== "http:" && protocol !== "https:") return { ok: false };
		const normalized = resolved.replace(/\/+$/, "");
		return {
			ok: true,
			baseUrl: normalized,
			modelsUrl: `${normalized}/models`,
			isCustom: normalized.toLowerCase() !== DEFAULT_ANTHROPIC_BASE_URL,
		};
	} catch {
		return { ok: false };
	}
}

export function catalogCredentialKey(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export function isTestCatalogEnv(): boolean {
	return (
		process.env.NODE_ENV === "test" ||
		process.env.VITEST === "true" ||
		process.argv.some((arg) => arg.includes("vitest"))
	);
}

export function mergeCatalogModelOptions(
	primary: readonly ProviderCatalogModelDTO[],
	fallback: readonly ProviderCatalogModelDTO[],
): ProviderCatalogModelDTO[] {
	const seen = new Set<string>();
	const out: ProviderCatalogModelDTO[] = [];
	for (const item of [...primary, ...fallback]) {
		if (!item.value || seen.has(item.value)) continue;
		seen.add(item.value);
		out.push(item);
	}
	return out;
}

export function formatCatalogProxyError(
	diagnostics: { path?: string; message: string }[],
): string {
	const first = diagnostics[0];
	if (!first) return "Invalid model proxy configuration.";
	return first.path
		? `Invalid proxy configuration (${first.path}): ${first.message}`
		: `Invalid proxy configuration: ${first.message}`;
}
