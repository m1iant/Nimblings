import { AUTH_REQUIRED_EVENT } from "../components/authGate";

const base = "/workspace/explorer";
export const explorerHeaders = { "X-Nimblings-Explorer": "1" };
export const explorerFileUrl = (path: string) => `${base}/files/${path.split("/").map(encodeURIComponent).join("/")}`;

export function notifyAuthRequiredIfUnauthorized(status: number): void {
	if (status === 401 && typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
	}
}

export type Entry = { name: string; path: string; kind: "dir" | "file" | "symlink" | "other" };
export type Listing = {
	entries: Entry[];
	next_cursor: string | null;
	truncated: boolean;
	workspace_root?: string;
	workspace_name?: string;
};

export class ExplorerError extends Error {
	constructor(readonly code: string | undefined, message: string, readonly path?: string) { super(message); }
}

async function request<T>(route: string, signal?: AbortSignal, body?: object): Promise<T> {
	const response = await fetch(base + route, {
		signal, headers: { ...explorerHeaders, ...(body ? { "Content-Type": "application/json" } : {}) },
		method: body ? "POST" : "GET", body: body && JSON.stringify(body),
	});
	const data = await response.json().catch(() => null) as { code?: string; message?: string; path?: string } | null;
	if (!response.ok) {
		notifyAuthRequiredIfUnauthorized(response.status);
		throw new ExplorerError(data?.code, data?.code === "directory_changed"
			? "Directory changed or listing expired. Refresh to continue."
			: data?.message ?? `Request failed (HTTP ${response.status}).`, data?.path);
	}
	return data as T;
}

export function listDirectory(path: string, prefix: string, signal: AbortSignal, cursor?: string) {
	const query = new URLSearchParams({ path, prefix });
	if (cursor) query.set("cursor", cursor);
	return request<Listing>(`/tree?${query}`, signal);
}

export function createFolder(parent: string, name: string) {
	return request<Entry>("/mkdir", undefined, { parent, name });
}

export function createFile(parent: string, name: string) {
	return request<Entry>("/create-file", undefined, { parent, name });
}

export async function downloadFile(path: string | string[]) {
	const { url } = await request<{ url: string }>("/download-token", undefined, Array.isArray(path) ? { kind:"archive", paths:path } : { path });
	const link = document.createElement("a");
	link.href = url;
	link.download = Array.isArray(path) ? "workspace.zip" : path.split("/").at(-1) ?? "";
	link.referrerPolicy = "no-referrer";
	link.click();
}

export function chatSession() {
	return new URLSearchParams(globalThis.location?.search).get("session");
}

export function fileHref(path?: string, line?: number) {
	const query = new URLSearchParams({ files: "1" });
	if (path !== undefined) query.set("file", path);
	if (line) query.set("line", String(line));
	const session = chatSession();
	if (session) query.set("session", session);
	return `/ui?${query}`;
}

export type FileMatch = { path: string; name: string; kind?: "file" | "dir" };
export type TextMatch = { path: string; line: number; column: number; preview: string; match_start: number; match_end: number };
export type SearchResult<T = FileMatch | TextMatch> = { query: string; matches: T[]; truncated: boolean; truncated_files?: string[]; limit_reached?: boolean };

type SearchOptions = { useIgnore?: boolean; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; include?: string; exclude?: string };

function searchParams(query: string, options: SearchOptions) {
	const params = new URLSearchParams({ q: query });
	if (options.useIgnore === false) params.set("ignore", "0");
	if (options.caseSensitive) params.set("case", "1");
	if (options.wholeWord) params.set("word", "1");
	if (options.regex) params.set("regex", "1");
	if (options.include) params.set("include", options.include);
	if (options.exclude) params.set("exclude", options.exclude);
	return params;
}

export function searchFiles(query: string, signal: AbortSignal, options: SearchOptions = {}) {
	return request<SearchResult<FileMatch>>("/search-files?" + searchParams(query, options), signal);
}

export function searchText(query: string, signal: AbortSignal, options: SearchOptions = {}) {
	return request<SearchResult<TextMatch>>("/search-text?" + searchParams(query, options), signal);
}

export async function headFileVersion(path: string, signal?: AbortSignal) {
	try {
		const response = await fetch(explorerFileUrl(path), { method: "HEAD", headers: explorerHeaders, signal });
		notifyAuthRequiredIfUnauthorized(response.status);
		if (response.status === 404) return { status: "deleted" } as const;
		const version = response.headers.get("x-file-version");
		if (response.ok && version) return {
			status: "ok", version, size: Number(response.headers.get("x-file-size")), mtimeMs: Number(response.headers.get("x-file-mtime-ms")),
		} as const;
	} catch { /* Retry on the next freshness check. */ }
	return { status: "error" } as const;
}

export type SaveMode = "save" | "recreate" | "save-as-copy";
export type FileConflict =
	| { code: "target_deleted" }
	| { code: "target_changed"; current_version: string; disk_size: number; disk_content?: string; disk_too_large?: boolean; disk_binary?: boolean };
type SavedFile = { path: string; name?: string; size: number; mtime_ms: number; version: string };

export async function saveExplorerFile(path: string, input: { content: string; mode?: SaveMode; expectedVersion?: string }): Promise<SavedFile | FileConflict> {
	const response = await fetch(explorerFileUrl(path), {
		method: "PUT", headers: { ...explorerHeaders, "Content-Type": "application/json" },
		body: JSON.stringify({ content: input.content, mode: input.mode, expected_version: input.expectedVersion }),
	});
	notifyAuthRequiredIfUnauthorized(response.status);
	const data = await response.json().catch(() => null);
	if (data && (response.ok || (response.status === 409 && (data.code === "target_changed" || data.code === "target_deleted")))) return data;
	throw new Error(data?.message ?? `Save failed (HTTP ${response.status}).`);
}

type Transfer = { from: string; to_dir?: string; new_name?: string; mode?: "create" | "auto-rename" };

export function moveExplorerPath(input: Transfer) {
	return request<Entry & { from: string; moved: boolean }>("/move", undefined, input);
}

export function copyExplorerPath(input: Transfer) {
	return request<Entry & { from: string; entries_copied: number; skipped_symlinks: number }>("/copy", undefined, input);
}

export function deleteExplorerPath(path: string, permanent = false) {
	return request<{ path: string; trashed: boolean }>("/delete", undefined, { path, permanent });
}

export type DeleteFailure = { path: string; code: string; message: string };

export function batchDeleteExplorerPaths(paths: string[], permanent = false) {
	return request<{ deleted: { path: string; trashed: boolean }[]; failed: DeleteFailure[] }>(
		"/batch-delete", undefined, { paths, permanent });
}
