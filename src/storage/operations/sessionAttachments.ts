import { artifactUnavailableReason } from "../maintenance/deletedArtifacts";
import { attachmentDisplayName } from "../../core";
import type { StorageReader } from "../types";
import { checkedAttachmentPath } from "./accessibleArtifact";

export type SessionAttachmentRecord = {
	artifact_id: string;
	artifact_kind: "user_input_file" | "user_input_image";
	filename: string;
	mime: string;
	size_bytes: number;
	created_at: string;
	available: boolean;
	unavailable_reason?: "deleted" | "missing";
};

export type SessionAttachmentPage = {
	items: SessionAttachmentRecord[];
	next_cursor?: string;
};

export type SessionAttachmentQuery = {
	limit?: number;
	cursor?: string;
};

type SessionAttachmentRow = {
	artifact_id: string;
	artifact_kind: "user_input_file" | "user_input_image";
	created_at: string;
	mime: string;
	size_bytes: number;
	storage_kind: string;
	storage_path: string | null;
	filename: string | null;
};

// Scope strictly to published user-submitted attachments belonging to active turns,
// queued commands, or applied steers in the bound Session DB.
const SESSION_USER_ATTACHMENTS_SQL = `
WITH owners AS (
	SELECT l.artifact_id,
		json_extract(i.json_body, '$.parts[' || l.ordinal || '].filename') AS filename
	FROM artifact_links l
	JOIN conversation_items i ON i.item_id = l.conversation_item_id
	JOIN artifacts a ON a.artifact_id = l.artifact_id
	WHERE l.role = 'attachment'
		AND i.item_kind = 'user_input'
		AND a.storage_kind = 'file'
		AND a.artifact_kind IN ('user_input_image', 'user_input_file')
		AND json_extract(i.json_body, '$.parts[' || l.ordinal || '].artifact_id') = a.artifact_id
		AND 'user_input_' || json_extract(i.json_body, '$.parts[' || l.ordinal || '].type') = a.artifact_kind
		AND (
			EXISTS (
				SELECT 1 FROM turns t
				WHERE t.input_item_id = i.item_id
					AND t.conversation_id = i.conversation_id
			)
			OR EXISTS (
				SELECT 1 FROM commands c
				WHERE c.input_item_id = i.item_id
					AND c.status = 'queued'
			)
			OR EXISTS (
				SELECT 1 FROM commands c
				JOIN events e ON e.subject_kind = 'command'
					AND e.subject_id = c.command_id
					AND e.event_type = 'steer.applied'
				WHERE c.input_item_id = i.item_id
					AND NOT EXISTS (
						SELECT 1 FROM events x
						WHERE x.subject_kind = 'command'
							AND x.subject_id = c.command_id
							AND x.event_type = 'steer.cancelled'
					)
			)
		)
)
SELECT a.artifact_id, a.artifact_kind, a.created_at, a.mime, a.size_bytes,
	a.storage_kind, a.storage_path, min(b.filename) AS filename
FROM owners b
JOIN artifacts a ON a.artifact_id = b.artifact_id
WHERE (
	SELECT count(*) FROM events e
	WHERE e.subject_kind = 'artifact'
		AND e.subject_id = a.artifact_id
		AND e.event_type = 'artifact.published'
) = 1
`;

function materializeRecord(
	row: SessionAttachmentRow,
	db: StorageReader,
): SessionAttachmentRecord {
	let available = false;
	if (row.storage_kind === "file") {
		try {
			checkedAttachmentPath(db, row.artifact_id, row.storage_path);
			available = true;
		} catch {
			available = false;
		}
	}
	return {
		artifact_id: row.artifact_id,
		artifact_kind: row.artifact_kind,
		filename: attachmentDisplayName({
			artifact_id: row.artifact_id,
			artifact_kind: row.artifact_kind,
			mime: row.mime,
			filename: row.filename ?? undefined,
		}),
		mime: row.mime,
		size_bytes: row.size_bytes,
		created_at: row.created_at,
		available,
		unavailable_reason: available ? undefined : artifactUnavailableReason(db.session.db_path, row.artifact_id),
	};
}

export function resolveSessionAttachmentSync(
	db: StorageReader,
	artifactId: string,
): SessionAttachmentRecord | null {
	const row = db.sqlite
		.prepare(SESSION_USER_ATTACHMENTS_SQL + " AND a.artifact_id = ? GROUP BY a.artifact_id")
		.get(artifactId) as SessionAttachmentRow | undefined;
	return row ? materializeRecord(row, db) : null;
}

export function listSessionAttachmentsSync(
	db: StorageReader,
	query: SessionAttachmentQuery = {},
): SessionAttachmentPage {
	const limit = Math.min(100, Math.max(1, query.limit ?? 50));
	let createdAt = "";
	let artifactId = "";
	if (query.cursor !== undefined) {
		try {
			const parsed = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
			if (
				!Array.isArray(parsed) ||
				parsed.length !== 2 ||
				!parsed.every((value) => typeof value === "string" && value.length > 0)
			) {
				throw new Error();
			}
			[createdAt, artifactId] = parsed;
		} catch {
			throw Object.assign(new Error("Invalid attachment cursor."), {
				code: "attachment_cursor_invalid",
			});
		}
	}
	const rows = db.sqlite
		.prepare(
			SESSION_USER_ATTACHMENTS_SQL +
				` AND (? = '' OR (a.created_at, a.artifact_id) < (?, ?))
				GROUP BY a.artifact_id
				ORDER BY a.created_at DESC, a.artifact_id DESC
				LIMIT ?`,
		)
		.all(createdAt, createdAt, artifactId, limit + 1) as SessionAttachmentRow[];
	const hasMore = rows.length > limit;
	const pageRows = hasMore ? rows.slice(0, limit) : rows;
	const items = pageRows.map((row) => materializeRecord(row, db));
	const last = items.at(-1);
	return {
		items,
		...(hasMore && last
			? {
					next_cursor: Buffer.from(
						JSON.stringify([last.created_at, last.artifact_id]),
					).toString("base64url"),
				}
			: {}),
	};
}
