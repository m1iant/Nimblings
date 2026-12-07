import { sessionSchemaRejection } from "../sessions/unopenableSessionRow";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
	hashKey,
	onlineManager,
	type QueryKey,
	useQuery,
} from "@tanstack/react-query";
import type { ReadRouteBody } from "./readClient";
import { readQueryFn, type ReadQueryContext } from "./readQueryAttempt";

export function useReadQuery<TData extends ReadRouteBody>(
	key: QueryKey,
	queryFn: (context: ReadQueryContext) => Promise<TData>,
	options: {
		enabled?: boolean;
		retry?: boolean | number | ((failureCount: number, error: Error) => boolean);
		retryDelay?: (failureCount: number, error: Error) => number;
		isUsableData?: (data: TData) => boolean;
		refetchInterval?:
			| number
			| false
			| ((query: {
					state: { data?: TData; error?: unknown };
			  }) => number | false);
	} = {},
) {
	const queryIdentity = hashKey(key);
	const [lastGood, setLastGood] = useState<
		{ queryIdentity: string; data: TData } | undefined
	>();
	const query = useQuery({
		queryKey: key,
		queryFn: readQueryFn(queryFn),
		enabled: options.enabled,
		// Scope page recovery here: a best-effort navigation fetchQuery must still fail fast.
		retry: options.retry ?? 3,
		retryDelay: options.retryDelay,
		refetchInterval: options.refetchInterval,
	});
	const lastGoodData =
		lastGood?.queryIdentity === queryIdentity ? lastGood.data : undefined;

	useEffect(() => {
		if (query.data && (options.isUsableData ?? isUsableReadData)(query.data)) {
			setLastGood({ queryIdentity, data: query.data });
		}
	}, [query.data, queryIdentity, options.isUsableData]);

	return useMemo(() => {
		const readUnavailable =
			query.data !== undefined && !(options.isUsableData ?? isUsableReadData)(query.data);
		const displayData =
			query.data && (options.isUsableData ?? isUsableReadData)(query.data)
				? query.data
				: lastGoodData ?? query.data;
		const hasLastGoodData =
			displayData !== undefined &&
			lastGoodData !== undefined &&
			(query.error !== null || query.data === undefined || readUnavailable);
		// TanStack tracks reads through its Proxy. Copying property descriptors
		// bypasses that Proxy and silently loses subscriptions (e.g. retry errors).
		const derived = { displayData, hasLastGoodData, readUnavailable };
		return new Proxy(query, {
			get(target, key, receiver) {
				if (Object.prototype.hasOwnProperty.call(derived, key))
					return Reflect.get(derived, key);
				return Reflect.get(target, key, receiver);
			},
		}) as typeof query & typeof derived;
	}, [query, lastGoodData, options.isUsableData]);
}

export function useOnlineStatus(): boolean {
	return useSyncExternalStore(
		onlineManager.subscribe,
		() => onlineManager.isOnline(),
		() => true,
	);
}

export function isUsableReadData(data: ReadRouteBody): boolean {
	// The 409 answer for a Session whose database cannot be opened is an error body, not a page to keep as the last good read.
	return data.status !== "unavailable" && data.status !== "projection_unavailable" && !sessionSchemaRejection(data);
}
