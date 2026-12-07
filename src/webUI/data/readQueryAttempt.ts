import type { QueryFunctionContext } from "@tanstack/react-query";
import { createReadClient, DEFAULT_READ_TIMEOUT_MS, RETRY_READ_TIMEOUT_MS, readClient } from "./readClient";

export type ReadQueryContext = QueryFunctionContext & {
	timeoutMs: number;
	readClient: typeof readClient;
};

const retryReadClient = createReadClient(RETRY_READ_TIMEOUT_MS);

/** Query failures reset for a new fetch; concurrent queries never share attempt state. */
export function readQueryFn<T>(read: (context: ReadQueryContext) => Promise<T>): (context: QueryFunctionContext) => Promise<T> {
	return (context) => {
		const retry = (context.client.getQueryState(context.queryKey)?.fetchFailureCount ?? 0) > 0;
		return read({
			client: context.client,
			queryKey: context.queryKey,
			meta: context.meta,
			// Preserve TanStack's lazy signal consumption and the existing cancellation owners.
			get signal() { return context.signal; },
			timeoutMs: retry ? RETRY_READ_TIMEOUT_MS : DEFAULT_READ_TIMEOUT_MS,
			readClient: retry ? retryReadClient : readClient,
		});
	};
}
