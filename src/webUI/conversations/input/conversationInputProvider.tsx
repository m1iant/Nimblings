import { createContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";








import { useQueryClient } from "@tanstack/react-query";
import "./pendingSendController"; // keeps module and stylesheet load order (file split)
import { type PendingSendReceipt } from "./pendingSendReceiptClient";
import type { CommandResultDTO } from "../../../core";
import { submitPreparedConversationCommand } from "./conversationInputTransport";
import { prepareOrderedSend } from "./conversationMessageCommand";
import { cancelPendingSendDelivery, readPendingSendReceipt, preparePendingSendRunNow } from "./pendingSendReceiptClient";
import { createClientCommandId } from "../../data/commandClient";
import "./acceptedConversationInput"; // keeps module and stylesheet load order (file split)
import { invalidateReadQueries } from "../../data/readInvalidation";
import { conversationCommandInvalidations } from "./conversationInputTransport";
import { networkRetryDelay } from "../../data/networkRetry";
import { draftToConversationInput } from "./orderedInputDraft";





import { ConversationInputStore } from "./conversationInputStore";


export const inputStateKey = (sessionId: string, ...target: string[]) =>
	JSON.stringify([sessionId, ...target]);
export const InputStoreContext = createContext<ConversationInputStore | null>(null);

export function ConversationInputStoreProvider(props: { children: ReactNode }) {
	const [store] = useState(() => new ConversationInputStore());
	const client = useQueryClient();
	const accepted = useSyncExternalStore(store.acceptedInputs.subscribe, store.acceptedInputs.get, store.acceptedInputs.get).value;
	useEffect(() => {
		if (!accepted.length) return;
		let attempt = 0, stopped = false, reading = false;
		let timer: ReturnType<typeof setTimeout>;
		const controller = new AbortController();
		const read = async () => {
			if (stopped || reading) return;
			clearTimeout(timer);
			reading = true;
			try {
				if (navigator.onLine !== false) await Promise.all(accepted.map(async input => {
					try {
						const receipt = await readPendingSendReceipt(input.job, controller.signal);
						if (stopped) return;
						store.retainAcceptedInput(input.job, receipt);
						await invalidateReadQueries(client, conversationCommandInvalidations(input.job.prepared, receipt));
					} catch { /* Keep accepted content visible; only reads are retried. */ }
				}));
			} finally {
				reading = false;
				if (!stopped) timer = setTimeout(() => void read(), networkRetryDelay(++attempt));
			}
		};
		const wake = () => { void read(); };
		timer = setTimeout(wake, networkRetryDelay(++attempt));
		window.addEventListener("online", wake);
		window.addEventListener("nimblings:resume", wake);
		return () => {
			stopped = true;
			clearTimeout(timer);
			controller.abort();
			window.removeEventListener("online", wake);
			window.removeEventListener("nimblings:resume", wake);
		};
	}, [accepted, client, store]);
	useEffect(() => {
		store.pendingSends.configure({
			send: (command, signal) => submitPreparedConversationCommand(command, { signal }),
			lookup: (job, signal) => readPendingSendReceipt(job, signal),
			cancel: (job, signal) => cancelPendingSendDelivery(job, signal),
			prepare: (job, draft) => prepareOrderedSend({ sessionId: job.sessionId, clientCommandId: createClientCommandId(), requestedBy: job.requestedBy }, { target: job.target, inputContent: draftToConversationInput(draft), captainPendingTurn: draft.captainPendingTurn }),
			prepareRunNow: (job, commandId, signal) => preparePendingSendRunNow(job, commandId, createClientCommandId(), signal),
			settled: (job, result) => {
				store.retainAcceptedInput(job, result);
				if (store.recordReceipt(job, result)) void invalidateReadQueries(client, { queryKey: ["read", "sessions"] });
				void invalidateReadQueries(client, conversationCommandInvalidations(job.control ?? job.prepared, result));
			},
		});
		window.addEventListener("online", store.pendingSends.wake);
		window.addEventListener("nimblings:resume", store.pendingSends.wake);
		return () => {
			window.removeEventListener("online", store.pendingSends.wake);
			window.removeEventListener("nimblings:resume", store.pendingSends.wake);
			store.pendingSends.dispose();
		};
	}, [store, client]);
	return (
		<InputStoreContext.Provider value={store}>
			{props.children}
		</InputStoreContext.Provider>
	);
}
