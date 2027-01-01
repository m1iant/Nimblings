import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
	acquireDirectoryLock,
	attachmentSweepStatusName,
	configFilePaths,
	isValidWorkspaceId,
	readConfigFile,
	resolveAttachmentRetention,
	type AttachmentSweepStatus,
	type ConfigFileInput,
} from "../../config";
import { isLargeAttachment, type AttachmentRetentionPolicy } from "../../core";
import { openReadonlySqliteDatabase } from "../sqlite/connection";
import { DURABLE_SESSION_ID_PATTERN } from "../sessions/sessionDb";
import { isNormalizedArtifactId } from "../operations/artifactIdentityPolicy";

const eligible = new Set(["user_input_image", "user_input_file", "tool.image.generated", "mcp.tool.result.image", "tool.image.read.snapshot"]);

async function saveStatus(home: string, status: AttachmentSweepStatus) {
	const temp = join(home, attachmentSweepStatusName + "." + randomUUID() + ".tmp");
	const file = await open(temp, "wx", 0o600);
	try {
		try { await file.writeFile(JSON.stringify(status)); await file.sync(); }
		finally { await file.close(); }
		await rename(temp, join(home, attachmentSweepStatusName));
	} finally { await unlink(temp).catch(() => {}); }
}

function directory(path: string) {
	return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Only canonical, published media may expire. SQLite recovery data is never a cleanup target. */
export async function sweepLargeAttachments(home: string, policy: AttachmentRetentionPolicy, now = Date.now()): Promise<AttachmentSweepStatus | undefined> {
	const { large_file_threshold_bytes: threshold, large_file_ttl_ms: ttl } = policy;
	if (![threshold, ttl, now].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid attachment sweep parameters.");
	if (!directory(home)) return;
	const locks = join(home, "locks");
	await mkdir(locks, { recursive: true, mode: 0o700 });
	if (!directory(locks)) return;
	const release = acquireDirectoryLock(locks, "attachment-sweep.lock");
	if (!release) return;
	const status: AttachmentSweepStatus = {
		swept_at: new Date(now).toISOString(), threshold_bytes: threshold, retention_ms: ttl,
		deleted_count: 0, freed_bytes: 0, workspace_hashes: [], error_count: 0,
	};
	async function visit(root: string, action: (name: string) => Promise<void>) {
		try {
			if (!directory(root)) return;
			for (const name of await readdir(root)) {
				try { await action(name); } catch { status.error_count++; }
			}
		} catch { status.error_count++; }
	}
	try {
		const root = join(home, "workspaces");
		await visit(root, async workspace => {
			if (!isValidWorkspaceId(workspace)) return;
			const base = join(root, workspace);
			if (!directory(base) || !directory(join(base, "sessions"))) return;
			const artifacts = join(base, "artifacts");
			const before = status.deleted_count;
			await visit(artifacts, async session => {
				if (!DURABLE_SESSION_ID_PATTERN.test(session)) return;
				const folder = join(artifacts, session);
				const dbPath = join(base, "sessions", session + ".sqlite");
				if (!directory(folder)) return;
				let db: ReturnType<typeof openReadonlySqliteDatabase> | undefined;
				try {
					await visit(folder, async shard => {
						if (!/^[a-zA-Z0-9_:-]{1,2}$/.test(shard)) return;
						const bucket = join(folder, shard);
						if (!directory(bucket)) return;
						for (const name of await readdir(bucket)) {
							if (!name.endsWith(".artifact")) continue;
							const id = name.slice(0, -9);
							if (!isNormalizedArtifactId(id) || (id.replace(/^artifact_/, "").slice(0, 2) || "00") !== shard) continue;
							try {
								const path = join(bucket, name);
								const stat = await lstat(path);
								if (!stat.isFile() || stat.nlink !== 1 || !isLargeAttachment(stat.size, policy) || now - stat.mtimeMs < ttl) continue;
								if (!db) {
									const source = lstatSync(dbPath);
									// Draft session admission publishes the DB via linkSync + trashPaths, so nlink may be > 1.
									if (!source.isFile() || ["-wal","-shm","-journal"].some(suffix =>
										lstatSync(dbPath + suffix, { throwIfNoEntry: false })?.isSymbolicLink())) continue;
									db = openReadonlySqliteDatabase(dbPath);
									db.exec("PRAGMA busy_timeout = 0");
								}
								const row = db.prepare(`SELECT artifact_kind FROM artifacts WHERE artifact_id=? AND storage_kind='file'
									AND storage_path=? AND size_bytes=? AND EXISTS (SELECT 1 FROM events WHERE subject_kind='artifact'
									AND subject_id=? AND event_type='artifact.published')
									AND NOT EXISTS (
										SELECT 1 FROM artifact_links l JOIN conversation_items i ON i.item_id=l.conversation_item_id
										WHERE l.artifact_id=artifacts.artifact_id AND l.role='attachment' AND i.item_kind='user_input'
										AND (EXISTS (SELECT 1 FROM turns t WHERE t.input_item_id=i.item_id AND t.started_at IS NULL)
											OR EXISTS (SELECT 1 FROM commands c WHERE c.input_item_id=i.item_id AND c.status='queued'))
									)`).get(id, path, stat.size, id) as { artifact_kind: string } | undefined;
								if (!row || !eligible.has(row.artifact_kind)) continue;
								if (![root, base, artifacts, folder, bucket].every(directory)) continue;
								const current = lstatSync(path);
								if (!current.isFile() || current.nlink !== 1 || stat.dev !== current.dev || stat.ino !== current.ino ||
									stat.size !== current.size || stat.mtimeMs !== current.mtimeMs) continue;
								unlinkSync(path);
								status.deleted_count++;
								status.freed_bytes += stat.size;
							} catch { status.error_count++; }
						}
					});
				} finally { db?.close(); }
			});
			if (status.deleted_count > before) status.workspace_hashes.push(workspace);
		});
		if (status.deleted_count > 0 || !lstatSync(join(home, attachmentSweepStatusName), { throwIfNoEntry: false }))
			await saveStatus(home, status);
		return status;
	} finally { release(); }
}

export async function sweepAttachmentsAtStartup(input: ConfigFileInput) {
	const paths = configFilePaths(input);
	if (!paths.workspaceIndexHome) return;
	const global = await readConfigFile(paths.global, "global");
	if (!global.value || global.diagnostics.length) {
		console.warn("[nimblings] Skipping attachment cleanup due to invalid global settings.", global.diagnostics.map(d => d.message));
		return;
	}
	return sweepLargeAttachments(paths.workspaceIndexHome, resolveAttachmentRetention(global.value.attachments));
}
