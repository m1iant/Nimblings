import {
	WEB_FETCH_CONNECT_ATTEMPTS,
	WEB_FETCH_CONNECT_TIMEOUT_MS,
	WEB_FETCH_DNS_ATTEMPTS,
	WEB_FETCH_DNS_TIMEOUT_MS,
	WEB_FETCH_HEADERS_TIMEOUT_MS,
} from "./webLimits";
import { WebToolExecutionError } from "./webErrors";
import {
	isUnreachableAddressError,
	type WebDnsAddress,
	type WebDnsResolver,
	type WebHttpsResponse,
	type WebHttpsTransport,
} from "./transport";
import {
	normalizePublicHttpsUrl,
	isPublicInternetAddress,
	normalizedAddressKey,
} from "./publicInternetRules";
import { raceWithAbort } from "../abortScope";

export function closeWebResponse(response: WebHttpsResponse): void {
	try {
		response.close();
	} catch {
		// Closing an already-aborted transport is best-effort.
	}
}

async function resolveWithDeadline(
	dnsResolver: WebDnsResolver,
	hostname: Parameters<WebDnsResolver["resolve"]>[0],
	parentSignal: AbortSignal,
): Promise<readonly WebDnsAddress[]> {
	const controller = new AbortController();
	let timedOut = false;
	let rejectBoundary: (reason: unknown) => void = () => {};
	const boundary = new Promise<never>((ignoredResolve, reject) => {
		rejectBoundary = reject;
	});
	const onParentAbort = () => {
		controller.abort();
		rejectBoundary(new Error("aborted"));
	};
	if (parentSignal.aborted) onParentAbort();
	else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
		rejectBoundary(dnsTimeoutError());
	}, WEB_FETCH_DNS_TIMEOUT_MS);
	try {
		return await Promise.race([
			dnsResolver.resolve(hostname, { signal: controller.signal }),
			boundary,
		]);
	} catch (error) {
		if (parentSignal.aborted) throw new Error("aborted");
		if (timedOut) {
			throw dnsTimeoutError();
		}
		if (error instanceof WebToolExecutionError) throw error;
		throw new WebToolExecutionError({
			code: "web_dns_failed",
			message: "Web fetch DNS lookup failed.",
			retryable: true,
		});
	} finally {
		clearTimeout(timer);
		parentSignal.removeEventListener("abort", onParentAbort);
	}
}

function dnsTimeoutError(): WebToolExecutionError {
	return new WebToolExecutionError({
		code: "web_dns_timeout",
		message: "Web fetch DNS lookup timed out.",
		retryable: true,
	});
}

export async function resolveWithRetry(
	dnsResolver: WebDnsResolver,
	hostname: Parameters<WebDnsResolver["resolve"]>[0],
	signal: AbortSignal,
): Promise<readonly WebDnsAddress[]> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await resolveWithDeadline(dnsResolver, hostname, signal);
		} catch (error) {
			const timedOut =
				error instanceof WebToolExecutionError &&
				error.code === "web_dns_timeout";
			if (!timedOut || attempt >= WEB_FETCH_DNS_ATTEMPTS || signal.aborted) {
				throw error;
			}
		}
	}
}

/**
 * Connects to the admitted addresses in order (IPv4 first) and moves on when one cannot be reached
 * (refused, unreachable, or a measured connect deadline); with a single address it is tried once more.
 * A response, even an HTTP error, a TLS failure or a slow answer, ends the search.
 */
export async function requestReachableAddress(
	transport: WebHttpsTransport,
	current: ReturnType<typeof normalizePublicHttpsUrl>,
	addresses: readonly WebDnsAddress[],
	signal: AbortSignal,
): Promise<WebHttpsResponse> {
	const attempts =
		addresses.length > 1
			? addresses.slice(0, WEB_FETCH_CONNECT_ATTEMPTS)
			: [addresses[0], addresses[0]];
	let lastError: unknown;
	for (const address of attempts) {
		if (!address) continue;
		try {
			return await raceWithAbort(
				() =>
					transport.request({
						url: current.url,
						hostname: current.hostname,
						address,
						connectTimeoutMs: WEB_FETCH_CONNECT_TIMEOUT_MS,
						headersTimeoutMs: WEB_FETCH_HEADERS_TIMEOUT_MS,
						signal,
					}),
				signal,
				{
					abortError: () => new Error("aborted"),
					onLateResolve: (lateResponse) => closeWebResponse(lateResponse),
				},
			);
		} catch (error) {
			if (!isUnreachableAddressError(error) || signal.aborted) throw error;
			lastError = error;
		}
	}
	throw lastError;
}

export function admitDnsAddresses(
	addresses: readonly WebDnsAddress[],
): readonly WebDnsAddress[] {
	if (addresses.length === 0) {
		throw new WebToolExecutionError({
			code: "web_dns_empty",
			message: "Web fetch DNS lookup returned no addresses.",
			retryable: true,
		});
	}
	if (
		addresses.some(
			(candidate) =>
				!normalizedAddressKey(candidate.address) ||
				!isPublicInternetAddress(candidate.address),
		)
	) {
		throw new WebToolExecutionError({
			code: "web_private_address_denied",
			message:
				"Web fetch rejected a DNS answer containing a non-public address.",
		});
	}
	const unique = new Map<string, WebDnsAddress>();
	for (const address of addresses) {
		const key = normalizedAddressKey(address.address);
		if (key && !unique.has(key)) unique.set(key, address);
	}
	// IPv4 first, each family in the resolver's order: many networks resolve AAAA but cannot route IPv6.
	const admitted = [...unique.values()];
	return [
		...admitted.filter((address) => address.family === 4),
		...admitted.filter((address) => address.family === 6),
	];
}

export function assertPinnedPeer(
	peerAddress: string,
	addresses: readonly WebDnsAddress[],
): void {
	const peerKey = normalizedAddressKey(peerAddress);
	const admitted = new Set(
		addresses.map((address) => normalizedAddressKey(address.address)),
	);
	if (!peerKey || !admitted.has(peerKey)) {
		throw new WebToolExecutionError({
			code: "web_peer_address_mismatch",
			message:
				"Web fetch connected peer did not match its admitted DNS answer.",
		});
	}
}
