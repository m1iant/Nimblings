import { once } from "node:events";
import { lstat, opendir } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { concurrencyLimit, planStoreZip, streamStoreZip, type StoreZipEntry } from "../../core";
import { archiveLimits, archiveSegment } from "./workspaceArchivePolicy";
import { type createWorkspacePathPolicy, fileVersion, workspaceSegments, WorkspacePathError } from "./workspacePathPolicy";

const admitArchive = concurrencyLimit(4);

type Policy = ReturnType<typeof createWorkspacePathPolicy>;
function invalid(): never {
	throw new WorkspacePathError(400, "invalid_archive_selection", "Invalid archive selection or archive limit exceeded.");
}

export async function archiveRoots(policy: Policy, input: unknown, signal?: AbortSignal) {
	if (!Array.isArray(input) || !input.length || input.length > 200) invalid();
	const paths = await policy();
	const selected = new Set<string>();
	let bytes = 0;
	for (const path of input) {
		signal?.throwIfAborted();
		if (typeof path !== "string") invalid();
		bytes += Buffer.byteLength(path);
		if (bytes > 65536) invalid();
		const parts = workspaceSegments(path).map(archiveSegment);
		if (parts.length > archiveLimits.depth) invalid();
		const stat = await lstat(await paths.target(parts));
		if ((!stat.isFile() && !stat.isDirectory()) || (await paths.activeAlias(stat))) invalid();
		selected.add(path);
	}
	return [...selected].filter((path) => {
		for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) if (selected.has(path.slice(0, i))) return false;
		return true;
	});
}

export async function workspaceEntries(policy: Policy, selection: string[], signal: AbortSignal) {
	const roots = (await archiveRoots(policy, selection, signal)).map((path) => workspaceSegments(path));
	let common = 0;
	while (roots.every((parts) => common < parts.length - 1 && parts[common] === roots[0]![common])) common++;
	const entries: StoreZipEntry[] = [];
	const paths = await policy();
	let bytes = 0,
		pending = 0;
	function add(entry: StoreZipEntry) {
		const n = Buffer.byteLength(entry.path);
		bytes += n;
		if (n > 65535 || bytes > archiveLimits.pathBytes || entries.length >= archiveLimits.entries) invalid();
		entries.push(entry);
	}
	async function visit(parts: string[], root: boolean) {
		signal.throwIfAborted();
		if (parts.length > archiveLimits.depth) invalid();
		const path = parts.slice(common).join("/");
		const target = await paths.target(parts);
		const stat = await lstat(target);
		if (stat.isDirectory()) {
			add({ path: path + "/", size: 0n });
			const dir = await opendir(await paths.directory(parts));
			const names: string[] = [];
			for await (const entry of dir) {
				signal.throwIfAborted();
				try {
					archiveSegment(entry.name);
				} catch {
					continue;
				}
				if (paths.protectedPath(join(target, entry.name))) continue;
				if (++pending > archiveLimits.entries) invalid();
				names.push(entry.name);
			}
			for (const name of names) {
				pending--;
				await visit([...parts, name], false);
			}
		} else if (stat.isFile() && !(await paths.activeAlias(stat))) {
			add({
				path,
				size: BigInt(stat.size),
				async *open() {
					const fresh = await policy();
					signal.throwIfAborted();
					const { file, stat: current } = await fresh.regularFile(parts);
					try {
						if (fileVersion(current) !== fileVersion(stat) || (await fresh.activeAlias(current))) invalid();
						for (let at = 0; at < stat.size; ) {
							signal.throwIfAborted();
							const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, stat.size - at));
							const { bytesRead } = await file.read(buffer, 0, buffer.length, at);
							if (!bytesRead) invalid();
							at += bytesRead;
							yield buffer.subarray(0, bytesRead);
						}
						if (fileVersion(await file.stat()) !== fileVersion(stat)) invalid();
					} finally {
						await file.close();
					}
				},
			});
		} else if (root) invalid();
	}
	for (const parts of roots) await visit(parts, true);
	return entries;
}

export async function sendArchive(
	response: ServerResponse,
	name: string,
	prepare: (signal: AbortSignal) => Promise<StoreZipEntry[]>,
) {
	const controller = new AbortController();
	const { signal } = controller;
	const abort = () => controller.abort();
	response.once("close", abort);
	try {
		if (response.destroyed) return;
		await admitArchive(signal, async () => {
			const entries = await prepare(signal);
			signal.throwIfAborted();
			const plan = planStoreZip(entries);
			signal.throwIfAborted();
			response.writeHead(200, {
				"content-type": "application/zip",
				"content-length": String(plan.totalBytes),
				"cache-control": "private, no-store",
				"x-content-type-options": "nosniff",
				"cross-origin-resource-policy": "same-origin",
				"referrer-policy": "no-referrer",
				"content-disposition": `attachment; filename="archive.zip"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
			});
			for await (const chunk of streamStoreZip(plan, signal)) {
				signal.throwIfAborted();
				if (!response.write(chunk)) await once(response, "drain", { signal });
			}
			response.end();
		});
	} catch (error) {
		if (!signal.aborted && !response.headersSent) throw error;
		if (!response.destroyed) response.destroy();
	} finally {
		response.off("close", abort);
	}
}
