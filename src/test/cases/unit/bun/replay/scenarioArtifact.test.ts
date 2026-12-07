import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	type ScenarioEvidenceBundle,
	type ScenarioTranscript,
	createScenarioArtifact,
	createScenarioEvidenceCapture,
	createScenarioRunRecorder,
	assertScenarioManifestTranscriptCoverage,
	readScenarioArtifact,
	scenarioArtifactFilename,
	stringifyScenarioArtifact,
	verifyScenarioArtifact,
	writeScenarioArtifact,
} from "../../../../support/index";

const transcript: ScenarioTranscript = {
	scenario_schema_version: 1,
	scenario_id: "scenario Java/HTTP",
	title: "Java HTTP server headless gate",
	started_at: "2026-05-16T00:00:00.000Z",
	completed_at: "2026-05-16T00:00:01.000Z",
	status: "passed",
	steps: [
		{
			step_id: "captain.prompt",
			label: "Submit Captain prompt",
			status: "passed",
			started_at: "2026-05-16T00:00:00.000Z",
			ended_at: "2026-05-16T00:00:00.100Z",
			evidence: [
				{
					evidence_id: "captain.prompt.user_prompt.1",
					kind: "user_prompt",
					summary: "Fixed user prompt",
					ref: { conversation_id: "conversation_captain" },
					recorded_at: "2026-05-16T00:00:00.050Z",
				},
			],
		},
	],
};

const evidenceBundle: ScenarioEvidenceBundle = {
	schema_version: 1,
	scenario_id: transcript.scenario_id,
	records: {
		model_calls: [],
		tool_invocations: [],
		shell_processes: [],
		workspace_artifacts: [
			{
				path: "SimpleHttpServer.java",
				exists: true,
				size_bytes: 42,
				sha256: "sha256_java_source",
			},
		],
		replay_checks: [
			{
				append_label: "append",
				replay_label: "rebuild",
				ok: true,
				latest_event_seq: 7,
			},
		],
	},
};

describe("scenario artifact writer", () => {
	it("creates deterministic normalized scenario artifacts", () => {
		const artifact = createScenarioArtifact({
			transcript,
			evidence_bundle: evidenceBundle,
			metadata: { z: "last", a: "first" },
		});

		expect(artifact).toMatchObject({
			scenario_artifact_schema_version: 1,
			artifact_kind: "scenario_run",
			scenario_id: transcript.scenario_id,
		});
		expect(stringifyScenarioArtifact(artifact)).toBe(
			stringifyScenarioArtifact(artifact),
		);
		expect(stringifyScenarioArtifact(artifact)).toContain(
			'"scenario_artifact_schema_version": 1',
		);
		expect(stringifyScenarioArtifact(artifact).indexOf('"a"')).toBeLessThan(
			stringifyScenarioArtifact(artifact).indexOf('"z"'),
		);
		expect(artifact.evidence_bundle).not.toHaveProperty("transcript");
	});

	it("writes artifacts with a stable filename, hash, and overwrite guard", () => {
		const outputDir = mkdtempSync(join(tmpdir(), "nimblings-scenario-artifact-"));
		try {
			const written = writeScenarioArtifact({
				output_dir: outputDir,
				transcript,
				evidence_bundle: evidenceBundle,
			});
			const serialized = stringifyScenarioArtifact(written.artifact);

			expect(written.path).toBe(
				join(outputDir, scenarioArtifactFilename(transcript.scenario_id)),
			);
			expect(readFileSync(written.path, "utf8")).toBe(serialized);
			expect(written.bytes).toBe(Buffer.byteLength(serialized));
			expect(written.sha256).toBe(
				createHash("sha256").update(serialized).digest("hex"),
			);
			expect(
				readScenarioArtifact({
					path: written.path,
					expected_sha256: written.sha256,
					expected_scenario_id: transcript.scenario_id,
				}),
			).toMatchObject({
				artifact: { scenario_id: transcript.scenario_id },
				bytes: written.bytes,
				sha256: written.sha256,
				normalized: true,
			});
			expect(
				verifyScenarioArtifact(written.artifact, {
					expected_scenario_id: transcript.scenario_id,
				}),
			).toMatchObject({ scenario_id: transcript.scenario_id });
			expect(() =>
				writeScenarioArtifact({
					output_dir: outputDir,
					transcript,
					evidence_bundle: evidenceBundle,
				}),
			).toThrow("Scenario artifact already exists");

			const rewritten = writeScenarioArtifact({
				output_dir: outputDir,
				transcript,
				evidence_bundle: evidenceBundle,
				overwrite: true,
			});
			expect(rewritten.path).toBe(written.path);
		} finally {
			rmSync(outputDir, { recursive: true, force: true });
		}
	});

	it("rejects stale artifact hashes, scenario ids, and non-normalized JSON", () => {
		const outputDir = mkdtempSync(join(tmpdir(), "nimblings-scenario-artifact-"));
		try {
			const written = writeScenarioArtifact({
				output_dir: outputDir,
				transcript,
				evidence_bundle: evidenceBundle,
			});
			expect(() =>
				readScenarioArtifact({
					path: written.path,
					expected_sha256: "not_the_hash",
				}),
			).toThrow("hash mismatch");
			expect(() =>
				readScenarioArtifact({
					path: written.path,
					expected_scenario_id: "other",
				}),
			).toThrow("id mismatch");

			const pretty = readFileSync(written.path, "utf8");
			const compactPath = join(outputDir, "compact.json");
			writeFileSync(compactPath, JSON.stringify(JSON.parse(pretty)), "utf8");
			expect(() => readScenarioArtifact({ path: compactPath })).toThrow(
				"not normalized JSON",
			);
			expect(
				readScenarioArtifact({
					path: compactPath,
					require_normalized: false,
				}).normalized,
			).toBe(false);
		} finally {
			rmSync(outputDir, { recursive: true, force: true });
		}
	});

	it("writes nested artifact filenames inside the output directory", () => {
		const outputDir = mkdtempSync(join(tmpdir(), "nimblings-scenario-artifact-"));
		try {
			const written = writeScenarioArtifact({
				output_dir: outputDir,
				filename: "nested/run.json",
				transcript,
			});

			expect(written.path).toBe(join(outputDir, "nested/run.json"));
			expect(readFileSync(written.path, "utf8")).toContain(
				'"artifact_kind": "scenario_run"',
			);
		} finally {
			rmSync(outputDir, { recursive: true, force: true });
		}
	});

	it("rejects invalid artifact inputs and unsafe artifact paths", () => {
		expect(() =>
			createScenarioArtifact({
				transcript,
				evidence_bundle: { ...evidenceBundle, scenario_id: "other" },
			}),
		).toThrow("does not match transcript id");
		expect(() =>
			createScenarioArtifact({
				transcript: { ...transcript, scenario_id: "" },
			}),
		).toThrow("requires transcript scenario_id");
		expect(() =>
			createScenarioArtifact({
				transcript,
				evidence_bundle: {
					...evidenceBundle,
					transcript: { ...transcript, scenario_id: "other" },
				},
			}),
		).toThrow("evidence bundle transcript id");
		expect(() =>
			stringifyScenarioArtifact(
				createScenarioArtifact({
					transcript,
					metadata: (() => "not-json") as unknown as never,
				}),
			),
		).toThrow("$.metadata is not JSON-safe");

		const outputDir = mkdtempSync(join(tmpdir(), "nimblings-scenario-artifact-"));
		try {
			expect(() =>
				writeScenarioArtifact({
					output_dir: "relative-scenario-artifacts",
					transcript,
				}),
			).toThrow("absolute output_dir");
			expect(() =>
				writeScenarioArtifact({
					output_dir: outputDir,
					filename: "",
					transcript,
				}),
			).toThrow("filename is required");
			expect(() =>
				writeScenarioArtifact({
					output_dir: outputDir,
					filename: "../escape.json",
					transcript,
				}),
			).toThrow("outside output dir");
			const invalidPath = join(outputDir, "invalid.json");
			writeFileSync(invalidPath, "{", "utf8");
			expect(() => readScenarioArtifact({ path: invalidPath })).toThrow(
				"not valid JSON",
			);
			const nestedTranscriptPath = join(outputDir, "nested-transcript.json");
			writeFileSync(
				nestedTranscriptPath,
				stringifyScenarioArtifact({
					...createScenarioArtifact({
						transcript,
						evidence_bundle: evidenceBundle,
					}),
					evidence_bundle: {
						...createScenarioArtifact({
							transcript,
							evidence_bundle: evidenceBundle,
						}).evidence_bundle,
						transcript,
					} as never,
				}),
				"utf8",
			);
			expect(() =>
				readScenarioArtifact({ path: nestedTranscriptPath }),
			).toThrow("must not include nested transcript");
		} finally {
			rmSync(outputDir, { recursive: true, force: true });
		}
	});

	it("rejects unsupported schemas, kinds, malformed steps, and malformed evidence records", () => {
		const valid = createScenarioArtifact({
			transcript,
			evidence_bundle: evidenceBundle,
		});
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				scenario_artifact_schema_version: 2,
			}),
		).toThrow("Unsupported scenario artifact schema version");
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				artifact_kind: "other",
			}),
		).toThrow("Unsupported scenario artifact kind");
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				transcript: { ...valid.transcript, status: "unknown" },
			}),
		).toThrow("invalid transcript status");
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				transcript: { ...valid.transcript, steps: "not-an-array" },
			}),
		).toThrow("transcript steps must be an array");
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				transcript: {
					...valid.transcript,
					steps: [{ ...valid.transcript.steps[0], evidence: [{}] }],
				},
			}),
		).toThrow("requires evidence_id");
		expect(() =>
			verifyScenarioArtifact({
				...valid,
				evidence_bundle: {
					...valid.evidence_bundle,
					records: {
						...valid.evidence_bundle?.records,
						model_calls: "not-an-array",
					},
				},
			}),
		).toThrow("records.model_calls must be an array");
	});

	it("writes recorder transcripts with captured replay evidence bundles", () => {
		const outputDir = mkdtempSync(join(tmpdir(), "nimblings-scenario-artifact-"));
		try {
			const recorder = createScenarioRunRecorder({
				scenario_id: "scenario_artifact_recorded",
				now: createClock("2026-05-16T00:10:00.000Z"),
			});
			recorder.recordStep({
				step_id: "storage.replay",
				label: "Verify replay",
				evidence: [
					{
						kind: "replay",
						summary: "Append and rebuild matched",
					},
				],
			});
			const transcript = recorder.complete();
			const capture = createScenarioEvidenceCapture({
				scenario_id: transcript.scenario_id,
				project_root: outputDir,
			});
			const bundle = capture.bundle(transcript);

			const written = writeScenarioArtifact({
				output_dir: outputDir,
				transcript,
				evidence_bundle: capture.bundle(transcript),
			});
			const artifactText = readFileSync(written.path, "utf8");

			expect(bundle.transcript?.scenario_id).toBe(transcript.scenario_id);
			expect(artifactText).toContain('"scenario_artifact_schema_version": 1');
			expect(artifactText).toContain('"replay_checks"');
			expect(written.artifact.evidence_bundle).not.toHaveProperty("transcript");
		} finally {
			rmSync(outputDir, { recursive: true, force: true });
		}
	});
});

function createClock(start: string): () => string {
	let offset = 0;
	return () => {
		const date = new Date(Date.parse(start) + offset);
		offset += 1;
		return date.toISOString();
	};
}

describe("scenario manifest transcript coverage", () => {
	// No global evidence requirement: the per-step requirement alone must be enforced.
	const manifest = {
		schema_version: 1 as const,
		scenario_id: "scenario_manifest_coverage",
		steps: [
			{ step_id: "captain.prompt", label: "Submit Captain prompt", required_evidence: ["user_prompt" as const] },
			{ step_id: "flow.start", label: "Start FlowRun" },
		],
	};
	const recorded = (promptEvidence: "user_prompt" | "note", flowEvidence?: "user_prompt") => {
		const recorder = createScenarioRunRecorder({
			scenario_id: manifest.scenario_id,
			now: () => "2026-11-13T00:00:00.000Z",
		});
		recorder.recordStep({
			step_id: "captain.prompt",
			label: "Submit Captain prompt",
			evidence: [{ kind: promptEvidence, summary: "Prompt evidence" }],
		});
		recorder.recordStep({
			step_id: "flow.start",
			label: "Start FlowRun",
			...(flowEvidence ? { evidence: [{ kind: flowEvidence, summary: "Evidence on another step" }] } : {}),
		});
		return recorder.complete();
	};

	it("accepts a recorded transcript that covers every required step and evidence kind", () => {
		expect(() => assertScenarioManifestTranscriptCoverage(manifest, recorded("user_prompt"))).not.toThrow();
	});

	it("rejects a recorded transcript whose required step evidence sits on another step", () => {
		expect(() => assertScenarioManifestTranscriptCoverage(manifest, recorded("note", "user_prompt"))).toThrow(
			"step captain.prompt missing evidence kind user_prompt",
		);
	});
});
