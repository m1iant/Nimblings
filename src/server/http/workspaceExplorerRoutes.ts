import { archiveRoots, sendArchive, workspaceEntries } from "./workspaceArchiveDownload";
import { batchDelete, explorerOperation } from "./workspaceExplorerOps";
import { homedir } from "node:os";
import { editWorkspaceFile } from "./workspaceExplorerEdit";
import { searchWorkspace } from "./workspaceExplorerSearch";
import { randomUUID } from "node:crypto";
import type { Dir, Dirent } from "node:fs";
import { lstat, mkdir, open, opendir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import {
	MEDIA_PREVIEW_IMAGE_MAX_BYTES,
	resolveStrictMediaPreview,
	type MediaPreviewKind,
} from "../../core";
import { matchesMediaSignature, MEDIA_SIGNATURE_PROBE_BYTES } from "./mediaSignature";
import { readNodeRequestBody, readNodeRequestBytes } from "./server";
import { createWorkspaceUploadManager, UploadError, type UploadOptions } from "./workspaceUploadManager";
import { sendWorkspaceFile } from "./workspaceFileRoutes";
import {
	createWorkspacePathPolicy, fileVersion, serializeDirectories, workspaceError, workspaceName, WorkspacePathError,
	workspaceSegments, type WorkspacePathInput,
} from "./workspacePathPolicy";

const BASE = "/workspace/explorer";
const FILES = `${BASE}/files/`;
const SCAN_LIMIT = 5000;
const MEDIA_TICKET_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
const MEDIA_TICKET_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
const MEDIA_TICKET_MAX_TOTAL = 256;
const MEDIA_TICKET_MAX_PER_SESSION = 32;
type Paths = Awaited<ReturnType<ReturnType<typeof createWorkspacePathPolicy>>>;

type MediaTicket = {
	path: string;
	version: string;
	mime: string;
	kind: MediaPreviewKind;
	expires: number;
	absoluteExpires: number;
	authSession?: string;
};

function fail(status: number, code: string, message: string): never {
	throw new WorkspacePathError(status, code, message);
}

function json(response: ServerResponse, status: number, value: unknown, request?: IncomingMessage) {
	if (status === 413) response.setHeader("connection", "close");
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(value), status === 413 ? () => { request?.socket?.destroy(); } : undefined);
}

async function body(request: IncomingMessage, optional = false, limit = 16 * 1024): Promise<Record<string, unknown>> {
	const text = await readNodeRequestBody(request, limit);
	if (typeof text !== "string") fail(413, "payload_too_large", `Expected at most ${limit / 1024} KiB.`);
	if (optional && !text) return {};
	try {
		const value: unknown = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	fail(400, "invalid_request", "Expected a JSON object.");
}

function authorize(request: IncomingMessage, trustedHosts: ReadonlySet<string>, ticket: boolean, allowAnyHost: boolean) {
	const host = request.headers.host?.toLowerCase();
	if (!host || (!allowAnyHost && !trustedHosts.has(host))) fail(403, "forbidden", "Untrusted host.");
	if (ticket) return;
	const site = request.headers["sec-fetch-site"];
	if ((site !== undefined && site !== "same-origin") || request.headers["x-nimblings-explorer"] !== "1") {
		fail(403, "forbidden", "Expected a same-origin Explorer request.");
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		const origin = request.headers.origin?.toLowerCase();
		if (origin !== `http://${host}` && origin !== `https://${host}`) fail(403, "forbidden", "Invalid origin.");
	}
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
type TreeEntry = { name: string; path: string; kind: "symlink" | "dir" | "file" | "other"; size: number; mtime_ms: number };
// Directories up to SCAN_LIMIT sort deterministically before paging; larger ones stream via open Dir.
type Cursor = {
	path: string;
	prefix: string;
	mtime: number;
	timer: ReturnType<typeof setTimeout>;
} & (
	| { kind: "sorted"; remaining: TreeEntry[] }
	| { kind: "stream"; dir: Dir; next: Dirent | null; pending: string[] }
);

async function inspectEntry(paths: Paths, directory: string, path: string, name: string): Promise<TreeEntry | undefined> {
	const child = join(directory, name);
	if (paths.protectedPath(child)) return undefined;
	try {
		workspaceName(name);
		const stat = await lstat(child);
		if (await paths.activeAlias(stat)) return undefined;
		const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
		return { name, path: path ? `${path}/${name}` : name, kind, size: stat.size, mtime_ms: stat.mtimeMs };
	} catch (error) {
		if (![400, 403, 404].includes(workspaceError(error).status)) throw error;
		return undefined;
	}
}

function createDirectoryPager() {
	const cursors = new Map<string, Cursor>();
	let closed = false;
	async function close() {
		closed = true;
		await Promise.all(Array.from(cursors.keys(), discard));
	}
	async function discard(id: string) {
		const cursor = cursors.get(id);
		if (!cursor) return;
		cursors.delete(id);
		clearTimeout(cursor.timer);
		if (cursor.kind === "stream") await cursor.dir.close();
	}
	async function storeCursor(
		entry: { kind: "sorted"; remaining: TreeEntry[] } | { kind: "stream"; dir: Dir; next: Dirent | null; pending: string[] },
		path: string, prefix: string, mtime: number,
	) {
		const oldest = cursors.keys().next().value;
		if (cursors.size >= 32 && oldest) await discard(oldest);
		if (closed) fail(503, "closing", "The host is closing.");
		const key = randomUUID();
		const timer = setTimeout(() => void discard(key).catch(() => {}), 60_000);
		timer.unref();
		cursors.set(key, { ...entry, path, prefix, mtime, timer });
		return key;
	}
	async function list(paths: Paths, query: URLSearchParams) {
		const path = query.get("path") ?? "";
		const prefix = query.get("prefix") ?? "";
		const lowerPrefix = prefix.toLowerCase();
		const limit = Number(query.get("limit") ?? 500);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) fail(400, "invalid_limit", "Expected limit 1–1000.");
		const directory = await paths.directory(path ? workspaceSegments(path) : []);
		const mtime = (await lstat(directory)).mtimeMs;
		const id = query.get("cursor");
		const cursor = id === null ? undefined : cursors.get(id);
		if (id !== null) {
			if (!cursor || cursor.path !== path || cursor.prefix !== prefix || cursor.mtime !== mtime) {
				await discard(id);
				fail(409, "directory_changed", "Directory changed or cursor expired. Refresh the directory.");
			}
			cursors.delete(id);
			clearTimeout(cursor.timer);
			if (cursor.kind === "sorted") {
				const entries = cursor.remaining.slice(0, limit);
				const rest = cursor.remaining.slice(limit);
				const currentMtime = (await lstat(directory)).mtimeMs;
				if (currentMtime !== mtime) fail(409, "directory_changed", "Directory changed during listing.");
				const nextCursor = rest.length ? await storeCursor({ kind: "sorted", remaining: rest }, path, prefix, mtime) : null;
				return { path, entries, next_cursor: nextCursor, truncated: nextCursor !== null, dir_mtime_ms: currentMtime };
			}
		}
		if (id === null) {
			const dir = await opendir(directory);
			let handedOff = false;
			try {
				const names: string[] = [];
				let next: Dirent | null = null;
				while (names.length < SCAN_LIMIT) {
					const item = await dir.read();
					if (!item) break;
					names.push(item.name);
				}
				if (names.length === SCAN_LIMIT) next = await dir.read();
				if (!next) {
					const matched = lowerPrefix ? names.filter(name => name.toLowerCase().startsWith(lowerPrefix)) : names;
					const all: TreeEntry[] = [];
					for (let i = 0; i < matched.length; i += 64) {
						const batch = await Promise.all(matched.slice(i, i + 64).map(name => inspectEntry(paths, directory, path, name)));
						for (const item of batch) if (item) all.push(item);
					}
					all.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || byName.compare(a.name, b.name));
					const entries = all.slice(0, limit);
					const rest = all.slice(limit);
					const currentMtime = (await lstat(directory)).mtimeMs;
					if (rest.length > 0 && currentMtime !== mtime) fail(409, "directory_changed", "Directory changed during listing.");
					const nextCursor = rest.length ? await storeCursor({ kind: "sorted", remaining: rest }, path, prefix, mtime) : null;
					return { path, entries, next_cursor: nextCursor, truncated: nextCursor !== null, dir_mtime_ms: currentMtime };
				}
				const entries: TreeEntry[] = [];
				let index = 0;
				while (index < names.length && entries.length < limit) {
					const name = names[index++];
					if (lowerPrefix && !name.toLowerCase().startsWith(lowerPrefix)) continue;
					const entry = await inspectEntry(paths, directory, path, name);
					if (entry) entries.push(entry);
				}
				const pending = names.slice(index);
				const currentMtime = (await lstat(directory)).mtimeMs;
				if (currentMtime !== mtime) fail(409, "directory_changed", "Directory changed during listing.");
				const nextCursor = await storeCursor({ kind: "stream", dir, next, pending }, path, prefix, mtime);
				handedOff = true;
				return { path, entries, next_cursor: nextCursor, truncated: true, dir_mtime_ms: currentMtime };
			} finally {
				if (!handedOff) await dir.close();
			}
		}
		const streamCursor = cursor as Extract<Cursor, { kind: "stream" }>;
		const dir = streamCursor.dir;
		const entries: TreeEntry[] = [];
		let nextCursor: string | null = null;
		try {
			let scanned = 0;
			let pendingIndex = 0;
			while (pendingIndex < streamCursor.pending.length && scanned < SCAN_LIMIT && entries.length < limit) {
				const name = streamCursor.pending[pendingIndex++];
				scanned++;
				if (lowerPrefix && !name.toLowerCase().startsWith(lowerPrefix)) continue;
				const entry = await inspectEntry(paths, directory, path, name);
				if (entry) entries.push(entry);
			}
			const pending = streamCursor.pending.slice(pendingIndex);
			let item = streamCursor.next;
			while (item && scanned < SCAN_LIMIT && entries.length < limit) {
				const { name } = item;
				item = await dir.read();
				scanned++;
				if (lowerPrefix && !name.toLowerCase().startsWith(lowerPrefix)) continue;
				const entry = await inspectEntry(paths, directory, path, name);
				if (entry) entries.push(entry);
			}
			const currentMtime = (await lstat(directory)).mtimeMs;
			if (currentMtime !== mtime) fail(409, "directory_changed", "Directory changed during listing.");
			if (pending.length || item) {
				nextCursor = await storeCursor({ kind: "stream", dir, next: item, pending }, path, prefix, mtime);
			}
			return { path, entries, next_cursor: nextCursor, truncated: nextCursor !== null, dir_mtime_ms: currentMtime };
		} finally {
			if (!nextCursor) await dir.close();
		}
	}
	return { list, close };
}

export function createWorkspaceExplorerRouteHandler(input: WorkspacePathInput & {
	trustedHosts: ReadonlySet<string>;
	allowAnyHost?: boolean;
	authSessionId?: (request: IncomingMessage) => string | undefined;
	trashDir?: string | null;
	uploads?: UploadOptions;
	now?: () => number;
}) {
	const { trashDir = process.platform === "darwin" ? join(homedir(), ".Trash") : null } = input;
	const policy = createWorkspacePathPolicy(input);
	const pager = createDirectoryPager();
	const uploads = createWorkspaceUploadManager(input);
	const tickets = new Map<string, { path?: string; roots?: string[]; expires: number; authSession?: string }>();
	const mediaTickets = new Map<string, MediaTicket>();
	const now = input.now ?? Date.now;
	function pruneMediaTickets(time: number, authSession: string | undefined) {
		for (const [key, ticket] of mediaTickets) {
			if (ticket.expires <= time || ticket.absoluteExpires <= time) mediaTickets.delete(key);
		}
		if (authSession !== undefined) {
			const sessionKeys: string[] = [];
			for (const [key, ticket] of mediaTickets) {
				if (ticket.authSession === authSession) sessionKeys.push(key);
			}
			while (sessionKeys.length >= MEDIA_TICKET_MAX_PER_SESSION) {
				const oldest = sessionKeys.shift();
				if (oldest) mediaTickets.delete(oldest);
			}
		}
		while (mediaTickets.size >= MEDIA_TICKET_MAX_TOTAL) {
			const oldest = mediaTickets.keys().next().value;
			if (!oldest) break;
			mediaTickets.delete(oldest);
		}
	}
	async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
		const raw = request.url ?? "/";
		const [route, search] = raw.split("#", 1)[0].split("?", 2);
		if (route !== BASE && !route.startsWith(`${BASE}/`)) return false;
		response.setHeader("cache-control", "no-store");
		response.setHeader("x-content-type-options", "nosniff");
		response.setHeader("cross-origin-resource-policy", "same-origin");
		response.setHeader("referrer-policy", "no-referrer");
		const query = new URLSearchParams(search);
		const method = request.method;
		const download = query.get("download") === "1";
		const preview = query.get("preview") === "1";
		const archive = method === "GET" && route === BASE + "/archive";
		const downloadTicketRequest = method === "GET" && route.startsWith(FILES) && download && !preview;
		const mediaTicketRequest = (method === "GET" || method === "HEAD") && route.startsWith(FILES) && preview && !download;
		try {
			authorize(request, input.trustedHosts, downloadTicketRequest || mediaTicketRequest || archive, input.allowAnyHost === true);
			const upload = /^\/workspace\/explorer\/uploads\/([^/]+)(\/complete)?$/.exec(route);
			const action = route.slice(BASE.length + 1);
			if (method === "POST" && action === "batch-delete") {
				json(response, 200, await batchDelete(policy, await body(request, false, 128 * 1024), trashDir));
			} else if (method === "POST" && ["move", "copy", "delete"].includes(action)) {
				const result = await explorerOperation(policy, action, await body(request), trashDir);
				json(response, "code" in result ? 409 : action === "copy" ? 201 : 200, result);
			} else if (route === `${BASE}/uploads` && method === "POST") {
				json(response, 201, await uploads.init(await body(request)));
			} else if (upload && method === "POST" && upload[2]) {
				json(response, 200, await uploads.complete(upload[1], await body(request, true)));
			} else if (upload && !upload[2] && method === "PATCH") {
				const offset = request.headers["upload-offset"];
				if (typeof offset !== "string" || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
					fail(400, "invalid_offset", "Expected a non-negative Upload-Offset.");
				}
				const bytes = await readNodeRequestBytes(request, uploads.chunkSize);
				if (!Buffer.isBuffer(bytes)) fail(413, "payload_too_large", "Chunk exceeds upload limit.");
				const result = await uploads.patch(upload[1], Number(offset), bytes);
				response.setHeader("upload-offset", result.offset);
				json(response, 200, result);
			} else if (upload && !upload[2] && method === "HEAD") {
				const state = await uploads.head(upload[1], { digest: query.get("digest") === "1" });
				response.writeHead(200, {
					"upload-offset": state.offset, "upload-length": state.total_bytes, "upload-state": state.state, "upload-kind": state.kind,
					...(state.digest ? { "upload-digest": state.digest } : {}),
				});
				response.end();
			} else if (upload && !upload[2] && method === "DELETE") {
				json(response, 200, await uploads.cancel(upload[1]));
			} else if (method === "GET" && (route === `${BASE}/search-files` || route === `${BASE}/search-text`)) {
				const controller = new AbortController();
				const abort = () => controller.abort();
				const onClose = () => { if (!request.complete) abort(); };
				request.once("close", onClose);
				response.once("close", abort);
				try {
					const result = await searchWorkspace(await policy(), query, route.endsWith("-text"), controller.signal);
					if (!controller.signal.aborted) json(response, 200, result);
				} finally {
					request.off("close", onClose);
					response.off("close", abort);
				}
			} else if (route === `${BASE}/tree` && method === "GET") {
				json(response, 200, {
					...await pager.list(await policy(), query),
					workspace_root: input.projectRoot,
					workspace_name: basename(input.projectRoot) || input.projectRoot,
				});
			} else if (route.startsWith(FILES) && method === "PUT") {
				const parts = workspaceSegments(route.slice(FILES.length), true);
				const result = await editWorkspaceFile(policy, parts, await body(request, false, 12 * 1024 * 1024));
				json(response, result.status, result.data);
			} else if (route.startsWith(FILES) && (method === "GET" || method === "HEAD")) {
				const parts = workspaceSegments(route.slice(FILES.length), true);
				if (downloadTicketRequest) {
					const ticket = tickets.get(query.get("token") ?? "");
					const currentAuthSession = input.authSessionId?.(request);
					if (
						!ticket ||
						ticket.expires <= now() ||
						ticket.path !== parts.join("/") ||
						(ticket.authSession !== currentAuthSession)
					) {
						fail(403, "invalid_ticket", "Invalid or expired download ticket.");
					}
					const { file, stat } = await (await policy()).regularFile(parts);
					await sendWorkspaceFile(request, response, file, stat, parts[parts.length - 1], "download");
				} else if (mediaTicketRequest) {
					if (
						query.size !== 2 ||
						query.getAll("preview").length !== 1 ||
						query.getAll("token").length !== 1 ||
						request.headers["sec-fetch-site"] === "cross-site"
					) {
						fail(403, "invalid_ticket", "Invalid media preview request.");
					}
					const token = query.get("token") ?? "";
					const ticket = mediaTickets.get(token);
					const time = now();
					const currentAuthSession = input.authSessionId?.(request);
					if (
						!ticket ||
						ticket.expires <= time ||
						ticket.absoluteExpires <= time ||
						ticket.path !== parts.join("/") ||
						ticket.authSession !== currentAuthSession
					) {
						if (ticket && (ticket.expires <= time || ticket.absoluteExpires <= time)) {
							mediaTickets.delete(token);
						}
						fail(403, "invalid_ticket", "Invalid or expired media ticket.");
					}
					const { file, stat } = await (await policy()).regularFile(parts);
					const freshTime = now();
					if (
						mediaTickets.get(token) !== ticket ||
						ticket.expires <= freshTime ||
						ticket.absoluteExpires <= freshTime ||
						fileVersion(stat) !== ticket.version
					) {
						await file.close();
						if (mediaTickets.get(token) === ticket) mediaTickets.delete(token);
						fail(403, "invalid_ticket", "Media ticket expired, evicted, or file changed.");
					}
					// Refresh LRU order and slide idle expiry up to the absolute deadline.
					ticket.expires = Math.min(ticket.absoluteExpires, freshTime + MEDIA_TICKET_IDLE_TTL_MS);
					mediaTickets.delete(token);
					mediaTickets.set(token, ticket);
					await sendWorkspaceFile(request, response, file, stat, parts[parts.length - 1], "media", ticket.mime);
				} else {
					const { file, stat } = await (await policy()).regularFile(parts);
					await sendWorkspaceFile(request, response, file, stat, parts[parts.length - 1], download ? "download" : "explorer");
				}
			} else if (route === `${BASE}/media-token` && method === "POST") {
				const authSession = input.authSessionId?.(request);
				if (input.authSessionId && !authSession) fail(403, "invalid_ticket", "Login required.");
				const { path } = await body(request);
				if (typeof path !== "string") fail(400, "invalid_path", "Expected a file path.");
				const parts = workspaceSegments(path);
				const filename = parts[parts.length - 1]!;
				const descriptor = resolveStrictMediaPreview(filename);
				if (!descriptor) {
					fail(415, "unsupported_media_preview", "This file type does not support inline media preview.");
				}
				const { file, stat } = await (await policy()).regularFile(parts);
				const version = fileVersion(stat);
				try {
					if (stat.size <= 0) {
						json(response, 415, {
							code: "unsupported_media_preview",
							message: "Empty media files cannot be previewed.",
							size_bytes: stat.size,
							version,
						});
						return true;
					}
					if (descriptor.kind === "image" && stat.size > MEDIA_PREVIEW_IMAGE_MAX_BYTES) {
						json(response, 413, {
							code: "media_preview_too_large",
							message: "Image exceeds the 50 MiB preview limit.",
							size_bytes: stat.size,
							version,
						});
						return true;
					}
					const probeLength = Math.min(stat.size, MEDIA_SIGNATURE_PROBE_BYTES);
					const probeBuffer = Buffer.allocUnsafe(probeLength);
					let totalRead = 0;
					while (totalRead < probeLength) {
						const { bytesRead } = await file.read(probeBuffer, totalRead, probeLength - totalRead, totalRead);
						if (bytesRead <= 0) break;
						totalRead += bytesRead;
					}
					if (!matchesMediaSignature(probeBuffer.subarray(0, totalRead), descriptor)) {
						json(response, 415, {
							code: "unsupported_media_preview",
							message: "File content does not match the expected media format.",
							size_bytes: stat.size,
							version,
						});
						return true;
					}
				} finally {
					await file.close();
				}
				const time = now();
				pruneMediaTickets(time, authSession);
				const token = randomUUID();
				const expires = time + MEDIA_TICKET_IDLE_TTL_MS;
				const absoluteExpires = time + MEDIA_TICKET_ABSOLUTE_TTL_MS;
				mediaTickets.set(token, {
					path: parts.join("/"),
					version,
					mime: descriptor.mime,
					kind: descriptor.kind,
					expires,
					absoluteExpires,
					authSession,
				});
				const url = `${FILES}${parts.map(encodeURIComponent).join("/")}?preview=1&token=${token}`;
				json(response, 200, {
					token,
					url,
					kind: descriptor.kind,
					mime: descriptor.mime,
					size_bytes: stat.size,
					version,
					expires_at: new Date(expires).toISOString(),
				});
			} else if (archive) {
				const ticket = tickets.get(query.get("token") ?? "");
				if (!ticket?.roots || query.size !== 1 || ticket.expires <= now() || ticket.authSession !== input.authSessionId?.(request))
					fail(403,"invalid_ticket","Invalid or expired archive ticket.");
				const roots = ticket.roots;
				const name = roots.length === 1 ? roots[0]!.split("/").at(-1) : "workspace";
				await sendArchive(response, name + ".zip", signal => workspaceEntries(policy,roots,signal));
			} else if (route === `${BASE}/download-token` && method === "POST") {
				const authSession = input.authSessionId?.(request);
				if (input.authSessionId && !authSession) fail(403, "invalid_ticket", "Login required.");
				const { path, kind, paths } = await body(request,false,128 * 1024);
				const roots = kind === "archive" ? await archiveRoots(policy, paths) : undefined;
				const parts = kind === undefined && typeof path === "string" ? workspaceSegments(path) : undefined;
				if (parts) {
					const { file } = await (await policy()).regularFile(parts);
					await file.close();
				} else if (!roots || path !== undefined) fail(400, "invalid_path", "Expected a file or archive selection.");
				const time = now();
				for (const [key, ticket] of tickets) if (ticket.expires <= time) tickets.delete(key);
				const oldest = tickets.keys().next().value;
				if (tickets.size >= 256 && oldest) tickets.delete(oldest);
				const token = randomUUID();
				const expires = time + 60_000;
				tickets.set(token, {
					path: parts?.join("/"), roots,
					expires,
					authSession,
				});
				const url = !parts ? `${BASE}/archive?token=${token}` : `${FILES}${parts.map(encodeURIComponent).join("/")}?download=1&token=${token}`;
				json(response, 200, { token, expires_at: new Date(expires).toISOString(), url });
			} else if (route === `${BASE}/mkdir` && method === "POST") {
				const { parent, name } = await body(request);
				if (typeof parent !== "string" || typeof name !== "string") fail(400, "invalid_path", "Expected parent and name.");
				const parts = [...(parent ? workspaceSegments(parent) : []), workspaceName(name)];
				const initial = await policy();
				const locks = [await initial.directory([]), await initial.directory(parts.slice(0, -1))];
				const mtime_ms = await serializeDirectories(locks, async () => {
					const target = await (await policy()).target(parts);
					await mkdir(target);
					return (await lstat(target)).mtimeMs;
				});
				json(response, 201, { path: parts.join("/"), name, kind: "dir", mtime_ms });
			} else if (route === `${BASE}/create-file` && method === "POST") {
				const { parent, name } = await body(request);
				if (typeof parent !== "string" || typeof name !== "string") fail(400, "invalid_path", "Expected parent and name.");
				const parts = [...(parent ? workspaceSegments(parent) : []), workspaceName(name)];
				const initial = await policy();
				const locks = [await initial.directory([]), await initial.directory(parts.slice(0, -1))];
				const { mtime_ms, size } = await serializeDirectories(locks, async () => {
					const target = await (await policy()).target(parts);
					let file: Awaited<ReturnType<typeof open>>;
					try {
						file = await open(target, "wx");
					} catch (cause) {
						if ((cause as NodeJS.ErrnoException)?.code === "EISDIR") {
							fail(409, "already_exists", "Name already exists.");
						}
						throw cause;
					}
					try {
						const stat = await file.stat();
						return { mtime_ms: stat.mtimeMs, size: stat.size };
					} finally {
						await file.close();
					}
				});
				json(response, 201, { path: parts.join("/"), name, kind: "file", size, mtime_ms });
			} else {
				fail(404, "not_found", "Unknown Explorer route.");
			}
		} catch (error) {
			if (response.headersSent) throw error;
			const failure = workspaceError(error);
			const details = error instanceof UploadError ? error.details : {};
			if (typeof details.offset === "number") response.setHeader("upload-offset", details.offset);
			json(response, failure.status, { code: failure.code, message: failure.message, ...details }, request);
		}
		return true;
	}
	return Object.assign(handle, {
		async close() {
			tickets.clear();
			mediaTickets.clear();
			await Promise.all([pager.close(), uploads.close()]);
		},
	});
}
