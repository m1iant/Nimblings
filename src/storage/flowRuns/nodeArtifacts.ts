import type { StorageReader, StorageTransaction } from "../types";
import { publishArtifactRecordInTx } from "../operations/executionArtifactFactOwner";

type OutputFile = { name: string; mime: string; bytes: Uint8Array };
type View = {
	inputs: string[];
	outputs?: () => OutputFile[];
	sealedOutputs?: OutputFile[];
};
// Node owners may finish on another async lane. Bind only for the active execution.
const active = new WeakMap<object, Map<string, View>>();
export function bindNodeArtifacts(db: StorageReader, node: string, view: View) {
	let views = active.get(db.sqlite);
	if (!views) {
		views = new Map();
		active.set(db.sqlite, views);
	}
	views.set(node, view);
	return () => {
		if (views.get(node) === view) views.delete(node);
	};
}

/** Reads and validates @run/out files outside SQLite's write transaction to avoid holding BEGIN IMMEDIATE during disk I/O. */
export function prepareNodeOutputFiles(db: StorageReader, node: string): void {
	const view = active.get(db.sqlite)?.get(node);
	if (!view?.outputs || view.sealedOutputs !== undefined) return;
	view.sealedOutputs = view.outputs();
}

export function incomingArtifactIds(
	db: StorageReader,
	results: readonly string[],
) {
	const ids = new Set<string>();
	const query = db.sqlite.prepare(
		"SELECT artifact_id FROM artifact_links WHERE node_result_id=? ORDER BY artifact_link_id",
	);
	for (const id of results)
		for (const row of query.all(id) as { artifact_id: string }[])
			ids.add(row.artifact_id);
	return [...ids];
}

export function nodeArtifactIdsInTx(
	tx: StorageTransaction,
	node: string,
	at: string,
) {
	const view = active.get(tx.sqlite)?.get(node);
	const ids = new Set(view?.inputs);
	// Follow normalized operation ownership, never IDs embedded in model-generated JSON.
	const rows = tx.sqlite
		.prepare(`
 SELECT l.artifact_id FROM artifact_links l
 LEFT JOIN tool_invocations t ON t.tool_invocation_id=l.operation_id OR t.result_item_id=l.conversation_item_id
 LEFT JOIN model_calls m ON m.model_call_id=t.source_model_call_id
 LEFT JOIN turns u ON u.turn_id=coalesce(t.direct_turn_id,m.turn_id)
 LEFT JOIN typescript_executions x ON x.typescript_execution_id=l.operation_id
 WHERE (t.direct_node_run_id=? OR u.node_run_id=? OR x.node_run_id=?)
 AND l.role IN ('tool.result.artifact','output','attachment','evidence')
 ORDER BY l.artifact_link_id`)
		.all(node, node, node) as { artifact_id: string }[];
	for (const row of rows) ids.add(row.artifact_id);
	const sealed = view?.sealedOutputs ?? view?.outputs?.() ?? [];
	for (const file of sealed) {
		ids.add(
			publishArtifactRecordInTx(tx, {
				artifact_kind: "run.output/" + file.name,
				mime: file.mime,
				bytes: file.bytes,
				storage_preference: "file",
				created_at: at,
			}).artifact_id,
		);
	}
	return ids;
}

export function resultArtifactId(db: StorageReader, id: string): string {
	const row = db.sqlite
		.prepare(
			"SELECT artifact_id FROM artifact_links WHERE node_result_id=? AND role='result' AND ordinal=0",
		)
		.get(id) as { artifact_id: string } | undefined;
	if (!row) throw new Error("Missing result artifact link");
	return row.artifact_id;
}
