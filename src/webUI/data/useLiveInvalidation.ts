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

export function useLiveInvalidation(sessionId: string | null) {
	const queryClient = useQueryClient();
	const [status, setStatus] = useState<LiveStatus>("Offline");

	useEffect(() => {
		if (!sessionId || typeof EventSource === "undefined") {
			setStatus("Offline");
			return;
		}

		const connection = createLiveConnection({
			sessionId,
			connect: (url) => new EventSource(url),
			status: setStatus,
			// The Session list too: a title generated while no page of this Session was open reached no one.
			refresh: () => Promise.all([
				invalidateReadQueries(queryClient, { queryKey: ["read", sessionId] }, { throwOnError: true }),
				invalidateReadQueries(queryClient, { queryKey: qk.sessions }),
			]),
			clear: () => {
				liveModelTextStore.clearSession(sessionId);
				liveModelActivityStore.clearSession(sessionId);
				shellConsoleStore.clearSession(sessionId);
			},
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
