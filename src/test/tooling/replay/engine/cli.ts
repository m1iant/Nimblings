import { runtimeReferences } from "./runtimeReferenceManifest";
import type { AuthorCheckpointOption } from "./authorCheckpointState";
import { validateTriggerSourcePolicy, withTriggerSourceCompatibility, type TriggerSourcePolicy } from "./triggerSourceCompat";
import { scenarioResponseProvenance } from "./responseProvenance";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	authoringWaitingIsSoleIncompleteness,
	finalizeReplayCleanup,
	isExactReplayResourceCleanupComplete,
	type CausalValidationReport,
} from "./causalValidator";
import {
	executeReplayAttempt,
	type ReplayAttemptExecutionResult,
} from "./runtime";
import type {
	ReplayResourceAttemptOutcome,
	ReplayResourceFinalReport,
} from "./replayResourceContract";
import {
	createProductionReplayResourceSandboxBackend,
} from "./replayResourceSandboxBackend";
import {
	normalizeReplayResourceReport,
	parseReplayResourceFinalReport,
} from "./replayResourceReport";
import {
	resolveReplayComponentPath,
	validateReplayIdentifier,
} from "./safety";
import {
	loadScenarioInput,
	type LoadedScenarioInput,
} from "./scenarioInput";

export type ReplayAttemptResult = ReplayAttemptExecutionResult;

export type ReplayResourceBackend = Readonly<{
	preflight(): Readonly<{ status: "supported" | "unsupported" }>;
	acquire(input: Readonly<{
		run_id: string;
		scenario_id: string;
		mode: "replay";
		artifact_root: string;
		requested_loopback_ports: number;
		requested_loopback_port_values?: readonly number[];
		browser_runtime?: "project_playwright";
	}>): Promise<Readonly<{
		identity: Readonly<{ run_id: string; attempt_id: string }>;
		authority: unknown;
		binding: unknown;
		finalize(outcome: ReplayResourceAttemptOutcome): Promise<ReplayResourceFinalReport>;
	}>>;
}>;

export type ReplayCliTerminal = Readonly<{
	schema_version: 1;
	command: "replay:author" | "replay:run";
	ok: boolean;
	phase: string;
	exit_code: 0 | 1 | 20;
	run_id: string | null;
	scenario_id: string | null;
	artifact_path: string | null;
	failure_code: string | null;
	message?: string;
	checkpoint_directory?: string;
	causal_report?: CausalValidationReport;
	cleanup_validation?: Readonly<{
		ok: boolean;
		failure_code: string | null;
		attempt_id: string;
	}>;
}>;

export type ReplayCliDependencies = Readonly<{
	/** Only the request exporter opts into its separate fixed fixture IDs. */
	inputKind?: "request-comparison";
	resourceBackend?: ReplayResourceBackend;
	executeAttempt?: (input: Readonly<{
		mode: "authoring" | "strict";
		run_id: string;
		scenario_input: LoadedScenarioInput;
		artifact_directory: string;
		authority: unknown;
		binding: unknown;
		author_checkpoint?: AuthorCheckpointOption;
	}>) => Promise<ReplayAttemptResult>;
}>;

export async function runReplayCli(
	mode: "author" | "strict",
	argv: readonly string[],
	dependencies: ReplayCliDependencies = {},
): Promise<ReplayCliTerminal> {
	const command = mode === "author" ? "replay:author" as const : "replay:run" as const;
	let options: CliOptions;
	try {
		options = parseOptions(argv);
		if (mode === "strict" && options.checkpoint) throw new Error("Strict Replay does not read checkpoints.");
	} catch {
		return terminal(command, {
			phase: "arguments",
			failure_code: "invalid_arguments",
		});
	}

	const inputDirectory = resolveReplayComponentPath(options.inputRoot, [{
		value: options.scenarioId,
		label: "scenario_id",
	}]);
	const artifactDirectory = resolveReplayComponentPath(options.artifactRoot, [
		{ value: options.runId, label: "run_id" },
		{ value: options.scenarioId, label: "scenario_id" },
	]);
	let scenarioInput: LoadedScenarioInput;
	try {
		scenarioInput = loadScenarioInput(inputDirectory, dependencies.inputKind);
		if (scenarioInput.scenario.scenario_id !== options.scenarioId) {
			throw new Error("Normalized Scenario directory identity mismatch.");
		}
		const admitted = mode === "author"
			? scenarioInput.scenario.input_state === "design_seed" ||
				scenarioInput.scenario.input_state === "authoring"
			: scenarioInput.scenario.input_state === "strict_ready";
		if (!admitted) throw new Error("Normalized Scenario input_state is not admitted.");
	} catch {
		return terminal(command, {
			phase: "scenario_load",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			failure_code: "scenario_load_failed",
		});
	}

	let triggerPolicy: TriggerSourcePolicy | undefined;
	if (options.triggerPolicyPath) {
		try { triggerPolicy = validateTriggerSourcePolicy(scenarioInput, JSON.parse(readFileSync(options.triggerPolicyPath, "utf8"))); }
		catch { return terminal(command, { phase: "scenario_load", run_id: options.runId, scenario_id: options.scenarioId, failure_code: "trigger_source_policy_invalid" }); }
	}
	const backend = dependencies.resourceBackend ??
		createProductionReplayResourceSandboxBackend() as ReplayResourceBackend;
	let preflight: ReturnType<ReplayResourceBackend["preflight"]>;
	try {
		preflight = backend.preflight();
	} catch {
		return terminal(command, {
			phase: "sandbox_preflight",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			failure_code: "replay_resource_backend_malformed",
		});
	}
	if (preflight.status !== "supported") {
		return terminal(command, {
			phase: "sandbox_preflight",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			failure_code: "replay_resource_backend_unsupported",
		});
	}

	let attempt: Awaited<ReturnType<ReplayResourceBackend["acquire"]>>;
	try {
		attempt = await backend.acquire({
			run_id: options.runId,
			scenario_id: options.scenarioId,
			mode: "replay",
			artifact_root: options.artifactRoot,
			...(options.checkpoint?.kind === "resume" ? { requested_loopback_port_values: JSON.parse(readFileSync(resolve(options.checkpoint.directory, "manifest.json"), "utf8")).tool_ports } : {}),
			requested_loopback_ports:
				scenarioInput.scenario.resource_policy.requested_loopback_ports,
			...(scenarioInput.scenario.resource_policy.browser_runtime
				? {
						browser_runtime:
							scenarioInput.scenario.resource_policy.browser_runtime,
					}
				: {}),
		});
		if (
			attempt.identity.run_id !== options.runId ||
			!attempt.identity.attempt_id
		) throw new Error("Replay resource attempt identity mismatch.");
	} catch {
		return terminal(command, {
			phase: "sandbox_acquisition",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			failure_code: "replay_resource_backend_acquisition_failed",
		});
	}

	mkdirSync(artifactDirectory, { recursive: true });
	let result: ReplayAttemptResult | undefined;
	let executionFailure: RuntimeFailureDiagnostic | undefined;
	try {
		const execute = dependencies.executeAttempt ?? defaultExecuteAttempt;
		const provenance = scenarioResponseProvenance(scenarioInput);
		writeFileSync(resolve(artifactDirectory, "runtime-references.json"), `${JSON.stringify(runtimeReferences(scenarioInput), null, 2)}\n`);
		if (provenance) writeFileSync(resolve(artifactDirectory, "response-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
		const executeAttempt = () => execute({
			mode: mode === "author" ? "authoring" : "strict",
			run_id: options.runId,
			scenario_input: scenarioInput,
			artifact_directory: artifactDirectory,
			authority: attempt.authority,
			binding: attempt.binding,
			...(options.checkpoint ? { author_checkpoint: options.checkpoint } : {}),
		});
		result = triggerPolicy ? await withTriggerSourceCompatibility(scenarioInput, triggerPolicy, async scope => {
			writeFileSync(resolveReplayComponentPath(artifactDirectory, [{ value: "trigger-source-policy.json", label: "trigger policy" }]), `${JSON.stringify(scope.policy, null, 2)}\n`);
			try { return await executeAttempt(); }
			finally { writeFileSync(resolveReplayComponentPath(artifactDirectory, [{ value: "trigger-source-audit.json", label: "trigger audit" }]), `${JSON.stringify(scope.audit, null, 2)}\n`); }
		}) : await executeAttempt();
	} catch (error) {
		executionFailure = runtimeFailureDiagnostic(error);
	}

	const finalizeOutcome: ReplayResourceAttemptOutcome =
		result?.status === "checkpoint_saved" || result?.status === "completed" && result.causal_report.ok
			? "succeeded"
			: "failed";
	let resourceReport: ReplayResourceFinalReport;
	try {
		const rawResourceReport: unknown = await attempt.finalize(finalizeOutcome);
		resourceReport = parseReplayResourceFinalReport(rawResourceReport);
	} catch {
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: "sandbox_finalize",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			artifact_path: artifactDirectory,
			failure_code: "replay_resource_cleanup_failed",
		}));
	}

	if (executionFailure) {
		writeRuntimeFailureDiagnostic(
			artifactDirectory,
			executionFailure,
		);
	}
	writeFileSync(
		resolveReplayComponentPath(artifactDirectory, [{
			value: "resource-cleanup.json",
			label: "resource cleanup artifact",
		}]),
		`${JSON.stringify(normalizeReplayResourceReport(resourceReport), null, 2)}\n`,
		"utf8",
	);

	const baseCausal = result?.causal_report;
	const finalCausal = baseCausal
		? finalizeReplayCleanup({
			report: baseCausal,
			resource_report: resourceReport,
			expected_run_id: options.runId,
			expected_attempt_id: attempt.identity.attempt_id,
			expected_outcome: finalizeOutcome,
		})
		: undefined;
	if (finalCausal) {
		writeFileSync(
			resolveReplayComponentPath(artifactDirectory, [{
				value: "causal-links.json",
				label: "causal links artifact",
			}]),
			`${JSON.stringify(finalCausal, null, 2)}\n`,
			"utf8",
		);
	}
	const cleanupOk = isExactReplayResourceCleanupComplete({
		report: resourceReport,
		expected_run_id: options.runId,
		expected_attempt_id: attempt.identity.attempt_id,
		expected_outcome: finalizeOutcome,
	});
	const cleanupValidation = Object.freeze({
		ok: cleanupOk,
		failure_code: cleanupOk ? null : "replay_resource_cleanup_failed",
		attempt_id: attempt.identity.attempt_id,
	});
	if (!cleanupOk) {
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: "sandbox_finalize",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			artifact_path: artifactDirectory,
			failure_code: "replay_resource_cleanup_failed",
			causal_report: finalCausal,
			cleanup_validation: cleanupValidation,
		}));
	}
	if (result?.status === "checkpoint_saved" || result?.status === "checkpoint_rejected") {
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: result.status, ok: result.status === "checkpoint_saved", exit_code: result.status === "checkpoint_saved" ? 0 : 1,
			run_id: options.runId, scenario_id: options.scenarioId, artifact_path: artifactDirectory,
			failure_code: result.status === "checkpoint_rejected" ? result.failure_code : null,
			...(result.status === "checkpoint_rejected" ? { message: result.message } : { checkpoint_directory: result.checkpoint_directory }),
			cleanup_validation: cleanupValidation,
		}));
	}
	if (executionFailure || !result || !finalCausal) {
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: "runtime_action",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			artifact_path: artifactDirectory,
			failure_code: "normalized_runtime_failed",
			cleanup_validation: cleanupValidation,
		}));
	}
	if (result.status === "authoring_waiting_response") {
		if (!authoringWaitingIsSoleIncompleteness({
			report: finalCausal,
			waiting: result.waiting,
			require_final_cleanup: true,
		})) {
			return finishAndWrite(artifactDirectory, terminal(command, {
				phase: "validation",
				run_id: options.runId,
				scenario_id: options.scenarioId,
				artifact_path: artifactDirectory,
				failure_code: "authoring_waiting_response_invalid",
				causal_report: finalCausal,
				cleanup_validation: cleanupValidation,
			}));
		}
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: "authoring_waiting_response",
			exit_code: 20,
			run_id: options.runId,
			scenario_id: options.scenarioId,
			artifact_path: artifactDirectory,
			failure_code: "AUTHORING_WAITING_RESPONSE",
			causal_report: finalCausal,
			cleanup_validation: cleanupValidation,
		}));
	}
	if (
		result.status === "failed" ||
		!validStrictCausalBase(result.causal_report) ||
		!finalCausal.ok
	) {
		return finishAndWrite(artifactDirectory, terminal(command, {
			phase: "validation",
			run_id: options.runId,
			scenario_id: options.scenarioId,
			artifact_path: artifactDirectory,
			failure_code: result.status === "failed"
				? result.failure_code
				: "causal_validation_failed",
			causal_report: finalCausal,
			cleanup_validation: cleanupValidation,
		}));
	}
	return finishAndWrite(artifactDirectory, terminal(command, {
		ok: true,
		phase: "completed",
		exit_code: 0,
		run_id: options.runId,
		scenario_id: options.scenarioId,
		artifact_path: artifactDirectory,
		failure_code: null,
		causal_report: finalCausal,
		cleanup_validation: cleanupValidation,
	}));
}

type RuntimeFailureDiagnostic = Readonly<{
	schema_version: 1;
	error_name: string;
	error_code: string | null;
	message_length: number;
	message_sha256: string;
}>;

function runtimeFailureDiagnostic(
	error: unknown,
): RuntimeFailureDiagnostic {
	try {
		const record = error && typeof error === "object"
			? error as Record<string, unknown>
			: undefined;
		const name = error instanceof Error
			? error.name
			: typeof record?.name === "string"
				? record.name
				: typeof error;
		const code = typeof record?.code === "string" && record.code.trim().length > 0
			? record.code.trim().slice(0, 120)
			: null;
		const message = error instanceof Error
			? error.message
			: typeof record?.message === "string"
				? record.message
				: String(error);
		return Object.freeze({
			schema_version: 1,
			error_name: name.trim().slice(0, 120) || "unknown",
			error_code: code,
			message_length: message.length,
			message_sha256: createHash("sha256").update(message).digest("hex"),
		});
	} catch {
		return Object.freeze({
			schema_version: 1,
			error_name: "DiagnosticUnavailable",
			error_code: null,
			message_length: 0,
			message_sha256:
				"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		});
	}
}

function writeRuntimeFailureDiagnostic(
	artifactDirectory: string,
	diagnostic: RuntimeFailureDiagnostic,
): void {
	try {
		writeFileSync(
			resolveReplayComponentPath(artifactDirectory, [{
				value: "runtime-error.json",
				label: "runtime error artifact",
			}]),
			`${JSON.stringify(diagnostic, null, 2)}\n`,
			"utf8",
		);
	} catch {
		// Runtime diagnostics are best-effort evidence. Exact resource
		// finalization and its terminal classification must remain authoritative.
	}
}

type CliOptions = Readonly<{
	scenarioId: string;
	runId: string;
	inputRoot: string;
	artifactRoot: string;
	triggerPolicyPath?: string;
	checkpoint?: AuthorCheckpointOption;
}>;

function parseOptions(argv: readonly string[]): CliOptions {
	const values = new Map<string, string>();
	const allowed = new Set(["--scenario", "--run-id", "--input-root", "--artifact-root", "--trigger-policy", "--checkpoint-out", "--checkpoint-after-response", "--checkpoint-after-action", "--resume-checkpoint", "--checkpoint-allow-takeover"]);
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!key || !allowed.has(key) || !value || value.startsWith("--") || values.has(key)) {
			throw new Error("Invalid normalized Replay arguments.");
		}
		values.set(key, value);
	}
	if (argv.length % 2 !== 0) throw new Error("Invalid normalized Replay arguments.");
	const scenarioId = validateReplayIdentifier(values.get("--scenario") ?? "", "scenario_id");
	const runId = validateReplayIdentifier(values.get("--run-id") ?? "", "run_id");
	const save = values.get("--checkpoint-out"), resume = values.get("--resume-checkpoint");
	const n = values.get("--checkpoint-after-response"), action = values.get("--checkpoint-after-action");
	const takeover = values.get("--checkpoint-allow-takeover");
	if (takeover !== undefined && (takeover !== "true" || !save)) throw new Error("Takeover requires an explicit author checkpoint save.");
	if (save && resume || save && (!n || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n))) || !save && (n || action)) throw new Error("Invalid checkpoint arguments.");
	const checkpoint: AuthorCheckpointOption | undefined = save ? { kind: "save", directory: resolve(save), after_responses: Number(n), ...(action ? { after_action_id: action } : {}), ...(takeover ? { allow_takeover: true } : {}) } : resume ? { kind: "resume", directory: resolve(resume) } : undefined;
	return Object.freeze({
		...(checkpoint ? { checkpoint } : {}),
		scenarioId,
		runId,
		inputRoot: resolve(values.get("--input-root") ?? "src/test/data/scenarios"),
		artifactRoot: resolve(values.get("--artifact-root") ?? "artifacts/test-runs"),
		...(values.has("--trigger-policy") ? { triggerPolicyPath: resolve(values.get("--trigger-policy")!) } : {}),
	});
}

async function defaultExecuteAttempt(
	input: Parameters<NonNullable<ReplayCliDependencies["executeAttempt"]>>[0],
): Promise<ReplayAttemptResult> {
	return executeReplayAttempt(input as Parameters<typeof executeReplayAttempt>[0]);
}

function validStrictCausalBase(report: CausalValidationReport): boolean {
	const nonCleanup = report.links.filter((link) => link.link_kind !== "resource_cleanup");
	return report.run_id.length > 0 &&
		report.scenario_id.length > 0 &&
		nonCleanup.length > 0 &&
		nonCleanup.some((link) => link.status === "verified") &&
		nonCleanup.every((link) => link.status !== "failed") &&
		report.failures.length === 0;
}

function terminal(
	command: ReplayCliTerminal["command"],
	input: Partial<Omit<ReplayCliTerminal, "schema_version" | "command">>,
): ReplayCliTerminal {
	return Object.freeze({
		schema_version: 1 as const,
		command,
		ok: input.ok ?? false,
		phase: input.phase ?? "unknown",
		exit_code: input.exit_code ?? 1,
		run_id: input.run_id ?? null,
		scenario_id: input.scenario_id ?? null,
		artifact_path: input.artifact_path ?? null,
		failure_code: input.failure_code ?? null,
		...(input.message ? { message: input.message } : {}),
		...(input.checkpoint_directory ? { checkpoint_directory: input.checkpoint_directory } : {}),
		...(input.causal_report ? { causal_report: input.causal_report } : {}),
		...(input.cleanup_validation
			? { cleanup_validation: input.cleanup_validation }
			: {}),
	});
}

function finishAndWrite(
	artifactDirectory: string,
	record: ReplayCliTerminal,
): ReplayCliTerminal {
	writeFileSync(
		resolveReplayComponentPath(artifactDirectory, [{
			value: "terminal.json",
			label: "terminal artifact",
		}]),
		`${JSON.stringify(record, null, 2)}\n`,
		"utf8",
	);
	return record;
}
