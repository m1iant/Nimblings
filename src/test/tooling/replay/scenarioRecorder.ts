import type { JsonValue, MaybePromise } from "../../support/types";

export type ScenarioRunStatus = "running" | "passed" | "failed";

export type ScenarioStepStatus = "passed" | "failed";

export type ScenarioEvidenceKind =
	| "user_prompt"
	| "model_recording"
	| "graph_preview"
	| "graph_version"
	| "flow_run"
	| "tool_invocation"
	| "workspace_artifact"
	| "shell_process"
	| "read_model"
	| "replay"
	| "graph_topology"
	| "note"
	| (string & {});

export type ScenarioEvidenceInput = {
	evidence_id?: string;
	kind: ScenarioEvidenceKind;
	summary: string;
	ref?: JsonValue;
	metadata?: JsonValue;
	recorded_at?: string;
};

export type ScenarioEvidenceRecord = {
	evidence_id: string;
	kind: ScenarioEvidenceKind;
	summary: string;
	ref?: JsonValue;
	metadata?: JsonValue;
	recorded_at: string;
};

export type ScenarioStepRecord = {
	step_id: string;
	label: string;
	status: ScenarioStepStatus;
	started_at: string;
	ended_at: string;
	evidence: ScenarioEvidenceRecord[];
	error?: {
		name?: string;
		message: string;
	};
};

export type ScenarioTranscript = {
	scenario_schema_version: 1;
	scenario_id: string;
	title?: string;
	started_at: string;
	completed_at?: string;
	status: ScenarioRunStatus;
	steps: ScenarioStepRecord[];
};

export type ScenarioRunRecorderInput = {
	scenario_id: string;
	title?: string;
	now?: () => string;
};

export type ScenarioStepContext = {
	addEvidence(input: ScenarioEvidenceInput): ScenarioEvidenceRecord;
};

export type ScenarioRunRecorder = {
	recordStep(input: {
		step_id: string;
		label: string;
		status?: ScenarioStepStatus;
		evidence?: ScenarioEvidenceInput[];
		error?: unknown;
	}): ScenarioStepRecord;
	runStep<T>(input: {
		step_id: string;
		label: string;
		run: (context: ScenarioStepContext) => MaybePromise<T>;
	}): Promise<T>;
	snapshot(): ScenarioTranscript;
	complete(status?: Exclude<ScenarioRunStatus, "running">): ScenarioTranscript;
};

export type ScenarioTranscriptCoverageInput = {
	status?: ScenarioRunStatus;
	required_step_ids?: string[];
	required_evidence_kinds?: ScenarioEvidenceKind[];
	required_step_evidence?: Record<string, ScenarioEvidenceKind[]>;
};

export function createScenarioRunRecorder(
	input: ScenarioRunRecorderInput,
): ScenarioRunRecorder {
	const now = input.now ?? (() => new Date().toISOString());
	const startedAt = now();
	const steps: ScenarioStepRecord[] = [];
	const stepIds = new Set<string>();
	const evidenceIds = new Set<string>();
	let status: ScenarioRunStatus = "running";
	let completedAt: string | undefined;

	const createEvidence = (
		stepId: string,
		index: number,
		evidence: ScenarioEvidenceInput,
	): ScenarioEvidenceRecord => {
		const evidenceId =
			evidence.evidence_id ??
			`${sanitizeId(stepId)}.${sanitizeId(String(evidence.kind))}.${index + 1}`;
		assertUnique(evidenceIds, evidenceId, "scenario evidence");
		return {
			evidence_id: evidenceId,
			kind: evidence.kind,
			summary: evidence.summary,
			ref: evidence.ref,
			metadata: evidence.metadata,
			recorded_at: evidence.recorded_at ?? now(),
		};
	};

	const pushStep = (step: ScenarioStepRecord): ScenarioStepRecord => {
		assertUnique(stepIds, step.step_id, "scenario step");
		steps.push(step);
		if (step.status === "failed") status = "failed";
		return step;
	};

	return {
		recordStep(record) {
			const timestamp = now();
			const evidence = (record.evidence ?? []).map((item, index) =>
				createEvidence(record.step_id, index, item),
			);
			return pushStep({
				step_id: record.step_id,
				label: record.label,
				status: record.status ?? (record.error ? "failed" : "passed"),
				started_at: timestamp,
				ended_at: timestamp,
				evidence,
				error: record.error ? normalizeError(record.error) : undefined,
			});
		},
		async runStep(record) {
			const startedAt = now();
			const evidence: ScenarioEvidenceRecord[] = [];
			const context: ScenarioStepContext = {
				addEvidence(item) {
					const created = createEvidence(record.step_id, evidence.length, item);
					evidence.push(created);
					return created;
				},
			};
			try {
				const result = await record.run(context);
				pushStep({
					step_id: record.step_id,
					label: record.label,
					status: "passed",
					started_at: startedAt,
					ended_at: now(),
					evidence,
				});
				return result;
			} catch (error) {
				pushStep({
					step_id: record.step_id,
					label: record.label,
					status: "failed",
					started_at: startedAt,
					ended_at: now(),
					evidence,
					error: normalizeError(error),
				});
				throw error;
			}
		},
		snapshot() {
			return {
				scenario_schema_version: 1,
				scenario_id: input.scenario_id,
				title: input.title,
				started_at: startedAt,
				completed_at: completedAt,
				status,
				steps: structuredClone(steps),
			};
		},
		complete(nextStatus = status === "failed" ? "failed" : "passed") {
			status = nextStatus;
			completedAt = now();
			return this.snapshot();
		},
	};
}

export function assertScenarioTranscriptCoverage(
	transcript: ScenarioTranscript,
	input: ScenarioTranscriptCoverageInput,
): void {
	if (input.status && transcript.status !== input.status) {
		throw new Error(
			`Expected scenario ${transcript.scenario_id} status ${input.status}, got ${transcript.status}`,
		);
	}
	const stepsById = new Map(
		transcript.steps.map((step) => [step.step_id, step]),
	);
	for (const stepId of input.required_step_ids ?? []) {
		if (!stepsById.has(stepId)) {
			throw new Error(
				`Scenario ${transcript.scenario_id} missing required step ${stepId}`,
			);
		}
	}
	const evidenceKinds = new Set(
		transcript.steps.flatMap((step) =>
			step.evidence.map((evidence) => evidence.kind),
		),
	);
	for (const kind of input.required_evidence_kinds ?? []) {
		if (!evidenceKinds.has(kind)) {
			throw new Error(
				`Scenario ${transcript.scenario_id} missing evidence kind ${kind}`,
			);
		}
	}
	for (const [stepId, requiredKinds] of Object.entries(
		input.required_step_evidence ?? {},
	)) {
		const step = stepsById.get(stepId);
		if (!step) {
			throw new Error(
				`Scenario ${transcript.scenario_id} missing required step ${stepId}`,
			);
		}
		const stepKinds = new Set(step.evidence.map((evidence) => evidence.kind));
		for (const kind of requiredKinds) {
			if (!stepKinds.has(kind)) {
				throw new Error(
					`Scenario ${transcript.scenario_id} step ${stepId} missing evidence kind ${kind}`,
				);
			}
		}
	}
}

function assertUnique(seen: Set<string>, value: string, label: string): void {
	if (seen.has(value)) {
		throw new Error(`Duplicate ${label} id: ${value}`);
	}
	seen.add(value);
}

function normalizeError(error: unknown): { name?: string; message: string } {
	if (error instanceof Error) {
		return { name: error.name, message: error.message };
	}
	return { message: String(error) };
}

function sanitizeId(value: string): string {
	const sanitized = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_.:-]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return sanitized || "item";
}
