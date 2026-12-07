import {
	type ScenarioEvidenceKind,
	type ScenarioTranscript,
	assertScenarioTranscriptCoverage,
} from "./scenarioRecorder";

export type ScenarioStepManifest = {
	step_id: string;
	label: string;
	required_evidence?: readonly ScenarioEvidenceKind[];
};

export type ScenarioManifest = {
	schema_version: 1;
	scenario_id: string;
	title?: string;
	steps: readonly ScenarioStepManifest[];
	required_evidence_kinds?: readonly ScenarioEvidenceKind[];
};

export function assertScenarioManifestTranscriptCoverage(
	manifest: ScenarioManifest,
	transcript: ScenarioTranscript,
): void {
	validateScenarioManifest(manifest);
	assertScenarioTranscriptCoverage(transcript, {
		status: "passed",
		required_step_ids: manifest.steps.map((step) => step.step_id),
		required_evidence_kinds: [...(manifest.required_evidence_kinds ?? [])],
		required_step_evidence: Object.fromEntries(
			manifest.steps
				.filter((step) => (step.required_evidence?.length ?? 0) > 0)
				.map((step) => [step.step_id, [...(step.required_evidence ?? [])]]),
		),
	});
}

function validateScenarioManifest(manifest: ScenarioManifest): void {
	if (manifest.schema_version !== 1) {
		throw new Error(
			`Unsupported scenario manifest schema version: ${manifest.schema_version}`,
		);
	}
	if (!manifest.scenario_id.trim()) {
		throw new Error("Scenario manifest requires scenario_id.");
	}
	if (manifest.steps.length === 0) {
		throw new Error(
			`Scenario ${manifest.scenario_id} requires at least one step.`,
		);
	}
	const stepIds = new Set<string>();
	for (const step of manifest.steps) {
		if (!step.step_id.trim()) {
			throw new Error(`Scenario ${manifest.scenario_id} has an empty step id.`);
		}
		if (stepIds.has(step.step_id)) {
			throw new Error(
				`Scenario ${manifest.scenario_id} has duplicate step id: ${step.step_id}`,
			);
		}
		stepIds.add(step.step_id);
		if (!step.label.trim()) {
			throw new Error(
				`Scenario ${manifest.scenario_id} step ${step.step_id} requires a label.`,
			);
		}
	}
}
