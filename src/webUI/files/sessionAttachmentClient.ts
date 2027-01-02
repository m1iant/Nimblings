import type { SessionAttachmentListDTO, SessionAttachmentListReadDTO } from "../../server";
import { notifyAuthRequiredIfUnauthorized } from "./explorerClient";

export { deleteSessionArtifact } from "../navigation/workspaceClient";

export type ActiveAttachmentTarget = {
	sessionId: string;
	artifactId: string;
};

export function attachmentHref(
	sessionId: string,
	artifactId: string,
	options?: { fullscreen?: boolean },
): string {
	const query = new URLSearchParams({
		files: "1",
		session: sessionId,
		attachment: artifactId,
	});
	if (options?.fullscreen) query.set("fullscreen", "1");
	return `/ui?${query}`;
}

export function attachmentInlineUrl(contentUrl: string): string {
	const [pathname = contentUrl, rawQuery = ""] = contentUrl.split("?", 2);
	const params = new URLSearchParams(rawQuery);
	params.set("inline", "1");
	return `${pathname}?${params.toString()}`;
}

export function parseAttachmentLocation(search: string): ActiveAttachmentTarget | undefined {
	const params = new URLSearchParams(search);
	if (params.get("files") !== "1") return undefined;
	const sessionId = params.get("session")?.trim();
	const artifactId = params.get("attachment")?.trim();
	if (!sessionId || !artifactId) return undefined;
	return { sessionId, artifactId };
}

export function parseAttachmentUrl(contentUrl: string): ActiveAttachmentTarget | undefined {
	const path = contentUrl.split("?", 1)[0] ?? "";
	const match = /^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/content$/.exec(path);
	if (!match) return undefined;
	try {
		const sessionId = decodeURIComponent(match[1]!);
		const artifactId = decodeURIComponent(match[2]!);
		if (!sessionId || !artifactId) return undefined;
		return { sessionId, artifactId };
	} catch {
		return undefined;
	}
}

export async function fetchSessionAttachments(
	sessionId: string,
	options: {
		attachmentId?: string;
		cursor?: string;
		limit?: number;
		signal?: AbortSignal;
	} = {},
): Promise<SessionAttachmentListDTO> {
	const query = new URLSearchParams();
	if (options.limit !== undefined) query.set("limit", String(options.limit));
	if (options.cursor) query.set("cursor", options.cursor);
	if (options.attachmentId) query.set("attachment_id", options.attachmentId);
	const suffix = query.size ? `?${query}` : "";
	const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/attachments${suffix}`, {
		cache: "no-store",
		signal: options.signal,
	});
	notifyAuthRequiredIfUnauthorized(response.status);
	const data = (await response.json().catch(() => null)) as SessionAttachmentListReadDTO | null;
	if (!response.ok || !data || data.status !== "ok") {
		const message =
			data && "error" in data && data.error?.message
				? data.error.message
				: `Could not load session attachments (HTTP ${response.status}).`;
		throw new Error(message);
	}
	return data;
}

// Files and Workspace Home run in separate tabs with independent caches.
const channelName = "nimblings-storage";
const source = Math.random().toString(36);
export function notifyStorageChange() {
	if (typeof BroadcastChannel === "undefined") return;
	const channel = new BroadcastChannel(channelName);
	channel.postMessage(source);
	channel.close();
}

export function observeStorageChanges(refresh: () => void) {
	if (typeof BroadcastChannel === "undefined") return;
	const channel = new BroadcastChannel(channelName);
	channel.onmessage = event => { if (event.data !== source) refresh(); };
	return () => channel.close();
}
