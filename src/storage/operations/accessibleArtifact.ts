import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { attachmentDisplayName } from "../../core";
import type { AccessibleArtifact, AccessibleArtifactPage, AccessibleArtifactQuery } from "../../tools";
import type { StorageReader } from "../types";
import { lookupNormalizedArtifactStoragePath } from "./artifactIdentityPolicy";

type Candidate = Omit<AccessibleArtifact, "available" | "conversation_id" | "filename"> & {
	conversation_id: string | null;
	filename: string | null;
	storage_kind: string;
	storage_path: string | null;
};

// Scope is always the bound Session DB. Never infer authority from a model-call input link.
const candidates = `
WITH owners AS (
 SELECT l.artifact_id, i.conversation_id, 'user' AS source,
        json_extract(i.json_body, '$.parts[' || l.ordinal || '].filename') AS filename
 FROM artifact_links l JOIN conversation_items i ON i.item_id=l.conversation_item_id
 JOIN artifacts a ON a.artifact_id=l.artifact_id
 WHERE l.role='attachment' AND i.item_kind='user_input' AND a.storage_kind='file'
 AND a.artifact_kind IN ('user_input_image','user_input_file')
 AND json_extract(i.json_body, '$.parts[' || l.ordinal || '].artifact_id')=a.artifact_id
 AND 'user_input_' || json_extract(i.json_body, '$.parts[' || l.ordinal || '].type')=a.artifact_kind
 AND (EXISTS (SELECT 1 FROM turns t WHERE t.input_item_id=i.item_id
       AND t.conversation_id=i.conversation_id AND t.started_at IS NOT NULL)
 OR EXISTS (SELECT 1 FROM commands c JOIN events e ON e.subject_kind='command'
       AND e.subject_id=c.command_id AND e.event_type='steer.applied'
       WHERE c.input_item_id=i.item_id AND NOT EXISTS (
          SELECT 1 FROM events x WHERE x.subject_kind='command' AND x.subject_id=c.command_id
          AND x.event_type='steer.cancelled')))
 UNION ALL
 SELECT l.artifact_id,t.conversation_id,'generated',NULL
 FROM artifact_links l JOIN artifacts a ON a.artifact_id=l.artifact_id
 JOIN operations o ON o.operation_id=l.operation_id
 JOIN tool_invocations v ON v.tool_invocation_id=o.operation_id
 LEFT JOIN model_calls m ON m.model_call_id=v.source_model_call_id
 LEFT JOIN turns t ON t.turn_id=coalesce(m.turn_id,v.direct_turn_id)
 WHERE l.role='tool.result.artifact' AND o.operation_status IN ('finished','crashed')
 AND a.artifact_kind IN ('tool.image.generated','mcp.tool.result.image','tool.image.read.snapshot')
 UNION ALL
 SELECT l.artifact_id,NULL,'generated',NULL FROM artifact_links l
 JOIN artifacts a ON a.artifact_id=l.artifact_id
 JOIN node_results n ON n.node_result_id=l.node_result_id
 WHERE a.artifact_kind GLOB 'run.output/*' AND EXISTS (
 SELECT 1 FROM events p WHERE p.subject_kind='node_result' AND p.subject_id=n.node_result_id
 AND p.event_type='node_result.published')
)
SELECT a.artifact_id,a.artifact_kind,a.created_at,a.mime,a.sha256,a.size_bytes,a.storage_kind,
 a.storage_path,b.source,min(b.conversation_id) AS conversation_id,min(b.filename) AS filename
FROM owners b JOIN artifacts a ON a.artifact_id=b.artifact_id
WHERE (SELECT count(*) FROM events e WHERE e.subject_kind='artifact'
 AND e.subject_id=a.artifact_id AND e.event_type='artifact.published')=1
`;

export function checkedAttachmentPath(db: StorageReader, id: string, stored: string | null): string {
	const path = lookupNormalizedArtifactStoragePath(db.session.project_root, db.session.session_id, id);
	if (!path || path !== stored) throw new Error("Invalid attachment location");
	let dir = dirname(path);
	// shard, session, artifacts, workspace and workspaces
	for (let i = 0; i < 5; i++, dir = dirname(dir))
		if (!lstatSync(dir).isDirectory()) throw new Error("Invalid attachment directory");
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid attachment file");
	return path;
}

function display(row: Candidate, db: StorageReader): AccessibleArtifact {
	const { storage_kind, storage_path, filename, conversation_id, ...fields } = row;
	let available = storage_kind === "inline";
	if (storage_kind === "file") {
		try { checkedAttachmentPath(db, row.artifact_id, storage_path); available = true; }
		catch { available = false; }
	}
	return { ...fields, available, filename: attachmentDisplayName({ ...fields, filename: filename ?? undefined }),
		...(conversation_id ? { conversation_id } : {}) };
}

export function resolveAccessibleArtifactSync(db: StorageReader, id: string): AccessibleArtifact | null {
	const row = db.sqlite.prepare(candidates + " AND a.artifact_id=? GROUP BY a.artifact_id").get(id) as Candidate | undefined;
	return row ? display(row, db) : null;
}

export function listAccessibleArtifactsSync(db: StorageReader, query: AccessibleArtifactQuery = {}): AccessibleArtifactPage {
	const limit = Math.min(100, Math.max(1, query.limit ?? 20));
	const search = query.query?.toLowerCase() ?? "";
	const mime = query.mime_prefix?.toLowerCase() ?? "";
	const source = query.source ?? "all";
	const conversation = query.conversation_id ?? "";
	const fingerprint = createHash("sha256").update(JSON.stringify([search, mime, source, conversation])).digest("hex");
	let time = "", id = "";
	if (query.cursor !== undefined) {
		try {
			const key = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
			if (!Array.isArray(key) || key.length !== 3 || key[0] !== fingerprint || !key.every(v => typeof v === "string" && v.length)) throw new Error();
			[, time, id] = key;
		} catch { throw Object.assign(new Error("Invalid attachment cursor"), { code: "attachment_cursor_invalid" }); }
	}
	const statement = db.sqlite.prepare(candidates + `
	 AND (?='generated' OR a.artifact_kind!='tool.image.read.snapshot')
	 AND (?='all' OR b.source=?) AND (?='' OR b.conversation_id=?)
	 AND instr(lower(a.mime),?)=1 AND (?='' OR (a.created_at,a.artifact_id)<(?,?))
	 GROUP BY a.artifact_id ORDER BY a.created_at DESC,a.artifact_id DESC LIMIT 128`);
	const items: AccessibleArtifact[] = [];
	// SQLite lower() is ASCII-only. Match names in JS and probe only returned rows.
	for (;;) {
		const rows = statement.all(source,source,source,conversation,conversation,mime,time,time,id) as Candidate[];
		for (const row of rows) {
			time = row.created_at;
			id = row.artifact_id;
			if (search && !attachmentDisplayName({ ...row, filename: row.filename ?? undefined }).toLowerCase().includes(search)) continue;
			if (items.length === limit) {
				const last = items[items.length - 1]!;
				return { items, next_cursor: Buffer.from(JSON.stringify([fingerprint,last.created_at,last.artifact_id])).toString("base64url") };
			}
			items.push(display(row, db));
		}
		if (rows.length < 128) return { items };
	}
}
