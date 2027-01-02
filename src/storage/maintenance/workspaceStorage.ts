import { lstatSync, readdirSync, statfsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { lookupWorkspaceStoragePaths, resolveNimblingsHome, resolveWorkspaceStoragePathsForId, type WorkspaceStoragePaths } from "../../config";
import { attachmentDisplayName } from "../../core";
import { readInheritedNodeRunFactsSync } from "../flowRuns/flowContinuationSource";
import { artifactPath, isNormalizedArtifactId } from "../operations/artifactIdentityPolicy";
import { DURABLE_SESSION_ID_PATTERN } from "../sessions/sessionDb";
import { createWorkspaceSessionCatalog, type WorkspaceSessionStorageOptions } from "../sessions/workspaceSessionCatalog";
import { SessionSchemaRejectedError } from "../sqlite/schema/schemaInstaller";
import { acquireSessionLifetimeLock, SessionDbLockedError } from "../sqlite/sessionLifetimeLock";
import type { StorageReader } from "../types";
import { recordArtifactDeletions } from "./deletedArtifacts";

type Options = Pick<WorkspaceSessionStorageOptions, "getOpenDb"> & { nimblingsHome?: string } & (
	{ workspace_id: string; project_root?: string } | { project_root: string; workspace_id?: undefined }
);
export type ArtifactTarget = { session_id: string; artifact_id: string };
export type WorkspaceStorageItem = ArtifactTarget & {
	session_title: string;
	filename: string;
	artifact_kind: string;
	category: "attachment" | "generated_image" | "artifact";
	size_bytes: number;
	age_days: number;
	in_use: boolean;
	in_use_reason?: string;
};
type Row = {
	artifact_id: string; artifact_kind: string; mime: string; filename: string | null;
	storage_path: string; reason: string | null;
};

function pathsFor(options: Options) {
	return options.workspace_id !== undefined ? resolveWorkspaceStoragePathsForId(options.workspace_id, options)
		: lookupWorkspaceStoragePaths(options.project_root, options);
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const directory = (path: string) => stat(path)?.isDirectory() === true;
function children(path: string) {
	try { return directory(path) ? readdirSync(path) : []; }
	catch { return []; }
}

function safeRoot(paths: WorkspaceStoragePaths) {
	return [dirname(paths.workspaceDir), paths.workspaceDir, paths.artifactsDir].every(directory);
}

function safeDb(paths: WorkspaceStoragePaths, db: string) {
	return directory(paths.sessionsDir) && stat(db)?.isFile() &&
		["-wal", "-shm", "-journal"].every(suffix => {
			const entry = stat(db + suffix);
			return !entry || (entry.isFile() && entry.nlink === 1);
		});
}

// Follow all three artifact link owners. Operations may originate directly at
// a node, or indirectly via a tool invocation, model call and its owning turn.
const metadata = `
SELECT a.artifact_id,a.artifact_kind,a.mime,a.storage_path,
 min(CASE WHEN i.item_kind='user_input' AND l.role='attachment'
 THEN json_extract(i.json_body,'$.parts[' || l.ordinal || '].filename') END) filename,
 min(CASE WHEN c.status='queued' THEN 'Queued command'
 WHEN (input_turn.turn_id IS NOT NULL AND input_turn.started_at IS NULL)
   OR (t.turn_id IS NOT NULL AND t.started_at IS NULL) THEN 'Unstarted turn'
 WHEN f.status NOT IN ('succeeded','failed','cancelled','interrupted')
   OR n.node_run_id IN (SELECT value FROM json_each(?)) THEN 'Active FlowRun' END) reason
FROM artifacts a
LEFT JOIN artifact_links l ON l.artifact_id=a.artifact_id
LEFT JOIN conversation_items i ON i.item_id=l.conversation_item_id
LEFT JOIN commands c ON c.input_item_id=i.item_id AND c.status='queued'
LEFT JOIN shell_processes sh ON sh.process_ref=l.operation_id
LEFT JOIN tool_invocations v ON v.tool_invocation_id=coalesce(sh.origin_tool_invocation_id,l.operation_id)
LEFT JOIN model_calls m ON m.model_call_id=coalesce(v.source_model_call_id,l.operation_id)
LEFT JOIN turns input_turn ON input_turn.input_item_id=i.item_id
LEFT JOIN turns t ON t.turn_id IN (i.producer_turn_id,v.direct_turn_id,m.turn_id)
LEFT JOIN node_results r ON r.node_result_id=l.node_result_id
LEFT JOIN typescript_executions ts ON ts.typescript_execution_id=l.operation_id
LEFT JOIN ai_node_owners owner ON owner.conversation_id=coalesce(i.conversation_id,t.conversation_id)
LEFT JOIN node_runs n ON n.node_run_id IN (r.node_run_id,v.direct_node_run_id,t.node_run_id,input_turn.node_run_id,ts.node_run_id)
LEFT JOIN flow_runs f ON f.flow_run_id IN (n.flow_run_id,owner.flow_run_id)
WHERE a.storage_kind='file'`;

function rows(db: StorageReader, id?: string) {
	// A continuation may still consume successful results from an ended parent.
	const continuations = db.sqlite.prepare(`SELECT flow_run_id FROM flow_runs
		WHERE continued_from_node_run_id IS NOT NULL AND status NOT IN ('succeeded','failed','cancelled','interrupted')`)
		.all() as { flow_run_id: string }[];
	const inherited = continuations.flatMap(flow =>
		readInheritedNodeRunFactsSync(db, flow.flow_run_id).map(node => node.node_run_id));
	return db.sqlite.prepare(metadata + (id ? " AND a.artifact_id=?" : "") + " GROUP BY a.artifact_id")
		.all(JSON.stringify(inherited), ...(id ? [id] : [])) as Row[];
}

function category(kind: string): WorkspaceStorageItem["category"] {
	if (["user_input_file", "user_input_image"].includes(kind)) return "attachment";
	if (["tool.image.generated", "mcp.tool.result.image", "tool.image.read.snapshot"].includes(kind)) return "generated_image";
	return "artifact";
}

function inspectSession(options: Options, paths: WorkspaceStoragePaths, session_id: string, now: number) {
	const folder = paths.sessionArtifactsDir(session_id);
	const dbPath = join(paths.sessionsDir, session_id + ".sqlite");
	const items: WorkspaceStorageItem[] = [];
	let title = "Session " + session_id;
	let records: Map<string, Row> | undefined;
	try {
		if (safeDb(paths, dbPath)) {
			const catalog = createWorkspaceSessionCatalog({ ...options, allowWalSidecars: !!options.workspace_id, project_root: options.project_root ?? paths.workspaceDir, state_dir: paths.sessionsDir });
			catalog.read(session_id, db => {
				const captain = db.sqlite.prepare(`SELECT c.title FROM conversations c JOIN actors a
					ON a.actor_id=c.owner_actor_id WHERE a.actor_kind='captain' ORDER BY c.created_at DESC LIMIT 1`).get() as { title: string } | undefined;
				title = captain?.title ?? title;
				records = new Map(rows(db).map(row => [row.artifact_id, row]));
			});
		}
	} catch { records = undefined; } // Unknown schema or unreadable DB. Account for bytes without granting deletion.
	// Include unsharded files when the schema is unknown. Only a canonical path with
	// a matching DB row can be deleted, even when a legacy file has the same ID.
	const seen = new Set<string>();
	function add(bucket: string, name: string) {
		const artifact_id = name.slice(0, -9);
		if (!name.endsWith(".artifact") || !isNormalizedArtifactId(artifact_id) || seen.has(artifact_id)) return;
		try {
			const path = join(bucket, name);
			const file = stat(path);
			if (!file?.isFile() || file.nlink !== 1) return;
			const entry = records?.get(artifact_id);
			const row = entry?.storage_path === path && artifactPath(folder, artifact_id) === path ? entry : undefined;
			if (records && !row) return;
			const artifact_kind = row?.artifact_kind ?? "unknown";
			const reason = row ? row.reason : "Session metadata unavailable";
			seen.add(artifact_id);
			items.push({
				session_id, session_title: title, artifact_id, artifact_kind, category: category(artifact_kind),
				filename: row ? attachmentDisplayName({ ...row, filename: row.filename ?? undefined }) : name,
				size_bytes: file.size, age_days: Math.max(0, (now - file.mtimeMs) / 86400000),
				in_use: !!reason, ...(reason ? { in_use_reason: reason } : {}),
			});
		} catch { /* A file may disappear while enumerating the directory. */ }
	}
	for (const shard of children(folder)) {
		if (shard.endsWith(".artifact")) add(folder, shard);
		else {
			const bucket = join(folder, shard);
			for (const name of children(bucket)) add(bucket, name);
		}
	}
	return items;
}

export function inspectWorkspaceStorage(options: Options & {
	now?: number; age_warning_days?: number; statfs?: (path: string) => { bavail: number; bsize: number };
}) {
	const paths = pathsFor(options);
	const now = options.now ?? Date.now();
	const age_warning_days = options.age_warning_days ?? 20;
	const items: WorkspaceStorageItem[] = [];
	// A session without an artifact directory cannot contribute any files.
	if (paths && safeRoot(paths)) {
		for (const id of children(paths.artifactsDir)) {
			if (!DURABLE_SESSION_ID_PATTERN.test(id) || id.length > 256) continue;
			for (const item of inspectSession(options, paths, id, now)) items.push(item);
		}
	}
	let free_disk_bytes: number | null = null;
	try {
		const root = paths?.workspaceDir;
		const disk = (options.statfs ?? statfsSync)(root && directory(root) ? root : resolveNimblingsHome(options));
		const available = disk.bavail * disk.bsize;
		if (Number.isFinite(available) && available >= 0) free_disk_bytes = available;
	} catch { /* Disk statistics are optional. */ }
	const bytes = (list: WorkspaceStorageItem[]) => list.reduce((sum, item) => sum + item.size_bytes, 0);
	const total_artifact_bytes = bytes(items);
	const old = items.filter(item => item.age_days > age_warning_days);
	const age_warning = old.length > 0;
	const low_disk_warning = free_disk_bytes !== null && total_artifact_bytes > 0 && total_artifact_bytes * 2 > free_disk_bytes;
	const warning_reasons: string[] = [];
	if (age_warning) warning_reasons.push("age_over_" + age_warning_days + "_days");
	if (low_disk_warning) warning_reasons.push("low_disk_space");
	return { items, total_artifact_bytes, free_disk_bytes, age_warning_days, old_artifact_count: old.length,
		old_artifact_bytes: bytes(old), age_warning, low_disk_warning, warning_reasons };
}

export type WorkspaceStorage = ReturnType<typeof inspectWorkspaceStorage>;

function deletionCandidate(paths: WorkspaceStoragePaths, folder: string, artifact_id: string) {
	let path: string;
	try { path = artifactPath(folder, artifact_id); }
	catch { return; }
	const safeFile = () => {
		if (!safeRoot(paths) || !directory(folder) || !directory(dirname(path))) return;
		const file = stat(path);
		return file?.isFile() && file.nlink === 1 ? file : undefined;
	};
	const file = safeFile();
	if (!file) return;
	return { path, size: file.size, remove() {
		const current = safeFile();
		if (!current || current.dev !== file.dev || current.ino !== file.ino ||
			current.size !== file.size || current.mtimeMs !== file.mtimeMs) throw new Error("Artifact changed.");
		unlinkSync(path);
	} };
}

const missing = { status: "not_found" as const };
const failedDelete = { status: "error" as const, code: "artifact_delete_failed", message: "Could not delete this file." };
type Outcome = typeof missing | typeof failedDelete | { status: "in_use"; reason: string }
	| (ArtifactTarget & { status: "ok"; freed_bytes: number });

function deleteGroup(options: Options, session_id: string, ids: string[]): Outcome[] {
	const paths = pathsFor(options);
	if (!paths || !safeRoot(paths) || !DURABLE_SESSION_ID_PATTERN.test(session_id) || session_id.length > 256)
		return ids.map(() => missing);
	const dbPath = join(paths.sessionsDir, session_id + ".sqlite");
	if (!safeDb(paths, dbPath)) return ids.map(() => missing);
	const folder = paths.sessionArtifactsDir(session_id);
	const opened = options.getOpenDb?.(session_id);
	if (opened && opened.session.db_path !== dbPath) return ids.map(() => missing);
	let lock: ReturnType<typeof acquireSessionLifetimeLock> | undefined;
	try {
		if (!opened) {
			for (const suffix of ["", "-journal", "-wal", "-shm"]) {
				const entry = stat(dbPath + ".lock" + suffix);
				if (entry && (!entry.isFile() || entry.nlink !== 1)) return ids.map(() => missing);
			}
			lock = acquireSessionLifetimeLock(dbPath);
		}
		const catalog = createWorkspaceSessionCatalog({ ...options, allowWalSidecars: !!options.workspace_id, project_root: options.project_root ?? paths.workspaceDir, state_dir: paths.sessionsDir });
		const records = catalog.read(session_id, db =>
			new Map(rows(db, ids.length === 1 ? ids[0] : undefined).map(row => [row.artifact_id, row])));
		const pending = new Set<string>();
		const actions = ids.map((artifact_id): (() => Outcome) => {
			const row = records?.get(artifact_id);
			if (!row || pending.has(artifact_id) || !isNormalizedArtifactId(artifact_id)) return () => missing;
			const file = deletionCandidate(paths, folder, artifact_id);
			if (!file || row.storage_path !== file.path) return () => missing;
			const reason = row.reason;
			if (reason) return () => ({ status: "in_use", reason });
			pending.add(artifact_id);
			return () => {
				try { file.remove(); }
				catch { return failedDelete; }
				return { status: "ok", session_id, artifact_id, freed_bytes: file.size };
			};
		});
		if (pending.size) recordArtifactDeletions(dbPath, [...pending]);
		return actions.map(run => run());
	} catch (error) {
		if (error instanceof SessionSchemaRejectedError) return ids.map(() => missing);
		if (error instanceof SessionDbLockedError) return ids.map(() => ({ status: "in_use", reason: "Session is open in another host" }));
		throw error;
	} finally { lock?.release(); }
}

export function deleteSessionArtifactFile(options: Options & ArtifactTarget) {
	return deleteGroup(options, options.session_id, [options.artifact_id])[0]!;
}

export function deleteWorkspaceArtifactsBatch(options: Options, items: ArtifactTarget[]) {
	const groups = new Map<string, string[]>();
	for (const { session_id, artifact_id } of items) {
		const ids = groups.get(session_id) ?? [];
		ids.push(artifact_id);
		groups.set(session_id, ids);
	}
	const deleted = [], failed = [];
	let freed_bytes = 0;
	for (const [session_id, ids] of groups) {
		let results: Outcome[];
		try { results = deleteGroup(options, session_id, ids); }
		catch { results = ids.map(() => failedDelete); }
		for (const [i, result] of results.entries()) {
			if (result.status === "ok") {
				deleted.push(result);
				freed_bytes += result.freed_bytes;
			} else failed.push({ session_id, artifact_id: ids[i], ...result,
				...(result.status === "in_use" && { code: "artifact_in_use", message: result.reason }) });
		}
	}
	return { deleted, failed, freed_bytes };
}
