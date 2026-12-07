import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	SessionDbHandle,
	SqliteDatabase,
	StorageTransaction,
} from "../../../storage";
import { getEvaluationCase } from "./caseCatalog";
import { type EvaluationEvidence, scoreEvaluation } from "./scoring";
import {
	probeGuardContract,
	probeRevisionContract,
	probeDataInputContract,
} from "./guardContract";
import { observeTypeScriptChildren } from "./processObservation";
import { assessEvaluationEligibility } from "./eligibility";

/** Reads the completed task-owned DB without installing schema or opening a writer. */
export async function rescoreEvaluation(
	runRoot: string,
	reason: string,
	outputName = "rescore.json",
) {
	const root = realpathSync(resolve(runRoot));
	const authorized = resolve(
		import.meta.dir,
		"../../../..",
		"artifacts/prompt-evaluation",
	);
	if (!root.startsWith(`${authorized}/`))
		throw new Error("Rescore only accepts this task's exact owned run roots.");
	if (!/^rescore(?:-[a-zA-Z0-9_-]+)?\.json$/u.test(outputName))
		throw new Error("Rescore output must be a rescore[-label].json basename.");
	const target = join(root, outputName);
	if (existsSync(target))
		throw new Error(
			"Refusing to overwrite existing rescore evidence; choose a fresh --output name.",
		);
	const previous = JSON.parse(readFileSync(join(root, "summary.json"), "utf8"));
	if (previous.cleanup?.database_closed !== true)
		throw new Error(
			"The run must have stopped and closed its DB before rescoring.",
		);
	const evidence = JSON.parse(
		readFileSync(join(root, "evidence.json"), "utf8"),
	) as EvaluationEvidence & {
		commands?: {
			body?: { command_type?: string; status?: string; error?: unknown };
		}[];
	};
	if (evidence.commands)
		evidence.captainCommands = evidence.commands.flatMap((command) =>
			command.body?.command_type === "captain_turn.submit"
				? [{ status: command.body.status, error: command.body.error }]
				: [],
		);
	const databasePath = realpathSync(previous.database_path);
	if (!databasePath.startsWith(`${root}/state/`))
		throw new Error("Run database escapes the exact owned state directory.");
	const db = new Database(databasePath, { readonly: true, strict: true });
	let typeScriptChildren:
		| ReturnType<typeof observeTypeScriptChildren>
		| undefined;
	try {
		const storage = (await import(
			pathToFileURL(join(previous.source_root, "src/storage/index.ts")).href
		)) as typeof import("../../../storage");
		const identity = db
			.query("SELECT session_id FROM storage_metadata")
			.get() as { session_id: string };
		const tx: StorageTransaction = {
			sqlite: db as unknown as SqliteDatabase,
			session: {
				session_id: identity.session_id,
				db_path: databasePath,
				project_root: previous.workspace,
			},
		};
		const readHandle: SessionDbHandle = {
			...tx,
			transaction: (work) => work(tx),
			close() {},
		};
		const row = db
			.query(
				`SELECT item.text_body, item.item_id, turn_row.turn_id FROM conversation_items item JOIN turns turn_row ON turn_row.turn_id=item.producer_turn_id WHERE item.conversation_id='conversation_captain' AND item.item_kind='assistant_output' ORDER BY turn_row.turn_ordinal DESC, item.item_ordinal DESC LIMIT 1`,
			)
			.get() as {
			text_body: string | null;
			item_id: string;
			turn_id: string;
		} | null;
		evidence.answer = row?.text_body ?? "";
		evidence.graphVersions = storage.listGraphVersionsSync(tx);
		evidence.flowRuns = storage.listFlowRunsSync(tx);
		evidence.tools = storage.listToolInvocationsSync(tx);
		evidence.actors = storage.listAgentActorsSync(tx);
		evidence.modelCalls = storage.listModelCallsSync(tx);
		evidence.nodeRuns = evidence.flowRuns.flatMap((run) =>
			storage.listNodeRunsSync(tx, run.flow_run_id),
		);
		evidence.nodeResults = evidence.flowRuns.flatMap((run) =>
			storage.listNodeResultsSync(tx, run.flow_run_id),
		);
		evidence.inputRequests = evidence.flowRuns.flatMap((run) =>
			storage.listInputRequestsSync(tx, run.flow_run_id),
		);
		evidence.variables = evidence.flowRuns.flatMap((run) =>
			storage.listFlowRunVariablesSync(tx, run.flow_run_id),
		);
		evidence.guardChecks = evidence.flowRuns.flatMap((run) =>
			storage.listGuardChecksSync(tx, run.flow_run_id),
		);
		evidence.typeScriptExecutions = evidence.flowRuns.flatMap((run) =>
			storage.listTypeScriptExecutionsSync(tx, run.flow_run_id),
		);
		evidence.outputs = (
			await storage.listAllOutputNodeEmissions(readHandle)
		).map((item) => item.output_text);
		const turns = storage.listConversationTurnsSync(tx, {
			conversation_id: "conversation_captain",
		});
		evidence.captainTurnIds = turns.map((turn) => turn.turn_id);
		evidence.captainAnswers = turns.map(
			(turn) =>
				storage
					.readConversationTurnTranscriptSync(
						tx,
						"conversation_captain",
						turn.turn_id,
					)
					?.produced_items.filter(
						(item) => item.item_kind === "assistant_output",
					)
					.at(-1)?.text_body ?? "",
		);
		const entry = getEvaluationCase(previous.case_id);
		if (
			entry.requireGuard ||
			[
				"graph-update-context",
				"graph-restore",
				"graph-data-join",
				"graph-input-transform",
			].includes(entry.id)
		) {
			typeScriptChildren = observeTypeScriptChildren(
				root,
				`${outputName.slice(0, -5)}-`,
			);
			evidence.guardProbeChecks = await probeGuardContract(
				previous.source_root,
				entry,
				evidence,
			);
			evidence.revisionProbeChecks = await probeRevisionContract(
				previous.source_root,
				entry,
				evidence,
			);
			evidence.dataProbeChecks = await probeDataInputContract(
				previous.source_root,
				entry,
				evidence,
			);
			await typeScriptChildren.stop();
		}
		const result = scoreEvaluation(entry, evidence);
		const eligibility = assessEvaluationEligibility(previous);
		const sha = (text: string | Buffer) =>
			createHash("sha256").update(text).digest("hex");
		const rescored = {
			reason,
			rescored_at: new Date().toISOString(),
			original_summary_sha256: sha(readFileSync(join(root, "summary.json"))),
			original_success: previous.success,
			case_id: entry.id,
			original_case_sha256: previous.case_sha256,
			case_sha256: sha(JSON.stringify(entry)),
			checker_sha256: sha(readFileSync(join(import.meta.dir, "scoring.ts"))),
			rescore_components_sha256: Object.fromEntries(
				[
					"rescore.ts",
					"scoring.ts",
					"context-checks.ts",
					"context-cases.ts",
					"metrics.ts",
					"guard-contract.ts",
					"observation.ts",
					"case-catalog.ts",
					"eligibility.ts",
					"process-observation.ts",
					"../../support/promptEvaluation/runtimeFixtures.ts",
				].map((file) => [
					file,
					sha(readFileSync(join(import.meta.dirname, file))),
				]),
			),
			answer_source: {
				database_path: databasePath,
				item_id: row?.item_id,
				turn_id: row?.turn_id,
			},
			task_success: result.taskOutcome === "unknown" ? null : result.success,
			task_outcome: result.taskOutcome,
			unknown_checks: result.unknownChecks,
			success: result.success && eligibility.every((check) => check.passed),
			checks: [...result.checks, ...eligibility],
			original_runtime_error: previous.runtime_error,
			guard_code_probes: evidence.guardProbeChecks,
			revision_code_probes: evidence.revisionProbeChecks,
			data_code_probes: evidence.dataProbeChecks,
			guard_probe_processes: typeScriptChildren?.snapshot(),
		};
		writeFileSync(target, JSON.stringify(rescored, null, 2));
		return rescored;
	} finally {
		try {
			await typeScriptChildren?.stop();
		} finally {
			typeScriptChildren?.restore();
			db.close();
		}
	}
}

if (import.meta.main) {
	const index = process.argv.indexOf("--run-root");
	const root = index >= 0 ? process.argv[index + 1] : undefined;
	if (!root)
		throw new Error(
			"Usage: bun src/test/tooling/promptEvaluation/rescore.ts --run-root EXACT_COMPLETED_RUN_ROOT [--reason TEXT]",
		);
	const reasonIndex = process.argv.indexOf("--reason");
	const outputIndex = process.argv.indexOf("--output");
	console.log(
		JSON.stringify(
			await rescoreEvaluation(
				root,
				reasonIndex >= 0
					? (process.argv[reasonIndex + 1] ?? "Checker update")
					: "Use normalized persisted assistant output and current task constraints",
				outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined,
			),
			null,
			2,
		),
	);
}
