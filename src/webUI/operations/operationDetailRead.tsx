import type { OperationDetailReadDTO } from "../../server";
import { hashKey, onlineManager, type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { ReadRouteNetworkError } from "../data/readClient";
import { networkRetryDelay } from "../data/networkRetry";
import { useOnlineStatus, useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

export function retryOperationRead(ignoredCount: number, error: Error): boolean {
	return error instanceof ReadRouteNetworkError &&
		(error.code === "network" || error.code === "timeout" ||
			(error.code === "http" && (error.httpStatus === 408 || error.httpStatus === 429 || (error.httpStatus ?? 0) >= 500)));
}
export function operationReadRetryDelay(count: number, error: Error): number {
	const retryAt = error instanceof ReadRouteNetworkError ? error.retryAt : undefined;
	return Math.max(networkRetryDelay(count + 1), (retryAt ?? 0) - Date.now());
}
const usable = (data: OperationDetailReadDTO) => data.status === "ok";
const readFences = new WeakMap<QueryClient, Map<string, number>>();

/** All fetch causes share the server deadline, including manual retry and remount. */
export async function readOperationWithRetryFence<T>(client: QueryClient, key: QueryKey, read: () => Promise<T>, signal: AbortSignal): Promise<T> {
	let fences = readFences.get(client);
	if (!fences) { fences = new Map(); readFences.set(client, fences); }
	const identity = hashKey(key);
	const remaining = (fences.get(identity) ?? 0) - Date.now();
	if (remaining > 0) await new Promise<void>((resolve, reject) => {
		const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new ReadRouteNetworkError("Details read was cancelled.", "aborted")); };
		const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, remaining);
		if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
	});
	while (!onlineManager.isOnline() && !signal.aborted) await new Promise<void>((resolve, reject) => {
		const abort = () => { unsubscribe(); signal.removeEventListener("abort", abort); reject(new ReadRouteNetworkError("Details read was cancelled.", "aborted")); };
		const unsubscribe = onlineManager.subscribe(online => {
			if (online) { unsubscribe(); signal.removeEventListener("abort", abort); resolve(); }
		});
		if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
	});
	if (signal.aborted) throw new ReadRouteNetworkError("Details read was cancelled.", "aborted");
	try {
		const data = await read(); fences.delete(identity); return data;
	} catch (error) {
		if (error instanceof ReadRouteNetworkError && retryOperationRead(0, error) && error.retryAt !== undefined)
			fences.set(identity, Math.max(fences.get(identity) ?? 0, error.retryAt));
		throw error;
	}
}

export function useOperationDetailRead(sessionId: string, operationId: string | undefined, snapshotEventSeq?: number) {
	const online = useOnlineStatus();
	const client = useQueryClient();
	const key = qk.operation(sessionId, operationId ?? "unavailable", snapshotEventSeq);
	return useReadQuery(key,
		({ signal, readClient }) => readOperationWithRetryFence(client, key, () => readClient.operation(sessionId, operationId ?? "", { signal, snapshotEventSeq, throwOnHttpError: true }), signal), {
			enabled: online && operationId !== undefined,
			retry: retryOperationRead,
			retryDelay: operationReadRetryDelay,
			isUsableData: usable,
		});
}

export function operationReadFailureText(error: unknown, data?: OperationDetailReadDTO): string | undefined {
	if (error instanceof ReadRouteNetworkError) {
		if (error.code === "aborted") return undefined;
		if (error.code === "timeout") return "The detail request timed out.";
		if (error.code === "network") return "Cannot connect to load details.";
		if (error.code === "invalid_json") return "The server returned invalid detail data.";
		if (error.httpStatus === 401 || error.httpStatus === 403) return "Access to these details was denied.";
		if (error.httpStatus === 404) return "These details could not be found.";
		return `The detail server returned an error${error.httpStatus ? ` (${error.httpStatus})` : ""}.`;
	}
	if (error) return "The detail request failed.";
	if (data?.status === "not_found") return "These details could not be found.";
	if (data && data.status !== "ok") return "error" in data ? data.error.message : "These details are unavailable.";
}

export function OperationDetailReadState({ query }: { query: ReturnType<typeof useOperationDetailRead> }) {
	const online = useOnlineStatus();
	const failure = query.failureReason ?? query.error;
	const message = online ? operationReadFailureText(failure, query.data) : "Details are unavailable while offline.";
	if (!message) return query.isFetching && query.displayData?.status !== "ok" ? <div className="inline-detail-state">Loading details…</div> : null;
	const retrying = online && failure instanceof Error && retryOperationRead(0, failure) && query.fetchStatus !== "idle";
	return <div className="inline-detail-state inline-detail-error" role="status">
		<span>{message} {query.displayData?.status === "ok" ? "Showing the last loaded details. " : ""}{retrying ? "Retrying automatically…" : ""}</span>
		<button type="button" className="text-button" disabled={!online || (failure instanceof ReadRouteNetworkError && (failure.retryAt ?? 0) > Date.now())} onClick={() => void query.refetch()}>Retry</button>
	</div>;
}
