import { useCallback, useEffect, useState } from "react";

/**
 * Browser-local "the user has looked at this result" marks. Keyed per Session and sidebar item; the
 * value is the identity of the terminal work the user saw (a Turn id, or a FlowRun id
 * with its status), so the next finished Turn or Run shows as unread again.
 */
type ReadMarks = Record<string, string>;

const STORAGE_PREFIX = "nimblings:readMarks:";

function storage(): Storage | undefined {
	try { return typeof window !== "undefined" ? window.localStorage : undefined; } catch { return undefined; }
}

export function readMarksFor(sessionId: string, store = storage()): ReadMarks {
	try {
		const raw = store?.getItem(`${STORAGE_PREFIX}${encodeURIComponent(sessionId)}`);
		const parsed = raw ? (JSON.parse(raw) as unknown) : undefined;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === "string")) as ReadMarks
			: {};
	} catch { return {}; }
}

export function writeReadMark(sessionId: string, key: string, terminalKey: string, store = storage()): ReadMarks {
	const marks = { ...readMarksFor(sessionId, store), [key]: terminalKey };
	try { store?.setItem(`${STORAGE_PREFIX}${encodeURIComponent(sessionId)}`, JSON.stringify(marks)); } catch { /* per-viewer convenience only */ }
	return marks;
}

/** Unread when the work has a terminal identity the user has not marked as seen. */
export function isUnread(marks: ReadMarks, key: string, terminalKey: string | undefined): boolean {
	return terminalKey !== undefined && marks[key] !== terminalKey;
}

export function useReadMarks(sessionId: string): { marks: ReadMarks; mark: (key: string, terminalKey: string) => void } {
	const [marks, setMarks] = useState<ReadMarks>(() => readMarksFor(sessionId));
	useEffect(() => { setMarks(readMarksFor(sessionId)); }, [sessionId]);
	useEffect(() => {
		const onStorage = (event: StorageEvent) => { if (event.key === `${STORAGE_PREFIX}${encodeURIComponent(sessionId)}`) setMarks(readMarksFor(sessionId)); };
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [sessionId]);
	const mark = useCallback((key: string, terminalKey: string) => {
		setMarks((current) => current[key] === terminalKey ? current : writeReadMark(sessionId, key, terminalKey));
	}, [sessionId]);
	return { marks, mark };
}
