import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
	type ShellProcessDetailFact,
	type ModelCallRow,
	type SessionDbHandle,
	type ToolInvocationRow,
	materializeModelResponseSync,
	readModelCallSync,
	readShellProcess,
	readToolInvocationSync,
} from "../../../storage";
import { sortedJsonStringify } from "../../support/builders/graph/sortedJson";
import type { JsonValue } from "../../support/types";
import type { ScenarioTranscript } from "./scenarioRecorder";

export type NormalizedModelCallEvidence = {
	model_call_id: string;
	operation_id: string;
	provider_id: string;
	model_id: string;
	operation_status: string;
	outcome?: string;
	request_hash?: string;
	response_first_item_id?: string;
	response_hash?: string;
	raw_error_ref?: string;
	usage_json?: JsonValue;
	stop_reason?: string;
	output_contract_validation?: JsonValue;
	flow_run_id?: string;
	graph_node_id?: string;
	created_event_seq: number;
	last_event_seq: number;
};

export type NormalizedToolInvocationEvidence = {
	tool_invocation_id: string;
	operation_id: string;
	/** Current registry metadata is not snapshotted in Session storage. */
	tool_kind?: string;
	tool_id: string;
	/** Present only when a current fact owner can derive the surface exactly. */
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	source_tool_call_item_id?: string;
	result_item_id?: string;
	artifact_ids?: JsonValue;
	flow_run_id?: string;
	graph_node_id?: string;
	source_model_call_id?: string;
	created_event_seq: number;
	last_event_seq: number;
};

export type NormalizedShellProcessEvidence = {
	process_ref: string;
	origin_tool_invocation_id: string;
	operation_id: string;
	operation_status: ShellProcessDetailFact["operation"]["operation_status"];
	outcome?: string;
	command: string;
	cwd?: string;
	shell?: string;
	readiness?: JsonValue;
	terminal?: ShellProcessDetailFact["terminal"];
	stdout_bytes?: number;
	stderr_bytes?: number;
	stdout_truncated?: boolean;
	stderr_truncated?: boolean;
	stdout_tail?: string;
	stderr_tail?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type NormalizedWorkspaceArtifactEvidence = {
	path: string;
	exists: boolean;
	size_bytes?: number;
	sha256?: string;
	preview_text?: string;
	preview_truncated?: boolean;
};

export type NormalizedReplayEvidence = {
	append_label: string;
	replay_label: string;
	ok: boolean;
	latest_event_seq?: number;
};

export type ScenarioEvidenceBundle = {
	schema_version: 1;
	scenario_id: string;
	transcript?: ScenarioTranscript;
	records: {
		model_calls: NormalizedModelCallEvidence[];
		tool_invocations: NormalizedToolInvocationEvidence[];
		shell_processes: NormalizedShellProcessEvidence[];
		workspace_artifacts: NormalizedWorkspaceArtifactEvidence[];
		replay_checks: NormalizedReplayEvidence[];
	};
};

export type ScenarioEvidenceCaptureInput = {
	scenario_id: string;
	db?: SessionDbHandle;
	project_root: string;
	max_preview_chars?: number;
	normalizations?: Record<string, string>;
};

export type ScenarioEvidenceCapture = {
	captureModelCall(modelCallId: string): Promise<NormalizedModelCallEvidence>;
	captureToolInvocation(
		toolInvocationId: string,
	): Promise<NormalizedToolInvocationEvidence>;
	captureShellProcess(
		processRef: string,
	): Promise<NormalizedShellProcessEvidence>;
	captureWorkspaceArtifact(path: string): NormalizedWorkspaceArtifactEvidence;
	bundle(transcript?: ScenarioTranscript): ScenarioEvidenceBundle;
};

export function createScenarioEvidenceCapture(
	input: ScenarioEvidenceCaptureInput,
): ScenarioEvidenceCapture {
	const projectRoot = resolve(input.project_root);
	const maxPreviewChars = input.max_preview_chars ?? 240;
	const records: ScenarioEvidenceBundle["records"] = {
		model_calls: [],
		tool_invocations: [],
		shell_processes: [],
		workspace_artifacts: [],
		replay_checks: [],
	};
	const normalizeText = (value: string): string => {
		let normalized = value.replaceAll(projectRoot, "<workspace>");
		for (const [from, to] of Object.entries(input.normalizations ?? {})) {
			normalized = normalized.replaceAll(from, to);
		}
		return normalized;
	};

	return {
		async captureModelCall(modelCallId) {
			const row = await readRequiredModelCall(input.db, modelCallId);
			const responseEvidence = await readModelCallResponseEvidence(
				input.db,
				row,
			);
			const evidence = normalizeModelCallEvidence(row, {
				...responseEvidence,
			});
			records.model_calls.push(evidence);
			return evidence;
		},
		async captureToolInvocation(toolInvocationId) {
			const row = await readRequiredToolInvocation(input.db, toolInvocationId);
			const evidence = normalizeToolInvocation(row);
			records.tool_invocations.push(evidence);
			return evidence;
		},
		async captureShellProcess(processRef) {
			const row = await readRequiredShellProcess(input.db, processRef);
			const evidence = normalizeShellProcess(
				row,
				normalizeText,
				maxPreviewChars,
			);
			records.shell_processes.push(evidence);
			return evidence;
		},
		captureWorkspaceArtifact(path) {
			const artifactPath = resolveWorkspacePath(projectRoot, path);
			const relativePath = normalizeText(relative(projectRoot, artifactPath));
			if (!existsSync(artifactPath)) {
				const missing = { path: relativePath, exists: false };
				records.workspace_artifacts.push(missing);
				return missing;
			}
			const stat = statSync(artifactPath);
			if (!stat.isFile()) {
				const nonFile = {
					path: relativePath,
					exists: true,
					size_bytes: stat.size,
				};
				records.workspace_artifacts.push(nonFile);
				return nonFile;
			}
			const content = readFileSync(artifactPath);
			const text = content.toString("utf8");
			const preview = normalizeText(text.slice(0, maxPreviewChars));
			const evidence = {
				path: relativePath,
				exists: true,
				size_bytes: stat.size,
				sha256: createHash("sha256").update(content).digest("hex"),
				preview_text: preview,
				preview_truncated: text.length > maxPreviewChars,
			};
			records.workspace_artifacts.push(evidence);
			return evidence;
		},
		bundle(transcript) {
			return {
				schema_version: 1,
				scenario_id: input.scenario_id,
				transcript,
				records: JSON.parse(JSON.stringify(records)) as typeof records,
			};
		},
	};
}

export function normalizeModelCallEvidence(
	row: ModelCallRow,
	responseEvidence: {
		output_contract_validation?: JsonValue;
		request_hash?: string;
		response_hash?: string;
	} = {},
): NormalizedModelCallEvidence {
	return omitUndefined({
		model_call_id: row.model_call_id,
		operation_id: row.operation_id,
		provider_id: row.provider_id,
		model_id: row.model_id,
		operation_status: row.operation_status,
		outcome: row.outcome,
		response_first_item_id: row.response_first_item_id,
		request_hash: responseEvidence.request_hash,
		response_hash: responseEvidence.response_hash,
		raw_error_ref: modelCallRawErrorRef(row),
		usage_json: row.usage_json,
		stop_reason: row.stop_reason,
		output_contract_validation: responseEvidence.output_contract_validation,
		flow_run_id: row.flow_run_id,
		graph_node_id: row.graph_node_id,
		created_event_seq: row.created_event_seq,
		last_event_seq: row.last_event_seq,
	});
}

async function readModelCallResponseEvidence(
	db: SessionDbHandle | undefined,
	row: ModelCallRow,
): Promise<{ output_contract_validation?: JsonValue; response_hash?: string }> {
	if (!db || !row.response_first_item_id) return {};
	const response = materializeModelResponseSync(db, row.model_call_id);
	return response ? { response_hash: hashSortedJson(response) } : {};
}

export function modelCallRawErrorRef(
	row: Pick<ModelCallRow, "error_json">,
): string | undefined {
	const error = row.error_json;
	if (!error || typeof error !== "object" || Array.isArray(error)) {
		return undefined;
	}
	const rawErrorRef = error.raw_error_ref;
	return typeof rawErrorRef === "string" && rawErrorRef.trim()
		? rawErrorRef
		: undefined;
}

function hashSortedJson(value: unknown): string {
	return createHash("sha256")
		.update(sortedJsonStringify(value))
		.digest("hex");
}

function normalizeToolInvocation(
	row: ToolInvocationRow,
): NormalizedToolInvocationEvidence {
	const requireEventSequence = (
		field: "created_event_seq" | "last_event_seq",
		value: number | undefined,
	): number => {
		if (!Number.isInteger(value) || (value ?? 0) <= 0) {
			throw new Error(
				`${origin} ToolInvocation ${row.tool_invocation_id} has no normalized ${field} evidence.`,
			);
		}
		return value as number;
	};
	return omitUndefined({
		tool_invocation_id: row.tool_invocation_id,
		operation_id: row.operation_id,
		tool_kind: row.tool_kind,
		tool_id: row.tool_id,
		invocation_surface: row.invocation_surface,
		operation_status: row.operation_status,
		outcome: row.outcome,
		source_tool_call_item_id: row.source_tool_call_item_id,
		result_item_id: row.result_item_id,
		artifact_ids: row.artifact_ids,
		flow_run_id: row.flow_run_id,
		graph_node_id: row.graph_node_id,
		source_model_call_id: row.source_model_call_id,
		created_event_seq: requireEventSequence(
			"created_event_seq",
			row.created_event_seq,
		),
		last_event_seq: requireEventSequence(
			"last_event_seq",
			row.last_event_seq,
		),
	});
}

function normalizeShellProcess(
	row: ShellProcessDetailFact,
	normalizeText: (value: string) => string,
	maxPreviewChars: number,
): NormalizedShellProcessEvidence {
	return omitUndefined({
		process_ref: row.process_ref,
		origin_tool_invocation_id: row.origin_tool_invocation_id,
		operation_id: row.operation.operation_id,
		operation_status: row.operation.operation_status,
		outcome: row.operation.outcome,
		command: normalizeText(row.command),
		cwd: row.cwd ? normalizeText(row.cwd) : undefined,
		shell: row.shell ? normalizeText(row.shell) : undefined,
		readiness: normalizeJson(row.readiness_json, normalizeText),
		terminal: row.terminal,
		stdout_bytes: row.stdout?.bytes,
		stderr_bytes: row.stderr?.bytes,
		stdout_truncated: row.stdout?.truncated,
		stderr_truncated: row.stderr?.truncated,
		stdout_tail: row.stdout?.tail
			? normalizeText(row.stdout.tail.slice(0, maxPreviewChars))
			: undefined,
		stderr_tail: row.stderr?.tail
			? normalizeText(row.stderr.tail.slice(0, maxPreviewChars))
			: undefined,
		created_at: row.operation.created_at,
		updated_at: row.operation.updated_at,
		terminal_at: row.operation.terminal_at,
	});
}

async function readRequiredModelCall(
	db: SessionDbHandle | undefined,
	modelCallId: string,
): Promise<ModelCallRow> {
	if (!db) throw new Error("Scenario evidence capture requires storage db.");
	const row = readModelCallSync(db, modelCallId);
	if (!row) throw new Error(`Missing ModelCall evidence row: ${modelCallId}`);
	return row;
}

async function readRequiredToolInvocation(
	db: SessionDbHandle | undefined,
	toolInvocationId: string,
): Promise<ToolInvocationRow> {
	if (!db) throw new Error("Scenario evidence capture requires storage db.");
	const row = readToolInvocationSync(db, toolInvocationId);
	if (!row) {
		throw new Error(`Missing ToolInvocation evidence row: ${toolInvocationId}`);
	}
	return row;
}

async function readRequiredShellProcess(
	db: SessionDbHandle | undefined,
	processRef: string,
): Promise<ShellProcessDetailFact> {
	if (!db) throw new Error("Scenario evidence capture requires storage db.");
	const row = await readShellProcess(db, processRef);
	if (!row)
		throw new Error(`Missing shell process evidence row: ${processRef}`);
	return row;
}

function resolveWorkspacePath(projectRoot: string, path: string): string {
	const absolutePath = isAbsolute(path)
		? resolve(path)
		: resolve(join(projectRoot, path));
	const relativePath = relative(projectRoot, absolutePath);
	if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
		throw new Error(`Workspace artifact is outside project root: ${path}`);
	}
	return absolutePath;
}

function normalizeJson(
	value: JsonValue | undefined,
	normalizeText: (value: string) => string,
): JsonValue | undefined {
	if (typeof value === "string") return normalizeText(value);
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		return value.map((item) => normalizeJson(item, normalizeText) ?? null);
	}
	const normalized: Record<string, JsonValue> = {};
	for (const [key, child] of Object.entries(value)) {
		const normalizedChild = normalizeJson(child, normalizeText);
		if (normalizedChild !== undefined) normalized[key] = normalizedChild;
	}
	return normalized;
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
	return Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== undefined),
	) as T;
}
