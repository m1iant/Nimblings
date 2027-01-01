import {
	assertFactViewBoundary,
	type FactViewBoundary,
	throughEventSeqOf,
} from "../../core";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	parseJsonValue,
} from "../utils";

export const ARTIFACT_LINK_PAGE_LIMIT = 64;

export type ArtifactFactErrorCode =
	| "artifact_content_missing"
	| "artifact_content_invalid"
	| "artifact_identity_invalid"
	| "artifact_link_history_invalid"
	| "artifact_link_page_invalid"
	| "artifact_publication_invalid"
	| "artifact_range_invalid";

export class ArtifactFactError extends Error {
	readonly code: ArtifactFactErrorCode;

	constructor(code: ArtifactFactErrorCode, message: string) {
		super(message);
		this.name = "ArtifactFactError";
		this.code = code;
	}
}

export type ArtifactMetadataFact = {
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	created_at: string;
	publication_event_seq: number;
};

export type ArtifactLinkOwnerFact =
	| { kind: "operation"; operation_id: string }
	| { kind: "conversation_item"; conversation_item_id: string }
	| { kind: "node_result"; node_result_id: string };

export type ArtifactLinkFact = {
	artifact_link_id: number;
	artifact_id: string;
	owner: ArtifactLinkOwnerFact;
	role: string;
	ordinal: number;
	owner_publication_event_seq: number;
	artifact_publication_event_seq: number;
};

export type ArtifactLinkPage = {
	items: ArtifactLinkFact[];
	has_more: boolean;
	next_after_artifact_link_id?: number;
};

export type ArtifactDetailFacts = {
	view_boundary: FactViewBoundary;
	metadata: ArtifactMetadataFact;
	links: ArtifactLinkPage;
};

export type ArtifactRangeRead = {
	metadata: ArtifactMetadataFact;
	offset: number;
	bytes: Uint8Array;
	truncated_before: boolean;
	truncated_after: boolean;
	integrity: "verified" | "partial";
};

/**
 * Integrity-verified source for an AppServer delivery. A file descriptor stays
 * open so the caller streams the exact inode that was verified rather than
 * reopening a mutable path. The caller owns and must close a file descriptor.
 */
export type VerifiedArtifactDeliverySource = {
	metadata: ArtifactMetadataFact;
	integrity: "verified";
	content:
		| { kind: "inline"; bytes: Uint8Array }
		| { kind: "file"; file_descriptor: number };
};

export type ArtifactPublicPreview = {
	view_boundary: FactViewBoundary;
	metadata: ArtifactMetadataFact;
	integrity: "verified" | "partial";
	content:
		| {
				kind: "text";
				text: string;
				omitted: false;
				truncated: boolean;
				source_bytes_read: number;
		  }
		| {
				kind: "omitted";
				reason: "binary_content";
				omitted: true;
				truncated: false;
		  };
};

export function readArtifactMetadataSync(
	tx: StorageReader,
	artifactId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
): ArtifactMetadataFact | null {
	assertArtifactId(artifactId);
	assertFactViewBoundary(viewBoundary);
	const row = tx.sqlite
		.prepare(`
			SELECT artifact_id, artifact_kind, mime, size_bytes, created_at
			FROM artifacts WHERE artifact_id=?
		`)
		.get(artifactId) as ArtifactMetadataRow | undefined;
	if (!row) return null;
	assertArtifactMetadataRow(row);
	const publication = readArtifactPublication(
		tx,
		row,
		throughEventSeqOf(viewBoundary),
	);
	if (!publication) return null;
	return { ...row, publication_event_seq: publication.event_seq };
}

/**
 * The published metadata plus the stored sha256, under the same publication and
 * boundary checks as readArtifactMetadataSync. It does not open the content.
 */
export function readPublishedArtifactDigestSync(
	tx: StorageReader,
	artifactId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
): (ArtifactMetadataFact & { sha256: string }) | null {
	const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
	if (!metadata) return null;
	const row = tx.sqlite
		.prepare("SELECT sha256 FROM artifacts WHERE artifact_id=?")
		.get(artifactId) as { sha256: string } | null;
	if (!row) {
		artifactFactError(
			"artifact_identity_invalid",
			`Artifact ${artifactId} metadata changed during its read.`,
		);
	}
	return { ...metadata, sha256: row.sha256 };
}

export function readArtifactDetailFactsSync(
	tx: StorageReader,
	artifactId: string,
	input: ArtifactLinkPageInput & { view_boundary?: FactViewBoundary } = {},
): ArtifactDetailFacts | null {
	const viewBoundary = input.view_boundary ?? { kind: "current_latest" };
	const metadata = readArtifactMetadataSync(tx, artifactId, viewBoundary);
	if (!metadata) return null;
	return {
		view_boundary: viewBoundary,
		metadata,
		links: listArtifactOwnersSync(tx, artifactId, {
			...input,
			view_boundary: viewBoundary,
		}),
	};
}

export function listArtifactLinksForOperationSync(
	tx: StorageReader,
	operationId: string,
	input: ArtifactLinkPageInput = {},
): ArtifactLinkPage {
	assertOwnerId(operationId);
	return listVisibleArtifactLinksSync(tx, {
		...input,
		owner: { kind: "operation", concrete_owner_id: operationId },
	});
}

export function listArtifactLinksForConversationItemSync(
	tx: StorageReader,
	conversationItemId: string,
	input: ArtifactLinkPageInput = {},
): ArtifactLinkPage {
	assertOwnerId(conversationItemId);
	return listVisibleArtifactLinksSync(tx, {
		...input,
		owner: { kind: "conversation_item", concrete_owner_id: conversationItemId },
	});
}

export function listArtifactLinksForNodeResultSync(
	tx: StorageReader,
	nodeResultId: string,
	input: ArtifactLinkPageInput = {},
): ArtifactLinkPage {
	assertOwnerId(nodeResultId);
	return listVisibleArtifactLinksSync(tx, {
		...input,
		owner: { kind: "node_result", concrete_owner_id: nodeResultId },
	});
}

export function listArtifactOwnersSync(
	tx: StorageReader,
	artifactId: string,
	input: ArtifactLinkPageInput = {},
): ArtifactLinkPage {
	assertArtifactId(artifactId);
	return listVisibleArtifactLinksSync(tx, {
		...input,
		artifact_id: artifactId,
	});
}

type ArtifactLinkPageInput = {
	view_boundary?: FactViewBoundary;
	limit?: number;
	after_artifact_link_id?: number;
};

type ArtifactMetadataRow = {
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	created_at: string;
};

export type ArtifactRepresentationRow = ArtifactMetadataRow & {
	sha256: string;
	storage_kind: "inline" | "file";
	has_inline_bytes: number;
	inline_size_bytes: number | null;
	storage_path: string | null;
};

type ArtifactLinkQueryRow = {
	artifact_link_id: number;
	artifact_id: string;
	operation_id: string | null;
	conversation_item_id: string | null;
	node_result_id: string | null;
	role: string;
	ordinal: number;
	artifact_kind: string;
	size_bytes: number;
	artifact_publication_event_count: number;
	artifact_publication_event_seq: number | null;
	artifact_publication_payload_json: string | null;
	owner_publication_event_count: number;
	owner_publication_event_seq: number | null;
};

function readArtifactPublication(
	tx: StorageReader,
	artifact: ArtifactMetadataRow,
	throughEventSeq: number | undefined,
): { event_seq: number } | null {
	const rows = tx.sqlite
		.prepare(`
			SELECT event_seq, occurred_at, payload_json FROM events
			WHERE event_type='artifact.published'
			  AND subject_kind='artifact' AND subject_id=?
			  AND (? IS NULL OR event_seq<=?)
			ORDER BY event_seq LIMIT 2
		`)
		.all(artifact.artifact_id, throughEventSeq ?? null, throughEventSeq ?? null) as
		Array<{ event_seq: number; occurred_at: string; payload_json: string }>;
	if (rows.length === 0) return null;
	if (rows.length !== 1) {
		artifactFactError(
			"artifact_publication_invalid",
			`Artifact ${artifact.artifact_id} has ambiguous publication Events.`,
		);
	}
	const event = rows[0];
	if (!event || event.occurred_at !== artifact.created_at) {
		artifactFactError(
			"artifact_publication_invalid",
			`Artifact ${artifact.artifact_id} publication time is inconsistent.`,
		);
	}
	assertArtifactPublicationPayload(event.payload_json, artifact);
	return { event_seq: event.event_seq };
}

function listVisibleArtifactLinksSync(
	tx: StorageReader,
	input: ArtifactLinkPageInput & {
		artifact_id?: string;
		owner?: {
			kind: ArtifactLinkOwnerFact["kind"];
			concrete_owner_id: string;
		};
	},
): ArtifactLinkPage {
	const viewBoundary = input.view_boundary ?? { kind: "current_latest" };
	assertFactViewBoundary(viewBoundary);
	const limit = normalizedLinkLimit(input.limit);
	const after = normalizedLinkCursor(input.after_artifact_link_id);
	const ownerClause = artifactLinkOwnerClause(input.owner);
	const artifactClause =
		input.artifact_id === undefined
			? ""
			: "AND link.artifact_id=@artifact_id";
	const rows = tx.sqlite
		.prepare(`
			SELECT link.artifact_link_id, link.artifact_id, link.operation_id,
			       link.conversation_item_id, link.node_result_id, link.role,
			       link.ordinal, artifact.artifact_kind, artifact.size_bytes,
			       (
				         SELECT COUNT(*) FROM events published INDEXED BY events_subject_seq_idx
			         WHERE published.event_type='artifact.published'
			           AND published.subject_kind='artifact'
			           AND published.subject_id=link.artifact_id
			           AND (@snapshot_event_seq IS NULL OR published.event_seq<=@snapshot_event_seq)
			       ) AS artifact_publication_event_count,
			       (
				         SELECT MIN(published.event_seq) FROM events published INDEXED BY events_subject_seq_idx
			         WHERE published.event_type='artifact.published'
			           AND published.subject_kind='artifact'
			           AND published.subject_id=link.artifact_id
			           AND (@snapshot_event_seq IS NULL OR published.event_seq<=@snapshot_event_seq)
			       ) AS artifact_publication_event_seq,
			       (
				         SELECT MIN(published.payload_json) FROM events published INDEXED BY events_subject_seq_idx
			         WHERE published.event_type='artifact.published'
			           AND published.subject_kind='artifact'
			           AND published.subject_id=link.artifact_id
			           AND (@snapshot_event_seq IS NULL OR published.event_seq<=@snapshot_event_seq)
			       ) AS artifact_publication_payload_json,
			       CASE
			         WHEN link.operation_id IS NOT NULL THEN (
				           SELECT COUNT(*) FROM events owner_event INDEXED BY events_operation_seq_idx
			           WHERE owner_event.event_type='operation.terminal'
			             AND owner_event.operation_id=link.operation_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			         WHEN link.conversation_item_id IS NOT NULL THEN (
				           SELECT COUNT(*) FROM events owner_event INDEXED BY events_subject_seq_idx
			           WHERE owner_event.event_type='conversation_item.artifact_linked'
			             AND owner_event.subject_kind='conversation_item'
			             AND owner_event.subject_id=link.conversation_item_id
			             AND json_extract(owner_event.payload_json, '$.artifact_link_id')=link.artifact_link_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			         ELSE (
				           SELECT COUNT(*) FROM events owner_event INDEXED BY events_subject_seq_idx
			           WHERE owner_event.event_type='node_result.published'
			             AND owner_event.subject_kind='node_result'
			             AND owner_event.subject_id=link.node_result_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			       END AS owner_publication_event_count,
			       CASE
			         WHEN link.operation_id IS NOT NULL THEN (
				           SELECT MIN(owner_event.event_seq) FROM events owner_event INDEXED BY events_operation_seq_idx
			           WHERE owner_event.event_type='operation.terminal'
			             AND owner_event.operation_id=link.operation_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			         WHEN link.conversation_item_id IS NOT NULL THEN (
				           SELECT MIN(owner_event.event_seq) FROM events owner_event INDEXED BY events_subject_seq_idx
			           WHERE owner_event.event_type='conversation_item.artifact_linked'
			             AND owner_event.subject_kind='conversation_item'
			             AND owner_event.subject_id=link.conversation_item_id
			             AND json_extract(owner_event.payload_json, '$.artifact_link_id')=link.artifact_link_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			         ELSE (
				           SELECT MIN(owner_event.event_seq) FROM events owner_event INDEXED BY events_subject_seq_idx
			           WHERE owner_event.event_type='node_result.published'
			             AND owner_event.subject_kind='node_result'
			             AND owner_event.subject_id=link.node_result_id
			             AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			         )
			       END AS owner_publication_event_seq
			FROM artifact_links link
			JOIN artifacts artifact ON artifact.artifact_id=link.artifact_id
			WHERE link.artifact_link_id>@after_artifact_link_id
			  ${artifactClause}
			  ${ownerClause}
			  AND EXISTS (
			    SELECT 1 FROM events published INDEXED BY events_subject_seq_idx
			    WHERE published.event_type='artifact.published'
			      AND published.subject_kind='artifact'
			      AND published.subject_id=link.artifact_id
			      AND (@snapshot_event_seq IS NULL OR published.event_seq<=@snapshot_event_seq)
			  )
			  AND CASE
			    WHEN link.operation_id IS NOT NULL THEN EXISTS (
			      SELECT 1 FROM events owner_event INDEXED BY events_operation_seq_idx
			      WHERE owner_event.event_type='operation.terminal'
			        AND owner_event.operation_id=link.operation_id
			        AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			    )
			    WHEN link.conversation_item_id IS NOT NULL THEN EXISTS (
			      SELECT 1 FROM events owner_event INDEXED BY events_subject_seq_idx
			      WHERE owner_event.event_type='conversation_item.artifact_linked'
			        AND owner_event.subject_kind='conversation_item'
			        AND owner_event.subject_id=link.conversation_item_id
			        AND json_extract(owner_event.payload_json, '$.artifact_link_id')=link.artifact_link_id
			        AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			    )
			    ELSE EXISTS (
			      SELECT 1 FROM events owner_event INDEXED BY events_subject_seq_idx
			      WHERE owner_event.event_type='node_result.published'
			        AND owner_event.subject_kind='node_result'
			        AND owner_event.subject_id=link.node_result_id
			        AND (@snapshot_event_seq IS NULL OR owner_event.event_seq<=@snapshot_event_seq)
			    )
			  END
			ORDER BY link.artifact_link_id
			LIMIT @row_limit
		`)
		.all({
			after_artifact_link_id: after,
			...(input.artifact_id === undefined
				? {}
				: { artifact_id: input.artifact_id }),
			concrete_owner_id: input.owner?.concrete_owner_id ?? null,
			row_limit: limit + 1,
			snapshot_event_seq:
				viewBoundary.kind === "event_snapshot"
					? viewBoundary.event_seq
					: null,
		}) as ArtifactLinkQueryRow[];
	const hasMore = rows.length > limit;
	const visible = rows.slice(0, limit).map(materializeArtifactLink);
	return {
		items: visible,
		has_more: hasMore,
		...(hasMore && visible.length > 0
			? {
					next_after_artifact_link_id:
						visible[visible.length - 1]?.artifact_link_id,
				}
			: {}),
	};
}

function artifactLinkOwnerClause(
	owner:
		| { kind: ArtifactLinkOwnerFact["kind"]; concrete_owner_id: string }
		| undefined,
): string {
	if (!owner) return "";
	if (owner.kind === "operation") {
		return "AND link.operation_id=@concrete_owner_id";
	}
	if (owner.kind === "conversation_item") {
		return "AND link.conversation_item_id=@concrete_owner_id";
	}
	return "AND link.node_result_id=@concrete_owner_id";
}

function materializeArtifactLink(row: ArtifactLinkQueryRow): ArtifactLinkFact {
	const owners = [
		row.operation_id,
		row.conversation_item_id,
		row.node_result_id,
	].filter((owner): owner is string => owner !== null);
	if (owners.length !== 1 || !row.role || row.ordinal < 0) {
		artifactFactError(
			"artifact_link_history_invalid",
			`ArtifactLink ${row.artifact_link_id} has an invalid concrete owner or slot.`,
		);
	}
	if (
		row.artifact_publication_event_count !== 1 ||
		row.artifact_publication_event_seq === null ||
		row.artifact_publication_payload_json === null
	) {
		artifactFactError(
			"artifact_publication_invalid",
			`Artifact ${row.artifact_id} has ambiguous publication history.`,
		);
	}
	assertArtifactPublicationPayload(row.artifact_publication_payload_json, {
		artifact_id: row.artifact_id,
		artifact_kind: row.artifact_kind,
		size_bytes: row.size_bytes,
	});
	if (
		row.owner_publication_event_count !== 1 ||
		row.owner_publication_event_seq === null
	) {
		artifactFactError(
			"artifact_link_history_invalid",
			`ArtifactLink ${row.artifact_link_id} has ambiguous owner publication history.`,
		);
	}
	const owner: ArtifactLinkOwnerFact = row.operation_id
		? { kind: "operation", operation_id: row.operation_id }
		: row.conversation_item_id
			? {
					kind: "conversation_item",
					conversation_item_id: row.conversation_item_id,
				}
			: { kind: "node_result", node_result_id: row.node_result_id as string };
	return {
		artifact_link_id: row.artifact_link_id,
		artifact_id: row.artifact_id,
		owner,
		role: row.role,
		ordinal: row.ordinal,
		owner_publication_event_seq: row.owner_publication_event_seq,
		artifact_publication_event_seq: row.artifact_publication_event_seq,
	};
}

function assertArtifactPublicationPayload(
	text: string,
	artifact: Pick<ArtifactMetadataRow, "artifact_id" | "artifact_kind" | "size_bytes">,
): void {
	const payload = parseJsonValue(text);
	if (
		!payload ||
		typeof payload !== "object" ||
		Array.isArray(payload) ||
		Object.keys(payload).sort().join(",") !== "artifact_kind,size_bytes" ||
		(payload as Record<string, unknown>).artifact_kind !==
			artifact.artifact_kind ||
		(payload as Record<string, unknown>).size_bytes !== artifact.size_bytes
	) {
		artifactFactError(
			"artifact_publication_invalid",
			`Artifact ${artifact.artifact_id} publication metadata is inconsistent.`,
		);
	}
}

function normalizedLinkLimit(limit: number | undefined): number {
	const value = limit ?? ARTIFACT_LINK_PAGE_LIMIT;
	if (!Number.isSafeInteger(value) || value < 1 || value > ARTIFACT_LINK_PAGE_LIMIT) {
		artifactFactError(
			"artifact_link_page_invalid",
			`Artifact link limit must be between 1 and ${ARTIFACT_LINK_PAGE_LIMIT}.`,
		);
	}
	return value;
}

function normalizedLinkCursor(cursor: number | undefined): number {
	const value = cursor ?? 0;
	if (!Number.isSafeInteger(value) || value < 0) {
		artifactFactError(
			"artifact_link_page_invalid",
			"Artifact link cursor must be a nonnegative integer.",
		);
	}
	return value;
}

function assertArtifactId(artifactId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(artifactId)) {
		artifactFactError("artifact_identity_invalid", "Artifact id is required.");
	}
}

function assertArtifactMetadataRow(row: ArtifactMetadataRow): void {
	assertArtifactId(row.artifact_id);
	if (
		!row.artifact_kind.trim() ||
		/[\r\n]/u.test(row.artifact_kind) ||
		!Number.isSafeInteger(row.size_bytes) ||
		row.size_bytes < 0 ||
		!row.created_at.trim() ||
		/[\r\n]/u.test(row.created_at) ||
		!isSafeMime(row.mime)
	) {
		artifactFactError(
			"artifact_identity_invalid",
			`Artifact ${row.artifact_id} metadata is invalid.`,
		);
	}
}

function assertOwnerId(ownerId: string): void {
	if (!ownerId.trim()) {
		artifactFactError("artifact_identity_invalid", "Artifact owner id is required.");
	}
}

function isSafeMime(mime: string): boolean {
	return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:"[^"\r\n]*"|[A-Za-z0-9!#$&^_.+-]+))*$/u.test(
		mime,
	);
}

export function artifactFactError(
	code: ArtifactFactErrorCode,
	message: string,
): never {
	throw new ArtifactFactError(code, message);
}
