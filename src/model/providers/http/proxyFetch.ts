import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { ModelProviderFetch } from "../../../codexAccount";
import type {
	ResolvedEffectiveModelProxy,
	ResolvedModelProxyConfig,
} from "../../../config";
import { defaultModelProviderFetch } from "./requestAuth";

type EnvReader = (name: string) => string | undefined;
type HostLookup = (hostname: string) => Promise<{ address: string }>;

type BunProxyInit = RequestInit & {
	proxy?: string | { url: string; headers?: Record<string, string> };
};

type BridgeRoute =
	| { kind: "direct" }
	| { kind: "socks5"; proxy: ResolvedModelProxyConfig; lookupHost?: HostLookup };

const PROXY_ENV_NAMES = [
	"HTTPS_PROXY",
	"https_proxy",
	"HTTP_PROXY",
	"http_proxy",
	"ALL_PROXY",
	"all_proxy",
] as const;

const BRIDGE_HANDSHAKE_TIMEOUT_MS = 15_000;

const STANDARD_HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

class Socks5AuthError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "Socks5AuthError";
	}
}

export class ModelProxyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelProxyError";
	}
}

const BRIDGE_ERROR_TOKEN_HEADER = "x-nimblings-bridge-token";
const BRIDGE_ERROR_MESSAGE_HEADER = "x-nimblings-bridge-error";
const MAX_SCRUBBED_ERROR_BODY_BYTES = 64 * 1024;
const READER_HIGH_WATER_MARK = 256 * 1024;
const READER_LOW_WATER_MARK = 64 * 1024;
const MAX_CHUNK_SLICE_BYTES = 64 * 1024;
const MAX_TRAILER_BYTES = 16 * 1024;
const PROTECTED_FRAMING_HEADERS = new Set([
	"content-length",
	"transfer-encoding",
	"host",
]);

function isSchemeChar(code: number): boolean {
	return (
		(code >= 0x61 && code <= 0x7a) || // a-z
		(code >= 0x41 && code <= 0x5a) || // A-Z
		(code >= 0x30 && code <= 0x39) || // 0-9
		code === 0x2b || // +
		code === 0x2d || // -
		code === 0x2e // .
	);
}

function isAsciiLetter(code: number): boolean {
	return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

/**
 * Linear-time O(n) redaction of URL userinfo (`scheme://user:pass@host` -> `scheme://***@host`).
 * Avoids regex backtracking on long ASCII runs without `://`.
 */
function scrubUrlUserinfoLinear(text: string): string {
	let idx = text.indexOf("://");
	if (idx === -1) return text;
	let out = "";
	let cursor = 0;
	while (idx !== -1) {
		// Verify a valid RFC 3986 scheme immediately precedes `://` (bounded lookback <= 16 chars)
		let schemeStart = idx;
		const minStart = Math.max(cursor, idx - 16);
		while (schemeStart > minStart && isSchemeChar(text.charCodeAt(schemeStart - 1))) {
			schemeStart -= 1;
		}
		const hasScheme = schemeStart < idx && isAsciiLetter(text.charCodeAt(schemeStart));
		const authStart = idx + 3;
		if (hasScheme) {
			let scan = authStart;
			let atIndex = -1;
			while (scan < text.length) {
				const ch = text.charCodeAt(scan);
				// Stop at authority delimiters: `/`, `?`, `#`, whitespace, quotes, or brackets
				if (
					ch === 0x2f ||
					ch === 0x3f ||
					ch === 0x23 ||
					ch <= 0x20 ||
					ch === 0x22 ||
					ch === 0x27
				) {
					break;
				}
				if (ch === 0x40) {
					// Keep scanning to the last `@` inside the authority so unescaped `@`
					// inside a password cannot leave its suffix exposed.
					atIndex = scan;
				}
				scan += 1;
			}
			if (atIndex > authStart) {
				out += text.slice(cursor, authStart);
				out += "***@";
				cursor = atIndex + 1;
				idx = text.indexOf("://", cursor);
				continue;
			}
		}
		idx = text.indexOf("://", authStart);
	}
	if (cursor === 0) return text;
	out += text.slice(cursor);
	return out;
}

function scrubCredentialsFromText(
	text: string,
	proxy: ResolvedModelProxyConfig | undefined,
): string {
	let out = text;
	// Replace known secret forms first so URL-userinfo redaction can never split a password containing `@`.
	if (proxy?.password && proxy.password.length > 0) {
		const replacements = new Set<string>([
			proxy.password,
			encodeURIComponent(proxy.password),
			// JSON-escaped form (catches \" and \\ inside JSON/non-JSON fallback bodies)
			JSON.stringify(proxy.password).slice(1, -1),
			// Basic auth token for both user:pass and password-only (:pass) forms
			Buffer.from(`${proxy.username ?? ""}:${proxy.password}`, "utf8").toString("base64"),
		]);
		for (const needle of replacements) {
			if (needle.length > 0) {
				out = out.split(needle).join("***");
			}
		}
	}
	return scrubUrlUserinfoLinear(out);
}

function scrubCredentialsInJsonValue(
	value: unknown,
	proxy: ResolvedModelProxyConfig | undefined,
): unknown {
	if (typeof value === "string") {
		return scrubCredentialsFromText(value, proxy);
	}
	if (Array.isArray(value)) {
		return value.map((item) => scrubCredentialsInJsonValue(item, proxy));
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[scrubCredentialsFromText(k, proxy)] = scrubCredentialsInJsonValue(v, proxy);
		}
		return out;
	}
	return value;
}

function formatHttpProxyConnectionError(
	rawMessage: string,
	code: string | undefined,
	proxy: ResolvedModelProxyConfig,
): string {
	const proto = proxy.protocol.toUpperCase();
	const lower = rawMessage.toLowerCase();
	const upperCode = code?.toUpperCase() ?? "";

	// Prioritize explicit structured OS/runtime error codes over generic message substrings.
	if (upperCode === "ENOTFOUND" || upperCode === "EAI_AGAIN") {
		return `${proto} proxy host "${proxy.host}" could not be resolved (DNS lookup failed).`;
	}
	if (upperCode === "ETIMEDOUT" || upperCode === "TIMEDOUT") {
		return `Connection to ${proto} proxy ${proxy.url} timed out (port ${proxy.port} may be firewalled or unresponsive).`;
	}
	if (upperCode === "EHOSTUNREACH" || upperCode === "ENETUNREACH") {
		return `${proto} proxy ${proxy.url} is unreachable (host or network unreachable).`;
	}
	if (upperCode === "ECONNREFUSED" || upperCode === "CONNECTIONREFUSED") {
		return `${proto} proxy ${proxy.url} refused the connection (port ${proxy.port} is closed or not listening).`;
	}
	if (upperCode === "ECONNRESET" || upperCode === "EPIPE") {
		return `${proto} proxy ${proxy.url} accepted or reset the connection unexpectedly (port ${proxy.port} may not be an ${proto} proxy, e.g. a SOCKS5 port, or the proxy dropped the connection).`;
	}
	if (
		upperCode.startsWith("ERR_TLS") ||
		upperCode.startsWith("CERT_") ||
		upperCode.includes("CERT") ||
		lower.includes("certificate") ||
		lower.includes("tls") ||
		lower.includes("ssl") ||
		lower.includes("unable to verify")
	) {
		return `TLS handshake failed while connecting through ${proto} proxy ${proxy.url} (${rawMessage}).`;
	}
	if (
		lower.includes("enotfound") ||
		lower.includes("unable to resolve") ||
		lower.includes("name or service not known") ||
		lower.includes("nodename nor servname")
	) {
		return `${proto} proxy host "${proxy.host}" could not be resolved (DNS lookup failed).`;
	}
	if (lower.includes("timed out") || lower.includes("timeout")) {
		return `Connection to ${proto} proxy ${proxy.url} timed out (port ${proxy.port} may be firewalled or unresponsive).`;
	}
	if (
		lower.includes("ehostunreach") ||
		lower.includes("enetunreach") ||
		lower.includes("network unreachable") ||
		lower.includes("host unreachable")
	) {
		return `${proto} proxy ${proxy.url} is unreachable (host or network unreachable).`;
	}
	if (
		lower.includes("closed unexpectedly") ||
		lower.includes("econnreset") ||
		lower.includes("socket hang up") ||
		lower.includes("connection reset")
	) {
		return `${proto} proxy ${proxy.url} accepted or reset the connection unexpectedly (port ${proxy.port} may not be an ${proto} proxy, e.g. a SOCKS5 port, or the proxy dropped the connection).`;
	}
	if (
		lower.includes("econnrefused") ||
		lower.includes("connection refused") ||
		lower.includes("unable to connect")
	) {
		return `${proto} proxy ${proxy.url} refused the connection (port ${proxy.port} is closed or not listening).`;
	}
	return `Could not connect via ${proto} proxy ${proxy.url} (${rawMessage}).`;
}

function sanitizeProxyError(
	error: unknown,
	proxy: ResolvedModelProxyConfig | undefined,
	signal?: AbortSignal | null,
): Error {
	if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
		const rawAbort =
			error instanceof Error
				? error.message
				: error !== undefined && error !== null
					? String(error)
					: "Request aborted.";
		const scrubbedAbort = scrubCredentialsFromText(rawAbort, proxy);
		if (error instanceof Error && error.name === "AbortError" && scrubbedAbort === error.message) {
			return error;
		}
		return createAbortError(scrubbedAbort);
	}
	if (error instanceof ModelProxyError) {
		const scrubbed = scrubCredentialsFromText(error.message, proxy);
		return scrubbed === error.message ? error : new ModelProxyError(scrubbed);
	}
	const rawMessage = error instanceof Error ? error.message : String(error);
	const scrubbed = scrubCredentialsFromText(rawMessage, proxy);
	const errorCode =
		error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined;
	if (proxy && (proxy.protocol === "http" || proxy.protocol === "https")) {
		return new ModelProxyError(formatHttpProxyConnectionError(scrubbed, errorCode, proxy));
	}
	if (error instanceof Error) {
		if (scrubbed === error.message) return error;
		const next = new Error(scrubbed);
		next.name = error.name;
		return next;
	}
	return new Error(scrubbed);
}

async function readBoundedText(
	response: Response,
	maxBytes: number,
): Promise<{ text: string; exceededLimit: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { text: "", exceededLimit: false };
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (total + value.byteLength > maxBytes) {
				await reader.cancel().catch(() => undefined);
				return { text: "", exceededLimit: true };
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return {
		text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
		exceededLimit: false,
	};
}

function sanitizeErrorBodyText(
	rawBody: string,
	proxy: ResolvedModelProxyConfig | undefined,
): string {
	// When valid JSON arrives, scrub decoded JSON strings & keys so \", \\, and \uXXXX
	// escapes can never bypass sanitization and the body remains valid JSON.
	const trimmed = rawBody.trim();
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		try {
			const parsed: unknown = JSON.parse(rawBody);
			return JSON.stringify(scrubCredentialsInJsonValue(parsed, proxy));
		} catch {
			// Fall through to textual sanitization.
		}
	}
	let scrubbed = scrubCredentialsFromText(rawBody, proxy);
	if (proxy?.password && /\\u[0-9a-fA-F]{4}/.test(scrubbed)) {
		const unescaped = scrubbed.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		const scrubbedUnescaped = scrubCredentialsFromText(unescaped, proxy);
		if (scrubbedUnescaped !== unescaped) {
			scrubbed = scrubbedUnescaped;
		}
	}
	return scrubbed;
}

async function sanitizeProxyResponse(
	response: Response,
	proxy: ResolvedModelProxyConfig | undefined,
	bridgeErrorToken?: string,
): Promise<Response> {
	if (bridgeErrorToken) {
		const token = response.headers.get(BRIDGE_ERROR_TOKEN_HEADER);
		if (token && constantTimeEquals(token, bridgeErrorToken)) {
			const encoded = response.headers.get(BRIDGE_ERROR_MESSAGE_HEADER) ?? "";
			await response.body?.cancel().catch(() => undefined);
			let decoded = "Proxy connection failed.";
			if (encoded) {
				try {
					decoded = Buffer.from(encoded, "base64url").toString("utf8").trim() || decoded;
				} catch {
					// Keep default fallback message.
				}
			}
			throw new ModelProxyError(scrubCredentialsFromText(decoded, proxy));
		}
	}
	if (response.status === 407) {
		await response.body?.cancel().catch(() => undefined);
		const authMessage = proxy
			? `Proxy authentication required (HTTP 407) for ${proxy.url}. Check the configured proxy username and password.`
			: "Proxy authentication required.";
		return new Response(authMessage, {
			status: 407,
			statusText: "Proxy Authentication Required",
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	}
	if (response.ok || !proxy?.password) return response;
	const { text: rawBody, exceededLimit } = await readBoundedText(
		response,
		MAX_SCRUBBED_ERROR_BODY_BYTES,
	);
	const scrubbedHeaders = new Headers();
	response.headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (lower === "content-length" || lower === "content-encoding") return;
		scrubbedHeaders.append(key, scrubCredentialsFromText(value, proxy));
	});
	// Fail closed on oversized authenticated proxy error bodies so no multibyte or
	// length-shifted truncation boundary can ever expose a partial credential prefix.
	if (exceededLimit) {
		scrubbedHeaders.set("content-type", "text/plain; charset=utf-8");
		return new Response(
			`Proxy or upstream error response (HTTP ${response.status}) exceeded ${MAX_SCRUBBED_ERROR_BODY_BYTES} bytes and was redacted for safety.`,
			{
				status: response.status,
				statusText: scrubCredentialsFromText(response.statusText, proxy),
				headers: scrubbedHeaders,
			},
		);
	}
	const scrubbedBody = sanitizeErrorBodyText(rawBody, proxy);
	return new Response(scrubbedBody, {
		status: response.status,
		statusText: scrubCredentialsFromText(response.statusText, proxy),
		headers: scrubbedHeaders,
	});
}

function createAbortError(message = "Proxy connection aborted."): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function raceWithDeadlineAndSignal<T>(
	promise: Promise<T>,
	deadline: number,
	signal: AbortSignal,
	timeoutMessage: string,
): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(createAbortError());
	}
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		return Promise.reject(new Error(timeoutMessage));
	}
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(createAbortError()));
		const timer = setTimeout(() => {
			finish(() => reject(new Error(timeoutMessage)));
		}, remaining);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => finish(() => resolve(value)),
			(error) => finish(() => reject(error)),
		);
	});
}

class SocketByteReader {
	private chunks: Buffer[] = [];
	private totalBytes = 0;
	private ended = false;
	private pausedForBackpressure = false;
	private failure: Error | undefined;
	private waiter: (() => void) | undefined;
	private readonly onData: (chunk: Buffer) => void;
	private readonly onEnd: () => void;
	private readonly onError: (error: Error) => void;

	constructor(private readonly socket: net.Socket) {
		this.onData = (chunk: Buffer) => {
			this.chunks.push(chunk);
			this.totalBytes += chunk.length;
			if (this.totalBytes >= READER_HIGH_WATER_MARK && !this.pausedForBackpressure) {
				this.pausedForBackpressure = true;
				this.socket.pause();
			}
			this.wake();
		};
		this.onEnd = () => {
			this.ended = true;
			this.wake();
		};
		this.onError = (error: Error) => {
			this.failure = error;
			this.wake();
		};
		socket.on("data", this.onData);
		socket.on("end", this.onEnd);
		socket.on("close", this.onEnd);
		socket.on("error", this.onError);
	}

	private maybeResume(): void {
		if (
			this.pausedForBackpressure &&
			this.totalBytes < READER_LOW_WATER_MARK &&
			!this.ended &&
			!this.socket.destroyed
		) {
			this.pausedForBackpressure = false;
			this.socket.resume();
		}
	}

	private wake() {
		const cb = this.waiter;
		this.waiter = undefined;
		cb?.();
	}

	private waitForMore(deadline: number | undefined, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.reject(createAbortError());
		if (this.failure) return Promise.reject(this.failure);
		if (this.ended) return Promise.reject(new Error("Connection closed unexpectedly."));
		const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
		if (remaining !== undefined && remaining <= 0) {
			return Promise.reject(new Error("Proxy handshake timed out."));
		}
		return new Promise((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = () => {
				if (timer !== undefined) clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				this.waiter = undefined;
				cleanup();
				reject(createAbortError());
			};
			if (remaining !== undefined) {
				timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					this.waiter = undefined;
					cleanup();
					reject(new Error("Proxy handshake timed out."));
				}, remaining);
			}
			signal.addEventListener("abort", onAbort, { once: true });
			this.waiter = () => {
				if (settled) return;
				settled = true;
				cleanup();
				if (this.failure) reject(this.failure);
				else resolve();
			};
		});
	}

	async readExact(
		count: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<Buffer> {
		while (this.totalBytes < count) {
			await this.waitForMore(deadline, signal);
			if (this.totalBytes < count && this.ended) {
				throw new Error("Connection closed during proxy handshake.");
			}
		}
		const first = this.chunks[0];
		const merged =
			this.chunks.length === 1 && first
				? first
				: Buffer.concat(this.chunks, this.totalBytes);
		const out = merged.subarray(0, count);
		const rest = merged.subarray(count);
		this.chunks = rest.length > 0 ? [rest] : [];
		this.totalBytes = rest.length;
		this.maybeResume();
		return out;
	}

	async readUpTo(
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<Buffer> {
		while (this.totalBytes === 0) {
			await this.waitForMore(deadline, signal);
			if (this.totalBytes === 0 && this.ended) {
				throw new Error("Connection closed unexpectedly during body read.");
			}
		}
		const first = this.chunks[0];
		if (!first) return Buffer.alloc(0);
		if (first.length <= maxBytes) {
			this.chunks.shift();
			this.totalBytes -= first.length;
			this.maybeResume();
			return first;
		}
		const out = first.subarray(0, maxBytes);
		this.chunks[0] = first.subarray(maxBytes);
		this.totalBytes -= maxBytes;
		this.maybeResume();
		return out;
	}

	async readUntilDelimiter(
		delimiter: Buffer,
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<{ head: Buffer; leftover: Buffer }> {
		for (;;) {
			if (this.totalBytes > 0) {
				const first = this.chunks[0];
				const merged =
					this.chunks.length === 1 && first
						? first
						: Buffer.concat(this.chunks, this.totalBytes);
				this.chunks = [merged];
				const idx = merged.indexOf(delimiter);
				if (idx !== -1) {
					const endOfHead = idx + delimiter.length;
					if (endOfHead > maxBytes) {
						throw new Error("Proxy HTTP headers exceed size limit.");
					}
					const head = merged.subarray(0, idx);
					const leftover = merged.subarray(endOfHead);
					this.chunks = [];
					this.totalBytes = 0;
					return { head, leftover };
				}
				if (this.totalBytes > maxBytes) {
					throw new Error("Proxy HTTP headers exceed size limit.");
				}
			}
			await this.waitForMore(deadline, signal);
			if (this.ended && this.totalBytes === 0) {
				throw new Error("Connection closed before HTTP headers completed.");
			}
		}
	}

	async readLine(
		maxBytes: number,
		deadline: number | undefined,
		signal: AbortSignal,
	): Promise<string> {
		const { head, leftover } = await this.readUntilDelimiter(
			Buffer.from("\r\n", "latin1"),
			maxBytes,
			deadline,
			signal,
		);
		if (leftover.length > 0) {
			this.chunks = [leftover];
			this.totalBytes = leftover.length;
		}
		return head.toString("latin1");
	}

	prepend(data: Buffer): void {
		if (data.length === 0) return;
		this.chunks.unshift(data);
		this.totalBytes += data.length;
	}

	isEnded(): boolean {
		return this.ended || this.failure !== undefined;
	}

	detach(): Buffer {
		this.socket.pause();
		this.socket.off("data", this.onData);
		this.socket.off("end", this.onEnd);
		this.socket.off("close", this.onEnd);
		this.socket.off("error", this.onError);
		const first = this.chunks[0];
		const leftover =
			this.totalBytes === 0
				? Buffer.alloc(0)
				: this.chunks.length === 1 && first
					? first
					: Buffer.concat(this.chunks, this.totalBytes);
		this.chunks = [];
		this.totalBytes = 0;
		return leftover;
	}
}

function encodeIpv6Bytes(address: string): Buffer {
	const cleaned = address.includes("%") ? address.slice(0, address.indexOf("%")) : address;
	const parts = cleaned.split("::");
	if (parts.length > 2) throw new Error(`Invalid IPv6 address: ${address}`);
	const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
	const right = parts[1] ? parts[1].split(":").filter(Boolean) : [];
	const expandMappedIpv4 = (groups: string[]): number[] => {
		const out: number[] = [];
		for (const group of groups) {
			if (group.includes(".")) {
				const octets = group.split(".").map((n) => Number.parseInt(n, 10));
				const [o0, o1, o2, o3] = octets;
				if (
					octets.length !== 4 ||
					o0 === undefined ||
					o1 === undefined ||
					o2 === undefined ||
					o3 === undefined ||
					octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)
				) {
					throw new Error(`Invalid IPv4-mapped IPv6 address: ${address}`);
				}
				out.push((o0 << 8) | o1, (o2 << 8) | o3);
			} else {
				const val = Number.parseInt(group, 16);
				if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
					throw new Error(`Invalid IPv6 group: ${group}`);
				}
				out.push(val);
			}
		}
		return out;
	};
	const leftNums = expandMappedIpv4(left);
	const rightNums = expandMappedIpv4(right);
	const fillCount = 8 - leftNums.length - rightNums.length;
	if ((parts.length === 1 && fillCount !== 0) || fillCount < 0) {
		throw new Error(`Invalid IPv6 address length: ${address}`);
	}
	const full = [...leftNums, ...new Array<number>(fillCount).fill(0), ...rightNums];
	const buf = Buffer.alloc(16);
	for (let i = 0; i < 8; i += 1) {
		buf.writeUInt16BE(full[i] ?? 0, i * 2);
	}
	return buf;
}

function socks5ReplyReason(code: number): string {
	switch (code) {
		case 0x01:
			return "general SOCKS server failure";
		case 0x02:
			return "connection not allowed by ruleset";
		case 0x03:
			return "network unreachable";
		case 0x04:
			return "host unreachable";
		case 0x05:
			return "connection refused";
		case 0x06:
			return "TTL expired";
		case 0x07:
			return "command not supported";
		case 0x08:
			return "address type not supported";
		default:
			return `code 0x${code.toString(16)}`;
	}
}

function connectTcp(
	host: string,
	port: number,
	deadline: number,
	signal: AbortSignal,
	trackSocket?: (socket: net.Socket) => void,
): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(createAbortError());
			return;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			reject(new Error("Proxy connection timed out."));
			return;
		}
		const socket = net.connect({ host, port });
		trackSocket?.(socket);
		let settled = false;
		const cleanup = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			socket.off("connect", onConnect);
			socket.off("error", onError);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.on("error", () => undefined);
			socket.destroy();
			reject(createAbortError());
		};
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.on("error", () => undefined);
			socket.destroy();
			reject(new Error("Proxy connection timed out."));
		}, remaining);
		const onConnect = () => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.pause();
			resolve(socket);
		};
		const onError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.destroy();
			reject(error);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		socket.once("connect", onConnect);
		socket.once("error", onError);
	});
}

function classifySocks5TcpDialError(
	error: unknown,
	proxy: ResolvedModelProxyConfig,
): Error {
	if (error instanceof Error && error.name === "AbortError") return error;
	const code =
		error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code.toUpperCase()
			: "";
	const msg = error instanceof Error ? error.message : String(error);
	const lower = msg.toLowerCase();
	if (code === "ECONNREFUSED" || lower.includes("econnrefused") || lower.includes("connection refused")) {
		return new ModelProxyError(
			`SOCKS5 proxy ${proxy.url} refused the connection (port ${proxy.port} is closed or not listening).`,
		);
	}
	if (code === "ENOTFOUND" || code === "EAI_AGAIN" || lower.includes("enotfound")) {
		return new ModelProxyError(
			`SOCKS5 proxy host "${proxy.host}" could not be resolved (DNS lookup failed).`,
		);
	}
	if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
		return new ModelProxyError(
			`SOCKS5 proxy ${proxy.url} is unreachable (host or network unreachable).`,
		);
	}
	if (code === "ETIMEDOUT" || lower.includes("timed out")) {
		return new ModelProxyError(
			`SOCKS5 proxy ${proxy.url} timed out while connecting (port ${proxy.port} may be firewalled or unresponsive).`,
		);
	}
	return new ModelProxyError(
		`Could not connect to SOCKS5 proxy ${proxy.url} (${scrubCredentialsFromText(msg, proxy)}).`,
	);
}

async function connectViaSocks5(
	proxy: ResolvedModelProxyConfig,
	targetHost: string,
	targetPort: number,
	deadline: number,
	signal: AbortSignal,
	lookupHost: HostLookup = dnsLookup,
	trackSocket?: (socket: net.Socket) => void,
): Promise<{ socket: net.Socket; leftover: Buffer }> {
	const hasUsername = proxy.username !== undefined && proxy.username.length > 0;
	const hasPassword = proxy.password !== undefined && proxy.password.length > 0;
	if (hasUsername !== hasPassword) {
		throw new Socks5AuthError(
			"SOCKS5 proxy requires both username and password when authentication is enabled.",
		);
	}
	const hasAuth = hasUsername && hasPassword;
	let userBuf: Buffer | undefined;
	let passBuf: Buffer | undefined;
	if (hasAuth) {
		userBuf = Buffer.from(proxy.username ?? "", "utf8");
		passBuf = Buffer.from(proxy.password ?? "", "utf8");
		if (
			userBuf.length === 0 ||
			userBuf.length > 255 ||
			passBuf.length === 0 ||
			passBuf.length > 255
		) {
			throw new Socks5AuthError(
				"SOCKS5 proxy username and password must each be 1 to 255 UTF-8 bytes.",
			);
		}
	}

	let socket: net.Socket;
	try {
		socket = await connectTcp(proxy.host, proxy.port, deadline, signal, trackSocket);
	} catch (error) {
		throw classifySocks5TcpDialError(error, proxy);
	}
	const guardError = () => undefined;
	socket.on("error", guardError);
	const reader = new SocketByteReader(socket);
	socket.resume();

	const onAbort = () => {
		if (!socket.destroyed) socket.destroy();
	};
	signal.addEventListener("abort", onAbort, { once: true });

	let stage: "greeting" | "auth" | "dns" | "connect" = "greeting";
	try {
		const expectedMethod = hasAuth ? 0x02 : 0x00;
		socket.write(Buffer.from([0x05, 0x01, expectedMethod]));
		const methodReply = await reader.readExact(2, deadline, signal);
		const selectedMethod = methodReply[1];
		if (methodReply[0] !== 0x05 || selectedMethod === undefined) {
			throw new ModelProxyError(
				`Proxy ${proxy.url} accepted the TCP connection, but did not speak SOCKS5 (port ${proxy.port} may be an HTTP/HTTPS proxy or a different service).`,
			);
		}
		if (selectedMethod === 0xff) {
			throw new Socks5AuthError("SOCKS5 proxy rejected authentication method.");
		}
		if (selectedMethod !== expectedMethod) {
			throw new Socks5AuthError(
				`SOCKS5 proxy selected unoffered authentication method 0x${selectedMethod.toString(16)}.`,
			);
		}
		if (selectedMethod === 0x02 && userBuf && passBuf) {
			stage = "auth";
			const authReq = Buffer.alloc(3 + userBuf.length + passBuf.length);
			authReq[0] = 0x01;
			authReq[1] = userBuf.length;
			userBuf.copy(authReq, 2);
			authReq[2 + userBuf.length] = passBuf.length;
			passBuf.copy(authReq, 3 + userBuf.length);
			socket.write(authReq);
			const authReply = await reader.readExact(2, deadline, signal);
			if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
				throw new Socks5AuthError("SOCKS5 proxy authentication failed.");
			}
		}

		let effectiveTargetHost = targetHost;
		let ipVersion = net.isIP(effectiveTargetHost);
		if (ipVersion === 0 && proxy.protocol === "socks5") {
			stage = "dns";
			try {
				const resolved = await raceWithDeadlineAndSignal(
					lookupHost(effectiveTargetHost),
					deadline,
					signal,
					"SOCKS5 local DNS lookup timed out.",
				);
				effectiveTargetHost = resolved.address;
				ipVersion = net.isIP(effectiveTargetHost);
			} catch (dnsError) {
				if (dnsError instanceof Error && dnsError.name === "AbortError") throw dnsError;
				const dnsMsg = dnsError instanceof Error ? dnsError.message : String(dnsError);
				throw new ModelProxyError(
					`Local DNS lookup for "${targetHost}" failed before connecting via SOCKS5 proxy ${proxy.url} (${dnsMsg}; try socks5h:// for remote DNS).`,
				);
			}
		}
		stage = "connect";
		let addrPayload: Buffer;
		if (ipVersion === 4) {
			const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = effectiveTargetHost
				.split(".")
				.map((part) => Number.parseInt(part, 10));
			addrPayload = Buffer.from([0x01, o0, o1, o2, o3]);
		} else if (ipVersion === 6) {
			addrPayload = Buffer.concat([Buffer.from([0x04]), encodeIpv6Bytes(effectiveTargetHost)]);
		} else {
			const hostBuf = Buffer.from(effectiveTargetHost, "utf8");
			if (hostBuf.length === 0 || hostBuf.length > 255) {
				throw new ModelProxyError(`Target hostname "${effectiveTargetHost}" is invalid for SOCKS5.`);
			}
			addrPayload = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
		}
		const portBuf = Buffer.alloc(2);
		portBuf.writeUInt16BE(targetPort, 0);
		socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPayload, portBuf]));

		const header = await reader.readExact(4, deadline, signal);
		const replyCode = header[1];
		const reserved = header[2];
		const atyp = header[3];
		if (
			header[0] !== 0x05 ||
			replyCode === undefined ||
			reserved !== 0x00 ||
			atyp === undefined
		) {
			throw new ModelProxyError(
				`SOCKS5 proxy ${proxy.url} returned an invalid connect response for ${targetHost}:${targetPort}.`,
			);
		}
		if (replyCode !== 0x00) {
			throw new ModelProxyError(
				`SOCKS5 proxy ${proxy.url} is reachable, but failed to reach ${targetHost}:${targetPort} (${socks5ReplyReason(replyCode)}).`,
			);
		}
		if (atyp === 0x01) {
			await reader.readExact(4 + 2, deadline, signal);
		} else if (atyp === 0x04) {
			await reader.readExact(16 + 2, deadline, signal);
		} else if (atyp === 0x03) {
			const lenBuf = await reader.readExact(1, deadline, signal);
			const domainLen = lenBuf[0] ?? 0;
			await reader.readExact(domainLen + 2, deadline, signal);
		} else {
			throw new ModelProxyError(
				`SOCKS5 proxy ${proxy.url} returned unsupported bind address type 0x${atyp.toString(16)}.`,
			);
		}
		const leftover = reader.detach();
		if (signal.aborted) {
			throw createAbortError();
		}
		signal.removeEventListener("abort", onAbort);
		return { socket, leftover };
	} catch (error) {
		signal.removeEventListener("abort", onAbort);
		reader.detach();
		socket.destroy();
		if (
			error instanceof Socks5AuthError ||
			error instanceof ModelProxyError ||
			(error instanceof Error && error.name === "AbortError")
		) {
			throw error;
		}
		const raw = error instanceof Error ? error.message : String(error);
		const lower = raw.toLowerCase();
		if (lower.includes("timed out")) {
			throw new ModelProxyError(
				`SOCKS5 proxy ${proxy.url} accepted the TCP connection, but timed out during ${stage === "connect" ? `connecting to ${targetHost}:${targetPort}` : "the SOCKS5 handshake"} (verify port ${proxy.port} is a working SOCKS5 proxy).`,
			);
		}
		if (stage === "greeting" || stage === "auth") {
			throw new ModelProxyError(
				`Proxy ${proxy.url} accepted the TCP connection, then closed it during the SOCKS5 handshake (verify port ${proxy.port} is running a SOCKS5 proxy).`,
			);
		}
		throw new ModelProxyError(
			`SOCKS5 proxy ${proxy.url} failed while connecting to ${targetHost}:${targetPort} (${scrubCredentialsFromText(raw, proxy)}).`,
		);
	}
}

const VALID_DECIMAL_PORT = /^[1-9]\d{0,4}$/;
const VALID_HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

function parseStrictPort(rawPort: string): number | undefined {
	if (!VALID_DECIMAL_PORT.test(rawPort)) return undefined;
	const port = Number(rawPort);
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
	return port;
}

export function parseConnectAuthority(
	authority: string,
): { host: string; port: number } | undefined {
	const trimmed = authority.trim();
	if (!trimmed || /\s/u.test(trimmed)) return undefined;
	if (trimmed.startsWith("[")) {
		const closeIdx = trimmed.indexOf("]");
		if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ":") return undefined;
		const host = trimmed.slice(1, closeIdx);
		if (!net.isIPv6(host)) return undefined;
		const port = parseStrictPort(trimmed.slice(closeIdx + 2));
		if (port === undefined) return undefined;
		return { host, port };
	}
	const colonIdx = trimmed.indexOf(":");
	if (colonIdx <= 0 || trimmed.indexOf(":", colonIdx + 1) !== -1) return undefined;
	const host = trimmed.slice(0, colonIdx);
	if (net.isIPv4(host) === false && !VALID_HOSTNAME.test(host)) return undefined;
	const port = parseStrictPort(trimmed.slice(colonIdx + 1));
	if (port === undefined) return undefined;
	return { host, port };
}

function parseBasicAuthHeader(headerValue: string): { user: string; pass: string } | undefined {
	const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(headerValue.trim());
	const encoded = match?.[1];
	if (!encoded) return undefined;
	const decoded = Buffer.from(encoded, "base64").toString("utf8");
	const sep = decoded.indexOf(":");
	if (sep < 0) return undefined;
	return { user: decoded.slice(0, sep), pass: decoded.slice(sep + 1) };
}

function extractSingleProxyAuthHeader(rawHeaders: readonly string[]): string | undefined {
	let found: string | undefined;
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i];
		const value = rawHeaders[i + 1];
		if (!name || value === undefined) continue;
		if (name.toLowerCase() === "proxy-authorization") {
			if (found !== undefined) return undefined;
			found = value;
		}
	}
	return found;
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function writeRawHttpErrorAndClose(
	socket: net.Socket,
	status: number,
	reason: string,
	bridgeError?: { token: string; message: string },
): void {
	if (socket.destroyed) return;
	const extraHeaders = bridgeError
		? `${BRIDGE_ERROR_TOKEN_HEADER}: ${bridgeError.token}\r\n${BRIDGE_ERROR_MESSAGE_HEADER}: ${Buffer.from(bridgeError.message, "utf8").toString("base64url")}\r\n`
		: "";
	socket.end(
		`HTTP/1.1 ${status} ${reason}\r\n${extraHeaders}Connection: close\r\nContent-Length: 0\r\n\r\n`,
	);
}

function writeHttpResponseError(
	res: http.ServerResponse,
	status: number,
	reason: string,
	bridgeError?: { token: string; message: string },
): void {
	if (res.writableEnded || res.destroyed) return;
	if (!res.headersSent) {
		const headers: http.OutgoingHttpHeaders = {
			connection: "close",
			"content-length": "0",
		};
		if (bridgeError) {
			headers[BRIDGE_ERROR_TOKEN_HEADER] = bridgeError.token;
			headers[BRIDGE_ERROR_MESSAGE_HEADER] = Buffer.from(
				bridgeError.message,
				"utf8",
			).toString("base64url");
		}
		res.writeHead(status, reason, headers);
	}
	res.end();
}

function collectHopByHopHeaders(
	headers: http.IncomingHttpHeaders,
	options: { rejectProtected?: boolean } = {},
): Set<string> {
	const hopByHop = new Set(STANDARD_HOP_BY_HOP_HEADERS);
	const connectionVal = headers.connection;
	const values = Array.isArray(connectionVal)
		? connectionVal
		: typeof connectionVal === "string"
			? [connectionVal]
			: [];
	for (const entry of values) {
		for (const token of entry.split(",")) {
			const trimmed = token.trim().toLowerCase();
			if (!trimmed) continue;
			if (options.rejectProtected && PROTECTED_FRAMING_HEADERS.has(trimmed)) {
				throw new Error(`Invalid Connection nomination for framing header '${trimmed}'.`);
			}
			if (!PROTECTED_FRAMING_HEADERS.has(trimmed)) {
				hopByHop.add(trimmed);
			}
		}
	}
	return hopByHop;
}

function buildForwardedRequestHeaders(
	req: http.IncomingMessage,
	targetHostHeader: string,
): http.OutgoingHttpHeaders {
	const hopByHop = collectHopByHopHeaders(req.headers, { rejectProtected: true });
	const out: http.OutgoingHttpHeaders = {};
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (lower === "host" || hopByHop.has(lower)) continue;
		out[lower] = value;
	}
	out.host = targetHostHeader;
	out.connection = "close";
	return out;
}

function buildForwardedResponseHeaders(
	upstreamHeaders: http.IncomingHttpHeaders,
	options: { stripContentLength?: boolean } = {},
): http.OutgoingHttpHeaders {
	const hopByHop = collectHopByHopHeaders(upstreamHeaders);
	const out: http.OutgoingHttpHeaders = {};
	for (const [key, value] of Object.entries(upstreamHeaders)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (hopByHop.has(lower)) continue;
		if (lower === BRIDGE_ERROR_TOKEN_HEADER || lower === BRIDGE_ERROR_MESSAGE_HEADER) continue;
		if (options.stripContentLength && lower === "content-length") continue;
		out[lower] = value;
	}
	return out;
}

function parseValidatedContentLength(
	headerValue: string | string[] | undefined,
): { present: false } | { present: true; valid: false } | { present: true; valid: true; bytes: number } {
	if (headerValue === undefined) return { present: false };
	const rawList = Array.isArray(headerValue) ? headerValue : [headerValue];
	const tokens: string[] = [];
	for (const entry of rawList) {
		for (const part of entry.split(",")) {
			tokens.push(part.trim());
		}
	}
	if (tokens.length === 0) return { present: true, valid: false };
	let parsed: number | undefined;
	for (const token of tokens) {
		if (!/^\d+$/.test(token)) return { present: true, valid: false };
		const num = Number(token);
		if (!Number.isSafeInteger(num) || num < 0) return { present: true, valid: false };
		if (parsed === undefined) parsed = num;
		else if (parsed !== num) return { present: true, valid: false };
	}
	return parsed === undefined
		? { present: true, valid: false }
		: { present: true, valid: true, bytes: parsed };
}

function bridgeTunnelSockets(
	client: net.Socket,
	upstream: net.Socket,
	clientLeftover: Buffer,
	upstreamLeftover: Buffer,
): void {
	const teardown = () => {
		if (!client.destroyed) client.destroy();
		if (!upstream.destroyed) upstream.destroy();
	};
	client.on("error", teardown);
	upstream.on("error", teardown);
	client.on("close", () => {
		if (!upstream.destroyed) upstream.destroy();
	});
	upstream.on("close", () => {
		if (!client.destroyed) client.destroy();
	});
	if (clientLeftover.length > 0 && !upstream.destroyed) {
		upstream.write(clientLeftover);
	}
	if (upstreamLeftover.length > 0 && !client.destroyed) {
		client.write(upstreamLeftover);
	}
	client.pipe(upstream);
	upstream.pipe(client);
	client.resume();
	upstream.resume();
}

function parseUpstreamResponseHead(headText: string): {
	statusCode: number;
	statusMessage: string;
	headers: http.IncomingHttpHeaders;
} {
	const lines = headText.split("\r\n");
	const statusLine = lines[0] ?? "";
	const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
	if (!match) {
		throw new Error("Upstream returned malformed HTTP response status line.");
	}
	const statusCode = Number(match[1]);
	const statusMessage = match[2] ?? "";
	const headers: http.IncomingHttpHeaders = {};
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i];
		if (!line) continue;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		const existing = headers[name];
		if (existing === undefined) {
			headers[name] = value;
		} else if (Array.isArray(existing)) {
			existing.push(value);
		} else {
			headers[name] = [existing, value];
		}
	}
	return { statusCode, statusMessage, headers };
}

function serializeForwardedRequestHead(
	method: string,
	originPath: string,
	headers: http.OutgoingHttpHeaders,
): string {
	const lines = [`${method} ${originPath} HTTP/1.1`];
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const entry of value) {
				lines.push(`${key}: ${String(entry)}`);
			}
		} else {
			lines.push(`${key}: ${String(value)}`);
		}
	}
	return `${lines.join("\r\n")}\r\n\r\n`;
}

function writeWithBackpressure(
	stream: NodeJS.WritableStream,
	chunk: Buffer | string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const ok = stream.write(chunk, (error) => {
			if (error) reject(error);
		});
		if (ok) {
			resolve();
			return;
		}
		const onDrain = () => {
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		const onClose = () => {
			cleanup();
			reject(createAbortError("Stream closed during write."));
		};
		const cleanup = () => {
			stream.off("drain", onDrain);
			stream.off("error", onError);
			stream.off("close", onClose);
		};
		stream.once("drain", onDrain);
		stream.once("error", onError);
		stream.once("close", onClose);
	});
}

async function pumpChunkedUpstreamResponse(
	reader: SocketByteReader,
	res: http.ServerResponse,
	signal: AbortSignal,
): Promise<void> {
	for (;;) {
		const sizeLine = await reader.readLine(4096, undefined, signal);
		const semi = sizeLine.indexOf(";");
		const sizeHex = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
		if (!/^[0-9a-fA-F]{1,13}$/.test(sizeHex)) {
			throw new Error("Upstream returned malformed chunked encoding.");
		}
		const chunkSize = Number.parseInt(sizeHex, 16);
		if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
			throw new Error("Upstream returned invalid chunk size.");
		}
		if (chunkSize === 0) {
			let trailerBytes = 0;
			for (;;) {
				const trailer = await reader.readLine(MAX_TRAILER_BYTES, undefined, signal);
				if (trailer === "") break;
				trailerBytes += trailer.length + 2;
				if (trailerBytes > MAX_TRAILER_BYTES) {
					throw new Error("Upstream chunk trailers exceed size limit.");
				}
			}
			break;
		}
		let remaining = chunkSize;
		while (remaining > 0) {
			if (res.destroyed || signal.aborted) {
				throw createAbortError();
			}
			const slice = await reader.readUpTo(
				Math.min(remaining, MAX_CHUNK_SLICE_BYTES),
				undefined,
				signal,
			);
			remaining -= slice.length;
			await writeWithBackpressure(res, slice);
		}
		const crlf = await reader.readExact(2, undefined, signal);
		if (crlf[0] !== 0x0d || crlf[1] !== 0x0a) {
			throw new Error("Upstream chunk missing CRLF terminator.");
		}
	}
}

class LocalProxyBridge {
	private readonly secret = randomBytes(32).toString("hex");
	private readonly errorToken = randomBytes(16).toString("hex");
	private readonly routes = new Map<string, BridgeRoute>();
	private readonly activeSockets = new Set<net.Socket>();
	private readonly activeAborts = new Set<AbortController>();
	private server: http.Server | undefined;
	private port: number | undefined;
	private starting: Promise<number> | undefined;
	private generation = 0;

	private trackSocket = (socket: net.Socket): void => {
		this.activeSockets.add(socket);
		socket.once("close", () => {
			this.activeSockets.delete(socket);
		});
	};

	private createConnectionAbort(): { controller: AbortController; dispose: () => void } {
		const controller = new AbortController();
		this.activeAborts.add(controller);
		return {
			controller,
			dispose: () => {
				this.activeAborts.delete(controller);
			},
		};
	}

	registerRoute(route: BridgeRoute): {
		routeId: string;
		authHeader: string;
		errorToken: string;
	} {
		const routeId =
			route.kind === "direct"
				? "direct"
				: createHash("sha256")
						.update(
							JSON.stringify([
								route.proxy.protocol,
								route.proxy.host,
								route.proxy.port,
								route.proxy.username ?? "",
								route.proxy.password ?? "",
							]),
						)
						.digest("hex")
						.slice(0, 24);
		if (this.routes.has(routeId)) {
			this.routes.delete(routeId);
		} else if (this.routes.size >= 256) {
			const oldest = this.routes.keys().next().value;
			if (oldest !== undefined) this.routes.delete(oldest);
		}
		this.routes.set(routeId, route);
		const authHeader = `Basic ${Buffer.from(`${routeId}:${this.secret}`, "utf8").toString("base64")}`;
		return { routeId, authHeader, errorToken: this.errorToken };
	}

	async ensurePort(): Promise<number> {
		if (this.port !== undefined) return this.port;
		if (this.starting) return this.starting;
		const myGeneration = this.generation;
		this.starting = new Promise<number>((resolve, reject) => {
			const server = http.createServer((req, res) => {
				void this.handleHttpRequest(req, res);
			});
			server.on("connection", (socket) => {
				this.trackSocket(socket);
				socket.on("error", () => undefined);
			});
			server.on("connect", (req, clientSocket, head) => {
				void this.handleConnect(req, clientSocket as net.Socket, head);
			});
			server.once("error", (error) => {
				if (this.generation === myGeneration) {
					this.starting = undefined;
				}
				reject(error);
			});
			server.listen(0, "127.0.0.1", () => {
				if (this.generation !== myGeneration) {
					server.close();
					reject(createAbortError("Local proxy bridge closed during startup."));
					return;
				}
				const address = server.address();
				if (!address || typeof address === "string") {
					server.close();
					this.starting = undefined;
					reject(new Error("Failed to bind local proxy bridge."));
					return;
				}
				server.unref();
				this.server = server;
				this.port = address.port;
				this.starting = undefined;
				resolve(address.port);
			});
		});
		return this.starting;
	}

	async close(): Promise<void> {
		this.generation += 1;
		const srv = this.server;
		const pendingStart = this.starting;
		this.server = undefined;
		this.port = undefined;
		this.starting = undefined;
		this.routes.clear();
		for (const controller of this.activeAborts) {
			controller.abort();
		}
		this.activeAborts.clear();
		for (const socket of this.activeSockets) {
			if (!socket.destroyed) socket.destroy();
		}
		this.activeSockets.clear();
		if (pendingStart) {
			await pendingStart.catch(() => undefined);
		}
		if (!srv) return;
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}

	private authenticate(rawHeaders: readonly string[]):
		| { ok: true; route: BridgeRoute }
		| { ok: false; status: 407 | 502; reason: string } {
		const authValue = extractSingleProxyAuthHeader(rawHeaders);
		const parsedAuth = authValue ? parseBasicAuthHeader(authValue) : undefined;
		if (!parsedAuth || !constantTimeEquals(parsedAuth.pass, this.secret)) {
			return { ok: false, status: 407, reason: "Proxy Authentication Required" };
		}
		const route = this.routes.get(parsedAuth.user);
		if (!route) {
			return { ok: false, status: 502, reason: "Bad Gateway" };
		}
		return { ok: true, route };
	}

	private async handleConnect(
		req: http.IncomingMessage,
		client: net.Socket,
		head: Buffer,
	): Promise<void> {
		client.pause();
		this.trackSocket(client);
		const { controller, dispose } = this.createConnectionAbort();
		const onClientGone = () => {
			controller.abort();
		};
		client.on("error", onClientGone);
		client.on("close", onClientGone);

		const deadline = Date.now() + BRIDGE_HANDSHAKE_TIMEOUT_MS;
		try {
			const auth = this.authenticate(req.rawHeaders);
			if (!auth.ok) {
				writeRawHttpErrorAndClose(client, auth.status, auth.reason);
				return;
			}
			const authority = parseConnectAuthority(req.url ?? "");
			if (!authority) {
				writeRawHttpErrorAndClose(client, 400, "Bad Request");
				return;
			}
			const dial =
				auth.route.kind === "direct"
					? {
							socket: await connectTcp(
								authority.host,
								authority.port,
								deadline,
								controller.signal,
								this.trackSocket,
							),
							leftover: Buffer.alloc(0),
						}
					: await connectViaSocks5(
							auth.route.proxy,
							authority.host,
							authority.port,
							deadline,
							controller.signal,
							auth.route.lookupHost,
							this.trackSocket,
						);
			if (controller.signal.aborted || client.destroyed) {
				dial.socket.destroy();
				return;
			}
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			bridgeTunnelSockets(client, dial.socket, head, dial.leftover);
		} catch (error) {
			if (error instanceof Socks5AuthError) {
				writeRawHttpErrorAndClose(client, 407, "Proxy Authentication Required");
			} else if (!client.destroyed) {
				writeRawHttpErrorAndClose(
					client,
					502,
					"Bad Gateway",
					error instanceof ModelProxyError
						? { token: this.errorToken, message: error.message }
						: undefined,
				);
			}
		} finally {
			client.off("close", onClientGone);
			dispose();
		}
	}

	private async handleHttpRequest(
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): Promise<void> {
		req.pause();
		const { controller, dispose } = this.createConnectionAbort();
		const onClientClose = () => {
			if (!res.writableEnded) controller.abort();
		};
		req.on("error", onClientClose);
		res.on("close", onClientClose);

		const deadline = Date.now() + BRIDGE_HANDSHAKE_TIMEOUT_MS;
		let dialSocket: net.Socket | undefined;
		try {
			const auth = this.authenticate(req.rawHeaders);
			if (!auth.ok) {
				writeHttpResponseError(res, auth.status, auth.reason);
				return;
			}
			const rawTarget = req.url ?? "";
			let parsedTarget: URL;
			try {
				parsedTarget = new URL(rawTarget);
			} catch {
				writeHttpResponseError(res, 400, "Bad Request");
				return;
			}
			if (parsedTarget.protocol !== "http:" || !parsedTarget.hostname) {
				writeHttpResponseError(res, 400, "Bad Request");
				return;
			}
			const explicitPortMatch = /^http:\/\/(?:\[[^\]]+\]|[^/:?#]+):([^/?#]*)/i.exec(rawTarget);
			let targetPort = 80;
			if (explicitPortMatch) {
				const strictPort = parseStrictPort(explicitPortMatch[1] ?? "");
				if (strictPort === undefined) {
					writeHttpResponseError(res, 400, "Bad Request");
					return;
				}
				targetPort = strictPort;
			} else if (parsedTarget.port) {
				const strictPort = parseStrictPort(parsedTarget.port);
				if (strictPort === undefined) {
					writeHttpResponseError(res, 400, "Bad Request");
					return;
				}
				targetPort = strictPort;
			}
			const rawHost = parsedTarget.hostname;
			const targetHost =
				rawHost.startsWith("[") && rawHost.endsWith("]")
					? rawHost.slice(1, -1)
					: rawHost;
			const targetHostHeader =
				targetPort === 80 ? rawHost : `${rawHost}:${targetPort}`;
			const originPath = `${parsedTarget.pathname || "/"}${parsedTarget.search}`;

			const method = (req.method ?? "GET").toUpperCase();
			let forwardHeaders: http.OutgoingHttpHeaders;
			try {
				forwardHeaders = buildForwardedRequestHeaders(req, targetHostHeader);
			} catch {
				writeHttpResponseError(res, 400, "Bad Request");
				return;
			}
			const clCheck = parseValidatedContentLength(
				forwardHeaders["content-length"] as string | string[] | undefined,
			);
			if (clCheck.present && !clCheck.valid) {
				writeHttpResponseError(res, 400, "Bad Request");
				return;
			}
			const rawTransferEncoding = req.headers["transfer-encoding"];
			if (clCheck.present && rawTransferEncoding !== undefined) {
				writeHttpResponseError(res, 400, "Bad Request");
				return;
			}
			const hasContentLength = clCheck.present && clCheck.valid;
			if (hasContentLength) {
				forwardHeaders["content-length"] = String(clCheck.bytes);
			}
			const useChunkedBody =
				!hasContentLength &&
				(rawTransferEncoding !== undefined ||
					(method !== "GET" && method !== "HEAD" && method !== "OPTIONS"));
			if (useChunkedBody) {
				forwardHeaders["transfer-encoding"] = "chunked";
			}

			const dial =
				auth.route.kind === "direct"
					? {
							socket: await connectTcp(
								targetHost,
								targetPort,
								deadline,
								controller.signal,
								this.trackSocket,
							),
							leftover: Buffer.alloc(0),
						}
					: await connectViaSocks5(
							auth.route.proxy,
							targetHost,
							targetPort,
							deadline,
							controller.signal,
							auth.route.lookupHost,
							this.trackSocket,
						);
			dialSocket = dial.socket;
			if (controller.signal.aborted || res.destroyed) {
				dialSocket.destroy();
				return;
			}

			const onAbortDial = () => {
				if (dialSocket && !dialSocket.destroyed) dialSocket.destroy();
			};
			controller.signal.addEventListener("abort", onAbortDial, { once: true });

			const requestHead = serializeForwardedRequestHead(method, originPath, forwardHeaders);
			await writeWithBackpressure(dialSocket, Buffer.from(requestHead, "latin1"));

			let responseHeadersReceived = false;
			let uploadFailedBeforeResponse = false;

			const startRequestBodyUpload = (): { settled: Promise<void>; cancel: () => void } => {
				if (!hasContentLength && !useChunkedBody) {
					req.resume();
					return { settled: Promise.resolve(), cancel: () => undefined };
				}
				let finished = false;
				let resolveSettled!: () => void;
				const settled = new Promise<void>((resolve) => {
					resolveSettled = resolve;
				});
				let writeChain: Promise<void> = Promise.resolve();
				const failUpload = (uploadErr: unknown) => {
					if (finished) return;
					cleanupListeners();
					finished = true;
					// Only abort the response flow when the upstream has NOT already sent
					// valid response headers (e.g. preserve early HTTP 413/401/400).
					if (!responseHeadersReceived) {
						uploadFailedBeforeResponse = true;
						if (!controller.signal.aborted) {
							controller.abort(uploadErr);
						}
						if (dialSocket && !dialSocket.destroyed) {
							dialSocket.destroy();
						}
					}
					resolveSettled();
				};
				const onData = (chunk: Buffer | string) => {
					if (finished) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					if (buf.length === 0) return;
					req.pause();
					writeChain = writeChain
						.then(async () => {
							if (finished) return;
							if (controller.signal.aborted || !dialSocket || dialSocket.destroyed) {
								throw createAbortError();
							}
							const payload = useChunkedBody
								? Buffer.concat([
										Buffer.from(`${buf.length.toString(16)}\r\n`, "latin1"),
										buf,
										Buffer.from("\r\n", "latin1"),
									])
								: buf;
							await writeWithBackpressure(dialSocket, payload);
							if (!finished && !req.destroyed) req.resume();
						})
						.catch(failUpload);
				};
				const onEnd = () => {
					if (finished) return;
					writeChain = writeChain
						.then(async () => {
							if (finished) return;
							if (useChunkedBody && dialSocket && !dialSocket.destroyed) {
								await writeWithBackpressure(dialSocket, Buffer.from("0\r\n\r\n", "latin1"));
							}
							cleanupListeners();
							finished = true;
							resolveSettled();
						})
						.catch(failUpload);
				};
				const onError = (err: Error) => failUpload(err);
				const onAborted = () => failUpload(createAbortError("Client request aborted."));
				const onClose = () => {
					if (!finished && !req.complete) {
						failUpload(createAbortError("Client request closed prematurely."));
					}
				};
				const cleanupListeners = () => {
					req.off("data", onData);
					req.off("end", onEnd);
					req.off("error", onError);
					req.off("aborted", onAborted);
					req.off("close", onClose);
				};
				req.on("data", onData);
				req.once("end", onEnd);
				req.once("error", onError);
				req.once("aborted", onAborted);
				req.once("close", onClose);
				req.resume();
				return {
					settled,
					cancel: () => {
						if (finished) return;
						cleanupListeners();
						finished = true;
						req.pause();
						resolveSettled();
					},
				};
			};

			const bodyUpload = startRequestBodyUpload();

			try {
				const responseReader = new SocketByteReader(dialSocket);
				if (dial.leftover.length > 0) {
					responseReader.prepend(dial.leftover);
				}
				dialSocket.resume();

				// Skip informational 1xx responses (e.g. 100 Continue, 103 Early Hints) until a final status arrives.
				let parsedResponse: ReturnType<typeof parseUpstreamResponseHead>;
				let responseBodyStart: Buffer;
				for (;;) {
					const headResult = await responseReader.readUntilDelimiter(
						Buffer.from("\r\n\r\n", "latin1"),
						64 * 1024,
						undefined,
						controller.signal,
					);
					parsedResponse = parseUpstreamResponseHead(headResult.head.toString("latin1"));
					responseBodyStart = headResult.leftover;
					if (
						parsedResponse.statusCode >= 100 &&
						parsedResponse.statusCode < 200 &&
						parsedResponse.statusCode !== 101
					) {
						if (responseBodyStart.length > 0) {
							responseReader.prepend(responseBodyStart);
						}
						continue;
					}
					break;
				}
				responseHeadersReceived = true;

				const teRaw = parsedResponse.headers["transfer-encoding"];
				const teValues = Array.isArray(teRaw) ? teRaw : typeof teRaw === "string" ? [teRaw] : [];
				const teTokens = teValues
					.flatMap((v) => v.split(","))
					.map((t) => t.trim().toLowerCase())
					.filter(Boolean);
				if (teRaw !== undefined && (teTokens.length !== 1 || teTokens[0] !== "chunked")) {
					throw new Error("Upstream returned unsupported or malformed Transfer-Encoding.");
				}
				const isChunkedResponse = teTokens.length === 1 && teTokens[0] === "chunked";
				const upstreamCl = parseValidatedContentLength(parsedResponse.headers["content-length"]);
				if (isChunkedResponse && upstreamCl.present) {
					throw new Error("Upstream returned both Transfer-Encoding and Content-Length.");
				}
				if (!isChunkedResponse && upstreamCl.present && !upstreamCl.valid) {
					throw new Error("Upstream returned invalid or conflicting Content-Length.");
				}
				const expectedBodyBytes =
					!isChunkedResponse && upstreamCl.present && upstreamCl.valid
						? upstreamCl.bytes
						: undefined;
				const outHeaders = buildForwardedResponseHeaders(parsedResponse.headers, {
					stripContentLength: isChunkedResponse,
				});
				if (expectedBodyBytes !== undefined) {
					outHeaders["content-length"] = String(expectedBodyBytes);
				}

				res.writeHead(parsedResponse.statusCode, parsedResponse.statusMessage, outHeaders);

				const noBody =
					method === "HEAD" ||
					parsedResponse.statusCode === 204 ||
					parsedResponse.statusCode === 304;

				if (noBody) {
					responseReader.detach();
					res.end();
				} else if (isChunkedResponse) {
					if (responseBodyStart.length > 0) {
						responseReader.prepend(responseBodyStart);
					}
					await pumpChunkedUpstreamResponse(responseReader, res, controller.signal);
					responseReader.detach();
					if (!res.writableEnded) res.end();
				} else if (expectedBodyBytes !== undefined) {
					let remaining = expectedBodyBytes;
					const initial = responseBodyStart.subarray(0, remaining);
					if (initial.length > 0) {
						await writeWithBackpressure(res, initial);
						remaining -= initial.length;
					}
					const readerEnded = responseReader.isEnded();
					const extra = responseReader.detach();
					if (remaining > 0 && extra.length > 0) {
						const slice = extra.subarray(0, remaining);
						await writeWithBackpressure(res, slice);
						remaining -= slice.length;
					}
					if (remaining > 0) {
						if (readerEnded || dialSocket.readableEnded || dialSocket.destroyed) {
							throw new Error("Upstream response truncated before Content-Length.");
						}
						await new Promise<void>((resolve, reject) => {
							const sock = dialSocket as net.Socket;
							const cleanup = () => {
								sock.off("data", onData);
								sock.off("end", onEnd);
								sock.off("close", onEnd);
								sock.off("error", onErr);
								controller.signal.removeEventListener("abort", onAbortRead);
							};
							const onAbortRead = () => {
								cleanup();
								reject(createAbortError());
							};
							const onData = (chunk: Buffer) => {
								const slice = chunk.subarray(0, remaining);
								remaining -= slice.length;
								if (slice.length > 0 && !res.destroyed) {
									if (!res.write(slice)) {
										sock.pause();
										res.once("drain", () => {
											if (!sock.destroyed && remaining > 0) sock.resume();
										});
									}
								}
								if (remaining <= 0) {
									cleanup();
									resolve();
								}
							};
							const onEnd = () => {
								cleanup();
								if (remaining > 0) {
									reject(new Error("Upstream response truncated before Content-Length."));
								} else {
									resolve();
								}
							};
							const onErr = (err: Error) => {
								cleanup();
								reject(err);
							};
							controller.signal.addEventListener("abort", onAbortRead, { once: true });
							sock.on("data", onData);
							sock.once("end", onEnd);
							sock.once("close", onEnd);
							sock.once("error", onErr);
							sock.resume();
						});
					}
					if (!res.writableEnded) res.end();
				} else {
					const readerEnded = responseReader.isEnded();
					const extra = responseReader.detach();
					if (responseBodyStart.length > 0) {
						await writeWithBackpressure(res, responseBodyStart);
					}
					if (extra.length > 0) {
						await writeWithBackpressure(res, extra);
					}
					if (!readerEnded && !dialSocket.readableEnded && !dialSocket.destroyed) {
						await new Promise<void>((resolve, reject) => {
							const sock = dialSocket as net.Socket;
							const cleanup = () => {
								sock.off("end", onEnd);
								sock.off("close", onEnd);
								sock.off("error", onErr);
								controller.signal.removeEventListener("abort", onAbortRead);
							};
							const onAbortRead = () => {
								cleanup();
								reject(createAbortError());
							};
							const onEnd = () => {
								cleanup();
								resolve();
							};
							const onErr = (err: Error) => {
								cleanup();
								reject(err);
							};
							controller.signal.addEventListener("abort", onAbortRead, { once: true });
							sock.once("end", onEnd);
							sock.once("close", onEnd);
							sock.once("error", onErr);
							sock.pipe(res, { end: false });
							sock.resume();
						});
					}
					if (!res.writableEnded) res.end();
				}

				if (uploadFailedBeforeResponse) {
					throw new Error("Request body upload failed before upstream response.");
				}
			} finally {
				// Always cancel any stalled/in-flight request body upload before settling so
				// pre-header upstream disconnects can immediately return HTTP 502 without hanging.
				bodyUpload.cancel();
				await bodyUpload.settled;
				controller.signal.removeEventListener("abort", onAbortDial);
				if (dialSocket && !dialSocket.destroyed) dialSocket.destroy();
			}
		} catch (error) {
			dialSocket?.destroy();
			if (res.headersSent) {
				if (!res.destroyed) res.destroy();
			} else if (error instanceof Socks5AuthError) {
				writeHttpResponseError(res, 407, "Proxy Authentication Required");
			} else if (!res.writableEnded && !res.destroyed) {
				writeHttpResponseError(
					res,
					502,
					"Bad Gateway",
					error instanceof ModelProxyError
						? { token: this.errorToken, message: error.message }
						: undefined,
				);
			}
		} finally {
			req.off("error", onClientClose);
			res.off("close", onClientClose);
			dispose();
		}
	}
}

const sharedLocalBridge = new LocalProxyBridge();
let activeBridgeLeases = 0;

export function acquireModelProxyBridgeLease(): { release: () => Promise<void> } {
	activeBridgeLeases += 1;
	let released = false;
	return {
		async release(): Promise<void> {
			if (released) return;
			released = true;
			activeBridgeLeases = Math.max(0, activeBridgeLeases - 1);
			if (activeBridgeLeases === 0) {
				await sharedLocalBridge.close();
			}
		},
	};
}

function hasProcessProxyEnv(readEnv: EnvReader): boolean {
	return PROXY_ENV_NAMES.some((name) => {
		const val = readEnv(name);
		return typeof val === "string" && val.trim().length > 0;
	});
}

function buildBasicProxyAuthHeader(username: string, password: string): string {
	return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

/**
 * Produces a credential-free cache key representing the effective proxy configuration,
 * suitable for invalidating model catalog caches without exposing passwords.
 */
export function describeEffectiveModelProxy(
	effectiveProxy: ResolvedEffectiveModelProxy | undefined,
): string {
	if (!effectiveProxy || effectiveProxy.mode === "system") return "system";
	if (effectiveProxy.mode === "direct") return "direct";
	const p = effectiveProxy.proxy;
	const credHash =
		p.username !== undefined || p.password !== undefined
			? createHash("sha256")
					.update(`${p.username ?? ""}\0${p.password ?? ""}`)
					.digest("hex")
					.slice(0, 16)
			: "anon";
	return `proxy:${p.url}#${credHash}`;
}

/**
 * Returns a `ModelProviderFetch` bound to the resolved proxy configuration:
 * - `system`: standard global fetch (inherits process proxy environment variables)
 * - `direct`: bypasses process HTTP(S)_PROXY / ALL_PROXY environment variables
 * - `http` / `https` proxy: native Bun `fetch(..., { proxy })`
 * - `socks5` / `socks5h` proxy: authenticated loopback CONNECT/HTTP -> SOCKS5 bridge + native Bun `fetch`
 */
export function createModelProxyFetch(
	effectiveProxy: ResolvedEffectiveModelProxy | undefined,
	options: { readEnv?: EnvReader; lookupHost?: HostLookup } = {},
): ModelProviderFetch {
	if (!effectiveProxy || effectiveProxy.mode === "system") {
		return defaultModelProviderFetch;
	}
	const readEnv = options.readEnv ?? ((name: string) => process.env[name]);

	if (effectiveProxy.mode === "direct") {
		return async (input: string | URL, init?: RequestInit): Promise<Response> => {
			if (!hasProcessProxyEnv(readEnv)) {
				return defaultModelProviderFetch(input, init);
			}
			const route = sharedLocalBridge.registerRoute({ kind: "direct" });
			const port = await sharedLocalBridge.ensurePort();
			const proxiedInit: BunProxyInit = {
				...(init ?? {}),
				proxy: {
					url: `http://127.0.0.1:${port}`,
					headers: { "Proxy-Authorization": route.authHeader },
				},
			};
			try {
				return await sanitizeProxyResponse(
					await fetch(input, proxiedInit),
					undefined,
					route.errorToken,
				);
			} catch (error) {
				throw sanitizeProxyError(error, undefined, init?.signal);
			}
		};
	}

	const { proxy } = effectiveProxy;
	if (proxy.protocol === "http" || proxy.protocol === "https") {
		const authHeader =
			proxy.username !== undefined || proxy.password !== undefined
				? buildBasicProxyAuthHeader(proxy.username ?? "", proxy.password ?? "")
				: undefined;
		const proxyOption = authHeader
			? { url: proxy.url, headers: { "Proxy-Authorization": authHeader } }
			: proxy.url;
		return async (input: string | URL, init?: RequestInit): Promise<Response> => {
			if (typeof fetch !== "function") {
				throw new Error("Global fetch is not available in this runtime.");
			}
			const proxiedInit: BunProxyInit = {
				...(init ?? {}),
				proxy: proxyOption,
			};
			try {
				return await sanitizeProxyResponse(await fetch(input, proxiedInit), proxy);
			} catch (error) {
				throw sanitizeProxyError(error, proxy, init?.signal);
			}
		};
	}

	return async (input: string | URL, init?: RequestInit): Promise<Response> => {
		if (typeof fetch !== "function") {
			throw new Error("Global fetch is not available in this runtime.");
		}
		const route = sharedLocalBridge.registerRoute({
			kind: "socks5",
			proxy,
			...(options.lookupHost ? { lookupHost: options.lookupHost } : {}),
		});
		const port = await sharedLocalBridge.ensurePort();
		const proxiedInit: BunProxyInit = {
			...(init ?? {}),
			proxy: {
				url: `http://127.0.0.1:${port}`,
				headers: { "Proxy-Authorization": route.authHeader },
			},
		};
		try {
			return await sanitizeProxyResponse(
				await fetch(input, proxiedInit),
				proxy,
				route.errorToken,
			);
		} catch (error) {
			throw sanitizeProxyError(error, proxy, init?.signal);
		}
	};
}

export async function closeModelProxyBridge(): Promise<void> {
	activeBridgeLeases = 0;
	await sharedLocalBridge.close();
}
