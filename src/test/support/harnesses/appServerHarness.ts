import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AppServerContext } from "../../../server";
import type {
	TeammateDefinition,
	TeammateMutationContext,
	TeammateRegistry,
	TeammateRegistrySnapshot,
	ConfigDiagnostic,
	ResolveTeammateRefsResult,
} from "../../../config";
import type { JsonValue } from "../../../core";
import type { compileGraph, DraftGraph } from "../../../graph";
import {
	appendStorageToolInvocationPersistenceEventInTx,
	createFlowRun,
	createNodeRun,
	ensureCaptainActorConversation,
	readFlowRun,
	markFlowRunRunning,
	startNodeRun,
	type SessionDbHandle,
} from "../../../storage";
import {
	buildLinearDraftGraph,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	javaHttpServerShellCommand,
} from "..";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
	testGraphIdForVersion,
	writeTestGraphPreview,
} from "./flowHarness";

export { testGraphIdForVersion, writeTestGraphPreview };
export {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../storage/tempSessionDbHooks";

export async function drainAppServerRuntime(
	context: AppServerContext,
	flowRunId: string,
): Promise<string | undefined> {
	if (!context.flowRuntimeService)
		throw new Error("AppServerContext missing FlowRuntimeService");
	for (let index = 0; index < 30; index += 1) {
		const kicked = await context.flowRuntimeService.kick({
			flowRunId: flowRunId,
			reason: "test_drain",
		});
		if (kicked.result.kind === "terminal") return kicked.result.status;
		if (kicked.result.kind === "blocked") return kicked.result.reason;
		if (kicked.result.kind === "idle")
			return (await readFlowRun(context.db, flowRunId))?.status;
	}
	throw new Error(
		`FlowRun ${flowRunId} did not become terminal while draining AppServer runtime`,
	);
}

export async function appendManagedAsyncShellProcessRow(
	db: SessionDbHandle,
	input: {
		suffix: string;
		operationId: string;
		processRef: string;
		ownerSuffix?: string;
		additionalNodeSuffixes?: readonly string[];
	},
): Promise<void> {
	const toolInvocationId = input.operationId;
	const ownerSuffix = input.ownerSuffix ?? input.suffix;
	const graphNodeId = `shell_${input.suffix}`;
	if (!input.ownerSuffix) {
		const nodeSuffixes = [
			input.suffix,
			...(input.additionalNodeSuffixes ?? []),
		];
		await createRunningGraphNodeFixture(db, {
			graphVersionId: `graph_version_${ownerSuffix}`,
			flowRunId: `flow_run_${ownerSuffix}`,
			nodeRunId: `node_run_${input.suffix}`,
			graphNodeId,
			draft: managedShellFixtureGraph(nodeSuffixes),
			createdAt: "2026-05-16T00:18:09.000Z",
		});
		for (const suffix of input.additionalNodeSuffixes ?? []) {
			createNodeRun(db, {
				node_run_id: `node_run_${suffix}`,
				flow_run_id: `flow_run_${ownerSuffix}`,
				graph_node_id: `shell_${suffix}`,
				status: "ready",
				created_at: "2026-05-16T00:18:09.000Z",
			});
			startNodeRun(db, `node_run_${suffix}`, "2026-05-16T00:18:09.000Z");
		}
	}
	const provenance = {
		session_id: db.session.session_id,
		actor_id: "actor_captain",
		flow_run_id: `flow_run_${ownerSuffix}`,
		node_run_id: `node_run_${input.suffix}`,
		graph_version_id: `graph_version_${ownerSuffix}`,
		graph_node_id: graphNodeId,
	};
	const toolInput = {
		command: "java SimpleHttpServer",
		cwd: db.session.project_root,
		mode: "background",
		readiness: { kind: "process_started" },
	};
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
				event_type: "tools.tool_invocation.started",
				tool_invocation_id: toolInvocationId,
				operation_id: input.operationId,
				provenance,
				payload: {},
				request_identity: {
					tool_id: "tool:shell.exec",
					tool_kind: "shell",
					invocation_surface: "shell_node",
					tool_spec: {
						tool_id: "tool:shell.exec",
						description: "Managed async Shell fixture.",
						input_schema: { type: "object" },
						kind: "shell",
					},
					input: toolInput,
					policy_evidence: { kind: "fixture" },
					provenance,
				},
			},
			"2026-05-16T00:18:10.000Z",
		),
	);
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
				event_type: "tools.tool_invocation.completed",
				tool_invocation_id: toolInvocationId,
				operation_id: input.operationId,
				provenance,
				payload: {
					tool_invocation_id: toolInvocationId,
					operation_id: input.operationId,
					operation_status: "finished",
					outcome: "success",
				},
				result: {
					ok: true,
					summary: `Started async shell process ${input.processRef}.`,
					structured: {
						mode: "background",
						command_display: "java SimpleHttpServer",
						cwd: db.session.project_root,
						process_ref: input.processRef,
						status: "ready",
						exit_code: null,
						signal: null,
						timed_out: false,
						duration_ms: 3,
						readiness: { kind: "process_started", status: "ready" },
					},
				},
			},
			"2026-05-16T00:18:11.000Z",
		),
	);
}

function managedShellFixtureGraph(nodeSuffixes: readonly string[]): DraftGraph {
	const builder = createGraphFixtureBuilder().start("start");
	for (const suffix of nodeSuffixes) {
		builder.toolNode(`shell_${suffix}`, {
			label: "Managed async Shell fixture",
			tool_name: "tool:shell.exec",
			input: {
				command: "java SimpleHttpServer",
				mode: "background",
				readiness: { kind: "process_started" },
			},
		});
	}
	builder.end("end");
	const graphNodeIds = nodeSuffixes.map((suffix) => `shell_${suffix}`);
	const path = ["start", ...graphNodeIds, "end"];
	for (let index = 0; index < path.length - 1; index += 1) {
		builder.edge(
			`edge_managed_shell_${index}`, path[index] as string, path[index + 1] as string,
		);
	}
	return builder.build();
}

export async function appendCaptainActor(
	db: SessionDbHandle,
	input: {
		conversationId: string;
		occurredAt: string;
	},
): Promise<void> {
	ensureCaptainActorConversation(db, {
		conversation_id: input.conversationId,
		created_at: input.occurredAt,
	});
}

type TeammateRegistryCall = {
	method: "list" | "get" | "create" | "update" | "delete" | "refresh";
	projectRoot: string;
	teammateId?: string;
	refreshMode?: "read_only_diagnostics" | "mutating";
	context?: {
		sessionId?: string;
		clientCommandId?: string;
		requestedBy?: TeammateMutationContext["requestedBy"];
	};
};

export function createTeammateAppServerContext(
	db: SessionDbHandle,
	teammateRegistry: TeammateRegistry,
): AppServerContext {
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource("server-teammate-boundary"),
		now: () => "2026-05-16T00:24:00.000Z",
		modelCompletion: () => "unused",
	});
	return {
		sessionId: "session_app_server",
		db,
		flowRunService: services.flowRunService,
		flowRuntimeService: services.flowRuntimeService,
		executionControlService: services.executionControlService,
		projectRoot: db.session.project_root,
		teammateRegistry: teammateRegistry,
	};
}

export function createInMemoryTeammateRegistry(
	initialTeammates: TeammateDefinition[] = [],
): {
	registry: TeammateRegistry;
	calls: TeammateRegistryCall[];
} {
	const records = new Map(
		initialTeammates.map((teammate) => [teammate.id, teammate]),
	);
	const revisionOrdinals = new Map(
		initialTeammates.map((teammate) => [teammate.id, 1]),
	);
	const calls: TeammateRegistryCall[] = [];
	const registry: TeammateRegistry = {
		async load(projectRoot: string): Promise<TeammateRegistrySnapshot> {
			return snapshot(projectRoot, records);
		},
		async list(projectRoot: string): Promise<TeammateDefinition[]> {
			calls.push({ method: "list", projectRoot });
			return sortedTeammates(records);
		},
		async get(
			projectRoot: string,
			id: string,
		): Promise<TeammateDefinition | null> {
			calls.push({ method: "get", projectRoot, teammateId: id });
			return records.get(id) ?? null;
		},
		async create(input, ctx): Promise<TeammateDefinition> {
			calls.push({
				method: "create",
				projectRoot: input.projectRoot,
				teammateId: input.id,
				context: contextCall(ctx),
			});
			const teammate = fakeTeammateDefinition(input.projectRoot, {
				...input,
				id: input.id ?? `teammate_${ctx.clientCommandId ?? "generated"}`,
			});
			records.set(teammate.id, teammate);
			revisionOrdinals.set(teammate.id, 1);
			return teammate;
		},
		async update(input, ctx): Promise<TeammateDefinition> {
			calls.push({
				method: "update",
				projectRoot: input.projectRoot,
				teammateId: input.id,
				context: contextCall(ctx),
			});
			const existing = records.get(input.id);
			if (!existing)
				throw Object.assign(new Error("Teammate not found."), {
					name: "teammate.not_found",
				});
			const nextRevisionOrdinal = (revisionOrdinals.get(existing.id) ?? 1) + 1;
			const updated = {
				...fakeTeammateDefinition(input.projectRoot, {
					...existing,
					...input.patch,
					maxTurns: input.patch.maxTurns === null
						? undefined
						: input.patch.maxTurns ?? existing.maxTurns,
					defaultAbilityRequest: input.patch.defaultAbilityRequest === null
						? undefined
						: input.patch.defaultAbilityRequest ?? existing.defaultAbilityRequest,
					id: existing.id,
					prompt: input.patch.prompt ?? existing.prompt,
				}),
				definitionHash: `hash_${existing.id}_${nextRevisionOrdinal}`,
			};
			records.set(updated.id, updated);
			revisionOrdinals.set(updated.id, nextRevisionOrdinal);
			return updated;
		},
		async delete(input, ctx): Promise<void> {
			calls.push({
				method: "delete",
				projectRoot: input.projectRoot,
				teammateId: input.id,
				context: contextCall(ctx),
			});
			records.delete(input.id);
		},
		async refresh(input, ctx): Promise<TeammateRegistrySnapshot> {
			calls.push({
				method: "refresh",
				projectRoot: input.projectRoot,
				refreshMode: input.mode,
				context: contextCall(ctx),
			});
			return snapshot(input.projectRoot, records);
		},
		async resolveRefs(input): Promise<ResolveTeammateRefsResult> {
			const refs = input.refs.flatMap((ref) => {
				const teammate = records.get(ref.teammateId);
				if (!teammate) return [];
				return [
					{
						teammateId: teammate.id,
						definitionHash: teammate.definitionHash,
						displayName: teammate.name,
						description: teammate.description,
					},
				];
			});
			const missing = input.refs.filter((ref) => !records.has(ref.teammateId));
			if (missing.length > 0) {
				return {
					ok: false,
					diagnostics: missing.map((ref) => ({
						code: "teammate.ref.not_found",
						message: `Teammate not found: ${ref.teammateId}`,
						teammate_id: ref.teammateId,
					})),
				};
			}
			return { ok: true, refs, diagnostics: [] };
		},
	};

	return {
		registry,
		calls,
	};

	function snapshot(
		projectRoot: string,
		source: Map<string, TeammateDefinition>,
	): TeammateRegistrySnapshot {
		const teammates = sortedTeammates(source);
		return {
			projectRoot,
			teammateRoot: join(projectRoot, ".nimblings", "teammates"),
			teammates: teammates,
			byId: new Map(teammates.map((teammate) => [teammate.id, teammate])),
			diagnostics: [] satisfies ConfigDiagnostic[],
			snapshotHash: teammates.map((teammate) => teammate.id).join(","),
			loadedAt: "2026-05-16T00:24:00.000Z",
		};
	}
}

export function fakeTeammateDefinition(
	projectRoot: string,
	input: {
		id: string;
		name: string;
		description: string;
		prompt: string;
		model?: "inherit" | string;
		reasoningEffort?: TeammateDefinition["reasoningEffort"];
		maxTurns?: number;
		tags?: string[];
		ui?: TeammateDefinition["ui"];
		defaultAbilityRequest?: TeammateDefinition["defaultAbilityRequest"];
	},
): TeammateDefinition {
	return {
		schemaVersion: 1,
		id: input.id,
		name: input.name,
		description: input.description,
		prompt: input.prompt,
		model: input.model,
		reasoningEffort: input.reasoningEffort,
		maxTurns: input.maxTurns,
		tags: input.tags,
		ui: input.ui,
		defaultAbilityRequest: input.defaultAbilityRequest,
		sourcePath: join(projectRoot, ".nimblings", "teammates", `${input.id}.md`),
		projectRelativePath: `.nimblings/teammates/${input.id}.md`,
		definitionHash: `hash_${input.id}_1`,
	};
}

function contextCall(
	ctx: TeammateMutationContext,
): TeammateRegistryCall["context"] {
	return {
		sessionId: ctx.sessionId,
		clientCommandId: ctx.clientCommandId,
		requestedBy: ctx.requestedBy,
	};
}

function sortedTeammates(
	records: Map<string, TeammateDefinition>,
): TeammateDefinition[] {
	return [...records.values()].sort((left, right) =>
		left.id.localeCompare(right.id),
	);
}

export async function persistGraphVersion(
	db: SessionDbHandle,
	graphVersionId: string,
	draft = buildLinearDraftGraph(),
	deps: Parameters<typeof compileGraph>[1] = {},
): Promise<void> {
	await persistCompiledGraph(db, graphVersionId, draft, deps);
}

/**
 * Shared Phase 4B production-chain fixture. It creates only facts owned by the
 * strict Snapshot, FlowRun and NodeRun services; callers add their exact
 * Result/Variable/Guard/Input fact through that fact's normalized owner.
 */
export async function createRunningGraphNodeFixture(
	db: SessionDbHandle,
	input: {
		graphVersionId: string;
		flowRunId: string;
		nodeRunId: string;
		graphNodeId: string;
		draft?: DraftGraph;
		createdAt?: string;
	},
): Promise<void> {
	const createdAt = input.createdAt ?? "2026-09-03T00:00:00.000Z";
	await persistGraphVersion(
		db,
		input.graphVersionId,
		input.draft ?? buildLinearDraftGraph(),
	);
	createFlowRun(db, {
		flow_run_id: input.flowRunId,
		graph_snapshot_id: input.graphVersionId,
		created_at: createdAt,
	});
	markFlowRunRunning(db, input.flowRunId, createdAt);
	createNodeRun(db, {
		node_run_id: input.nodeRunId,
		flow_run_id: input.flowRunId,
		graph_node_id: input.graphNodeId,
		status: "ready",
		created_at: createdAt,
	});
	startNodeRun(db, input.nodeRunId, createdAt);
}

export function buildPromptAINodeDraftGraph(prompt: string) {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_complete", {
			context_mode: "fresh",
			label: "AppServer runtime AINode",
			initial_prompt: prompt,
		})
		.end("end")
		.edge("e_start_ai_complete", "start", "ai_complete")
		.edge("e_ai_complete_end", "ai_complete", "end")
		.build();
}

export function buildTeammateBoundDraftGraph(teammateId: string) {
	return createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: teammateId }] },
	})
		.start("start")
		.aiNode("teammate_step", {
			context_mode: "fresh",
			label: "Teammate step",
			initial_prompt: "Run as the configured Teammate.",
			teammate_ref: { teammateId: teammateId },
		})
		.end("end")
		.edge("e_start_teammate", "start", "teammate_step")
		.edge("e_teammate_end", "teammate_step", "end")
		.build();
}

export function nodeCommand(script: string): string {
	return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
}

export function graphPreviewIdFromResult(body: unknown): string {
	const result = body as {
		status?: string;
		result_ref?: { kind?: string; graph_preview_id?: unknown };
	};
	return result.status === "completed" &&
		result.result_ref?.kind === "graph_preview" &&
		typeof result.result_ref.graph_preview_id === "string"
		? result.result_ref.graph_preview_id
		: "";
}

export function shellQuote(value: string): string {
	if (process.platform === "win32") return `"${value.replace(/"/g, '\\"')}"`;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function firstContentRef(
	value: JsonValue | undefined,
): string | undefined {
	return Array.isArray(value) && typeof value[0] === "string"
		? value[0]
		: undefined;
}

export function writeSkillFile(
	projectRoot: string,
	name: string,
	input: { description: string; body: string },
): void {
	const skillDir = join(projectRoot, ".nimblings", "skills", name);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		[
			"---",
			`name: ${name}`,
			`description: ${input.description}`,
			"---",
			input.body,
			"",
		].join("\n"),
		"utf8",
	);
}

export function buildInputDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.inputNode("input_requirements", {
			label: "Requirements input",
			prompt: "Provide the deployment target.",
			answer_label: "Target",
		})
		.outputNode("output", { label: "Display answer" })
		.end("end")
		.edge("e_start_input", "start", "input_requirements")
		.edge("e_input_output", "input_requirements", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildHeadlessJavaHttpServerGateDraftGraph(input: {
	port: number;
	projectRoot: string;
	failTarget: "implementation_1" | "research_1";
}) {
	return createGraphFixtureBuilder()
		.start("start_1")
		.typeScriptNode("research_1", {
			label: "Research",
			code:
				'return "Use the JDK com.sun.net.httpserver.HttpServer for a tiny deterministic server."',
		})
		.shellNode("implementation_1", {
			label: "Implement, build, and probe",
			command: javaHttpServerShellCommand(input.port),
			cwd: input.projectRoot,
			timeout_ms: 15_000,
		})
		.toolNode("test_1", {
			label: "Search implementation",
			tool_name: "tool:search.grep",
			input_template: JSON.stringify({
				query: "HttpServer.create",
				cwd: input.projectRoot,
				include: ["SimpleHttpServer.java"],
				max_results: 10,
			}),
		})
		.typeScriptNode("evaluation_input_1", {
			label: "Prepare evaluation evidence",
			code: 'if (!ctx.handoffText) throw new Error("Missing search evidence"); return ctx.handoffText;',
		})
		.aiNode("evaluation_1", {
			context_mode: "fresh",
			label: "Evaluation",
			initial_prompt:
				"Evaluate build, HTTP probe, grep result, and request logging. Return pass or fail with repair guidance.",
		})
		.decisionNode("decision_1", {
			label: "Pass?",
			code: 'return (ctx.handoffText ?? "").trim().toLowerCase().startsWith("pass") ? "pass" : "fail";',
		})
		.end("end_1")
		.edge("e_start_research", "start_1", "research_1")
		.edge("e_research_implementation", "research_1", "implementation_1")
		.edge("e_implementation_test", "implementation_1", "test_1")
		.edge("e_test_evaluation_input", "test_1", "evaluation_input_1")
		.edge("e_evaluation_input_evaluation", "evaluation_input_1", "evaluation_1", { input_name: "evidence" })
		.edge("e_evaluation_decision", "evaluation_1", "decision_1")
		.edge("e_decision_end", "decision_1", "end_1", { condition: {
			kind: "decision_case",
			value: "pass",
		} })
		.edge("e_decision_repair", "decision_1", input.failTarget, { condition: {
			kind: "decision_case",
			value: "fail",
		} })
		.build();
}

export function buildDecisionDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("classifier", {
			context_mode: "fresh",
			label: "Classify branch",
			initial_prompt: "Return ship or fix.",
		})
		.decisionNode("decide", {
			label: "Choose branch",
			code: "return (ctx.handoffText ?? '').trim()",
		})
		.aiNode("ship_branch", {
			context_mode: "fresh",
			label: "Ship",
			initial_prompt: "Ship the result.",
		})
		.aiNode("fix_branch", {
			context_mode: "fresh",
			label: "Fix",
			initial_prompt: "Fix the result.",
		})
		.end("end")
		.edge("e_start_classifier", "start", "classifier")
		.edge("e_classifier_decide", "classifier", "decide")
		.edge("e_decide_ship", "decide", "ship_branch", { condition: {
			kind: "decision_case",
			value: "ship",
		} })
		.edge("e_decide_fix", "decide", "fix_branch", { condition: {
			kind: "decision_case",
			value: "fix",
		} })
		.edge("e_ship_end", "ship_branch", "end")
		.edge("e_fix_end", "fix_branch", "end")
		.build();
}
