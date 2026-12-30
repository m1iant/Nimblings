import { useEffect, useState } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { createLiveConnection, type LiveStatus } from "./liveConnection";
import { liveModelActivityStore } from "./liveModelActivity";
import { liveModelTextStore } from "./liveModelText";
import { shellConsoleStore } from "../operations/shellConsoleStore";
import { liveReadInvalidations } from "./liveInvalidation";
import type { ConversationPageRouteReadDTO, ElementPageRouteReadDTO, OperationDetailReadDTO } from "../../server";
import { disposeReadInvalidations, invalidateReadQueries } from "./readInvalidation";
import { qk } from "./queryKeys";

const MAX_RETAINED_LIVE_SESSIONS = 4;
const sessionLiveCursors = new Map<string, string>();

function clearSessionLiveStores(sessionId: string): void {
	liveModelTextStore.clearSession(sessionId);
	liveModelActivityStore.clearSession(sessionId);
	shellConsoleStore.clearSession(sessionId);
}

export function rememberSessionLiveCursor(sessionId: string, cursor: string | undefined): void {
	if (!cursor) {
		sessionLiveCursors.delete(sessionId);
		return;
	}
	// Refresh LRU position
	sessionLiveCursors.delete(sessionId);
	sessionLiveCursors.set(sessionId, cursor);
	while (sessionLiveCursors.size > MAX_RETAINED_LIVE_SESSIONS) {
		const oldest = sessionLiveCursors.keys().next().value;
		if (!oldest) break;
		sessionLiveCursors.delete(oldest);
		clearSessionLiveStores(oldest);
	}
}

export function getSessionLiveCursor(sessionId: string): string | undefined {
	return sessionLiveCursors.get(sessionId);
}

export function clearSessionLiveCursor(sessionId?: string): void {
	if (sessionId) {
		sessionLiveCursors.delete(sessionId);
		clearSessionLiveStores(sessionId);
	} else {
		for (const id of [...sessionLiveCursors.keys()]) clearSessionLiveStores(id);
		sessionLiveCursors.clear();
	}
}

export function useLiveInvalidation(sessionId: string | null) {
	const queryClient = useQueryClient();
	const [status, setStatus] = useState<LiveStatus>("Offline");

	useEffect(() => {
		if (!sessionId || typeof EventSource === "undefined") {
			setStatus("Offline");
			return;
		}

		const clearStreams = () => clearSessionLiveStores(sessionId);
		const initialCursor = sessionLiveCursors.get(sessionId);
		if (initialCursor) {
			rememberSessionLiveCursor(sessionId, initialCursor);
		} else {
			clearStreams();
		}

		const connection = createLiveConnection({
			sessionId,
			...(initialCursor ? { initialCursor } : {}),
			onCursorChange: (next) => rememberSessionLiveCursor(sessionId, next),
			connect: (url) => new EventSource(url),
			status: setStatus,
			// The Session list too: a title generated while no page of this Session was open reached no one.
			refresh: () => Promise.all([
				invalidateReadQueries(queryClient, { queryKey: ["read", sessionId] }, { throwOnError: true }),
				invalidateReadQueries(queryClient, { queryKey: qk.sessions }),
			]),
			clear: clearStreams,
			push: (push) => {
				if (push.kind === "target_updated") {
					const operationReads = queryClient.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read", sessionId, "operation"] });
					const conversationReads = queryClient.getQueriesData<ConversationPageRouteReadDTO | ElementPageRouteReadDTO>({
						predicate: query => query.queryKey[0] === "read" && query.queryKey[1] === sessionId && ["element", "conversation"].includes(String(query.queryKey[2])),
					});
					void invalidateReadQueries(queryClient, [...liveReadInvalidations(push, sessionId, operationReads, conversationReads), { queryKey: qk.reopenReports(sessionId) }]);
				} else if (push.kind === "content_delta") {
					liveModelTextStore.append(push);
					shellConsoleStore.append(push);
				}
				else if (push.kind === "model_activity") liveModelActivityStore.append(push);
			},
		});
		const freeze = () => {
			connection.freeze();
			disposeReadInvalidations(queryClient, { queryKey: ["read", sessionId] });
			onlineManager.setOnline(false);
			void queryClient.cancelQueries({ queryKey: ["read", sessionId] });
		};
		const resume = () => { onlineManager.setOnline(true); connection.resume(); };
		window.addEventListener("nimblings:refresh", connection.refresh);
		window.addEventListener("nimblings:freeze", freeze);
		window.addEventListener("nimblings:resume", resume);
		window.addEventListener("online", connection.online);
		window.addEventListener("offline", connection.offline);
		return () => {
			window.removeEventListener("nimblings:refresh", connection.refresh);
			window.removeEventListener("nimblings:freeze", freeze);
			window.removeEventListener("nimblings:resume", resume);
			window.removeEventListener("online", connection.online);
			window.removeEventListener("offline", connection.offline);
			connection.dispose();
			disposeReadInvalidations(queryClient, { queryKey: ["read", sessionId] });
		};
	}, [queryClient, sessionId]);
	return status;
}
