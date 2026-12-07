import { useEffect, useState } from "react";
import { inputStateKey } from "./conversationInputProvider";
import { useInputCell } from "./useConversationInputStore";
import { createOptimisticConversationInput, type OptimisticConversationInput } from "../pageConversationTranscript";

export const IMMEDIATE_SEND_GRACE_MS = 2_000;
/** Page-owned bridge survives the Draft → published Session component change. */
export function useImmediateConversationInputs(sessionId: string, conversationId: string) {
	const state = useInputCell<readonly OptimisticConversationInput[]>(inputStateKey(sessionId, "immediate-inputs", conversationId), () => []);
	const [clock, setClock] = useState(Date.now());
	useEffect(() => {
		const expiry = state.value.map(input => (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS).filter(at => at > Date.now()).sort((a,b) => a-b)[0];
		if (expiry === undefined) return;
		const timer = setTimeout(() => { const now = Date.now(); setClock(now); state.set(inputs => inputs.filter(input => (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS > now)); }, Math.max(1, expiry-Date.now()+1));
		return () => clearTimeout(timer);
	}, [state.value, state.set]);
	return { ...state, visible: state.value.filter(input => (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS > clock),
		add(text: string, clientCommandId: string) { state.set(inputs => [...inputs, createOptimisticConversationInput(text, clientCommandId)]); } };
}
