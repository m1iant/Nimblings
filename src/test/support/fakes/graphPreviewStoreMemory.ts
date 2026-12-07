import type { GraphPreviewRecord, GraphPreviewStore } from "../../../server";

/** Explicit ephemeral fixture store; ordinary AppServer contexts use durable storage. */
export function createMemoryGraphPreviewStore(): GraphPreviewStore {
	const records = new Map<string, GraphPreviewRecord>();
	return {
		read(previewId) {
			return copy(records.get(previewId));
		},
		readLatestByGraph(graphId) {
			return listMemoryPreviews(records, graphId).at(-1) ?? null;
		},
		listByGraph(graphId) {
			return listMemoryPreviews(records, graphId);
		},
		listBySession(sessionId) {
			return Array.from(records.values())
				.filter((record) => record.session_id === sessionId)
				.map((record) => structuredClone(record));
		},
		write(record) {
			const existing = records.get(record.graph_preview_id);
			if (existing && JSON.stringify(existing) !== JSON.stringify(record)) {
				throw new Error(
					`Deterministic GraphPreview id collision for ${record.graph_preview_id}.`,
				);
			}
			records.set(record.graph_preview_id, copy(record) as GraphPreviewRecord);
		},
		markConfirmed(previewId, graphVersionId, ignoredConfirmedAt) {
			const record = records.get(previewId);
			if (!record) throw new Error(`Unknown GraphPreview ${previewId}.`);
			if (
				record.confirmed_graph_version_id &&
				record.confirmed_graph_version_id !== graphVersionId
			) {
				throw new Error(`GraphPreview ${previewId} is already confirmed.`);
			}
			records.set(previewId, {
				...record,
				confirmed_graph_version_id: graphVersionId,
			});
		},
	};
}

function listMemoryPreviews(
	records: ReadonlyMap<string, GraphPreviewRecord>,
	graphId: string,
): GraphPreviewRecord[] {
	return Array.from(records.values())
		.filter((item) => item.graph_id === graphId)
		.sort(
			(left, right) =>
				left.revision_ordinal - right.revision_ordinal ||
				left.graph_preview_id.localeCompare(right.graph_preview_id),
		)
		.map((record) => copy(record) as GraphPreviewRecord);
}

function copy<T>(value: T | undefined): T | null {
	return value === undefined ? null : (structuredClone(value) as T);
}
