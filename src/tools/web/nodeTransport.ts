import { lookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";

import type { NormalizedDomainName } from "../../core";
import { WebToolExecutionError } from "./webErrors";
import type { WebDnsAddress, WebDnsResolver, WebHttpsResponse, WebHttpsTransport } from "./transport";

export type NodeWebHttpsRequestOptions = RequestOptions &
	Readonly<{
		autoSelectFamily?: boolean;
	}>;

type WebHttpsRequestFactory = (
	options: NodeWebHttpsRequestOptions,
) => ClientRequest;

export type NodeWebHttpsTransportDependencies = Readonly<{
	request?: WebHttpsRequestFactory;
	/**
	 * Whether the runtime's socket emits secureConnect. Bun's Node-compatible HTTPS client does not, so
	 * there a connect deadline would really be a deadline for the response headers; only the headers
	 * deadline applies. Defaults to the running runtime.
	 */
	connectEvents?: boolean;
}>;

/** Socket errors that mean this address could not be reached at all, so another address may work. */
const UNREACHABLE_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EADDRNOTAVAIL",
	"EHOSTDOWN",
	"ENETDOWN",
	"ConnectionRefused",
	"FailedToOpenSocket",
]);

const TLS_ERROR_CODE = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/i;

const DNS_NOT_FOUND_CODES = new Set([
	"ENOTFOUND",
	"ENODATA",
	"EAI_NONAME",
	"EAI_NODATA",
]);

/**
 * Resolves through the operating system (getaddrinfo), like a browser or curl: it uses the system cache,
 * resolver retries, the hosts file and per-domain resolvers (VPN split DNS). Querying public DNS servers
 * directly for A and AAAA timed out whenever one UDP packet was lost. Every returned address still goes
 * through the public-address check, so a name the hosts file maps to 127.0.0.1 is refused. The lookup
 * cannot be cancelled; the caller's deadline bounds it.
 */
export function createSystemWebDnsResolver(): WebDnsResolver {
	return {
		async resolve(hostname, context) {
			if (context.signal.aborted) {
				throw requestAborted("DNS lookup");
			}
			let answers: readonly { address: string; family: number }[];
			try {
				answers = await lookup(hostname, { all: true, verbatim: true });
			} catch (error) {
				const cause = errorCode(error);
				// A name that does not exist fails for good; anything else (EAI_AGAIN, a server failure) is
				// treated like a timeout, which the fetch retries once.
				throw cause && DNS_NOT_FOUND_CODES.has(cause)
					? new WebToolExecutionError({
							code: "web_dns_failed",
							message: "Web fetch DNS lookup found no such host.",
							detail: { cause },
						})
					: new WebToolExecutionError({
							code: "web_dns_timeout",
							message: "Web fetch DNS lookup failed for now.",
							retryable: true,
							detail: cause ? { cause } : undefined,
						});
			}
			if (context.signal.aborted) {
				throw requestAborted("DNS lookup");
			}
			const addresses: WebDnsAddress[] = [];
			for (const answer of answers) {
				if (answer.family === 4 || answer.family === 6) {
					addresses.push({ address: answer.address, family: answer.family });
				}
			}
			if (addresses.length === 0) {
				throw new WebToolExecutionError({
					code: "web_dns_failed",
					message: "Web fetch DNS lookup failed.",
					retryable: true,
				});
			}
			return addresses;
		},
	};
}

export function createNodeWebHttpsTransport(
	dependencies: NodeWebHttpsTransportDependencies = {},
): WebHttpsTransport {
	const requestHttps = dependencies.request ?? httpsRequest;
	const connectEvents =
		dependencies.connectEvents ?? typeof process.versions.bun !== "string";
	return {
		request(input) {
			return new Promise<WebHttpsResponse>((resolve, reject) => {
				let settled = false;
				let connected = false;
				let request: ClientRequest | undefined;
				let connectTimer: ReturnType<typeof setTimeout> | undefined;
				let headersTimer: ReturnType<typeof setTimeout> | undefined;
				const cleanup = () => {
					if (connectTimer) clearTimeout(connectTimer);
					if (headersTimer) clearTimeout(headersTimer);
					input.signal.removeEventListener("abort", onAbort);
				};
				const fail = (error: unknown) => {
					if (settled) return;
					settled = true;
					cleanup();
					const failure = requestFailure(error, input.signal, connected);
					reject(failure);
					safelyDestroyRequest(request, failure);
				};
				const onAbort = () => {
					fail(
						requestAborted("request"),
					);
				};

				if (input.signal.aborted) {
					onAbort();
					return;
				}

				try {
					request = requestHttps({
						protocol: "https:",
						hostname: input.hostname,
						port: 443,
						method: "GET",
						path: `${input.url.pathname}${input.url.search}`,
						servername: input.hostname,
						agent: false,
						autoSelectFamily: false,
						maxHeaderSize: 16_384,
						signal: input.signal,
						lookup: (ignoredHostname, options, callback) => {
							// Node honours autoSelectFamily=false and asks for one address. Bun's
							// Node-compatible HTTPS client currently still asks with all=true, so
							// satisfy the exact lookup shape requested by either runtime while
							// continuing to return only the single policy-checked pinned address.
							// Defer the callback until request-level error drains are installed.
							queueMicrotask(() => {
								try {
									if (typeof options === "object" && options.all === true) {
										callback(null, [input.address]);
										return;
									}
									callback(
										null,
										input.address.address,
										input.address.family,
									);
								} catch (error) {
									fail(error);
								}
							});
						},
						headers: {
							Accept:
								"text/html, application/xhtml+xml, text/*;q=0.9, application/json;q=0.9, application/xml;q=0.8, */*;q=0.5",
							"Accept-Encoding": "gzip, br",
							"Cache-Control": "no-store",
							// Some sites refuse a bare tool name; keep the Nimblings token after a browser-style product.
							"User-Agent":
								"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Nimblings-Web-Fetch/1.0",
						},
					});
				} catch (error) {
					fail(error);
					return;
				}

				// Bun can emit more than one ClientRequest error for one failed
				// connection (for example ECONNRESET followed by ECONNREFUSED). Keep
				// this drain installed after settlement so a late duplicate cannot
				// become an uncaught EventEmitter "error".
				request.on("error", fail);
				request.on("socket", (socket) => {
					socket.on("error", fail);
					socket.once("secureConnect", () => {
						connected = true;
						if (connectTimer) clearTimeout(connectTimer);
					});
				});
				request.on("response", (response) => {
					try {
						const body = errorFencedResponseBody(response);
						if (settled) {
							safelyDestroyResponse(response);
							return;
						}
						// Bun's Node-compatible TLS socket currently leaves remoteAddress
						// blank. The lookup callback above admits exactly one already-checked
						// address, so that pinned address remains the transport peer identity.
						const peerAddress =
							response.socket.remoteAddress?.trim() || input.address.address;
						const statusCode = response.statusCode ?? 0;
						const headers = normalizedRawHeaders(response.rawHeaders);
						settled = true;
						cleanup();
						resolve({
							statusCode,
							headers,
							peerAddress,
							body,
							close: () => safelyDestroyResponse(response),
						});
					} catch (error) {
						fail(responseFailure(error));
						safelyDestroyResponse(response);
					}
				});
				input.signal.addEventListener("abort", onAbort, { once: true });
				if (connectEvents) {
					connectTimer = setTimeout(() => {
						fail(
							new WebToolExecutionError({
								code: "web_connect_timeout",
								message: "Web fetch connection timed out.",
								retryable: true,
								detail: { phase: "connect" },
							}),
						);
					}, input.connectTimeoutMs);
				}
				headersTimer = setTimeout(() => {
					fail(
						new WebToolExecutionError({
							code: "web_headers_timeout",
							message: "Web fetch response headers timed out.",
							retryable: true,
						}),
					);
				}, input.headersTimeoutMs);
				if (input.signal.aborted) {
					onAbort();
					return;
				}
				try {
					request.end();
				} catch (error) {
					fail(error);
				}
			});
		},
	};
}

function requestAborted(phase: "DNS lookup" | "request"): WebToolExecutionError {
	return new WebToolExecutionError({
		code: "web_request_aborted",
		message: `Web fetch ${phase} was aborted.`,
	});
}

function requestFailure(
	error: unknown,
	signal: AbortSignal,
	connected: boolean,
): WebToolExecutionError {
	if (error instanceof WebToolExecutionError) return error;
	if (signal.aborted) {
		return requestAborted("request");
	}
	const cause = errorCode(error);
	if (cause && TLS_ERROR_CODE.test(cause)) {
		return new WebToolExecutionError({
			code: "web_tls_failed",
			message: "Web fetch could not verify the site's TLS certificate.",
			detail: { cause },
		});
	}
	if (cause && UNREACHABLE_ERROR_CODES.has(cause)) {
		return new WebToolExecutionError({
			code: "web_connect_failed",
			message: "Web fetch connection failed.",
			retryable: true,
			detail: { cause, phase: "connect" },
		});
	}
	// Without connection events (Bun) a failure after the request was sent also lands here as "connect".
	return new WebToolExecutionError({
		code: connected ? "web_response_failed" : "web_connect_failed",
		message: connected
			? "Web fetch response failed."
			: "Web fetch connection failed.",
		retryable: true,
		detail: cause ? { cause } : undefined,
	});
}

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.length > 0 && code.length <= 64
		? code
		: undefined;
}

function responseFailure(error: unknown): WebToolExecutionError {
	if (error instanceof WebToolExecutionError) return error;
	return new WebToolExecutionError({
		code: "web_response_failed",
		message: "Web fetch response failed.",
		retryable: true,
	});
}

function safelyDestroyRequest(
	request: ClientRequest | undefined,
	error: Error,
): void {
	try {
		request?.destroy(error);
	} catch {
		// Cleanup must not reopen an already-settled transport boundary.
	}
}

function safelyDestroyResponse(response: IncomingMessage): void {
	try {
		response.destroy();
	} catch {
		// Cleanup must not reopen an already-settled transport boundary.
	}
}

function errorFencedResponseBody(
	response: IncomingMessage,
): AsyncIterable<Uint8Array> {
	let failure: WebToolExecutionError | undefined;
	const pending = new Set<(error: WebToolExecutionError) => void>();
	response.on("error", (error) => {
		failure ??= responseFailure(error);
		for (const rejectPending of pending) rejectPending(failure);
	});
	return {
		[Symbol.asyncIterator]() {
			const source = response[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
			return {
				next: () => {
					if (failure) return Promise.reject(failure);
					return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
						let settled = false;
						const finish = (
							result:
								| { kind: "resolved"; value: IteratorResult<Uint8Array> }
								| { kind: "rejected"; error: unknown },
						) => {
							if (settled) return;
							settled = true;
							pending.delete(onResponseError);
							if (result.kind === "resolved") resolve(result.value);
							else reject(responseFailure(result.error));
						};
						const onResponseError = (error: WebToolExecutionError) => {
							finish({ kind: "rejected", error });
						};
						pending.add(onResponseError);
						try {
							Promise.resolve(source.next()).then(
								(value) => finish({ kind: "resolved", value }),
								(error: unknown) => finish({ kind: "rejected", error }),
							);
						} catch (error) {
							finish({ kind: "rejected", error });
						}
					});
				},
				return: async () => {
					try {
						return (
							(await source.return?.()) ??
							({ done: true, value: undefined } as IteratorReturnResult<undefined>)
						);
					} catch (error) {
						throw responseFailure(error);
					}
				},
			};
		},
	};
}

function normalizedRawHeaders(
	rawHeaders: readonly string[],
): Readonly<Record<string, readonly string[]>> {
	const headers: Record<string, string[]> = {};
	for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
		const name = (rawHeaders[index] ?? "").toLowerCase();
		const value = rawHeaders[index + 1] ?? "";
		if (!name) continue;
		const values = headers[name] ?? [];
		values.push(value);
		headers[name] = values;
	}
	return headers;
}
