import type { UploadSource } from "./folderUploadSource";
import { claimUpload } from "./uploadOwnership";
import { randomUuid } from "../data/randomUuid";
import { type OutsideUpload, filePrefixDigest, transferProjectChunks, scheduleUpload } from "./chunkedUploadTransfer";
import {
	cancelUpload, completeUpload, headUpload, initUpload,
	UploadError, type Decision, type ProjectSource, type UploadResult,
} from "./uploadClient";

type Saved = ProjectSource & {
	uploadId?: string;
	clientUploadId: string;
	parent: string;
	name: string;
	totalBytes: number;
	lastModified: number;
	chunkSize: number;
};
type State = "queued" | "waiting" | "checking" | "choose" | "uploading" | "paused" | "saving" | "conflict" | "error" | "cancelling" | "cancel-error" | "completed";
export type UploadTask = Omit<Saved, "parent"> & {
	readonly targetDirectory: string;
	state: State;
	file?: UploadSource;
	initSent?: boolean;
	verifyResume?: boolean;
	uploadedBytes: number;
	decision?: Decision;
	targetKind?: string;
	targetVersion?: string | null;
	message?: string;
	result?: UploadResult;
};

const STORAGE_KEY_PREFIX = "nimblings:uploads:v2:";
function storageKeyFor(scope?: string): string | undefined {
	return scope ? `${STORAGE_KEY_PREFIX}${scope}` : undefined;
}
function dedupeTasks(
	items: UploadTask[],
	seenClientIds = new Set<string>(),
	seenUploadIds = new Set<string>(),
): UploadTask[] {
	const result: UploadTask[] = [];
	for (const item of items) {
		if (seenClientIds.has(item.clientUploadId)) continue;
		if (item.uploadId && seenUploadIds.has(item.uploadId)) continue;
		seenClientIds.add(item.clientUploadId);
		if (item.uploadId) seenUploadIds.add(item.uploadId);
		result.push(item);
	}
	return result;
}
function savedTasks(scope?: string): UploadTask[] {
	const key = storageKeyFor(scope);
	if (!key) return [];
	try {
		const saved: Saved[] = JSON.parse(sessionStorage.getItem(key) ?? "[]");
		const parsed = saved.filter(item => item.uploadId && /^[a-f0-9-]{36}$/.test(item.uploadId)
			&& Number.isSafeInteger(item.chunkSize) && item.chunkSize > 0)
			.map(({ parent, ...task }): UploadTask => ({ ...task, targetDirectory: parent, state: "checking", verifyResume: true, uploadedBytes: 0 }));
		return dedupeTasks(parsed);
	} catch { return []; }
}

function offset(task: UploadTask, bytes: number) {
	if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > task.totalBytes) throw new Error("Invalid server upload offset.");
	task.uploadedBytes = bytes;
}

function failureMessage(error: unknown) {
	if (error instanceof UploadError) {
		switch (error.status) {
			case 413: return "Upload exceeds the request size limit.";
			case 507: return "Disk full. Free space and retry.";
			case 503: return "Server unavailable. Retry later.";
			case 404: return "Upload or destination no longer exists.";
		}
	}
	return error instanceof Error ? error.message : String(error);
}

export function createUploadQueue(
	refresh: (directory: string) => void,
	onComplete?: (result: UploadResult) => void,
	initialScope?: string,
) {
	let scope = initialScope;
	let tasks: UploadTask[] = [];
	let active: { task: UploadTask; controller: AbortController } | undefined;
	let stopped = false;
	let retryDelay = 1000;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let channel: BroadcastChannel | undefined;
	function listen() {
		if (!channel && typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
			try {
				channel = new BroadcastChannel("nimblings:project-uploads");
				channel.onmessage = event => {
					if (event.data === scope && !stopped) retryWaiting();
				};
			} catch { /* Timer fallback. */ }
		}
	}
	function retryWaiting() {
		if (stopped || !tasks.some(t => t.state === "waiting")) return;
		wakeWaiting();
		void pump();
	}
	function retryLater() {
		listen();
		if (timer || stopped) return;
		timer = setTimeout(() => { timer = undefined; retryWaiting(); }, retryDelay + Math.random() * 250);
		retryDelay = Math.min(30000, retryDelay * 2);
	}
	function released() {
		retryDelay = 1000;
		wakeWaiting();
		if (scope) channel?.postMessage(scope);
	}
	const listeners = new Set<() => void>();
	function update(task: UploadTask, state: State, message?: string) {
		task.state = state;
		task.message = message;
		tasks = [...tasks];
		for (const notify of listeners) notify();
	}
	function wakeWaiting() {
		for (const item of tasks) {
			if (item.state === "waiting") {
				item.state = "queued";
				item.message = undefined;
			}
		}
	}
	function persist() {
		const key = storageKeyFor(scope);
		if (!key) return;
		try {
			const records = tasks.filter(t => t.uploadId && t.state !== "completed").map(t => ({
				uploadId: t.uploadId, clientUploadId: t.clientUploadId, parent: t.targetDirectory, name: t.name, kind: t.kind, skippedCount: t.skippedCount,
				totalBytes: t.totalBytes, lastModified: t.lastModified, chunkSize: t.chunkSize,
			}));
			if (records.length) sessionStorage.setItem(key, JSON.stringify(records));
			else sessionStorage.removeItem(key);
		} catch { /* Storage may be disabled. */ }
	}
	function remove(task: UploadTask) {
		tasks = tasks.filter(item => item !== task);
		released();
		persist();
		for (const notify of listeners) notify();
		void pump();
	}
	function finish(task: UploadTask, result: UploadResult) {
		task.result = result;
		task.file = undefined;
		task.verifyResume = false;
		task.uploadedBytes = task.totalBytes;
		released();
		update(task, "completed");
		persist();
		refresh(task.targetDirectory);
		onComplete?.(result);
	}

	async function sync(task: UploadTask, id: string, signal: AbortSignal, options?: { digest?: boolean }) {
		const head = await headUpload(id, signal, options);
		signal.throwIfAborted();
		if ((head.kind ?? "file") !== (task.kind ?? "file") || head.length !== task.totalBytes || !["uploading", "completed"].includes(head.state ?? "")) {
			throw new Error("Server upload does not match this file.");
		}
		offset(task, head.offset);
		return head;
	}

	async function transfer(task: UploadTask, id: string, file: UploadSource, signal: AbortSignal, outside: OutsideUpload) {
		await transferProjectChunks({
			id, file, offset: task.uploadedBytes, chunkSize: task.chunkSize, signal, outside,
			onPatch: () => update(task,"uploading"),
			onRetry: attempt => update(task,"uploading",`Retry ${attempt}/3`),
			onMismatch: () => { task.verifyResume = true; },
			progress: n => {
				offset(task,n);
				update(task,"uploading");
			},
		});
	}

	async function execute(task: UploadTask, signal: AbortSignal, outside: OutsideUpload) {
		let id = task.uploadId;
		if (!id) {
			task.initSent = true;
			const data = await initUpload(task.targetDirectory, task.name, task.totalBytes, task.clientUploadId, signal, task);
			signal.throwIfAborted();
			if (data.result) return finish(task, data.result);
			if (!Number.isSafeInteger(data.chunk_size) || data.chunk_size <= 0 || data.total_bytes !== task.totalBytes) {
				throw new Error("Invalid server upload limits.");
			}
			id = task.uploadId = data.upload_id;
			task.chunkSize = data.chunk_size;
			offset(task, data.offset);
			persist();
		} else if (!task.decision && task.state !== "cancelling") {
			const head = await sync(task, id, signal, { digest: Boolean(task.file && task.verifyResume) });
			if (!task.file) {
				if (head.state === "completed" && task.kind !== "folder-zip") return remove(task);
				if (task.uploadedBytes < task.totalBytes) return update(task, "choose");
			} else if (task.verifyResume) {
				if (task.uploadedBytes > 0) {
					const local = await filePrefixDigest(task.file, task.uploadedBytes, task.chunkSize, signal);
					if (!head.digest || !local || head.digest !== local) {
						task.file = undefined;
						return update(task, "choose", "Selected file content differs from uploaded data. Choose the original file or start a new upload.");
					}
				}
				task.verifyResume = false;
			}
		}
		if (task.state === "cancelling") {
			await cancelUpload(id, signal);
			return remove(task);
		}
		if (!task.decision && task.file) await transfer(task, id, task.file, signal, outside);
		signal.throwIfAborted();
		task.decision ??= { mode: "create" };
		update(task, "saving");
		const result = await completeUpload(id, task.decision, signal, task.kind === "folder-zip");
		signal.throwIfAborted();
		finish(task, result);
	}

	async function pump() {
		if (active || stopped) return;
		const task = tasks.find(t => t.state === "cancelling") ?? tasks.find(t => t.state === "queued" || t.state === "checking");
		if (!task) return;
		const controller = new AbortController();
		active = { task, controller };
		const { signal } = controller;
		try {
			const release = globalThis.navigator?.locks || typeof window !== "undefined" ? await claimUpload(task.clientUploadId) : undefined;
			try { await scheduleUpload("project", signal, outside => execute(task, signal, outside)); }
			finally { release?.(); }
		} catch (error) {
			if (signal.aborted) return;
			if (error instanceof UploadError) {
				const { code, result, target_kind, target_version } = error.details;
				if (!task.uploadId && error.status >= 400 && error.status < 500) {
					task.initSent = false;
					if (task.state === "cancelling") return remove(task);
				}
				if (error.status === 404 && (task.state === "cancelling" || !task.file)) return remove(task);
				if (code === "already_completed") {
					if (result) return finish(task, result);
					if (task.state === "saving") return update(task, "error", "Completed, but the saved path is unavailable.");
					// DELETE has no receipt. Replay COMPLETE to learn the actual published name.
					task.decision ??= { mode: "create" };
					return update(task, "queued");
				}
				if (code === "upload_quota_exceeded") {
					retryLater();
					task.initSent = false;
					for (const item of tasks) {
						if (item === task || (item.state === "queued" && !item.uploadId)) {
							item.state = "waiting";
							item.message = "Waiting for an upload slot. Resolve or cancel pending uploads.";
						}
					}
					tasks = [...tasks];
					for (const notify of listeners) notify();
					return;
				}
				if (code === "already_exists" || code === "target_changed") {
					task.targetKind = target_kind ?? (target_version ? "file" : undefined);
					task.targetVersion = target_version;
					return update(task, "conflict", code === "already_exists" ? "Name already exists."
						: target_version ? "File changed on disk. Confirm replacement again." : "File disappeared. Retry save.");
				}
			}
			update(task, task.state === "cancelling" ? "cancel-error" : "error", failureMessage(error));
		} finally {
			active = undefined;
			void pump();
		}
	}
	function queue(task: UploadTask) {
		update(task, "queued");
		void pump();
	}
	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		snapshot: () => tasks,
		restore(nextScope?: string) {
			const previousScope = scope;
			const targetScope = nextScope !== undefined ? nextScope : scope;
			scope = targetScope;
			listen();
			stopped = false;
			const recovered = savedTasks(targetScope);
			if (previousScope === undefined && targetScope !== undefined) {
				const existingIds = new Set(tasks.map(item => item.clientUploadId));
				const existingUploadIds = new Set(tasks.flatMap(item => item.uploadId ? [item.uploadId] : []));
				const merged = dedupeTasks(recovered, existingIds, existingUploadIds);
				tasks = [...tasks, ...merged];
				persist();
			} else {
				active?.controller.abort();
				tasks = recovered;
			}
			for (const notify of listeners) notify();
			void pump();
		},
		stop() {
			stopped = true;
			active?.controller.abort();
			clearTimeout(timer);
			timer = undefined;
			channel?.close();
			channel = undefined;
		},
		enqueue(files: UploadSource[], targetDirectory: string) {
			if (!files.length) return;
			listen();
			tasks = tasks.concat(files.map((file): UploadTask => ({
				clientUploadId: randomUuid(), targetDirectory, file, state: "queued",
				...("rootName" in file ? { name: file.rootName, kind: file.kind, skippedCount: file.skippedCount } : { name: file.name }),
				totalBytes: file.size, lastModified: file.lastModified, uploadedBytes: 0, chunkSize: 0,
			})));
			for (const notify of listeners) notify();
			void pump();
		},
		pause(task: UploadTask) {
			if (active?.task === task) active.controller.abort();
			update(task, "paused");
		},
		resume(task: UploadTask, file?: UploadSource) {
			if (file) {
				if (("rootName" in file) !== (task.kind === "folder-zip") || ("rootName" in file ? file.rootName : file.name) !== task.name || file.size !== task.totalBytes || file.lastModified !== task.lastModified) {
					return update(task, "choose", "Name, size or modification time differs. Choose the original file or start a new upload.");
				}
				task.file = file;
			}
			queue(task);
		},
		save(task: UploadTask, decision: Decision) {
			task.decision = decision;
			queue(task);
		},
		cancel(task: UploadTask) {
			if (active?.task === task) active.controller.abort();
			if ((!task.uploadId && !task.initSent) || task.state === "completed") return remove(task);
			update(task, "cancelling");
			void pump();
		},
		clearCompleted(paths?: string[]) {
			const next = tasks.filter(item => item.state !== "completed" ||
				(paths && !paths.some(path => item.result?.path === path || item.result?.path.startsWith(path + "/"))));
			if (next.length === tasks.length) return;
			tasks = next;
			persist();
			for (const notify of listeners) notify();
		},
	};
}
export type UploadQueue = ReturnType<typeof createUploadQueue>;
