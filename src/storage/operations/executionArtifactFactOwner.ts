import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	type ArtifactLinkOwner,
	linkNormalizedArtifactInTx,
	linkAcceptedUserInputArtifactInTx,
} from "./artifactLinkFactOwner";
import { getArtifactSync, persistArtifactRecordForNormalizedOwnerInTx } from "./artifactStore";
import { notifyAgentSpawnNoticeReady } from "../agents/agentSpawnNoticeSignal";
import { assertNormalizedArtifactId } from "./artifactIdentityPolicy";
import { assertBoundNodeKindInTx } from "../graphs/boundGraphSnapshotPolicy";
import {
	insertOperationParent,
	terminalizeOperation,
	transitionOperationRunningInTx,
} from "./operationWriter";
import { insertEventInTx } from "../eventInsert";
import { shellNoticeSourceSql } from "../notices/runtimeNoticeSources";
import { encodeShellDiagnostics } from "../storagePolicy";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { newStorageId, nowIso, sha256Hex, stableJson } from "../utils";

export function startTypeScriptExecution(
	db: SessionDbHandle,
	input: {
		typescript_execution_id?: string;
		node_run_id: string;
		execution_kind?: "node" | "decision";
		input: JsonValue;
		created_at?: string;
	},
): { typescript_execution_id: string } {
	return db.transaction((tx) => startTypeScriptExecutionInTx(tx, input));
}

export function startTypeScriptExecutionInTx(
	tx: StorageTransaction,
	input: {
		typescript_execution_id?: string;
		node_run_id: string;
		execution_kind?: "node" | "decision";
		input: JsonValue;
		created_at?: string;
	},
): { typescript_execution_id: string } {
	const id = input.typescript_execution_id ?? newStorageId("typescript");
	const at = input.created_at ?? nowIso();
	assertBoundNodeKindInTx(
		tx,
		input.node_run_id,
		input.execution_kind === "decision" ? "DecisionNode" : "TypeScriptNode",
	);
	tx.sqlite
		.prepare(`
				INSERT INTO typescript_executions (
				  typescript_execution_id, node_run_id, input_json
				) VALUES (?, ?, ?)
			`)
		.run(id, input.node_run_id, stableJson(input.input));
	insertOperationParent(tx, id, "typescript", at);
	insertEventInTx(tx, {
		event_type: "operation.starting",
		operation_id: id,
		occurred_at: at,
		payload: {},
	});
	return { typescript_execution_id: id };
}

export function completeTypeScriptExecution(
	db: SessionDbHandle,
	input: {
		typescript_execution_id: string;
		outcome:
			| "success"
			| "failure"
			| "denied"
			| "invalid"
			| "cancelled"
			| "interrupted"
			| "unknown";
		result?: JsonValue;
		diagnostics?: JsonValue;
		terminal_at?: string;
	},
): void {
	db.transaction((tx) => completeTypeScriptExecutionInTx(tx, input));
}

/**
 * Composition primitive for a Graph scheduler owner that must commit the
 * TypeScript Operation, its validated variable writes, and its NodeResult as
 * one fact set.
 */
export function completeTypeScriptExecutionInTx(
	tx: StorageTransaction,
	input: {
		typescript_execution_id: string;
		outcome:
			| "success"
			| "failure"
			| "denied"
			| "invalid"
			| "cancelled"
			| "interrupted"
			| "unknown";
		result?: JsonValue;
		diagnostics?: JsonValue;
		/** A TypeScriptNode's variable writes (and SubgraphEnter unsets), in order; kept so a continued Run can restore them. */
		variable_writes?: readonly ({ name: string; value: JsonValue } | { name: string; unset: true })[];
		terminal_at?: string;
	},
): void {
	const at = input.terminal_at ?? nowIso();
	const changed = tx.sqlite
		.prepare(`
				UPDATE typescript_executions SET result_json=?, diagnostics_json=?, variable_writes_json=?
				WHERE typescript_execution_id=?
				  AND EXISTS (
				    SELECT 1 FROM operations o
				    JOIN node_runs n ON n.node_run_id=typescript_executions.node_run_id
				    JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
				    WHERE o.operation_id=typescript_executions.typescript_execution_id
				      AND o.operation_status NOT IN ('finished','crashed')
				      AND n.status NOT IN ('succeeded','failed','cancelled','interrupted')
				      AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
				  )
			`)
		.run(
			input.outcome === "success" ? stableJson(input.result ?? null) : null,
			input.outcome === "success"
				? input.diagnostics === undefined
					? null
					: stableJson(input.diagnostics)
				: stableJson(input.diagnostics ?? { code: input.outcome }),
			input.outcome === "success" && input.variable_writes
				? stableJson(
						input.variable_writes.map((write) =>
							"unset" in write
								? { name: write.name, unset: true }
								: { name: write.name, value: write.value },
						),
					)
				: null,
			input.typescript_execution_id,
		);
	requireOne(
		changed.changes,
		`typescript_completion_fenced: ${input.typescript_execution_id}`,
	);
	terminalizeOperation(tx, input.typescript_execution_id, input.outcome, at);
}

export function startManagedShell(
	db: SessionDbHandle,
	input: {
		process_ref: string;
		origin_tool_invocation_id: string;
		command: string;
		cwd?: string;
		shell?: string;
		created_at?: string;
	},
): { process_ref: string } {
	return db.transaction((tx) => startManagedShellInTx(tx, input));
}

export function startManagedShellInTx(
	tx: StorageTransaction,
	input: {
		process_ref: string;
		origin_tool_invocation_id: string;
		command: string;
		cwd?: string;
		shell?: string;
		created_at?: string;
	},
): { process_ref: string } {
	const at = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO shell_processes (
			  process_ref, origin_tool_invocation_id, command, cwd, shell
			) VALUES (?, ?, ?, ?, ?)
		`)
		.run(
			input.process_ref,
			input.origin_tool_invocation_id,
			input.command,
			input.cwd ?? null,
			input.shell ?? null,
		);
	insertOperationParent(tx, input.process_ref, "shell", at);
	insertEventInTx(tx, {
		event_type: "operation.starting",
		operation_id: input.process_ref,
		occurred_at: at,
		payload: {},
	});
	return { process_ref: input.process_ref };
}

export function markManagedShellRunning(
	db: SessionDbHandle,
	processRef: string,
	input: { readiness?: JsonValue; started_at?: string } = {},
): void {
	db.transaction((tx) => markManagedShellRunningInTx(tx, processRef, input));
}

export function markManagedShellRunningInTx(
	tx: StorageTransaction,
	processRef: string,
	input: { readiness?: JsonValue; started_at?: string } = {},
): void {
	if (input.readiness !== undefined) {
		const changed = tx.sqlite
			.prepare(`
				UPDATE shell_processes SET readiness_json=?
				WHERE process_ref=? AND EXISTS (
				  SELECT 1 FROM operations WHERE operation_id=?
				    AND operation_status NOT IN ('finished','crashed')
				)
			`)
			.run(stableJson(input.readiness), processRef, processRef);
		requireOne(changed.changes, `shell_readiness_fenced: ${processRef}`);
	}
	transitionOperationRunningInTx(tx, processRef, input.started_at ?? nowIso());
}

export function completeManagedShell(
	db: SessionDbHandle,
	input: {
		process_ref: string;
		outcome:
			| "success"
			| "failure"
			| "denied"
			| "invalid"
			| "cancelled"
			| "interrupted"
			| "unknown";
		exit_code?: number;
		signal?: string;
		timed_out?: boolean;
		diagnostics?: JsonValue;
		terminal_at?: string;
	},
): void {
	const settled = settleManagedShell(db, input);
	if (settled.kind === "already_terminal") {
		throw new Error(`shell_completion_fenced: ${input.process_ref}`);
	}
}

export type SettleManagedShellInput = {
	process_ref: string;
	outcome:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	exit_code?: number | null;
	signal?: string | null;
	timed_out?: boolean;
	stdout_bytes?: number;
	stderr_bytes?: number;
	stdout_truncated?: boolean;
	stderr_truncated?: boolean;
	stdout_tail?: string;
	stderr_tail?: string;
	diagnostics?: JsonValue;
	terminal_at?: string;
};

export const SHELL_TERMINAL_TAIL_MAX_BYTES = 64 * 1024;

export type SettleManagedShellResult =
	| { kind: "settled"; terminal_event_seq: number }
	| { kind: "already_terminal" };

/**
 * Atomically persists the final bounded output snapshot and closes the Shell
 * Operation. A callback that loses to Stop/session-close observes the durable
 * terminal fence and performs no write.
 */
export function settleManagedShell(
	db: SessionDbHandle,
	input: SettleManagedShellInput,
): SettleManagedShellResult {
	const transact = db.transactionImmediate
		? db.transactionImmediate.bind(db)
		: db.transaction.bind(db);
	return transact((tx) => settleManagedShellInTx(tx, input));
}

export function settleManagedShellInTx(
	tx: StorageTransaction,
	input: SettleManagedShellInput,
): SettleManagedShellResult {
	const diagnostics =
		input.diagnostics === undefined
			? input.outcome === "success"
				? null
				: encodeShellDiagnostics({ code: input.outcome })
			: encodeShellDiagnostics(input.diagnostics);
	assertManagedShellTerminalOutputBounds(input);
	const operation = tx.sqlite
		.prepare(`
			SELECT operation.operation_status FROM shell_processes shell
			JOIN operations operation ON operation.operation_id=shell.process_ref
			WHERE shell.process_ref=?
		`)
		.get(input.process_ref) as { operation_status: string } | undefined;
	if (!operation)
		throw new Error(`shell_process_missing: ${input.process_ref}`);
	if (
		operation.operation_status === "finished" ||
		operation.operation_status === "crashed"
	) {
		return { kind: "already_terminal" as const };
	}
	const at = input.terminal_at ?? nowIso();
	const processTerminalContent =
		input.outcome === "success" || input.outcome === "failure";
	const changed = tx.sqlite
		.prepare(`
			UPDATE shell_processes SET exit_code=?, signal=?, timed_out=?,
			  stdout_bytes=COALESCE(?, stdout_bytes),
			  stderr_bytes=COALESCE(?, stderr_bytes),
			  stdout_truncated=COALESCE(?, stdout_truncated),
			  stderr_truncated=COALESCE(?, stderr_truncated),
			  stdout_tail=COALESCE(?, stdout_tail),
			  stderr_tail=COALESCE(?, stderr_tail), diagnostics_json=?
			WHERE process_ref=?
		`)
		.run(
			processTerminalContent ? (input.exit_code ?? null) : null,
			processTerminalContent ? (input.signal ?? null) : null,
			processTerminalContent ? (input.timed_out ? 1 : 0) : null,
			input.stdout_bytes ?? null,
			input.stderr_bytes ?? null,
			input.stdout_truncated === undefined
				? null
				: input.stdout_truncated
					? 1
					: 0,
			input.stderr_truncated === undefined
				? null
				: input.stderr_truncated
					? 1
					: 0,
			input.stdout_tail ?? null,
			input.stderr_tail ?? null,
			diagnostics,
			input.process_ref,
		);
	requireOne(changed.changes, `shell_completion_fenced: ${input.process_ref}`);
	terminalizeOperation(tx, input.process_ref, input.outcome, at);
	const terminal = tx.sqlite
		.prepare(`
			SELECT MAX(event_seq) AS event_seq FROM events
			WHERE operation_id=? AND event_type='operation.terminal'
		`)
		.get(input.process_ref) as { event_seq: number | null };
	if (terminal.event_seq === null) {
		throw new Error(`shell_terminal_event_missing: ${input.process_ref}`);
	}
	// A background command of Captain, or of a named Teammate outside a graph node, is told when it ends. Every writer that ends it (the process closing,
	// a Stop on the page, a Session or Flow cleanup, a loss found at start-up) goes through here: signal after the commit so the
	// notice is handed over, or a foreground graph.run wait looks again. A hint only; listeners re-read the durable facts.
	if (tx.registerTransactionHooks && tx.sqlite.prepare(`SELECT 1 FROM shell_processes process
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		WHERE process.process_ref=? AND ${shellNoticeSourceSql({ tool: "tool", callItem: "call_item", callerTurn: "caller", callerActor: "caller_actor" })}`).get(input.process_ref)) {
		tx.registerTransactionHooks({ after_commit: () => notifyAgentSpawnNoticeReady(tx) });
	}
	return { kind: "settled", terminal_event_seq: terminal.event_seq };
}

function assertManagedShellTerminalOutputBounds(
	input: Pick<
		SettleManagedShellInput,
		| "stdout_bytes"
		| "stderr_bytes"
		| "stdout_tail"
		| "stderr_tail"
	>,
): void {
	for (const [stream, bytes, tail] of [
		["stdout", input.stdout_bytes, input.stdout_tail],
		["stderr", input.stderr_bytes, input.stderr_tail],
	] as const) {
		if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) {
			throw new Error(`shell_${stream}_bytes_invalid`);
		}
		if (
			tail !== undefined &&
			new TextEncoder().encode(tail).byteLength > SHELL_TERMINAL_TAIL_MAX_BYTES
		) {
			throw new Error(`shell_${stream}_tail_too_large`);
		}
	}
}

export type PublishArtifactInput = {
	artifact_id?: string;
	artifact_kind: string;
	mime: string;
	bytes?: Uint8Array;
	file?: {
		storage_path: string;
		expected_sha256?: string;
		expected_size?: number;
	};
	storage_preference?: "inline" | "file";
	created_at?: string;
	links?: Array<ArtifactLinkOwner & { role: string; ordinal: number }>;
};

export function publishArtifact(
	db: SessionDbHandle,
	input: PublishArtifactInput,
): { artifact_id: string; sha256: string; size_bytes: number } {
	return db.transactionImmediate
		? db.transactionImmediate((tx) => publishArtifactInTx(tx, input))
		: db.transaction((tx) => publishArtifactInTx(tx, input));
}

export function publishArtifactInTx(
	tx: StorageTransaction,
	input: PublishArtifactInput,
): { artifact_id: string; sha256: string; size_bytes: number } {
	if (!input.links || input.links.length === 0) {
		throw new Error("Artifact publication requires at least one normalized owner link.");
	}
	const artifact = publishArtifactRecordInTx(tx, input);
	for (const link of input.links) linkNormalizedArtifactInTx(tx, artifact.artifact_id, link);
	return artifact;
}

/** Command admission's producer-null Item composition; never publishes an orphan. */
export function publishAcceptedInputArtifactInTx(
	tx: StorageTransaction,
	input: Omit<PublishArtifactInput, "links"> & { prepared?: import("./preparedArtifactFile").PreparedArtifactFile },
	owner: { conversation_item_id: string; command_id: string; ordinal: number },
): { artifact_id: string; sha256: string; size_bytes: number } {
	if (input.prepared) {
		if (input.file || input.bytes || !input.artifact_id || input.artifact_kind !== "user_input_file")
			throw new Error("Invalid prepared attachment.");
		const artifact = persistArtifactRecordForNormalizedOwnerInTx(tx, {
			artifact_id: input.artifact_id, artifact_kind: input.artifact_kind, mime: input.mime, created_at: input.created_at,
		}, input.prepared);
		publishPreparedArtifactRecordInTx(tx, artifact.artifact_id);
		linkAcceptedUserInputArtifactInTx(tx, artifact.artifact_id, { ...owner, role: "attachment" });
		return { artifact_id: artifact.artifact_id, size_bytes: artifact.size_bytes, sha256: artifact.sha256 };
	}
	const artifact = publishArtifactRecordInTx(tx, { ...input, storage_preference: "file" });
	linkAcceptedUserInputArtifactInTx(tx, artifact.artifact_id, { ...owner, role: "attachment" });
	return artifact;
}

export function publishArtifactRecordInTx(
	tx: StorageTransaction,
	input: PublishArtifactInput,
): { artifact_id: string; sha256: string; size_bytes: number } {
	if (input.artifact_id !== undefined) {
		assertNormalizedArtifactId(input.artifact_id);
	}
	if ((input.bytes === undefined) === (input.file === undefined)) {
		throw new Error("Artifact requires exactly one inline or file source.");
	}
	const at = input.created_at ?? nowIso();
	let bytes: Uint8Array;
	if (input.file) {
		const sourcePath = assertSafeArtifactFile(tx, input.file.storage_path);
		bytes = readFileSync(sourcePath);
		if (
			input.file.expected_size !== undefined &&
			input.file.expected_size !== bytes.byteLength
		) {
			throw new Error("Artifact file size changed before publication.");
		}
	} else {
		bytes = input.bytes as Uint8Array;
	}
	const sha256 = sha256Hex(bytes);
	if (input.file?.expected_sha256 && input.file.expected_sha256 !== sha256) {
		throw new Error("Artifact file checksum changed before publication.");
	}
	const existing = input.artifact_id
		? (tx.sqlite
				.prepare("SELECT artifact_id FROM artifacts WHERE artifact_id=?")
				.get(input.artifact_id) as { artifact_id: string } | undefined)
		: undefined;
	const artifact = persistArtifactRecordForNormalizedOwnerInTx(tx, {
		artifact_id: input.artifact_id,
		artifact_kind: input.artifact_kind,
		mime: input.mime,
		bytes,
		storage_preference: input.file ? "file" : input.storage_preference,
		// A repeated publication may be attaching an existing explicit identity to
		// another normalized owner at a later wall-clock instant. The Artifact keeps
		// its original publication time; only a newly inserted row owns `at`.
		created_at: existing ? undefined : at,
	});
	if (!existing) {
		appendArtifactPublishedEventInTx(tx, {
			artifact_id: artifact.artifact_id,
			artifact_kind: input.artifact_kind,
			size_bytes: bytes.byteLength,
			occurred_at: at,
		});
	}
	return {
		artifact_id: artifact.artifact_id,
		sha256: artifact.sha256,
		size_bytes: artifact.size_bytes,
	};
}

/**
 * Storage-internal: publishes an Artifact row a normalized owner already wrote
 * (an oversized ToolResult body) in the transaction that appends its owner.
 * The Event takes kind, size and time from the row; the bytes are not rewritten.
 */
export function publishPreparedArtifactRecordInTx(
	tx: StorageTransaction,
	artifactId: string,
): void {
	const artifact = getArtifactSync(tx, artifactId);
	if (!artifact) {
		throw new Error(`Artifact publication references missing Artifact ${artifactId}.`);
	}
	const published = tx.sqlite
		.prepare(
			"SELECT 1 FROM events WHERE event_type='artifact.published' AND subject_kind='artifact' AND subject_id=? LIMIT 1",
		)
		.get(artifactId);
	if (published) throw new Error(`Artifact ${artifactId} is already published.`);
	appendArtifactPublishedEventInTx(tx, {
		artifact_id: artifact.artifact_id,
		artifact_kind: artifact.artifact_kind,
		size_bytes: artifact.size_bytes,
		occurred_at: artifact.created_at,
	});
}

/** The one writer of `artifact.published`; the fact reader checks every field against the row. */
function appendArtifactPublishedEventInTx(
	tx: StorageTransaction,
	input: {
		artifact_id: string;
		artifact_kind: string;
		size_bytes: number;
		occurred_at: string;
	},
): void {
	insertEventInTx(tx, {
		event_type: "artifact.published",
		subject_kind: "artifact",
		subject_id: input.artifact_id,
		occurred_at: input.occurred_at,
		payload: {
			artifact_kind: input.artifact_kind,
			size_bytes: input.size_bytes,
		},
	});
}

function assertSafeArtifactFile(
	tx: StorageTransaction,
	storagePath: string,
): string {
	if (!isAbsolute(storagePath))
		throw new Error("Artifact file path must be absolute.");
	const absolute = resolve(storagePath);
	const projectRoot = resolve(tx.session.project_root);
	const relativePath = relative(projectRoot, absolute);
	if (
		relativePath === "" ||
		relativePath.startsWith("..") ||
		isAbsolute(relativePath)
	) {
		throw new Error(
			"Artifact file path must be a file below the project root.",
		);
	}
	const stat = lstatSync(absolute);
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("Artifact file must be a regular non-symlink file.");
	}
	return absolute;
}

function requireOne(changes: number, message: string): void {
	if (changes !== 1) throw new Error(message);
}
