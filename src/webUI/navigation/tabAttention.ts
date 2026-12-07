import { useEffect, useState } from "react";
import { statusMarkerKind } from "../components/statusMarker";

type TabAttentionRecord = { token: string; revision: number; viewed: number };
const memory = new Map<string, TabAttentionRecord>();

export function nextTabAttention(previous: TabAttentionRecord | undefined, token: string, viewed: boolean): TabAttentionRecord {
	const revision = previous?.token === token ? previous.revision : (previous?.revision ?? 0) + 1;
	return { token, revision, viewed: viewed ? revision : previous?.viewed ?? 0 };
}

function read(key: string): TabAttentionRecord | undefined {
	if (memory.has(key)) return memory.get(key);
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "null");
		if (value && typeof value.token === "string" && Number.isInteger(value.revision) && Number.isInteger(value.viewed)) {
			memory.set(key, value);
			return value;
		}
	} catch { /* Browser-local convenience; keep working without storage. */ }
	return undefined;
}

/** Viewing acknowledges attention, never changes the runtime state. Survives tab close/reopen. */
export function useTabAttention(input: { sessionId: string; tabId: string; status?: string; workKey?: string; active: boolean; unread?: boolean }) {
	const key = `nimblings:tabAttention:${encodeURIComponent(input.sessionId)}:${encodeURIComponent(input.tabId)}`;
	const [, refresh] = useState(0);
	const token = `${input.workKey ?? input.tabId}:${input.status ?? "idle"}`;
	const record = nextTabAttention(read(key), token, input.active);
	const unseen = record.viewed !== record.revision;
	const unread = input.unread ?? unseen;
	const kind = statusMarkerKind(input.status, unread);
	const attention = unseen && kind.tone !== "neutral" && !(kind.shape === "ring" && kind.animated && kind.tone === "success");
	useEffect(() => {
		const sync = (event: StorageEvent) => {
			if (event.key !== key && event.key !== null) return;
			memory.delete(key);
			refresh(value => value + 1);
		};
		window.addEventListener("storage", sync);
		return () => window.removeEventListener("storage", sync);
	}, [key]);
	useEffect(() => {
		const next = nextTabAttention(read(key), token, input.active);
		memory.set(key, next);
		try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* In-memory acknowledgement remains available. */ }
	}, [key, token, input.active]);
	return { tone: kind.tone, attention, unread: input.active ? false : unread, acknowledge: () => {
		const next = nextTabAttention(read(key), token, true);
		memory.set(key, next);
		try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* In memory only. */ }
		refresh(value => value + 1);
	} };
}
