import { createHash } from "node:crypto";
import { isSafeProxyUrl, normalizeProxyUrl } from "../../config";
import type {
	DetectedProxyCandidateDTO,
	ProxyEnvironmentDiscoveryDTO,
} from "./setupContracts";

export const PROXY_ENV_VAR_ALLOWLIST = [
	"HTTPS_PROXY",
	"https_proxy",
	"HTTP_PROXY",
	"http_proxy",
	"ALL_PROXY",
	"all_proxy",
] as const;

const NO_PROXY_ENV_VAR_ALLOWLIST = ["NO_PROXY", "no_proxy"] as const;

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

export type ResolvedHostProxyCandidate = {
	dto: DetectedProxyCandidateDTO;
	normalizedUrl?: string;
	username?: string;
	password?: string;
};

function decodeCredentialComponent(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function parseProxyEnvValue(
	raw: string,
): {
	displayUrl: string;
	protocol: DetectedProxyCandidateDTO["protocol"];
	hasCredentials: boolean;
	importable: boolean;
	normalizedUrl?: string;
	username?: string;
	password?: string;
	note?: string;
} {
	const trimmed = raw.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return {
			displayUrl: "(invalid proxy URL)",
			protocol: "unsupported",
			hasCredentials: false,
			importable: false,
			note: "Malformed proxy URL in host environment.",
		};
	}

	const rawProtocol = parsed.protocol.toLowerCase();
	const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
	const username = parsed.username
		? decodeCredentialComponent(parsed.username)
		: undefined;
	const password = parsed.password
		? decodeCredentialComponent(parsed.password)
		: undefined;

	const hostPart = parsed.port
		? `${parsed.hostname}:${parsed.port}`
		: parsed.hostname;
	const redactedUrl = `${rawProtocol}//${hostPart}`;

	if (!SUPPORTED_PROTOCOLS.has(rawProtocol)) {
		return {
			displayUrl: redactedUrl,
			protocol: "unsupported",
			hasCredentials,
			importable: false,
			note: `Protocol '${rawProtocol.replace(/:$/, "")}' is not supported by Nimblings proxy profiles.`,
		};
	}

	const protocol = rawProtocol.replace(
		/:$/,
		"",
	) as Exclude<DetectedProxyCandidateDTO["protocol"], "unsupported">;

	if (
		(parsed.pathname && parsed.pathname !== "/") ||
		parsed.search ||
		parsed.hash
	) {
		return {
			displayUrl: redactedUrl,
			protocol,
			hasCredentials,
			importable: false,
			note: "Proxy URL contains a path, query, or fragment and cannot be imported directly.",
		};
	}

	if (!isSafeProxyUrl(redactedUrl)) {
		return {
			displayUrl: redactedUrl,
			protocol,
			hasCredentials,
			importable: false,
			note: "Proxy URL host or port is invalid for Nimblings proxy profiles.",
		};
	}

	const normalizedUrl = normalizeProxyUrl(redactedUrl);
	if (
		(protocol === "socks5" || protocol === "socks5h") &&
		username &&
		!password
	) {
		return {
			displayUrl: normalizedUrl,
			protocol,
			hasCredentials,
			importable: false,
			note: "SOCKS5 proxy authentication requires both username and password.",
		};
	}

	return {
		displayUrl: normalizedUrl,
		protocol,
		hasCredentials,
		importable: true,
		normalizedUrl,
		...(username ? { username } : {}),
		...(password ? { password } : {}),
		...(hasCredentials
			? {
					note: "Includes credentials; password will be saved securely in credentials.json, never in config.json.",
				}
			: {}),
	};
}

function makeCandidateId(key: string): string {
	const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
	return `env_proxy_${digest}`;
}

export function discoverHostProxyCandidates(
	readEnv: (name: string) => string | undefined,
): {
	discovery: ProxyEnvironmentDiscoveryDTO;
	resolved: ResolvedHostProxyCandidate[];
} {
	const grouped = new Map<
		string,
		{
			sources: string[];
			parsed: ReturnType<typeof parseProxyEnvValue>;
		}
	>();

	for (const envName of PROXY_ENV_VAR_ALLOWLIST) {
		const raw = readEnv(envName)?.trim();
		if (!raw) continue;
		const parsed = parseProxyEnvValue(raw);
		const dedupKey = `${parsed.protocol}|${parsed.displayUrl}|${parsed.username ?? ""}|${parsed.password ?? ""}|${parsed.importable ? "1" : "0"}`;
		const existing = grouped.get(dedupKey);
		if (existing) {
			if (!existing.sources.includes(envName)) existing.sources.push(envName);
		} else {
			grouped.set(dedupKey, { sources: [envName], parsed });
		}
	}

	const resolved: ResolvedHostProxyCandidate[] = [];
	for (const [dedupKey, entry] of grouped.entries()) {
		const candidateId = makeCandidateId(
			`${dedupKey}|${entry.sources.join(",")}`,
		);
		const dto: DetectedProxyCandidateDTO = {
			candidate_id: candidateId,
			sources: entry.sources,
			display_url: entry.parsed.displayUrl,
			protocol: entry.parsed.protocol,
			has_credentials: entry.parsed.hasCredentials,
			importable: entry.parsed.importable,
			...(entry.parsed.note ? { note: entry.parsed.note } : {}),
		};
		resolved.push({
			dto,
			normalizedUrl: entry.parsed.normalizedUrl,
			username: entry.parsed.username,
			password: entry.parsed.password,
		});
	}

	let noProxyCount = 0;
	for (const name of NO_PROXY_ENV_VAR_ALLOWLIST) {
		const raw = readEnv(name)?.trim();
		if (!raw) continue;
		const entries = raw
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
		if (entries.length > noProxyCount) noProxyCount = entries.length;
	}

	return {
		discovery: {
			candidates: resolved.map((entry) => entry.dto),
			no_proxy_detected: noProxyCount > 0,
			no_proxy_entries: noProxyCount,
		},
		resolved,
	};
}

export function resolveProxyImport(
	candidateId: string,
	readEnv: (name: string) => string | undefined,
):
	| { ok: true; candidate: ResolvedHostProxyCandidate }
	| { ok: false; message: string } {
	const { resolved } = discoverHostProxyCandidates(readEnv);
	const match = resolved.find(
		(entry) => entry.dto.candidate_id === candidateId,
	);
	if (!match) {
		return {
			ok: false,
			message:
				"Detected proxy environment changed or is no longer present. Re-detect environment before importing.",
		};
	}
	if (!match.dto.importable || !match.normalizedUrl) {
		return {
			ok: false,
			message:
				match.dto.note ??
				"Selected host proxy candidate cannot be imported as a Nimblings proxy profile.",
		};
	}
	return { ok: true, candidate: match };
}
