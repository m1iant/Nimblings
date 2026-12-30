import { nodeArtifactIdsInTx, prepareNodeOutputFiles } from "./nodeArtifacts";
import {
	createGuardRechecksForPublishedResultInTx,
} from "./guardRepairWriter";
import {
	stageNodeResultArtifactLinkInTx,
} from "../operations/artifactLinkFactOwner";
import {
	assertBoundFlowRunVariableWriteInTx,
	assertBoundOutputEmissionInTx,
} from "../graphs/boundGraphSnapshotPolicy";
import {
	insertEventInTx,
} from "../eventInsert";
import type {
	JsonValue,
} from "../../core";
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
	graphExecutionImmediate,
} from "../writeChecks";
import {
	completeTypeScriptExecutionInTx,
} from "../operations/executionArtifactFactOwner";
import {
	terminalizeNodeInTx,
} from "./nodeRunWriter";
import {
	type RecordGuardFactsInput,
	recordGuardFactsInTx,
} from "./guardCheckWriter";

export type GraphFlowFactOwnerFailurePoint =
	| "after_node_result_artifact_link";

let graphFlowFailureInjector:
	| ((point: GraphFlowFactOwnerFailurePoint) => void)
	| null = null;

export function setGraphFlowFactOwnerFailureInjectorForTesting(
	injector: ((point: GraphFlowFactOwnerFailurePoint) => void) | null,
): void {
	graphFlowFailureInjector = injector;
}

export type PublishNodeResultInput = {
	node_result_id?: string;
	node_run_id: string;
	value:
		| { kind: "text"; text: string }
		| { kind: "json"; value: JsonValue }
		| { kind: "artifact"; artifact_id: string };
	artifact_links?: readonly {
		artifact_id: string;
		role: "attachment" | "evidence";
		ordinal: number;
	}[];
	output_node_run_id?: string;
	source_node_result_id?: string;
	created_at?: string;
};

export function publishNodeResult(
	db: SessionDbHandle,
	input: PublishNodeResultInput,
): { node_result_id: string } {
	prepareNodeOutputFiles(db, input.node_run_id);
	return graphFlowFactImmediate(db, (tx) => publishNodeResultInTx(tx, input));
}

export function publishNodeResultInTx(
	tx: StorageTransaction,
	input: PublishNodeResultInput,
): { node_result_id: string } {
	const createdAt = input.created_at ?? nowIso();
	const nodeResultId = input.node_result_id ?? newStorageId("result");
	if (input.output_node_run_id) {
		assertBoundOutputEmissionInTx(tx, {
			output_node_run_id: input.output_node_run_id,
			producer_node_run_id: input.node_run_id,
			source_node_result_id:
				input.source_node_result_id &&
				input.source_node_result_id !== nodeResultId
					? input.source_node_result_id
					: undefined,
		});
	}
	const artifactLinks = [
		...(input.value.kind === "artifact"
			? [
					{
						artifact_id: input.value.artifact_id,
						role: "result" as const,
						ordinal: 0,
					},
				]
			: []),
		...(input.artifact_links ?? []),
	];
	const ids = nodeArtifactIdsInTx(tx, input.node_run_id, createdAt);
	let ordinal = 0;
	for (const link of artifactLinks) {
		ids.delete(link.artifact_id);
		if (link.role === "attachment")
			ordinal = Math.max(ordinal, link.ordinal + 1);
	}
	for (const artifact_id of ids)
		artifactLinks.push({ artifact_id, role: "attachment", ordinal: ordinal++ });
	const artifactSlots = new Set<string>();
	for (const link of artifactLinks) {
		const slot = `${link.role}:${link.ordinal}`;
		if (artifactSlots.has(slot)) {
			throw new Error(`node_result_artifact_slot_duplicate: ${slot}`);
		}
		artifactSlots.add(slot);
		stageNodeResultArtifactLinkInTx(tx, link.artifact_id, {
			node_result_id: nodeResultId,
			node_run_id: input.node_run_id,
			role: link.role,
			ordinal: link.ordinal,
		});
	}
	if (artifactLinks.length > 0) {
		graphFlowFailureInjector?.("after_node_result_artifact_link");
	}
	const terminalized = tx.sqlite
		.prepare(`
			UPDATE node_runs SET status = 'succeeded', error_json = NULL, terminal_at = ?
			WHERE node_run_id = ?
			  AND status IN ('running','waiting_input','waiting_agent','waiting_tool')
			  AND EXISTS (
			    SELECT 1 FROM flow_runs f
			    WHERE f.flow_run_id = node_runs.flow_run_id
			      AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  )
		`)
		.run(createdAt, input.node_run_id);
	requireOne(terminalized.changes, `node_result_fenced: ${input.node_run_id}`);
	tx.sqlite
		.prepare(`
			INSERT INTO node_results (
			  node_result_id, node_run_id, value_kind, text_body, json_body, created_at
			) VALUES (?, ?, ?, ?, ?, ?)
		`)
		.run(
			nodeResultId,
			input.node_run_id,
			input.value.kind,
			input.value.kind === "text" ? input.value.text : null,
			input.value.kind === "json" ? stableJson(input.value.value) : null,
			createdAt,
		);
	const published = insertEventInTx(tx, {
		event_type: "node_result.published",
		subject_kind: "node_result",
		subject_id: nodeResultId,
		occurred_at: createdAt,
		payload: { node_run_id: input.node_run_id },
	});
	insertEventInTx(tx, {
		event_type: "node_run.terminal",
		subject_kind: "node_run",
		subject_id: input.node_run_id,
		occurred_at: createdAt,
		payload: { status: "succeeded" },
	});
	createGuardRechecksForPublishedResultInTx(tx,{node_run_id:input.node_run_id,node_result_id:nodeResultId,event_seq:published.event_seq,created_at:createdAt});
	if (input.output_node_run_id) {
		const sourceId = input.source_node_result_id ?? nodeResultId;
		tx.sqlite
			.prepare(`
				INSERT INTO output_node_emissions (
				  output_node_run_id, source_node_result_id, created_at
				) VALUES (?, ?, ?)
			`)
			.run(input.output_node_run_id, sourceId, createdAt);
		insertEventInTx(tx, {
			event_type: "output_node_emission.published",
			subject_kind: "output_node_emission",
			subject_id: input.output_node_run_id,
			occurred_at: createdAt,
			payload: { source_node_result_id: sourceId },
		});
	}
	return { node_result_id: nodeResultId };
}

export function writeFlowRunVariable(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		variable_name: string;
		is_set: boolean;
		value?: JsonValue;
		node_run_id: string;
	},
): void {
	graphFlowFactImmediate(db, (tx) => {
		assertBoundFlowRunVariableWriteInTx(tx, input);
		const owner = tx.sqlite
			.prepare(`
				SELECT 1 FROM node_runs n JOIN flow_runs f ON f.flow_run_id = n.flow_run_id
				WHERE n.node_run_id = ? AND n.flow_run_id = ?
				  AND n.status IN ('running','waiting_input','waiting_agent','waiting_tool')
				  AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
			`)
			.get(input.node_run_id, input.flow_run_id);
		if (!owner) throw new Error(`flow_variable_fenced: ${input.variable_name}`);
		tx.sqlite
			.prepare(`
				INSERT INTO flow_variables (flow_run_id, variable_name, is_set, value_json)
				VALUES (?, ?, ?, ?)
				ON CONFLICT (flow_run_id, variable_name) DO UPDATE SET
				  is_set = excluded.is_set, value_json = excluded.value_json
			`)
			.run(
				input.flow_run_id,
				input.variable_name,
				input.is_set ? 1 : 0,
				input.is_set ? stableJson(input.value ?? null) : null,
			);
	});
}

export function completeTypeScriptNode(
	db: SessionDbHandle,
	input: {
		typescript_execution_id: string;
		flow_run_id: string;
		node_run_id: string;
		result_text: string;
		/** Stores the result as this JSON value (a fork's shares by branch or lossless subgraph return) instead of as text. */
		result_value?: JsonValue;
		variable_writes: readonly { name: string; value: JsonValue }[];
		/** Scoped subgraph variables explicitly cleared on visit entry (`variable_scope: "visit"`). */
		variable_unsets?: readonly string[];
		diagnostics?: JsonValue;
		node_result_id?: string;
		terminal_at?: string;
		record_guard_facts?: (tx: StorageTransaction, at: string) => void;
	},
): { node_result_id: string } {
	return graphExecutionImmediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		input.record_guard_facts?.(tx, at);
		const recordedWrites: Array<{ name: string; value: JsonValue } | { name: string; unset: true }> = [
			...(input.variable_unsets ?? []).map((name) => ({ name, unset: true as const })),
			...input.variable_writes,
		];
		completeTypeScriptExecutionInTx(tx, {
			typescript_execution_id: input.typescript_execution_id,
			outcome: "success",
			result: input.result_text,
			diagnostics: input.diagnostics,
			variable_writes: recordedWrites,
			terminal_at: at,
		});
		const assertOwner = (variableName: string) => {
			const owner = tx.sqlite
				.prepare(`
					SELECT 1 FROM node_runs node JOIN flow_runs flow
					  ON flow.flow_run_id=node.flow_run_id
					WHERE node.node_run_id=? AND node.flow_run_id=?
					  AND node.status='running' AND flow.status='running'
				`)
				.get(input.node_run_id, input.flow_run_id);
			if (!owner) throw new Error(`flow_variable_fenced: ${variableName}`);
		};
		for (const unsetName of input.variable_unsets ?? []) {
			assertOwner(unsetName);
			assertBoundFlowRunVariableWriteInTx(tx, {
				flow_run_id: input.flow_run_id,
				variable_name: unsetName,
				is_set: false,
			});
			tx.sqlite
				.prepare(`
					INSERT INTO flow_variables (
					  flow_run_id, variable_name, is_set, value_json
					) VALUES (?, ?, 0, NULL)
					ON CONFLICT (flow_run_id, variable_name) DO UPDATE SET
					  is_set=0, value_json=NULL
				`)
				.run(input.flow_run_id, unsetName);
		}
		for (const write of input.variable_writes) {
			assertOwner(write.name);
			assertBoundFlowRunVariableWriteInTx(tx, {
				flow_run_id: input.flow_run_id,
				variable_name: write.name,
				is_set: true,
				value: write.value,
			});
			tx.sqlite
				.prepare(`
					INSERT INTO flow_variables (
					  flow_run_id, variable_name, is_set, value_json
					) VALUES (?, ?, 1, ?)
					ON CONFLICT (flow_run_id, variable_name) DO UPDATE SET
					  is_set=1, value_json=excluded.value_json
				`)
				.run(input.flow_run_id, write.name, stableJson(write.value));
		}
		return publishNodeResultInTx(tx, {
			node_result_id: input.node_result_id,
			node_run_id: input.node_run_id,
			value: input.result_value === undefined
				? { kind: "text", text: input.result_text }
				: { kind: "json", value: input.result_value },
			created_at: at,
		});
	});
}

/** Commits a Decision TypeScript Operation and its exact selected-edge fact. */
export function completeDecisionNode(
	db: SessionDbHandle,
	input: {
		typescript_execution_id: string;
		node_run_id: string;
		decision_value: string | boolean;
		selected_edge_id: string;
		/** The result the Decision received, handed unchanged to the chosen branch. */
		handoff_result_id?: string;
		diagnostics?: JsonValue;
		node_result_id?: string;
		terminal_at?: string;
		record_guard_facts?: (tx: StorageTransaction, at: string) => void;
	},
): { node_result_id: string } {
	return graphExecutionImmediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		input.record_guard_facts?.(tx, at);
		const result = {
			decision_value: input.decision_value,
			selected_edge_id: input.selected_edge_id,
			...(input.handoff_result_id ? { handoff_result_id: input.handoff_result_id } : {}),
		};
		completeTypeScriptExecutionInTx(tx, {
			typescript_execution_id: input.typescript_execution_id,
			outcome: "success",
			result,
			diagnostics: input.diagnostics,
			terminal_at: at,
		});
		return publishNodeResultInTx(tx, {
			node_result_id: input.node_result_id,
			node_run_id: input.node_run_id,
			value: { kind: "json", value: result },
			created_at: at,
		});
	});
}

/** Atomically settles a failed TypeScript Operation and its exact NodeRun. */
export function failTypeScriptNode(
	db: SessionDbHandle,
	input: {
		typescript_execution_id: string;
		node_run_id: string;
		outcome:
			| "failure"
			| "denied"
			| "invalid"
			| "cancelled"
			| "interrupted"
			| "unknown";
		diagnostics: JsonValue;
		terminal_at?: string;
		record_guard_facts?: (tx: StorageTransaction, at: string) => void;
	},
): void {
	graphExecutionImmediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		input.record_guard_facts?.(tx, at);
		completeTypeScriptExecutionInTx(tx, {
			typescript_execution_id: input.typescript_execution_id,
			outcome: input.outcome,
			diagnostics: input.diagnostics,
			terminal_at: at,
		});
		const diagnosticItems = Array.isArray(input.diagnostics)
			? input.diagnostics
			: [input.diagnostics];
		const messages = diagnosticItems.flatMap((item) =>
			item &&
			typeof item === "object" &&
			!Array.isArray(item) &&
			typeof item.message === "string"
				? [item.message]
				: typeof item === "string"
					? [item]
					: [],
		);
		terminalizeNodeInTx(
			tx,
			input.node_run_id,
			"failed",
			{
				...(input.diagnostics &&
				typeof input.diagnostics === "object" &&
				!Array.isArray(input.diagnostics)
					? input.diagnostics
					: {}),
				message: messages.join("\n") || "TypeScript node execution failed.",
				diagnostics: input.diagnostics,
			},
			at,
		);
	});
}

/**
 * Owns the post-external-operation boundary for direct ToolNode/ShellNode
 * nodes. The immutable OutputGuard fact and either the accepted NodeResult or
 * failed NodeRun commit together, after the successful external Operation has
 * already become durable.
 */
export function settleGuardedDirectNode(
	db: SessionDbHandle,
	input: {
		node_run_id: string;
		guard_fact?: RecordGuardFactsInput;
		disposition:
			| {
					kind: "accepted";
					value: Parameters<typeof publishNodeResultInTx>[1]["value"];
					node_result_id?: string;
			  }
			| { kind: "guard_rejected"; error: JsonValue };
		terminal_at?: string;
	},
): { node_result_id?: string } {
	return graphExecutionImmediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		if (input.guard_fact) {
			recordGuardFactsInTx(tx, { ...input.guard_fact, created_at: at });
		}
		if (input.disposition.kind === "guard_rejected") {
			terminalizeNodeInTx(
				tx,
				input.node_run_id,
				"failed",
				input.disposition.error,
				at,
			);
			return {};
		}
		return publishNodeResultInTx(tx, {
			node_result_id: input.disposition.node_result_id,
			node_run_id: input.node_run_id,
			value: input.disposition.value,
			created_at: at,
		});
	});
}

/** OutputNode consumes, but never copies, its same-Flow producer result. */
export function publishOutputNode(
	db: SessionDbHandle,
	input: {
		output_node_run_id: string;
		producer_node_run_id: string;
		source_node_result_id: string;
		created_at?: string;
	},
): void {
	graphExecutionImmediate(db, (tx) => {
		const at = input.created_at ?? nowIso();
		assertBoundOutputEmissionInTx(tx, input);
		const changed = tx.sqlite
			.prepare(`
				UPDATE node_runs SET status='succeeded', error_json=NULL, terminal_at=?
				WHERE node_run_id=? AND status='running'
				  AND EXISTS (
				    SELECT 1 FROM flow_runs flow
				    WHERE flow.flow_run_id=node_runs.flow_run_id
				      AND flow.status='running'
				  )
			`)
			.run(at, input.output_node_run_id);
		requireOne(
			changed.changes,
			`output_node_fenced: ${input.output_node_run_id}`,
		);
		tx.sqlite
			.prepare(`
				INSERT INTO output_node_emissions (
				  output_node_run_id, source_node_result_id, created_at
				) VALUES (?, ?, ?)
			`)
			.run(input.output_node_run_id, input.source_node_result_id, at);
		insertEventInTx(tx, {
			event_type: "output_node_emission.published",
			subject_kind: "output_node_emission",
			subject_id: input.output_node_run_id,
			occurred_at: at,
			payload: { source_node_result_id: input.source_node_result_id },
		});
		insertEventInTx(tx, {
			event_type: "node_run.terminal",
			subject_kind: "node_run",
			subject_id: input.output_node_run_id,
			occurred_at: at,
			payload: { status: "succeeded" },
		});
	});
}
