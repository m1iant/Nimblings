import { isIP } from "node:net";

import { type NormalizedDomainName, normalizeDomainName } from "../../core";
import {
	WEB_URL_MAX_CHARS,
} from "./webLimits";
import {
	WebToolExecutionError,
} from "./webErrors";

export type NormalizedPublicHttpsUrl = Readonly<{
	url: URL;
	serialized: string;
	hostname: NormalizedDomainName;
}>;

export function normalizePublicHttpsUrl(
	value: string,
): NormalizedPublicHttpsUrl {
	if (value.length === 0 || value.length > WEB_URL_MAX_CHARS) {
		throw new WebToolExecutionError({
			code: "web_url_invalid",
			message: `Web URL must contain 1 to ${WEB_URL_MAX_CHARS} characters.`,
		});
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new WebToolExecutionError({
			code: "web_url_invalid",
			message: "Web URL must be an absolute HTTPS URL.",
		});
	}
	if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) {
		throw new WebToolExecutionError({
			code: "web_url_scheme_denied",
			message: "Web fetch permits only HTTPS on the default port 443.",
		});
	}
	if (url.username || url.password) {
		throw new WebToolExecutionError({
			code: "web_url_credentials_denied",
			message: "Web URLs must not contain user information.",
		});
	}
	const hostname = normalizeDomainName(url.hostname);
	if (!hostname || isIP(url.hostname) !== 0) {
		throw new WebToolExecutionError({
			code: "web_url_host_denied",
			message: "Web URL host must be a normalized multi-label public DNS name.",
		});
	}
	url.hostname = hostname;
	url.port = "";
	url.hash = "";
	const serialized = url.toString();
	if (serialized.length > WEB_URL_MAX_CHARS) {
		throw new WebToolExecutionError({
			code: "web_url_invalid",
			message: `Normalized Web URL exceeds ${WEB_URL_MAX_CHARS} characters.`,
		});
	}
	return { url, serialized, hostname };
}

export function isPublicInternetAddress(address: string): boolean {
	const version = isIP(address);
	if (version === 4) return isPublicIpv4(parseIpv4(address));
	if (version !== 6) return false;
	const bytes = parseIpv6(address);
	if (!bytes) return false;

	if (hasPrefix(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 80)) {
		const mapped = bytes[10] === 0xff && bytes[11] === 0xff;
		if (mapped) return isPublicIpv4(bytes.slice(12, 16));
		return false;
	}
	const deniedPrefixes: ReadonlyArray<readonly [readonly number[], number]> = [
		[[0x00], 8],
		[[0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96],
		[[0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48],
		[[0x01, 0, 0, 0, 0, 0, 0, 0], 64],
		[[0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01], 64],
		[[0x20, 0x01, 0x00], 23],
		[[0x20, 0x01, 0x0d, 0xb8], 32],
		[[0x20, 0x02], 16],
		[[0x3f, 0xff], 20],
		[[0x5f, 0x00], 16],
		[[0xfc], 7],
		[[0xfe, 0x80], 10],
		[[0xfe, 0xc0], 10],
		[[0xff], 8],
	];
	return !deniedPrefixes.some(([prefix, bits]) =>
		hasPrefix(bytes, prefix, bits),
	);
}

export function normalizedAddressKey(address: string): string | undefined {
	const version = isIP(address);
	if (version === 4) return `4:${parseIpv4(address).join(".")}`;
	if (version !== 6) return undefined;
	const bytes = parseIpv6(address);
	if (!bytes) return undefined;
	if (
		hasPrefix(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 80) &&
		bytes[10] === 0xff &&
		bytes[11] === 0xff
	) {
		return `4:${bytes.slice(12, 16).join(".")}`;
	}
	return `6:${Buffer.from(bytes).toString("hex")}`;
}

function parseIpv4(address: string): number[] {
	return address.split(".").map((part) => Number.parseInt(part, 10));
}

function isPublicIpv4(bytes: readonly number[]): boolean {
	const value =
		((bytes[0] ?? 0) * 2 ** 24 +
			(bytes[1] ?? 0) * 2 ** 16 +
			(bytes[2] ?? 0) * 2 ** 8 +
			(bytes[3] ?? 0)) >>>
		0;
	return ![
		["0.0.0.0", 8],
		["10.0.0.0", 8],
		["100.64.0.0", 10],
		["127.0.0.0", 8],
		["169.254.0.0", 16],
		["172.16.0.0", 12],
		["192.0.0.0", 24],
		["192.0.2.0", 24],
		["192.88.99.0", 24],
		["192.168.0.0", 16],
		["198.18.0.0", 15],
		["198.51.100.0", 24],
		["203.0.113.0", 24],
		["224.0.0.0", 4],
		["240.0.0.0", 4],
	].some(([network, bits]) =>
		ipv4InPrefix(value, String(network), Number(bits)),
	);
}

function ipv4InPrefix(value: number, network: string, bits: number): boolean {
	const networkBytes = parseIpv4(network);
	const networkValue =
		((networkBytes[0] ?? 0) * 2 ** 24 +
			(networkBytes[1] ?? 0) * 2 ** 16 +
			(networkBytes[2] ?? 0) * 2 ** 8 +
			(networkBytes[3] ?? 0)) >>>
		0;
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return (value & mask) === (networkValue & mask);
}

function parseIpv6(address: string): number[] | undefined {
	if (address.includes("%")) return undefined;
	let input = address.toLowerCase();
	const ipv4Tail = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(input)?.[1];
	if (ipv4Tail) {
		if (isIP(ipv4Tail) !== 4) return undefined;
		const bytes = parseIpv4(ipv4Tail);
		input = `${input.slice(0, -ipv4Tail.length)}${((bytes[0] ?? 0) * 256 + (bytes[1] ?? 0)).toString(16)}:${((bytes[2] ?? 0) * 256 + (bytes[3] ?? 0)).toString(16)}`;
	}
	const compressed = input.split("::");
	if (compressed.length > 2) return undefined;
	const left = compressed[0] ? compressed[0].split(":") : [];
	const right = compressed[1] ? compressed[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (
		(compressed.length === 1 && missing !== 0) ||
		(compressed.length === 2 && missing < 1)
	) {
		return undefined;
	}
	const words = [
		...left,
		...Array.from({ length: Math.max(0, missing) }, () => "0"),
		...right,
	].map((word) => Number.parseInt(word, 16));
	if (
		words.length !== 8 ||
		words.some((word) => !Number.isInteger(word) || word < 0 || word > 0xffff)
	) {
		return undefined;
	}
	return words.flatMap((word) => [word >>> 8, word & 0xff]);
}

function hasPrefix(
	bytes: readonly number[],
	prefixBytes: readonly number[],
	prefixBits: number,
): boolean {
	const wholeBytes = Math.floor(prefixBits / 8);
	for (let index = 0; index < wholeBytes; index += 1) {
		if (bytes[index] !== prefixBytes[index]) return false;
	}
	const remaining = prefixBits % 8;
	if (remaining === 0) return true;
	const mask = (0xff << (8 - remaining)) & 0xff;
	return (
		((bytes[wholeBytes] ?? 0) & mask) ===
		((prefixBytes[wholeBytes] ?? 0) & mask)
	);
}
