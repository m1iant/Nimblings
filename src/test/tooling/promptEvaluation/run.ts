import { exportGraphSource, type AuthoredGraphRevision } from "../../../graph";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AppServerContext, GraphPreviewRecord } from "../../../server";
import type { JsonValue } from "../../../core";
import type { ModelProviderAdapter } from "../../../model";
import type { ProcessSupervisorObservedChild } from "../../../tools/shell/processSupervisor";
import { EVALUATION_CASES, type EvaluationCase, getEvaluationCase } from "./caseCatalog";
import { summarizeExecution } from "./metrics";
import {
	currentObservedCall,
	matchesExperimentWireSettings,
	observeHostedWebSearchSse,
	selectHostedWebSearchObservation,
	type HostedSseObservation,
	ObservedProviderAdapter,
	summarizeUsage,
} from "./observation";
import {
	type EvaluationEvidence,
	scoreEvaluation,
	summarizeTools,
} from "./scoring";
import {
	probeGuardContract,
	probeRevisionContract,
	probeDataInputContract,
} from "./guardContract";
import {
	assessEvaluationEligibility,
	type EvaluationConditions,
} from "./eligibility";
import { createEvaluationCapabilities } from "../../support/promptEvaluation/runtimeFixtures";
import {
	createObservedSupervisor,
	observeTypeScriptChildren,
} from "./processObservation";
import { createMemoryGraphPreviewStore } from "../../support/fakes/graphPreviewStoreMemory";

export type EvaluationOptions = {
	sourceRoot: string;
	providerSourceRoot?: string;
	artifactRoot: string;
	model: string;
	effort: "high" | "xhigh";
	caseId: string;
	/** A case kept outside the catalog (JSON with the EvaluationCase fields); its id must equal caseId. */
	caseFile?: string;
	maxCalls: number;
	timeoutMs: number;
	/** Keep each provider request body exactly as sent (wire-request-N.json, mode 0600) for resend.ts. */
	saveWireBodies?: boolean;
	/**
	 * Refuse every model request from the first one outside the first request's conversation on: a delegated
	 * Agent has started, so the run ends right after the delegating reply instead of doing the delegated work.
	 */
	stopAtChild?: boolean;
	/**
	 * Keep every model request outside the first request's conversation pending until the run ends: delegated
	 * Agents look busy and never return, while the delegating conversation goes on. With holdIdleMs the run ends
	 * once that conversation has been quiet that long after the first held request.
	 */
	holdChildren?: boolean;
	holdIdleMs?: number;
	/** With holdChildren: end the run after this many more requests of the first conversation once a request is held. */
	holdExtraCalls?: number;
};

export function snapshotWorkspace(root: string): Record<string, string> {
	const files: Record<string, string> = {};
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile())
				files[relative(root, path)] = readFileSync(path, "utf8");
			else files[relative(root, path)] = "<non-regular-file>";
		}
	}
	walk(root);
	return files;
}

function sha256(value: string | Buffer) {
	return createHash("sha256").update(value).digest("hex");
}

function productionSourceHash(root: string) {
	const hash = createHash("sha256");
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name);
			if (relative(root, path) === "src/test") continue;
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) {
				hash.update(relative(root, path));
				hash.update("\0");
				hash.update(readFileSync(path));
			}
		}
	}
	walk(join(root, "src"));
	return hash.digest("hex");
}

export async function confirmAndRunGraph(input: {
	context: AppServerContext;
	captainCommand: unknown;
	app: typeof import("../../../server");
	storage: typeof import("../../../storage");
	deadline: number;
	beforeRun?: () => void;
	inputAnswer?: string;
	/** Answers for the run's successive questions, in order; the last repeats. */
	answerSequence?: readonly string[];
	commandSuffix?: string;
}): Promise<unknown[]> {
	const { context, app, storage } = input;
	let answered = 0;
	const command = input.captainCommand as
		| {
				body?: {
					status?: string;
					error?: unknown;
					result_ref?: { graph_preview_id?: string; graph_id?: string };
				};
		  }
		| undefined;
	if (command?.body?.status === "failed")
		throw new Error(
			`Captain command failed: ${JSON.stringify(command.body.error)}`,
		);
	const resultRef = command?.body?.result_ref;
	let preview = resultRef?.graph_preview_id
		? await context.graphPreviewStore?.read(resultRef.graph_preview_id)
		: resultRef?.graph_id
			? await context.graphPreviewStore?.readLatestByGraph(resultRef.graph_id)
			: undefined;
	if (!preview && !resultRef?.graph_preview_id && !resultRef?.graph_id) {
		const sessionPreviews =
			(await context.graphPreviewStore?.listBySession(context.sessionId)) ?? [];
		const graphIds = [...new Set(sessionPreviews.map((item) => item.graph_id))];
		if (graphIds.length === 1 && graphIds[0])
			preview = await context.graphPreviewStore?.readLatestByGraph(graphIds[0]);
	}
	if (!preview) throw new Error("No current Graph preview exists.");
	const confirmed = await app.postGraphPreviewConfirmRoute(
		context,
		{ sessionId: context.sessionId },
		{
			client_command_id: `eval_confirm${input.commandSuffix ?? ""}`,
			payload: {
				graph_id: preview.graph_id,
				preview_id: preview.graph_preview_id,
				preview_hash: preview.preview_hash,
				confirmed: true,
				source: "captain_control_command",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
	);
	input.beforeRun?.();
	const started = await app.runGraphVersionCommand(context, {
		graphId: preview.graph_id,
		graphVersionId: preview.graph_snapshot_id,
		clientCommandId: `eval_run${input.commandSuffix ?? ""}`,
		requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" },
	});
	const run = (await storage.listFlowRuns(context.db)).at(-1);
	if (!run)
		throw new Error(
			`FlowRun did not create a FlowRun: ${JSON.stringify({ confirmed, started })}`,
		);
	while (true) {
		if (Date.now() >= input.deadline)
			throw new Error("Task deadline reached while draining FlowRun.");
		const current = await storage.readFlowRun(context.db, run.flow_run_id);
		if (
			["succeeded", "failed", "cancelled", "interrupted"].includes(
				current?.status ?? "",
			)
		)
			break;
		const pendingInputs = (
			await storage.listInputRequestsSync(context.db, run.flow_run_id)
		).filter((request) => request.status === "pending");
		const nextAnswer = () => input.answerSequence?.length
			? input.answerSequence[Math.min(answered++, input.answerSequence.length - 1)]
			: input.inputAnswer;
		if (pendingInputs.length && (input.inputAnswer !== undefined || input.answerSequence?.length)) {
			for (const pending of pendingInputs)
				await app.answerInputRequestCommand(context, {
					inputRequestId: pending.input_request_id,
					answer: nextAnswer() ?? "",
					clientCommandId: `eval_answer_${pending.input_request_id}`,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					},
				});
			continue;
		}
		const result = await context.flowRuntimeService?.kick({
			flowRunId: run.flow_run_id,
			reason: "test_drain",
		});
		if (result?.result.kind === "blocked") {
			if (
				result.result.reason === "waiting_input" &&
				(input.inputAnswer !== undefined || input.answerSequence?.length)
			) {
				await new Promise((done) => setTimeout(done, 25));
				continue;
			}
			if (result.result.reason === "waiting_agent") {
				await context.agentRuntime?.drainReadyTurns();
				await new Promise((done) => setTimeout(done, 25));
				continue;
			}
		}
		if (result?.result.kind === "blocked" || result?.result.kind === "idle")
			break;
	}
	return [confirmed, started];
}

export async function reopenEvaluationRoot(input: {
	context: AppServerContext;
	storage: typeof import("../../../storage");
	workspace: string;
	stateDir: string;
	beforePrompt: number;
	createContext: (db: AppServerContext["db"]) => AppServerContext;
}) {
	const { context, storage } = input;
	const priorTurns = await storage.listConversationTurns(context.db, {
		conversation_id: "conversation_captain",
	});
	const stopped = await context.agentRuntime?.stop({
		timeoutMs: 5000,
	});
	if (stopped?.status !== "stopped")
		throw new Error("Captain reload requires all writers stopped");
	const priorPath = context.db.session.db_path;
	await storage.closeSessionDb(context.db);
	const { db } = await storage.openSessionDb({
		session_id: context.sessionId,
		project_root: input.workspace,
		state_dir: input.stateDir,
	});
	try {
		const nextContext = input.createContext(db);
		const recoveredTurns = await storage.listConversationTurns(db, {
			conversation_id: "conversation_captain",
		});
		return {
			db,
			context: nextContext,
			evidence: {
				before_prompt: input.beforePrompt,
				db_path: db.session.db_path,
				same_database: priorPath === db.session.db_path,
				prior_turn_ids: priorTurns.map((turn) => turn.turn_id),
				recovered_turn_ids: recoveredTurns.map((turn) => turn.turn_id),
				agent_stop: stopped.status,
				database_closed_before_reopen: true,
			},
		};
	} catch (error) {
		await storage.closeSessionDb(db);
		throw error;
	}
}

export async function runEvaluation(options: EvaluationOptions) {
	const entry = options.caseFile ? readCaseFile(options.caseFile, options.caseId) : getEvaluationCase(options.caseId);
	if (options.effort !== "xhigh" && options.effort !== "high")
		throw new Error("This experiment requires explicit high or xhigh effort.");
	if (
		!Number.isSafeInteger(options.maxCalls) ||
		options.maxCalls < 1 ||
		!Number.isSafeInteger(options.timeoutMs) ||
		options.timeoutMs < 1
	)
		throw new Error("Budgets must be positive integers.");
	const sourceRoot = realpathSync(resolve(options.sourceRoot));
	const providerRoot = realpathSync(
		resolve(options.providerSourceRoot ?? sourceRoot),
	);
	const artifactRoot = resolve(options.artifactRoot);
	const authorizedRoot = resolve(
		import.meta.dir,
		"../../../..",
		"artifacts/prompt-evaluation",
	);
	if (
		!artifactRoot.startsWith(`${authorizedRoot}/`) ||
		artifactRoot.split("/").includes(".nimblings")
	)
		throw new Error(
			"Run directory must be a new child of the task-owned artifact root.",
		);
	if (existsSync(artifactRoot))
		throw new Error(
			`Refusing to reuse existing writable run directory: ${artifactRoot}`,
		);
	mkdirSync(dirname(artifactRoot), { recursive: true });
	if (
		!realpathSync(dirname(artifactRoot)).startsWith(`${authorizedRoot}/`) &&
		realpathSync(dirname(artifactRoot)) !== authorizedRoot
	)
		throw new Error("Artifact parent escapes the task-owned root.");
	mkdirSync(artifactRoot);
	const workspace = join(artifactRoot, "workspace");
	const stateDir = join(artifactRoot, "state");
	mkdirSync(workspace);
	mkdirSync(stateDir);
	for (const [path, body] of Object.entries(entry.files ?? {})) {
		mkdirSync(dirname(join(workspace, path)), { recursive: true });
		writeFileSync(join(workspace, path), body);
	}
	const beforeFiles = snapshotWorkspace(workspace);
	const sourceHash = productionSourceHash(sourceRoot);
	const app = (await import(
		pathToFileURL(join(sourceRoot, "src/server/index.ts")).href
	)) as typeof import("../../../server");
	const storage = (await import(
		pathToFileURL(join(sourceRoot, "src/storage/index.ts")).href
	)) as typeof import("../../../storage");
	const toolModule = (await import(
		pathToFileURL(join(sourceRoot, "src/tools/index.ts")).href
	)) as typeof import("../../../tools");
	const shellModule = (await import(
		pathToFileURL(join(sourceRoot, "src/tools/shell/processSupervisor.ts"))
			.href
	)) as typeof import("../../../tools/shell/processSupervisor");
	const provider = (await import(
		pathToFileURL(join(providerRoot, "src/model/index.ts")).href
	)) as typeof import("../../../model");
	// The real provider adapter spans src/model/providers/; hash its files in path order.
	const providerDir = join(providerRoot, "src/model/providers");
	const providerHash = sha256(
		Buffer.concat(
			readdirSync(providerDir, { recursive: true, encoding: "utf8" })
				.filter((path) => path.endsWith(".ts"))
				.sort()
				.map((path) => readFileSync(join(providerDir, path))),
		),
	);
	const caseHash = sha256(JSON.stringify(entry));
	const harnessHashes = Object.fromEntries(
		[
			"run.ts",
			"observation.ts",
			"../../../model/stream-finalizer.ts",
			"batch.ts",
			"metrics.ts",
			"scoring.ts",
			"guard-contract.ts",
			"case-catalog.ts",
			"context-cases.ts",
			"context-checks.ts",
			"../../support/promptEvaluation/runtimeFixtures.ts",
			"../../support/promptEvaluation/mcpServer.ts",
			"process-observation.ts",
			"eligibility.ts",
		].map((file) => [
			file,
			sha256(readFileSync(join(import.meta.dirname, file))),
		]),
	);
	const sessionId = `prompt_eval_${entry.id.replaceAll("-", "_")}`;
	const started = Date.now();
	const deadline = started + options.timeoutMs;
	const wireRequests: {
		ordinal: number;
		model_call_id?: string;
		observed_call_ordinal?: number;
		model?: unknown;
		reasoning?: unknown;
		settings_match?: boolean;
		elapsed_ms?: number;
		http_status?: number;
		content_type?: string | null;
		stream?: boolean;
		native_web_search?: boolean;
		hosted_observation_selected?: boolean;
		hosted_observation_reason?: string;
	}[] = [];
	let captainConversationKey: unknown;
	let stoppedAtChild = false;
	let heldChildRequests = 0;
	let captainCallsAfterHold = 0;
	let holdIdleTimer: ReturnType<typeof setTimeout> | undefined;
	const armHoldIdle = () => {
		if (!options.holdIdleMs) return;
		clearTimeout(holdIdleTimer);
		holdIdleTimer = setTimeout(() => adapter.abort(), options.holdIdleMs);
	};
	const hostedObservations: (HostedSseObservation & {
		wire_ordinal?: number;
		model_call_id?: string;
	})[] = [];
	const hostedReaders: Promise<void>[] = [];
	const requestEvidence: NonNullable<EvaluationEvidence["requests"]> = [];
	const reloadEvidence: NonNullable<EvaluationEvidence["reloads"]> = [];
	const adapter = new ObservedProviderAdapter(
		withFixedGraphRoot(entry.fixedGraph, new provider.HttpModelProviderAdapter({
			provider_id: "openai",
			authSource: { type: "codex_chatgpt" },
			liveProviderCalls: true,
			defaultReasoningEffort: options.effort,
			requestTimeoutMs: Math.min(options.timeoutMs, 180_000),
			async fetch(url, init) {
				// Never retain request headers, credentials, or arbitrary response bodies.
				let record: (typeof wireRequests)[number] | undefined;
				if (typeof init?.body === "string") {
					try {
						const body = JSON.parse(init.body) as Record<string, unknown>;
						if (typeof body.model === "string") {
							const call = currentObservedCall();
							record = {
								...selectHostedWebSearchObservation(body),
								ordinal: wireRequests.length + 1,
								model_call_id: call?.model_call_id,
								observed_call_ordinal: call?.ordinal,
								model: body.model,
								reasoning: body.reasoning,
								settings_match: matchesExperimentWireSettings(
									body,
									options.model,
									options.effort,
								),
							};
							wireRequests.push(record);
						}
					} catch {
						/* Non-JSON auth transport is passed through unchanged. */
					}
				}
				if (record && !record.settings_match)
					throw new Error(
						"Evaluation request model or reasoning effort drifted; request was not dispatched.",
					);
				if (record && options.holdChildren) {
					const key = (JSON.parse(String(init?.body)) as { prompt_cache_key?: unknown }).prompt_cache_key;
					if (captainConversationKey === undefined) captainConversationKey = key;
					if (key !== captainConversationKey) {
						heldChildRequests += 1;
						armHoldIdle();
						const signal = init?.signal;
						return await new Promise<Response>((_, reject) => {
							const stop = () => reject(signal?.reason ?? new Error("Held child request ended with the run."));
							if (signal?.aborted) stop();
							else signal?.addEventListener("abort", stop, { once: true });
						});
					}
					if (heldChildRequests) {
						armHoldIdle();
						captainCallsAfterHold += 1;
						if (options.holdExtraCalls !== undefined && captainCallsAfterHold > options.holdExtraCalls) {
							adapter.abort();
							throw new Error("Ended: enough calls after the first held request (--hold-extra-calls).");
						}
					}
				}
				if (record && options.stopAtChild) {
					const key = (JSON.parse(String(init?.body)) as { prompt_cache_key?: unknown }).prompt_cache_key;
					if (captainConversationKey === undefined) captainConversationKey = key;
					if (stoppedAtChild || key !== captainConversationKey) {
						// End the whole run here: a refused child call is retried by its node, which would keep the run
						// open until the watchdog without recording anything more.
						if (!stoppedAtChild) adapter.abort();
						stoppedAtChild = true;
						throw new Error("Stopped at the first model request outside the first conversation (--stop-at-child).");
					}
				}
				// Outside the parse guard: a failed write stops the request instead of sending it unrecorded.
				if (record && options.saveWireBodies)
					writeFileSync(
						join(artifactRoot, `wire-request-${record.ordinal}.json`),
						String(init?.body),
						{ mode: 0o600 },
					);
				const began = Date.now();
				const response = await fetch(url, init);
				if (record) {
					record.http_status = response.status;
					record.content_type = response.headers.get("content-type");
					record.elapsed_ms = Date.now() - began;
				}
				if (record?.stream) {
					hostedReaders.push(
						observeHostedWebSearchSse(response.clone().body).then(
							(observed) => {
								const observation = {
									...observed,
									wire_ordinal: record?.ordinal,
									model_call_id: record?.model_call_id,
								};
								if (record?.hosted_observation_selected)
									hostedObservations.push(observation);
								const call = adapter.calls.find(
									(item) => item.ordinal === record?.observed_call_ordinal,
								);
								if (call && observed.usage)
									call.wire_usage = { ...call.wire_usage, ...observed.usage };
								appendFileSync(
									join(artifactRoot, "wire-response-observations.jsonl"),
									`${JSON.stringify(observation)}\n`,
								);
							},
						),
					);
				}
				return response;
			},
		})),
		{
			maxCalls: options.maxCalls,
			deadline,
			onRequest(call, input) {
				requestEvidence.push({
					model_call_id: call.model_call_id,
					request: structuredClone(input.request),
				});
				writeFileSync(
					join(artifactRoot, `request-${call.ordinal}.json`),
					JSON.stringify(input.request, null, 2),
				);
				appendFileSync(
					join(artifactRoot, "progress.jsonl"),
					`${JSON.stringify({ event: "model_started", ...call })}\n`,
				);
			},
			onSettled(call) {
				writeFileSync(
					join(artifactRoot, `call-${call.ordinal}.json`),
					JSON.stringify(call, null, 2),
				);
				appendFileSync(
					join(artifactRoot, "progress.jsonl"),
					`${JSON.stringify({ event: "model_settled", ordinal: call.ordinal, status: call.status, usage: call.usage, elapsed_ms: call.elapsed_ms })}\n`,
				);
			},
		},
	);
	const children: ProcessSupervisorObservedChild[] = [];
	const supervisor = createObservedSupervisor(
		shellModule.ShellProcessSupervisor,
		(child) => {
			children.push(child);
			appendFileSync(
				join(artifactRoot, "processes.jsonl"),
				`${JSON.stringify({ pid: child.pid, process_group_id: child.process_group_id, process_ref: child.process_ref })}\n`,
			);
		},
	);
	const typeScriptChildren = observeTypeScriptChildren(artifactRoot);
	const timer = setTimeout(() => {
		adapter.abort();
		for (const child of children) void child.stop();
		void typeScriptChildren.stop();
	}, options.timeoutMs);
	let { db } = await storage
		.openSessionDb({
			session_id: sessionId,
			project_root: workspace,
			state_dir: stateDir,
		})
		.catch(async (error: unknown) => {
			clearTimeout(timer);
			await typeScriptChildren.stop();
			typeScriptChildren.restore();
			throw error;
		});
	let context: AppServerContext | undefined;
	let runtimeError: string | undefined;
	const gradingErrors: string[] = [];
	const commands: unknown[] = [];
	const stageFiles: Record<string, Record<string, string>> = {};
	let cleanup: NonNullable<EvaluationConditions["cleanup"]> & {
		listener_ports?: number[];
	} = {};
	let evidence: EvaluationEvidence;
	const previewRecords = new Map<string, GraphPreviewRecord>();
	let capabilities:
		| Awaited<ReturnType<typeof createEvaluationCapabilities>>
		| undefined;
	try {
		await app.ensureCaptainSessionFacts(db, "Prompt evaluation", undefined);
		const previewStore = createMemoryGraphPreviewStore();
		capabilities = await createEvaluationCapabilities({
			sourceRoot,
			workspace,
			artifactRoot,
			entry,
			model: options.model,
			effort: options.effort,
		});
		const createContext = (activeDb = db) =>
			app.createProviderBackedCaptainGraphGeneratorAppServerContext({
				sessionId,
				projectRoot: workspace,
				db: activeDb,
				adapter,
				model: { provider_id: "openai", model_id: options.model },
				graphGeneratorModel: { provider_id: "openai", model_id: options.model },
				captainContextCompactionThresholdTokens: entry.compactionThresholdTokens,
				shellSupervisor: supervisor,
				graphPreviewStore: {
					...previewStore,
					async write(record) {
						await previewStore.write(record);
						previewRecords.set(
							record.graph_preview_id,
							structuredClone(record),
						);
						writeFileSync(
							join(artifactRoot, "previews.json"),
							JSON.stringify([...previewRecords.values()], null, 2),
						);
					},
				},
				extraHandlers: [
					...toolModule.createFileSystemToolHandlers({ defaultCwd: workspace }),
					...(capabilities?.handlers ?? []),
				],
				teammateRegistry: capabilities?.teammateRegistry,
				captainRuntimeLimits: {
					maxModelCallsPerTurn: options.maxCalls,
					maxToolInvocationsPerTurn: options.maxCalls * 4,
				},
			});
		context = createContext();
		let runIndex = 0;
		const runGraph = async (captainCommand: unknown) => {
			const activeContext = context;
			if (!activeContext) throw new Error("No active context for FlowRun");
			commands.push(
				...(await confirmAndRunGraph({
					context: activeContext,
					captainCommand,
					app,
					storage,
					deadline,
					commandSuffix: `_${++runIndex}`,
					inputAnswer: entry.inputAnswers?.[runIndex - 1] ?? entry.inputAnswer,
					answerSequence: entry.answerSequence,
					beforeRun() {
						stageFiles.before_run = snapshotWorkspace(workspace);
					},
				})),
			);
		};
		for (const [index, prompt] of entry.prompts.entries()) {
			if (entry.reloadBeforePrompts?.includes(index + 1)) {
				const reopened = await reopenEvaluationRoot({
					context,
					storage,
					workspace,
					stateDir,
					beforePrompt: index + 1,
					createContext,
				});
				db = reopened.db;
				context = reopened.context;
				reloadEvidence.push(reopened.evidence);
			}
			if (Date.now() >= deadline || adapter.budgetRejections.length)
				throw new Error("Task budget exhausted before next user prompt.");
			const command = await app.postCaptainUserMessageRoute(
				context,
				{ sessionId },
				{
					client_command_id: `eval_prompt_${index + 1}`,
					payload: {
						message_text: prompt,
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			commands.push(command);
			await context.agentRuntime?.drainReadyTurns();
			await context.captainInteractionService?.kickCaptainQueue?.(
				"conversation_captain",
			);
			const captainResult = commands.at(-1) as
				| { body?: { status?: string; error?: unknown } }
				| undefined;
			if (captainResult?.body?.status === "failed") {
				writeFileSync(
					join(artifactRoot, "commands.json"),
					JSON.stringify(commands, null, 2),
				);
				throw new Error(
					`Captain command failed: ${JSON.stringify(captainResult.body.error)}`,
				);
			}
			if (entry.runGraphAfterPrompts?.includes(index + 1))
				await runGraph(command);
			stageFiles[`after_prompt_${index + 1}`] = snapshotWorkspace(workspace);
			if (index === 0 && entry.userFileChangeAfterFirstPrompt) {
				for (const [path, body] of Object.entries(
					entry.userFileChangeAfterFirstPrompt,
				))
					writeFileSync(join(workspace, path), body);
				stageFiles.after_explicit_user_file_change =
					snapshotWorkspace(workspace);
			}
			writeFileSync(
				join(artifactRoot, "commands.json"),
				JSON.stringify(commands, null, 2),
			);
		}
		if (entry.runGraph && !entry.runGraphAfterPrompts?.length) {
			const lastCaptainCommand = commands.at(-1);
			for (let repeat = 0; repeat < (entry.runGraphTimes ?? 1); repeat++)
				await runGraph(lastCaptainCommand);
		}
	} catch (error) {
		runtimeError = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timer);
		adapter.abort();
		const cleanupErrors: string[] = [];
		const onCleanupError = (error: unknown) => {
			cleanupErrors.push(
				error instanceof Error ? error.message : String(error),
			);
		};
		let agentStop = await context?.agentRuntime
			?.stop({
				timeoutMs: 5000,
			})
			.catch(onCleanupError);
		for (const child of children)
			if (child.isTreeAlive()) await child.stop().catch(onCleanupError);
		const capabilityCleanup = await capabilities
			?.close?.()
			.catch(onCleanupError);
		if (
			agentStop?.status === "timed_out" ||
			(context?.agentRuntime && !agentStop)
		) {
			cleanupErrors.push(
				"Agent shutdown exceeded the initial grace period; waited for all writers before closing DB.",
			);
			await context?.agentRuntime?.waitForIdle().catch(onCleanupError);
			agentStop = await context?.agentRuntime
				?.stop({ timeoutMs: 5000 })
				.catch(onCleanupError);
		}
		if (cleanupErrors.length)
			runtimeError = [runtimeError, ...cleanupErrors]
				.filter(Boolean)
				.join("; ");
		cleanup = {
			agent_stop: agentStop || undefined,
			capabilities: capabilityCleanup as { alive?: boolean } | undefined,
			cleanup_errors: cleanupErrors,
			processes: children.map((child) => ({
				pid: child.pid,
				process_group_id: child.process_group_id,
				alive: child.isTreeAlive(),
			})),
			listener_ports: [],
			database_closed: false,
		};
	}
	const runtimeFinished = Date.now();
	try {
		await Promise.all(hostedReaders);
		const flowRuns = await storage.listFlowRuns(db);
		const captainTurns = await storage.listConversationTurns(db, {
			conversation_id: "conversation_captain",
		});
		const captainTranscripts = await Promise.all(
			captainTurns.map((turn) =>
				storage.readConversationTurnTranscript(
					db,
					"conversation_captain",
					turn.turn_id,
				),
			),
		);
		const answer =
			captainTranscripts
				.at(-1)
				?.produced_items.filter((item) => item.item_kind === "assistant_output")
				.at(-1)?.text_body ?? "";
		evidence = {
			answer,
			requests: requestEvidence,
			reloads: reloadEvidence,
			captainCommands: commands.flatMap((command) => {
				const body = (
					command as {
						body?: { command_type?: string; status?: string; error?: unknown };
					}
				).body;
				return body?.command_type === "captain_turn.submit"
					? [{ status: body.status, error: body.error }]
					: [];
			}),
			files: snapshotWorkspace(workspace),
			beforeFiles,
			graphVersions: await storage.listGraphVersions(db),
			tools: await storage.listToolInvocationsSync(db),
			flowRuns: flowRuns,
			previewRecords: [...previewRecords.values()],
			stageFiles,
			guardChecks: (
				await Promise.all(
					flowRuns.map(async (run) => storage.listGuardChecksSync(db, run.flow_run_id)),
				)
			).flat(),
			typeScriptExecutions: (
				await Promise.all(
					flowRuns.map(async (run) =>
						storage.listTypeScriptExecutionsSync(db, run.flow_run_id),
					),
				)
			).flat(),
			nodeResults: (
				await Promise.all(
					flowRuns.map(async (run) => storage.listNodeResultsSync(db, run.flow_run_id)),
				)
			).flat(),
			nodeRuns: (
				await Promise.all(
					flowRuns.map(async (run) => storage.listNodeRunsSync(db, run.flow_run_id)),
				)
			).flat(),
			variables: (
				await Promise.all(
					flowRuns.map((run) => storage.listFlowRunVariables(db, run.flow_run_id)),
				)
			).flat(),
			hostedToolCalls: [
				...new Map(
					[
						...adapter.calls.flatMap((call) =>
							(call.response?.hosted_tool_calls ?? []).map((tool) => ({
								...tool,
								model_call_id: call.model_call_id,
							})),
						),
						...hostedObservations.flatMap((observation) =>
							observation.calls.map((tool) => ({
								...tool,
								model_call_id: observation.model_call_id,
							})),
						),
					].map((tool) => [
						`${tool.model_call_id}:${tool.provider_tool_call_id}`,
						tool,
					]),
				).values(),
			],
			hostedObservationComplete:
				hostedObservations.length > 0 &&
				hostedObservations.every((observation) => observation.complete),
			captainTurnIds: captainTurns.map((turn) => turn.turn_id),
			captainAnswers: captainTranscripts.map(
				(transcript) =>
					transcript?.produced_items
						.filter((item) => item.item_kind === "assistant_output")
						.at(-1)?.text_body ?? "",
			),
			teammates: await context?.teammateRegistry?.list(workspace),
			actors: storage.listAgentActorsSync(db),
			modelCalls: await storage.listModelCallsSync(db),
			inputRequests: (
				await Promise.all(
					flowRuns.map(async (run) => storage.listInputRequestsSync(db, run.flow_run_id)),
				)
			).flat(),
			checkpoints: captainTranscripts
				.flatMap((transcript) => transcript?.produced_items ?? [])
				.filter(
					(item) =>
						(item.json_body as { checkpoint_kind?: string } | undefined)
							?.checkpoint_kind === "contextCheckpoint",
				)
				.map((item) => ({ item_id: item.item_id, json_body: item.json_body })),
			compactionCalls: adapter.calls
				.filter((call) => call.model_call_id?.includes("_context_compaction_"))
				.map((call) => ({
					model_call_id: call.model_call_id,
					tool_ids_available: call.tool_ids_available,
					returned_tool_calls: call.response?.tool_calls?.length ?? 0,
				})),
			outputs: (await storage.listAllOutputNodeEmissions(db)).map(
				(output) => output.output_text,
			),
		};
		const probe = async (
			name: string,
			operation: typeof probeGuardContract,
		) => {
			try {
				return await operation(sourceRoot, entry, evidence);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				gradingErrors.push(`${name}: ${detail}`);
				return [{ id: `${name}_probe_error`, passed: false, detail }];
			}
		};
		evidence.guardProbeChecks = await probe("guard", probeGuardContract);
		evidence.revisionProbeChecks = await probe(
			"revision",
			probeRevisionContract,
		);
		evidence.dataProbeChecks = await probe("data", probeDataInputContract);
		writeFileSync(
			join(artifactRoot, "evidence.json"),
			JSON.stringify(
				{
					...evidence,
					captainTranscripts: captainTranscripts,
					commands,
				},
				null,
				2,
			),
		);
	} finally {
		await typeScriptChildren.stop().catch((error: unknown) => {
			runtimeError = [
				runtimeError,
				error instanceof Error ? error.message : String(error),
			]
				.filter(Boolean)
				.join("; ");
		});
		Object.assign(cleanup as object, {
			typescript_processes: typeScriptChildren.snapshot(),
		});
		typeScriptChildren.restore();
		await storage.closeSessionDb(db);
		(cleanup as { database_closed: boolean }).database_closed = true;
	}
	const scored = scoreEvaluation(entry, evidence);
	const sourceHashEnd = productionSourceHash(sourceRoot);
	const eligibility = assessEvaluationEligibility({
		requested_model: options.model,
		requested_effort: options.effort,
		source_sha256: sourceHash,
		source_sha256_end: sourceHashEnd,
		wire_requests: wireRequests,
		runtime_error: runtimeError,
		budget_rejections: adapter.budgetRejections,
		cleanup,
	});
	const toolCoverage = summarizeTools(
		evidence.tools,
		context?.toolRuntimeManifest?.tool_ids ?? [],
		adapter.calls.flatMap((call) => call.tool_ids_available),
		evidence.hostedToolCalls,
	);
	const graphAttempts = evidence.tools.filter((tool) =>
		/^tool:graph\.(create|update|restore)$/u.test(tool.tool_id),
	);
	const summary = {
		task_id: "PROMPT-CONTEXT-OPTIMIZATION-002",
		case_id: entry.id,
		split: entry.split,
		case_sha256: caseHash,
		requested_model: options.model,
		requested_effort: options.effort,
		wire_requests: wireRequests,
		hosted_tool_observations: hostedObservations,
		source_root: sourceRoot,
		source_sha256: sourceHash,
		source_sha256_end: sourceHashEnd,
		harness_sha256: harnessHashes,
		provider_source_root: providerRoot,
		provider_adapter_sha256: providerHash,
		checker_sha256: sha256(readFileSync(join(import.meta.dir, "scoring.ts"))),
		artifact_root: artifactRoot,
		workspace,
		database_path: db.session.db_path,
		runner_pid: process.pid,
		started_at: new Date(started).toISOString(),
		elapsed_ms: runtimeFinished - started,
		grading_ms: Date.now() - runtimeFinished,
		evaluation_elapsed_ms: Date.now() - started,
		budgets: { max_calls: options.maxCalls, timeout_ms: options.timeoutMs },
		budget_rejections: adapter.budgetRejections,
		runtime_error: runtimeError,
		grading_errors: gradingErrors,
		task_success:
			gradingErrors.length || scored.taskOutcome === "unknown"
				? null
				: scored.success,
		task_outcome: gradingErrors.length ? "unknown" : scored.taskOutcome,
		unknown_checks: scored.unknownChecks,
		success:
			!gradingErrors.length &&
			scored.success &&
			eligibility.every((check) => check.passed),
		checks: [...scored.checks, ...eligibility],
		usage: {
			...summarizeUsage(adapter.calls),
			scope: "text_model_calls_including_retries_and_child_agents",
			external_model_usage_complete: !evidence.tools.some(
				(tool) => tool.tool_id === "tool:image.generate",
			),
			external_tool_fees_measured: false,
		},
		tool_requests: adapter.calls.flatMap((call) =>
			(call.response?.tool_calls ?? []).map((tool) => ({
				model_call_id: call.model_call_id,
				observed_call_ordinal: call.ordinal,
				tool_id: tool.tool_id,
				tool_call_id: tool.tool_call_id,
			})),
		),
		model_calls: adapter.calls.map(({ response: ignoredResponse, ...call }) => call),
		graph_attempts: graphAttempts.length,
		first_graph_candidate_tool_success: graphAttempts[0]?.outcome === "success",
		tool_coverage: toolCoverage,
		execution_metrics: summarizeExecution(adapter.calls, evidence.tools),
		cleanup,
		limitations: [
			"No browser or human comprehension/visual acceptance.",
			"Joke checks establish structure only; humor/topic quality remains unscored.",
			"Unexercised and unavailable tools are not coverage passes.",
		],
	};
	writeFileSync(
		join(artifactRoot, "summary.json"),
		JSON.stringify(summary, null, 2),
	);
	return summary;
}

/**
 * For a case with fixedGraph: Captain's first reply submits that revision with graph.create and its next reply only
 * says it is saved, so the Graph's own nodes run on the real model exactly as given. A rejected create ends the
 * sample as a setup failure instead of letting any model repair it. Other requests go to the real adapter.
 */
export function withFixedGraphRoot(fixedGraph: unknown, delegate: ModelProviderAdapter): ModelProviderAdapter {
	if (fixedGraph === undefined) return delegate;
	const exported = exportGraphSource(fixedGraph as AuthoredGraphRevision);
	if (!exported.ok) throw new Error(`Fixed Graph source is invalid: ${exported.reason}`);
	return {
		id: delegate.id,
		capabilities: (selection) => delegate.capabilities(selection),
		async *stream(input) {
			const provenance = input.request.provenance;
			if (provenance?.conversation_id !== "conversation_captain" || provenance.node_run_id) {
				yield* delegate.stream(input);
				return;
			}
			const created = input.request.input.find((item) => item.tool_result?.toolCallId === "fixed_graph_create");
			if (created) {
				if (!created.tool_result?.ok) throw new Error(`Setup failed: the fixed Graph was rejected: ${created.text ?? ""}`.slice(0, 2000));
				yield { kind: "text_delta", text: "The Graph is saved." };
				yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
				return;
			}
			const toolCall = { tool_call_id: "fixed_graph_create", tool_id: "tool:graph.create", arguments_json: { source: exported.text } as JsonValue };
			yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [toolCall] } };
		},
	};
}

function readCaseFile(path: string, id: string): EvaluationCase {
	const entry = JSON.parse(readFileSync(path, "utf8")) as EvaluationCase;
	if (entry.id !== id) throw new Error(`Case file ${path} holds case ${entry.id}, not ${id}.`);
	if (!Array.isArray(entry.prompts) || !entry.prompts.every((prompt) => typeof prompt === "string") || !entry.prompts.length)
		throw new Error(`Case file ${path} needs a non-empty prompts array.`);
	if (entry.graph !== "forbidden" && entry.graph !== "required") throw new Error(`Case file ${path} needs graph forbidden or required.`);
	return entry;
}

function argument(name: string) {
	const index = process.argv.indexOf(name);
	return index < 0 ? undefined : process.argv[index + 1];
}
if (import.meta.main) {
	if (!process.argv.includes("--live")) {
		console.log(
			JSON.stringify(
				{
					live: false,
					cases: EVALUATION_CASES,
					usage:
						"bun src/test/tooling/promptEvaluation/run.ts --live --source-root ROOT --provider-source-root ROOT --artifact-root NEW_TASK_RUN_DIRECTORY --model gpt-5.6-sol --effort xhigh --case ten-jokes --max-calls 12 --timeout-ms 600000",
				},
				null,
				2,
			),
		);
	} else {
		const sourceRoot = argument("--source-root");
		const artifactRoot = argument("--artifact-root");
		const model = argument("--model");
		const caseId = argument("--case");
		const effort = argument("--effort");
		if (!sourceRoot || !artifactRoot || !model || !caseId || (effort !== "xhigh" && effort !== "high"))
			throw new Error(
				"Explicit source-root, artifact-root, model, case and --effort high or xhigh are required.",
			);
		const summary = await runEvaluation({
			sourceRoot,
			providerSourceRoot: argument("--provider-source-root"),
			artifactRoot,
			model,
			effort,
			caseId,
			caseFile: argument("--case-file"),
			maxCalls: Number(argument("--max-calls") ?? "16"),
			timeoutMs: Number(argument("--timeout-ms") ?? "600000"),
			saveWireBodies: process.argv.includes("--save-wire-bodies"),
			stopAtChild: process.argv.includes("--stop-at-child"),
			holdChildren: process.argv.includes("--hold-children"),
			holdIdleMs: argument("--hold-idle-ms") ? Number(argument("--hold-idle-ms")) : undefined,
			holdExtraCalls: argument("--hold-extra-calls") ? Number(argument("--hold-extra-calls")) : undefined,
		});
		console.log(JSON.stringify(summary, null, 2));
		if (!summary.success) process.exitCode = 1;
	}
}
