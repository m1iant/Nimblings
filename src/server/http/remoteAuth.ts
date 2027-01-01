import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { jsonResponse } from "./jsonResponse";
import { readNodeRequestBody } from "./server";
import type { SseStringFrameStream } from "./sse";

export const REMOTE_AUTH_COOKIE_NAME = "nimblings_auth";
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 10;
const DEFAULT_LOCKOUT_MS = 60_000;
const MAX_TRACKED_CLIENT_IPS = 1024;
const MAX_ACTIVE_SESSIONS = 128;
const MAX_LOGIN_BODY_BYTES = 4 * 1024;
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export type RemoteAuthConfig = {
	password: string;
	secureCookie?: boolean;
	sessionTtlMs?: number;
	maxFailedAttempts?: number;
	lockoutMs?: number;
	now?: () => number;
};

export type RemoteAuthGate = {
	readonly enabled: boolean;
	handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
	isAuthenticated(request: IncomingMessage): boolean;
	sessionIdFor(request: IncomingMessage): string | undefined;
	trackLiveStream(request: IncomingMessage, stream: SseStringFrameStream): () => void;
	revokeAll(): void;
};

type SessionRecord = {
	expiresAt: number;
	streams: Set<SseStringFrameStream>;
	expireTimer?: ReturnType<typeof setTimeout>;
};
const MAX_TIMEOUT_MS = 2_147_483_647;

type FailureRecord = {
	count: number;
	lockedUntil: number;
	lastSeenAt: number;
};

export function generateAccessPassword(): string {
	const groups: string[] = [];
	const bytes = randomBytes(12);
	for (let group = 0; group < 3; group += 1) {
		let part = "";
		for (let i = 0; i < 4; i += 1) {
			const byte = bytes[group * 4 + i] ?? 0;
			part += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
		}
		groups.push(part);
	}
	return groups.join("-");
}

export function isLoopbackHost(host: string): boolean {
	const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
	return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export function createRemoteAuthGate(config?: RemoteAuthConfig): RemoteAuthGate {
	if (!config) {
		return createDisabledAuthGate();
	}
	const expectedDigest = sha256(config.password);
	const secureCookie = config.secureCookie === true;
	const sessionTtlMs = config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
	const maxFailedAttempts = config.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
	const lockoutMs = config.lockoutMs ?? DEFAULT_LOCKOUT_MS;
	const now = config.now ?? Date.now;
	const sessions = new Map<string, SessionRecord>();
	const failures = new Map<string, FailureRecord>();

	function deleteSession(token: string): void {
		const record = sessions.get(token);
		if (!record) return;
		if (record.expireTimer) clearTimeout(record.expireTimer);
		closeStreams(record.streams);
		sessions.delete(token);
	}

	function scheduleExpiration(token: string, record: SessionRecord): void {
		if (record.expireTimer) clearTimeout(record.expireTimer);
		const remaining = record.expiresAt - now();
		if (remaining <= 0) {
			deleteSession(token);
			return;
		}
		const delay = Math.min(remaining, MAX_TIMEOUT_MS);
		const timer = setTimeout(() => {
			const current = sessions.get(token);
			if (!current) return;
			if (current.expiresAt <= now()) {
				deleteSession(token);
			} else {
				scheduleExpiration(token, current);
			}
		}, delay);
		timer.unref?.();
		record.expireTimer = timer;
	}

	function pruneExpiredSessions(time: number): void {
		for (const [token, record] of sessions) {
			if (record.expiresAt <= time) {
				deleteSession(token);
			}
		}
	}

	function lookupSession(request: IncomingMessage): { token: string; record: SessionRecord } | undefined {
		const token = readCookie(request.headers.cookie, REMOTE_AUTH_COOKIE_NAME);
		if (!token) return undefined;
		const record = sessions.get(token);
		if (!record) return undefined;
		if (record.expiresAt <= now()) {
			deleteSession(token);
			return undefined;
		}
		return { token, record };
	}

	function isAuthenticated(request: IncomingMessage): boolean {
		return lookupSession(request) !== undefined;
	}

	function sessionIdFor(request: IncomingMessage): string | undefined {
		return lookupSession(request)?.token;
	}

	function trackLiveStream(request: IncomingMessage, stream: SseStringFrameStream): () => void {
		const found = lookupSession(request);
		if (!found) {
			try {
				stream.close();
			} catch {
				// Best-effort close on already-expired session.
			}
			return () => {};
		}
		found.record.streams.add(stream);
		return () => {
			found.record.streams.delete(stream);
		};
	}

	function revokeAll(): void {
		for (const token of [...sessions.keys()]) {
			deleteSession(token);
		}
	}

	function buildCookieHeader(value: string, maxAgeSeconds: number, request: IncomingMessage): string {
		const secure = secureCookie || requestIsHttps(request);
		const parts = [
			`${REMOTE_AUTH_COOKIE_NAME}=${value}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Lax",
			`Max-Age=${maxAgeSeconds}`,
		];
		if (secure) parts.push("Secure");
		return parts.join("; ");
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
		const pathname = extractPathname(request.url);
		const method = (request.method ?? "GET").toUpperCase();

		if (pathname === "/auth/status") {
			if (method !== "GET" && method !== "HEAD") {
				writeJson(response, 405, { status: "method_not_allowed", message: "GET required." }, { allow: "GET, HEAD" });
				return true;
			}
			const authenticated = isAuthenticated(request);
			writeJson(response, 200, { required: true, authenticated }, { "cache-control": "no-store" });
			return true;
		}

		if (pathname === "/auth/login") {
			if (method !== "POST") {
				writeJson(response, 405, { status: "method_not_allowed", message: "POST required." }, { allow: "POST" });
				return true;
			}
			const csrfError = checkSameOriginMutation(request);
			if (csrfError) {
				writeJson(response, 403, csrfError, { "cache-control": "no-store" });
				return true;
			}
			const time = now();
			const clientKey = request.socket?.remoteAddress || "unknown";
			const failure = failures.get(clientKey);
			if (failure && failure.lockedUntil > time) {
				const retryAfter = Math.max(1, Math.ceil((failure.lockedUntil - time) / 1000));
				writeJson(
					response,
					429,
					{
						status: "too_many_requests",
						code: "rate_limited",
						message: `Too many failed attempts. Try again in ${retryAfter}s.`,
						retry_after_seconds: retryAfter,
					},
					{ "cache-control": "no-store", "retry-after": String(retryAfter) },
				);
				return true;
			}
			const rawBody = await readNodeRequestBody(request, MAX_LOGIN_BODY_BYTES);
			if (typeof rawBody !== "string") {
				writeJson(response, 413, { status: "payload_too_large", message: "Login payload is too large." }, { "cache-control": "no-store" });
				return true;
			}
			let password: unknown;
			try {
				const parsed: unknown = JSON.parse(rawBody);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					password = (parsed as Record<string, unknown>).password;
				}
			} catch {
				writeJson(response, 400, { status: "invalid_request", message: "Expected JSON body with password." }, { "cache-control": "no-store" });
				return true;
			}
			if (typeof password !== "string" || !timingSafeEqual(sha256(password), expectedDigest)) {
				recordFailure(failures, clientKey, time, maxFailedAttempts, lockoutMs);
				writeJson(
					response,
					401,
					{ status: "unauthorized", code: "invalid_password", message: "Invalid access password." },
					{ "cache-control": "no-store" },
				);
				return true;
			}
			failures.delete(clientKey);
			pruneExpiredSessions(time);
			if (sessions.size >= MAX_ACTIVE_SESSIONS) {
				const oldestKey = sessions.keys().next().value;
				if (oldestKey) {
					deleteSession(oldestKey);
				}
			}
			const token = randomBytes(32).toString("hex");
			const record: SessionRecord = { expiresAt: time + sessionTtlMs, streams: new Set() };
			sessions.set(token, record);
			scheduleExpiration(token, record);
			writeJson(
				response,
				200,
				{ status: "ok", required: true, authenticated: true },
				{
					"cache-control": "no-store",
					"set-cookie": buildCookieHeader(token, Math.floor(sessionTtlMs / 1000), request),
				},
			);
			return true;
		}

		if (pathname === "/auth/logout") {
			if (method !== "POST") {
				writeJson(response, 405, { status: "method_not_allowed", message: "POST required." }, { allow: "POST" });
				return true;
			}
			const csrfError = checkSameOriginMutation(request);
			if (csrfError) {
				writeJson(response, 403, csrfError, { "cache-control": "no-store" });
				return true;
			}
			const existing = lookupSession(request);
			if (existing) {
				deleteSession(existing.token);
			}
			writeJson(
				response,
				200,
				{ status: "ok", required: true, authenticated: false },
				{
					"cache-control": "no-store",
					"set-cookie": buildCookieHeader("", 0, request),
				},
			);
			return true;
		}

		if ((method === "GET" || method === "HEAD") && isPublicWebShellPath(pathname)) {
			return false;
		}

		if (!isAuthenticated(request)) {
			writeJson(
				response,
				401,
				{ status: "unauthorized", code: "auth_required", message: "Authentication required." },
				{ "cache-control": "no-store" },
			);
			return true;
		}

		if (method !== "GET" && method !== "HEAD") {
			const csrfError = checkSameOriginMutation(request);
			if (csrfError) {
				writeJson(response, 403, csrfError, { "cache-control": "no-store" });
				return true;
			}
		}

		return false;
	}

	return {
		enabled: true,
		handle,
		isAuthenticated,
		sessionIdFor,
		trackLiveStream,
		revokeAll,
	};
}

function createDisabledAuthGate(): RemoteAuthGate {
	return {
		enabled: false,
		async handle(request, response) {
			const pathname = extractPathname(request.url);
			const method = (request.method ?? "GET").toUpperCase();
			if (pathname === "/auth/status") {
				if (method !== "GET" && method !== "HEAD") {
					writeJson(response, 405, { status: "method_not_allowed", message: "GET required." }, { allow: "GET, HEAD" });
					return true;
				}
				writeJson(response, 200, { required: false, authenticated: true }, { "cache-control": "no-store" });
				return true;
			}
			if (pathname === "/auth/login" || pathname === "/auth/logout") {
				writeJson(response, 200, { status: "ok", required: false, authenticated: true }, { "cache-control": "no-store" });
				return true;
			}
			return false;
		},
		isAuthenticated: () => true,
		sessionIdFor: () => undefined,
		trackLiveStream: () => () => {},
		revokeAll() {},
	};
}

function isPublicWebShellPath(pathname: string): boolean {
	if (pathname === "/" || pathname === "/index.html" || pathname === "/ui" || pathname === "/ui/") {
		return true;
	}
	if (
		pathname === "/workspace" ||
		pathname.startsWith("/workspace/") ||
		pathname === "/sessions" ||
		pathname.startsWith("/sessions/") ||
		pathname === "/settings" ||
		pathname.startsWith("/settings/") ||
		pathname === "/auth" ||
		pathname.startsWith("/auth/")
	) {
		return false;
	}
	return (
		pathname.startsWith("/assets/") ||
		pathname.startsWith("/shiki/") ||
		pathname === "/favicon.ico" ||
		pathname === "/docs/images/nimblings-teamwork.webp"
	);
}

function checkSameOriginMutation(request: IncomingMessage): { status: string; code: string; message: string } | undefined {
	const origin = singleHeader(request.headers.origin)?.toLowerCase();
	const host = singleHeader(request.headers.host)?.toLowerCase();
	if (origin !== undefined && (!host || (origin !== `http://${host}` && origin !== `https://${host}`))) {
		return {
			status: "forbidden",
			code: "cross_origin_forbidden",
			message: "Cross-origin requests are not permitted.",
		};
	}
	if (singleHeader(request.headers["sec-fetch-site"])?.toLowerCase() === "cross-site") {
		return {
			status: "forbidden",
			code: "cross_origin_forbidden",
			message: "Cross-site requests are not permitted.",
		};
	}
	return undefined;
}

function requestIsHttps(request: IncomingMessage): boolean {
	const socket = request.socket as { encrypted?: boolean } | undefined;
	if (socket?.encrypted) return true;
	const origin = singleHeader(request.headers.origin)?.toLowerCase();
	return origin?.startsWith("https://") ?? false;
}

function recordFailure(
	failures: Map<string, FailureRecord>,
	clientKey: string,
	time: number,
	maxFailedAttempts: number,
	lockoutMs: number,
): void {
	if (failures.size >= MAX_TRACKED_CLIENT_IPS) {
		for (const [key, entry] of failures) {
			if (entry.lockedUntil <= time && time - entry.lastSeenAt > lockoutMs) {
				failures.delete(key);
			}
		}
		if (failures.size >= MAX_TRACKED_CLIENT_IPS) {
			const oldest = failures.keys().next().value;
			if (oldest) failures.delete(oldest);
		}
	}
	const prev = failures.get(clientKey);
	const count = prev && time - prev.lastSeenAt <= lockoutMs ? prev.count + 1 : 1;
	failures.set(clientKey, {
		count,
		lockedUntil: count >= maxFailedAttempts ? time + lockoutMs : 0,
		lastSeenAt: time,
	});
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
	if (!cookieHeader) return undefined;
	for (const segment of cookieHeader.split(";")) {
		const eq = segment.indexOf("=");
		if (eq === -1) continue;
		if (segment.slice(0, eq).trim() === name) {
			const value = segment.slice(eq + 1).trim();
			return value || undefined;
		}
	}
	return undefined;
}

function extractPathname(url: string | undefined): string {
	return (url ?? "/").split(/[?#]/, 1)[0] || "/";
}

function singleHeader(value: string | string[] | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function sha256(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function closeStreams(streams: Set<SseStringFrameStream> | undefined): void {
	if (!streams) return;
	for (const stream of [...streams]) {
		stream.close();
	}
	streams.clear();
}

function writeJson(
	response: ServerResponse,
	statusCode: number,
	payload: unknown,
	extraHeaders: Record<string, string> = {},
): void {
	const result = jsonResponse(statusCode, payload);
	response.writeHead(result.statusCode, { ...result.headers, ...extraHeaders });
	response.end(result.body);
}
