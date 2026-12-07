import { useContext, useState, useSyncExternalStore } from "react";
import { InputStoreContext } from "./conversationInputProvider";
import { ConversationInputStore } from "./conversationInputStore";


export function useAcceptedInputSessions() {
	const shared = useContext(InputStoreContext);
	const [local] = useState(() => new ConversationInputStore());
	const cell = (shared ?? local).acceptedSessions;
	return useSyncExternalStore(cell.subscribe, cell.get, cell.get).value;
}

export function usePendingSends() {
	const shared = useContext(InputStoreContext);
	const [local] = useState(() => new ConversationInputStore());
	const controller = (shared ?? local).pendingSends;
	const jobs = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
	return { controller, jobs };
}

export function useAcceptedConversationInputs() {
	const shared = useContext(InputStoreContext);
	const [local] = useState(() => new ConversationInputStore());
	const store = shared ?? local;
	const inputs = useSyncExternalStore(store.acceptedInputs.subscribe, store.acceptedInputs.get, store.acceptedInputs.get).value;
	return { inputs, adopt: store.adoptInputs };
}

export function useInputCell<T>(key: string, initial: () => T) {
	const shared = useContext(InputStoreContext);
	const [local] = useState(() => new ConversationInputStore());
	const cell = (shared ?? local).cell(key, initial);
	const snapshot = useSyncExternalStore(cell.subscribe, cell.get, cell.get);
	return { ...snapshot, cell, set: cell.set };
}
