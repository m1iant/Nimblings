import type { NormalizedDomainName } from "../../core";
import { WebToolExecutionError } from "./webErrors";

export type WebDnsAddress = Readonly<{
	address: string;
	family: 4 | 6;
}>;

export type WebDnsResolver = {
	resolve(
		hostname: NormalizedDomainName,
		context: Readonly<{ signal: AbortSignal }>,
	): Promise<readonly WebDnsAddress[]>;
};

export type WebHttpsResponse = Readonly<{
	statusCode: number;
	headers: Readonly<Record<string, readonly string[]>>;
	peerAddress: string;
	body: AsyncIterable<Uint8Array>;
	close(): void;
}>;

export type WebHttpsTransport = {
	request(input: {
		url: URL;
		hostname: NormalizedDomainName;
		address: WebDnsAddress;
		connectTimeoutMs: number;
		headersTimeoutMs: number;
		signal: AbortSignal;
	}): Promise<WebHttpsResponse>;
};

/**
 * True for a failure in reaching one address (refused, unreachable, or a connect deadline the runtime can
 * measure), after which the fetch tries the next address. A response, TLS or later failure is not one.
 */
export function isUnreachableAddressError(error: unknown): boolean {
	return (
		error instanceof WebToolExecutionError &&
		error.detail?.phase === "connect"
	);
}
