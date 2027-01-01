type Format = { bom: boolean; eol: "\r\n" | "\n" | "\r" | "mixed" };

export function decodeEditableText(raw: string): Format & { text: string } {
	const bom = raw.startsWith("\uFEFF");
	const crlf = raw.includes("\r\n");
	const cr = /\r(?!\n)/.test(raw);
	const lf = /(?<!\r)\n/.test(raw);
	const eol = Number(crlf) + Number(cr) + Number(lf) > 1 ? "mixed" : crlf ? "\r\n" : cr ? "\r" : "\n";
	return { bom, eol, text: raw.slice(bom ? 1 : 0).replace(/\r\n?/g, "\n") };
}

export function encodeEditableText(text: string, { bom, eol }: Format) {
	return (bom ? "\uFEFF" : "") + (eol === "\n" || eol === "mixed" ? text : text.replaceAll("\n", eol));
}

export type Draft = { content: string; baseVersion: string; savedAt: number };

export const DRAFT_STORAGE_LIMIT_BYTES = 2 * 1024 * 1024;

export type WriteDraftResult = {
	ok: boolean;
	persisted: "session" | "memory" | "cleared";
};

const memoryDrafts = new Map<string, Draft>();

export function readDraft(key: string): Draft | undefined {
	const inMemory = memoryDrafts.get(key);
	if (inMemory) return inMemory;
	try {
		const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
		if (typeof value?.content === "string" && typeof value.baseVersion === "string" && typeof value.savedAt === "number") return value;
	} catch { /* Storage may be unavailable. */ }
}

export function writeDraft(key: string, draft?: Draft): WriteDraftResult {
	if (!draft) {
		memoryDrafts.delete(key);
		try {
			sessionStorage.removeItem(key);
		} catch { /* Storage may be unavailable. */ }
		return { ok: true, persisted: "cleared" };
	}
	if (new TextEncoder().encode(draft.content).length <= DRAFT_STORAGE_LIMIT_BYTES) {
		try {
			sessionStorage.setItem(key, JSON.stringify(draft));
			memoryDrafts.delete(key);
			return { ok: true, persisted: "session" };
		} catch { /* Quota or storage unavailable — keep prior sessionStorage draft intact and fall back to memory. */ }
	}
	memoryDrafts.set(key, draft);
	return { ok: false, persisted: "memory" };
}
