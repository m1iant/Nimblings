import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import {
	assertJsonValue,
	sortedJsonStringify,
} from "../../support/builders/graph/sortedJson";
import type { JsonValue } from "../../support/types";
import type { ScenarioEvidenceBundle } from "./scenarioEvidenceCapture";
import type { ScenarioTranscript } from "./scenarioRecorder";

export type ScenarioArtifactEvidenceBundle = Omit<
	ScenarioEvidenceBundle,
	"transcript"
> & {
	transcript?: never;
};

export type ScenarioArtifact = {
	scenario_artifact_schema_version: 1;
	artifact_kind: "scenario_run";
	scenario_id: string;
	transcript: ScenarioTranscript;
	evidence_bundle?: ScenarioArtifactEvidenceBundle;
	metadata?: JsonValue;
};

export type CreateScenarioArtifactInput = {
	transcript: ScenarioTranscript;
	evidence_bundle?: ScenarioEvidenceBundle;
	metadata?: JsonValue;
};

export type WriteScenarioArtifactInput = CreateScenarioArtifactInput & {
	output_dir: string;
	filename?: string;
	overwrite?: boolean;
};

export type ReadScenarioArtifactInput = {
	path: string;
	expected_sha256?: string;
	expected_scenario_id?: string;
	require_normalized?: boolean;
};

export type VerifyScenarioArtifactInput = {
	expected_scenario_id?: string;
	source_label?: string;
};

export type WrittenScenarioArtifact = {
	artifact: ScenarioArtifact;
	path: string;
	bytes: number;
	sha256: string;
};

export type ReadScenarioArtifactResult = {
	artifact: ScenarioArtifact;
	path: string;
	bytes: number;
	sha256: string;
	normalized: boolean;
};

export function createScenarioArtifact(
	input: CreateScenarioArtifactInput,
): ScenarioArtifact {
	assertScenarioIdsMatch(input.transcript, input.evidence_bundle);
	const artifact: ScenarioArtifact = {
		scenario_artifact_schema_version: 1,
		artifact_kind: "scenario_run",
		scenario_id: input.transcript.scenario_id,
		transcript: omitUndefinedProperties(input.transcript) as ScenarioTranscript,
	};
	if (input.evidence_bundle) {
		artifact.evidence_bundle = scenarioArtifactEvidenceBundle(
			input.evidence_bundle,
		);
	}
	if (input.metadata !== undefined) {
		artifact.metadata = omitUndefinedProperties(input.metadata) as JsonValue;
	}
	return artifact;
}

export function stringifyScenarioArtifact(artifact: ScenarioArtifact): string {
	return sortedJsonStringify(artifact);
}

export function scenarioArtifactFilename(scenarioId: string): string {
	const sanitized = scenarioId
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return `${sanitized || "scenario"}.scenario-artifact.json`;
}

export function writeScenarioArtifact(
	input: WriteScenarioArtifactInput,
): WrittenScenarioArtifact {
	requireAbsoluteOutputDir(input.output_dir);
	const artifact = createScenarioArtifact(input);
	const outputDir = resolve(input.output_dir);
	const path = resolveArtifactPath(
		outputDir,
		input.filename ?? scenarioArtifactFilename(artifact.scenario_id),
	);
	const serialized = stringifyScenarioArtifact(artifact);
	mkdirSync(dirname(path), { recursive: true });
	if (!input.overwrite && existsSync(path)) {
		throw new Error(`Scenario artifact already exists: ${path}`);
	}
	writeFileSync(path, serialized, "utf8");
	return {
		artifact,
		path,
		bytes: statSync(path).size,
		sha256: createHash("sha256").update(serialized).digest("hex"),
	};
}

export function readScenarioArtifact(
	input: ReadScenarioArtifactInput,
): ReadScenarioArtifactResult {
	const path = resolve(input.path);
	const serialized = readFileSync(path, "utf8");
	const sha256 = createHash("sha256").update(serialized).digest("hex");
	if (input.expected_sha256 && input.expected_sha256 !== sha256) {
		throw new Error(
			`Scenario artifact hash mismatch for ${path}: expected ${input.expected_sha256}, got ${sha256}.`,
		);
	}
	const artifact = parseScenarioArtifact(serialized, path);
	if (
		input.expected_scenario_id &&
		input.expected_scenario_id !== artifact.scenario_id
	) {
		throw new Error(
			`Scenario artifact id mismatch for ${path}: expected ${input.expected_scenario_id}, got ${artifact.scenario_id}.`,
		);
	}
	const normalized = serialized === stringifyScenarioArtifact(artifact);
	if (input.require_normalized !== false && !normalized) {
		throw new Error(`Scenario artifact is not normalized JSON: ${path}`);
	}
	return {
		artifact,
		path,
		bytes: Buffer.byteLength(serialized),
		sha256,
		normalized,
	};
}

export function verifyScenarioArtifact(
	value: unknown,
	input: VerifyScenarioArtifactInput = {},
): ScenarioArtifact {
	const sourceLabel = input.source_label ?? "Scenario artifact";
	assertScenarioArtifactShape(value, sourceLabel);
	if (
		input.expected_scenario_id &&
		input.expected_scenario_id !== value.scenario_id
	) {
		throw new Error(
			`Scenario artifact id mismatch for ${sourceLabel}: expected ${input.expected_scenario_id}, got ${value.scenario_id}.`,
		);
	}
	return value;
}

function assertScenarioIdsMatch(
	transcript: ScenarioTranscript,
	evidenceBundle: ScenarioEvidenceBundle | undefined,
): void {
	if (!transcript.scenario_id.trim()) {
		throw new Error("Scenario artifact requires transcript scenario_id.");
	}
	if (evidenceBundle && evidenceBundle.scenario_id !== transcript.scenario_id) {
		throw new Error(
			`Scenario evidence bundle id ${evidenceBundle.scenario_id} does not match transcript id ${transcript.scenario_id}.`,
		);
	}
	if (
		evidenceBundle?.transcript &&
		evidenceBundle.transcript.scenario_id !== transcript.scenario_id
	) {
		throw new Error(
			`Scenario evidence bundle transcript id ${evidenceBundle.transcript.scenario_id} does not match transcript id ${transcript.scenario_id}.`,
		);
	}
}

function parseScenarioArtifact(
	serialized: string,
	path: string,
): ScenarioArtifact {
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch (error) {
		throw new Error(`Scenario artifact is not valid JSON: ${path}`, {
			cause: error,
		});
	}
	return verifyScenarioArtifact(parsed, { source_label: path });
}

function assertScenarioArtifactShape(
	value: unknown,
	path: string,
): asserts value is ScenarioArtifact {
	const artifact = asRecord(value, `Scenario artifact ${path}`);
	if (artifact.scenario_artifact_schema_version !== 1) {
		throw new Error(`Unsupported scenario artifact schema version: ${path}`);
	}
	if (artifact.artifact_kind !== "scenario_run") {
		throw new Error(`Unsupported scenario artifact kind: ${path}`);
	}
	if (
		typeof artifact.scenario_id !== "string" ||
		!artifact.scenario_id.trim()
	) {
		throw new Error(`Scenario artifact requires scenario_id: ${path}`);
	}
	const transcript = asRecord(
		artifact.transcript,
		"Scenario artifact transcript",
	);
	if (transcript.scenario_schema_version !== 1) {
		throw new Error(`Scenario artifact has invalid transcript schema: ${path}`);
	}
	if (transcript.scenario_id !== artifact.scenario_id) {
		throw new Error(
			`Scenario artifact transcript id ${String(transcript.scenario_id)} does not match artifact id ${artifact.scenario_id}.`,
		);
	}
	assertScenarioTranscriptShape(transcript, path);
	if (artifact.evidence_bundle !== undefined) {
		const evidenceBundle = asRecord(
			artifact.evidence_bundle,
			"Scenario artifact evidence bundle",
		);
		if (evidenceBundle.schema_version !== 1) {
			throw new Error(
				`Scenario artifact has invalid evidence bundle schema: ${path}`,
			);
		}
		if (evidenceBundle.scenario_id !== artifact.scenario_id) {
			throw new Error(
				`Scenario artifact evidence bundle id ${String(evidenceBundle.scenario_id)} does not match artifact id ${artifact.scenario_id}.`,
			);
		}
		if ("transcript" in evidenceBundle) {
			throw new Error(
				`Scenario artifact evidence bundle must not include nested transcript: ${path}`,
			);
		}
		assertScenarioEvidenceBundleShape(evidenceBundle, path);
	}
	if (artifact.metadata !== undefined) {
		assertJsonValue(artifact.metadata, "$.metadata");
	}
}

function assertScenarioTranscriptShape(
	transcript: Record<string, unknown>,
	path: string,
): void {
	assertNonEmptyString(transcript.scenario_id, "transcript scenario_id", path);
	if (
		transcript.status !== "running" &&
		transcript.status !== "passed" &&
		transcript.status !== "failed"
	) {
		throw new Error(`Scenario artifact has invalid transcript status: ${path}`);
	}
	assertNonEmptyString(transcript.started_at, "transcript started_at", path);
	if (transcript.completed_at !== undefined) {
		assertNonEmptyString(
			transcript.completed_at,
			"transcript completed_at",
			path,
		);
	}
	if (transcript.title !== undefined && typeof transcript.title !== "string") {
		throw new Error(`Scenario artifact has invalid transcript title: ${path}`);
	}
	if (!Array.isArray(transcript.steps)) {
		throw new Error(
			`Scenario artifact transcript steps must be an array: ${path}`,
		);
	}
	for (const [index, value] of transcript.steps.entries()) {
		assertScenarioStepShape(asRecord(value, `Scenario step ${index}`), path);
	}
}

function assertScenarioStepShape(
	step: Record<string, unknown>,
	path: string,
): void {
	assertNonEmptyString(step.step_id, "step_id", path);
	assertNonEmptyString(step.label, "step label", path);
	if (step.status !== "passed" && step.status !== "failed") {
		throw new Error(`Scenario artifact has invalid step status: ${path}`);
	}
	assertNonEmptyString(step.started_at, "step started_at", path);
	assertNonEmptyString(step.ended_at, "step ended_at", path);
	if (!Array.isArray(step.evidence)) {
		throw new Error(
			`Scenario artifact step evidence must be an array: ${path}`,
		);
	}
	for (const [index, value] of step.evidence.entries()) {
		assertScenarioEvidenceShape(
			asRecord(value, `Scenario evidence ${index}`),
			path,
		);
	}
	if (step.error !== undefined) {
		const error = asRecord(step.error, "Scenario step error");
		assertNonEmptyString(error.message, "step error message", path);
		if (error.name !== undefined && typeof error.name !== "string") {
			throw new Error(`Scenario artifact has invalid step error name: ${path}`);
		}
	}
}

function assertScenarioEvidenceShape(
	evidence: Record<string, unknown>,
	path: string,
): void {
	assertNonEmptyString(evidence.evidence_id, "evidence_id", path);
	assertNonEmptyString(evidence.kind, "evidence kind", path);
	assertNonEmptyString(evidence.summary, "evidence summary", path);
	assertNonEmptyString(evidence.recorded_at, "evidence recorded_at", path);
	if (evidence.ref !== undefined)
		assertJsonValue(evidence.ref, "$.evidence.ref");
	if (evidence.metadata !== undefined) {
		assertJsonValue(evidence.metadata, "$.evidence.metadata");
	}
}

function assertScenarioEvidenceBundleShape(
	evidenceBundle: Record<string, unknown>,
	path: string,
): void {
	const records = asRecord(
		evidenceBundle.records,
		"Scenario artifact evidence records",
	);
	for (const key of [
		"model_calls",
		"tool_invocations",
		"shell_processes",
		"workspace_artifacts",
		"replay_checks",
	]) {
		const value = records[key];
		if (!Array.isArray(value)) {
			throw new Error(
				`Scenario artifact evidence records.${key} must be an array: ${path}`,
			);
		}
		for (const [index, item] of value.entries()) {
			asRecord(item, `Scenario artifact evidence records.${key}[${index}]`);
		}
	}
}

function scenarioArtifactEvidenceBundle(
	evidenceBundle: ScenarioEvidenceBundle,
): ScenarioArtifactEvidenceBundle {
	return {
		schema_version: evidenceBundle.schema_version,
		scenario_id: evidenceBundle.scenario_id,
		records: omitUndefinedProperties(
			evidenceBundle.records,
		) as ScenarioArtifactEvidenceBundle["records"],
	};
}

function omitUndefinedProperties(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) =>
			item === undefined ? null : omitUndefinedProperties(item),
		);
	}
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.map(([key, item]) => [key, omitUndefinedProperties(item)]),
	);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be a JSON object.`);
	}
	return value as Record<string, unknown>;
}

function assertNonEmptyString(
	value: unknown,
	label: string,
	path: string,
): void {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`Scenario artifact requires ${label}: ${path}`);
	}
}

function requireAbsoluteOutputDir(outputDir: string): void {
	if (!isAbsolute(outputDir)) {
		throw new Error("Scenario artifact requires absolute output_dir.");
	}
}

function resolveArtifactPath(outputDir: string, filename: string): string {
	if (!filename.trim())
		throw new Error("Scenario artifact filename is required.");
	const artifactPath = isAbsolute(filename)
		? resolve(filename)
		: resolve(join(outputDir, filename));
	const relativePath = relative(outputDir, artifactPath);
	if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
		throw new Error(
			`Scenario artifact path is outside output dir: ${filename}`,
		);
	}
	return artifactPath;
}
