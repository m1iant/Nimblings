import {
	parseGraphSnapshot,
} from "./graphSnapshotCodec";
import {
	insertEventInTx,
} from "../eventInsert";
import type {
	SessionDbHandle,
	StorageTransaction,
} from "../types";
import {
	newStorageId,
	nowIso,
	stableJson,
} from "../utils";
import {
	graphFlowFactImmediate,
	requireOne,
} from "../writeChecks";
import {
	deriveGraphPreviewId,
	graphRevisionIdentitySha256,
	type GraphSnapshotDocument,
} from "../../graph";
import {
	listGraphSnapshotsSync,
	readGraphActiveFlowRun,
	readGraphSnapshotSync,
} from "./graphSnapshotReader";

export type GraphSnapshotFactInput = {
	graph_id: string;
	graph_snapshot_id?: string;
	revision_no?: number;
	/** Parsed strictly as GraphSnapshotDocument before any mutation. */
	graph_json: unknown;
	created_at?: string;
};

export function createGraphWithSnapshot(
	db: SessionDbHandle,
	input: GraphSnapshotFactInput,
): { graph_id: string; graph_snapshot_id: string } {
	return db.transaction((tx) => createGraphWithSnapshotInTx(tx, input));
}

export function createGraphWithSnapshotInTx(
	tx: StorageTransaction,
	input: GraphSnapshotFactInput,
): { graph_id: string; graph_snapshot_id: string } {
	const document = parseGraphSnapshot(input.graph_json);
	const snapshotId = input.graph_snapshot_id ?? newStorageId("snapshot");
	const createdAt = input.created_at ?? nowIso();
	// Snapshot-first is intentional: both FKs are deferred, so one transaction
	// can establish the cyclic selected-Snapshot relationship without a stub.
	tx.sqlite
		.prepare(`
			INSERT INTO graph_snapshots (
			  graph_snapshot_id, graph_id, revision_no, graph_json, created_at
			) VALUES (?, ?, ?, ?, ?)
		`)
		.run(
			snapshotId,
			input.graph_id,
			input.revision_no ?? 1,
			stableJson(document),
			createdAt,
		);
	tx.sqlite
		.prepare(`
			INSERT INTO graphs (graph_id, selected_snapshot_id, created_at, updated_at)
			VALUES (?, ?, ?, ?)
		`)
		.run(input.graph_id, snapshotId, createdAt, createdAt);
	insertEventInTx(tx, {
		event_type: "graph.created",
		subject_kind: "graph",
		subject_id: input.graph_id,
		occurred_at: createdAt,
		payload: { selected_snapshot_id: snapshotId },
	});
	insertEventInTx(tx, {
		event_type: "graph.snapshot_created",
		subject_kind: "graph_snapshot",
		subject_id: snapshotId,
		occurred_at: createdAt,
		payload: { graph_id: input.graph_id, revision_no: input.revision_no ?? 1 },
	});
	return { graph_id: input.graph_id, graph_snapshot_id: snapshotId };
}

export function createGraphSnapshot(
	db: SessionDbHandle,
	input: Omit<GraphSnapshotFactInput, "revision_no"> & {
		select?: boolean;
	},
): { graph_id: string; graph_snapshot_id: string; revision_no: number } {
	return graphFlowFactImmediate(db, (tx) => createGraphSnapshotInTx(tx, input));
}

export function createGraphSnapshotInTx(
	tx: StorageTransaction,
	input: Omit<GraphSnapshotFactInput, "revision_no"> & { select?: boolean },
): { graph_id: string; graph_snapshot_id: string; revision_no: number } {
	const document = parseGraphSnapshot(input.graph_json);
	const graph = tx.sqlite
		.prepare("SELECT graph_id FROM graphs WHERE graph_id = ?")
		.get(input.graph_id);
	if (!graph) throw new Error(`graph_not_found: ${input.graph_id}`);
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(revision_no), 0) + 1 AS revision_no
			FROM graph_snapshots WHERE graph_id = ?
		`)
		.get(input.graph_id) as { revision_no: number };
	const snapshotId = input.graph_snapshot_id ?? newStorageId("snapshot");
	const createdAt = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO graph_snapshots (
			  graph_snapshot_id, graph_id, revision_no, graph_json, created_at
			) VALUES (?, ?, ?, ?, ?)
		`)
		.run(
			snapshotId,
			input.graph_id,
			next.revision_no,
			stableJson(document),
			createdAt,
		);
	insertEventInTx(tx, {
		event_type: "graph.snapshot_created",
		subject_kind: "graph_snapshot",
		subject_id: snapshotId,
		occurred_at: createdAt,
		payload: { graph_id: input.graph_id, revision_no: next.revision_no },
	});
	if (input.select)
		selectGraphSnapshotInTx(tx, input.graph_id, snapshotId, createdAt);
	return {
		graph_id: input.graph_id,
		graph_snapshot_id: snapshotId,
		revision_no: next.revision_no,
	};
}

export function selectGraphSnapshot(
	db: SessionDbHandle,
	graphId: string,
	graphSnapshotId: string,
	updatedAt = nowIso(),
): void {
	db.transaction((tx) =>
		selectGraphSnapshotInTx(tx, graphId, graphSnapshotId, updatedAt),
	);
}

export function selectGraphSnapshotInTx(
	tx: StorageTransaction,
	graphId: string,
	graphSnapshotId: string,
	updatedAt = nowIso(),
): void {
	const result = tx.sqlite
		.prepare(`
			UPDATE graphs SET selected_snapshot_id = ?, updated_at = ?
			WHERE graph_id = ? AND EXISTS (
			  SELECT 1 FROM graph_snapshots
			  WHERE graph_id = ? AND graph_snapshot_id = ?
			)
		`)
		.run(graphSnapshotId, updatedAt, graphId, graphId, graphSnapshotId);
	requireOne(result.changes, `graph_snapshot_not_owned: ${graphSnapshotId}`);
	insertEventInTx(tx, {
		event_type: "graph.snapshot_selected",
		subject_kind: "graph",
		subject_id: graphId,
		occurred_at: updatedAt,
		payload: { graph_snapshot_id: graphSnapshotId },
	});
}

/** A Graph with an unfinished FlowRun cannot be changed; the caller can wait or stop the Flow. */
export class GraphHasActiveFlowRunError extends Error {
	readonly code = "graph_has_active_flow";
	constructor(readonly graphId: string, readonly flowRunId: string, readonly flowStatus: string) {
		super(
			`Graph ${graphId} cannot be changed while FlowRun ${flowRunId} is ${flowStatus}. Wait for the Flow to finish, or stop it first (Stop Flow), then change the Graph.`,
		);
		this.name = "GraphHasActiveFlowError";
	}
}

/** Commit accepted authoring before success; selection of later drafts stays explicit. */
export function publishGraphAuthoringSnapshot(
	db: SessionDbHandle,
	input: {
		graph_id: string;
		graph_snapshot_id: string;
		revision_no: number;
		document: GraphSnapshotDocument;
		created_at: string;
	},
): void {
	const document = parseGraphSnapshot(input.document);
	const authoring = document.authoring;
	if (!authoring) throw new Error("Graph authoring source is missing.");
	const identity = graphRevisionIdentitySha256({
		name: document.name,
		execution_profile: document.execution_profile,
		draft_graph: authoring.draft_graph,
		ai_node_context_origins: {},
	});
	const previewId = deriveGraphPreviewId({
		graph_id: input.graph_id,
		revision_ordinal: input.revision_no,
		revision_identity_sha256: identity,
	});
	if (input.graph_snapshot_id !== `snapshot_${previewId}`) {
		throw new Error(
			"Graph authoring Snapshot identity conflicts with its source.",
		);
	}
	const write = (tx: StorageTransaction) => {
		const existing = readGraphSnapshotSync(tx, input.graph_snapshot_id);
		if (existing) {
			if (
				existing.graph_id !== input.graph_id ||
				existing.revision_no !== input.revision_no ||
				stableJson(existing.document) !== stableJson(document)
			) {
				throw new Error(
					"GraphSnapshot identity conflicts with this authored revision.",
				);
			}
			return;
		}
		const revisions = listGraphSnapshotsSync(tx, input.graph_id);
		const latest = revisions.at(-1);
		// The author's up-front check ran before awaits (reading the base, compiling); a Run may have started since. This is the
		// same write transaction that publishes the revision, so a Run that committed first is seen here.
		const active = latest ? readGraphActiveFlowRun(tx, input.graph_id) : undefined;
		if (active) throw new GraphHasActiveFlowRunError(input.graph_id, active.flow_run_id, active.status);
		if (
			authoring.parent_snapshot_id !== latest?.graph_snapshot_id ||
			input.revision_no !== (latest?.revision_no ?? 0) + 1
		) {
			throw new Error("Graph mutation rejected a stale or cross-Graph base.");
		}
		if (
			authoring.restored_from_snapshot_id &&
			!revisions.some(
				(row) => row.graph_snapshot_id === authoring.restored_from_snapshot_id,
			)
		) {
			throw new Error(
				"Graph restore rejected a missing or cross-Graph source.",
			);
		}
		if (!latest && authoring.requester.kind !== "captain_tool") {
			throw new Error("Graph creation requires its Captain authoring source.");
		}
		const fact = {
			graph_id: input.graph_id,
			graph_snapshot_id: input.graph_snapshot_id,
			graph_json: document,
			created_at: input.created_at,
		};
		if (latest) createGraphSnapshotInTx(tx, { ...fact, select: false });
		else createGraphWithSnapshotInTx(tx, fact);
	};
	if (db.transactionImmediate) db.transactionImmediate(write);
	else db.transaction(write);
}
