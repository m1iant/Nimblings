import { expect } from "vitest";
import { getCurrentTest } from "@vitest/runner";
import { environmentRequestObserver } from "../../tooling/turnRuntime/requestCaptureEnvironment";
import { observeTestTimeoutSnapshot } from "../common/waitTimeout";
import { readRuntimeWaitSnapshot } from "../fixtures/storage/runtimeWaitSnapshot.support";

import { createGraphFixtureBuilder } from "..";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../builders/graphSnapshotDocument";
import type { JsonValue, RequestedAbilityPolicy } from "../../../core";
import {
	type DraftGraph,
	type GraphDiagnostic,
	type GraphExecutionProfile,
	type GraphDefinition,
	type GraphRevisionRequester,
	compileGraph,
	graphRevisionIdentitySha256,
	type ResolvedAINodeContextOrigin,
	type ResolvedGraphRevision,
} from "../../../graph";
import {
	type CreateAINodeExecutionServicesInput,
	createAINodeExecutionServices,
} from "../../../execution";
import {
	type SessionDbHandle,
	createGraphSnapshot,
	createGraphWithSnapshot,
	persistArtifactRecordForNormalizedOwnerInTx,
} from "../../../storage";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderScript,
} from "../fakes/modelProviderFake";
import { type ToolHandler } from "../../../tools";
import { createFakeShellToolHandlers } from "../fixtures/tools/fakeShell";
let currentRuntimeOrdinal = 0;

export {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../storage/tempSessionDbHooks";

/** The host snapshot of a test that has no host: it holds no process. */
export const noHostProcesses = () => ({ heldProcessRefs: new Set<string>() });

export function createCurrentTestFlowServices(
	input: Omit<
		CreateAINodeExecutionServicesInput,
		"adapter" | "model"
	> & {
		modelScripts?: readonly FakeProviderScript[];
		modelCompletion?: (input: {
			graphNodeId?: string;
			request: ModelRequest;
		}) => string;
		modelStream?: (input: AdapterStreamInput) => AsyncIterable<ModelStreamEvent> | Iterable<ModelStreamEvent>;
		observeRequest?: import("../../tooling/turnRuntime/requestCapture").ModelRequestObserver;
		modelAdapterId?: string;
	},
) {
	const {
		modelScripts,
		modelCompletion,
		modelStream, observeRequest = environmentRequestObserver("TestCompletionAdapter"), modelAdapterId,
		...rest
	} = input;
	currentRuntimeOrdinal += 1;
	const adapterId = modelAdapterId ?? `test_adapter_${currentRuntimeOrdinal}`;
	const baseAdapter: ModelProviderAdapter = modelCompletion || modelStream
		? new TestCompletionAdapter(adapterId, modelCompletion, modelStream, observeRequest)
		: new FakeProviderAdapter({
				id: adapterId,
				scripts: modelScripts,
			});
	const adapter: ModelProviderAdapter = !modelCompletion && !modelStream && observeRequest ? {
		id: baseAdapter.id,
		capabilities: model => baseAdapter.capabilities(model),
		async *stream(input) { observeRequest(input); yield* baseAdapter.stream(input); },
	} : baseAdapter;
	const services = createAINodeExecutionServices({
		// Run admission needs the host's process snapshot; a test with no host supplies "the host holds nothing".
		teammateIdleRuntime: noHostProcesses,
		...rest,
		adapter,
		model: { provider_id: adapter.id, model_id: "test" },
	});
	return {
		...services,
		drainSchedulerUntilIdle(input: Parameters<typeof services.drainSchedulerUntilIdle>[0]) {
			return observeTestTimeoutSnapshot(
				services.drainSchedulerUntilIdle(input), "Flow runtime idle",
				() => readRuntimeWaitSnapshot({ db: rest.db, agents: services.agentRuntime, flowRunId: input.flowRunId }),
				getCurrentTest()?.context.signal,
			);
		},
	};
}

class TestCompletionAdapter implements ModelProviderAdapter {
	private completionOrdinal = 0;

	constructor(
		readonly id: string,
		private readonly complete?: (input: {
			graphNodeId?: string;
			request: ModelRequest;
		}) => string,
		private readonly script?: (input: AdapterStreamInput) => AsyncIterable<ModelStreamEvent> | Iterable<ModelStreamEvent>,
		private readonly observeRequest?: import("../../tooling/turnRuntime/requestCapture").ModelRequestObserver,
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.observeRequest?.(input);
		if (this.script) { yield* this.script(input); return; }
		const handoffText = this.complete!({
			graphNodeId: input.request.provenance.graph_node_id,
			request: input.request,
		});
		this.completionOrdinal += 1;
		const toolCallId = `call_complete_${
			input.request.provenance.turn_id ?? this.id
		}_${this.completionOrdinal}`;
		yield {
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: toolCallId,
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: handoffText },
			},
		};
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: [
					{
						tool_call_id: toolCallId,
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: handoffText },
					},
				],
				stop_reason: "tool_calls",
			},
		};
	}
}

export async function persistCompiledGraph(
	db: SessionDbHandle,
	graphVersionId: string,
	draft: Parameters<typeof compileGraph>[0]["draft"],
	deps: Parameters<typeof compileGraph>[1] = {},
): Promise<void> {
	const compiled = await compileGraph(
		{
			draft,
			actor: {
				actor_id: "actor_captain",
				actor_kind: "captain",
				captain_capability: true,
			},
			projectRoot: process.cwd(),
		},
		deps,
	);
	expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
	if (!compiled.ok) return;

	createGraphWithSnapshot(db, {
		graph_id: testGraphIdForVersion(graphVersionId),
		graph_snapshot_id: graphVersionId,
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: compiled.compiled.contract,
				nodes: compiled.compiled.nodes,
				edges: compiled.compiled.edges,
			}),
			{ name: `Fixture ${graphVersionId}` },
		),
		created_at: "2026-05-16T00:00:00.000Z",
	});
}

/** Adds a compiled, selected revision to the Graph that `baseVersionId` was persisted under. */
export async function persistCompiledGraphRevision(
	db: SessionDbHandle,
	baseVersionId: string,
	graphVersionId: string,
	draft: Parameters<typeof compileGraph>[0]["draft"],
	deps: Parameters<typeof compileGraph>[1] = {},
): Promise<void> {
	const compiled = await compileGraph({
		draft,
		actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
		projectRoot: process.cwd(),
	}, deps);
	expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
	if (!compiled.ok) return;
	createGraphSnapshot(db, {
		graph_id: testGraphIdForVersion(baseVersionId),
		graph_snapshot_id: graphVersionId,
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: compiled.compiled.contract,
				nodes: compiled.compiled.nodes,
				edges: compiled.compiled.edges,
			}),
			{ name: `Fixture ${baseVersionId}` },
		),
		select: true,
	});
}

export function testGraphIdForVersion(graphVersionId: string): string {
	return `graph_fixture_${graphVersionId}`;
}

/** Current GraphPreview fixture shape, kept structural to preserve component boundaries. */
type TestGraphPreviewRecord = {
	session_id: string;
	graph_id: string;
	graph_preview_id: string;
	graph_snapshot_id: string;
	preview_hash: string;
	revision_ordinal: number;
	graph_hash: string;
	name: string;
	execution_profile: GraphExecutionProfile;
	draft_graph: DraftGraph;
	graph_payload: GraphDefinition;
	ai_node_context_origins: Record<string, ResolvedAINodeContextOrigin>;
	provenance: Record<string, unknown>;
	requester: GraphRevisionRequester;
	parent_preview_id?: string;
	parent_preview_hash?: string;
	restored_from_preview_id?: string;
	restored_from_preview_hash?: string;
	diagnostics: GraphDiagnostic[];
	eligible_for_confirmation: boolean;
	created_by_actor_id: string;
	created_by_conversation_id?: string;
	created_by_turn_id?: string;
	created_by_model_call_id?: string;
	created_at: string;
	confirmed_graph_version_id?: string;
};

const transientTestPreviews = new WeakMap<
	SessionDbHandle,
	Map<string, TestGraphPreviewRecord>
>();

export async function writeTestGraphPreview(
	db: SessionDbHandle,
	input: {
		graphPreviewId: string;
		graphId?: string;
		revisionOrdinal?: number;
		draftGraph?: DraftGraph;
		name?: string;
		parentPreviewId?: string;
		parentPreviewHash?: string;
		restoredFromPreviewId?: string;
		restoredFromPreviewHash?: string;
		diagnostics?: GraphDiagnostic[];
		eligibleForConfirmation?: boolean;
		createdByActorId?: string;
		createdByConversationId?: string;
		createdByTurnId?: string;
		createdByModelCallId?: string;
		createdAt?: string;
		confirmedGraphVersionId?: string;
		confirmedAt?: string;
		graphPreviewStore?: {
			write(record: TestGraphPreviewRecord): Promise<void> | void;
		};
	},
): Promise<TestGraphPreviewRecord> {
	const draft =
		input.draftGraph ??
		createGraphFixtureBuilder()
			.start("start")
			.end("end")
			.edge("e_start_end", "start", "end")
			.build();
	const compiled = await compileGraph({
		draft,
		actor: {
			actor_id: input.createdByActorId ?? "actor_captain",
			actor_kind: "captain",
			captain_capability: true,
		},
		projectRoot: db.session.project_root,
	});
	if (!compiled.ok)
		throw new Error("Synthetic GraphPreview DraftGraph must compile.");
	const graphId = input.graphId ?? `graph_fixture_${input.graphPreviewId}`;
	const revisionOrdinal = input.revisionOrdinal ?? 1;
	const requester = {
		kind: "captain_tool" as const,
		captain_conversation_id: input.createdByConversationId ?? "conversation_graph",
		captain_turn_id: input.createdByTurnId ?? "turn_graph",
		tool_invocation_id: `tool_invocation_${input.graphPreviewId}`,
	};
	const executionProfile = {
		rerun: "safe" as const,
		recovery: "resume" as const,
		reason: "Synthetic test GraphPreview authority.",
	};
	const row = db.transaction((tx) => {
		const previewMap = transientTestPreviews.get(db) ?? new Map();
		transientTestPreviews.set(db, previewMap);
		const origins: Record<string, ResolvedAINodeContextOrigin> = {};
		for (const node of draft.nodes) {
			if (node.kind !== "AINode") continue;
			if (node.config.context_mode !== "fresh") {
				throw new Error(
					"writeTestGraphPreview requires explicit fork_captain authority.",
				);
			}
			const artifact = persistArtifactRecordForNormalizedOwnerInTx(tx, {
				artifact_kind: "ai_node_selected_captain_context",
				mime: "application/json",
				text: '{"items":[],"schema_version":1}',
			});
			origins[node.graph_node_id] = {
				kind: "fresh",
				filter_policy: { policy_id: "nimblings.ai-node.captain-context", policy_version: 1 },
				selected_context_ref: artifact.artifact_id,
				selected_context_sha256: artifact.sha256,
			};
		}
		const parent = input.parentPreviewId
			? previewMap.get(input.parentPreviewId)
			: undefined;
		if (input.parentPreviewId && (!parent || parent.graph_id !== graphId)) {
			throw new Error("Synthetic parent Preview must exist on the same Graph.");
		}
		const parentPreviewHash = input.parentPreviewHash ?? parent?.preview_hash;
		const restoredFrom = input.restoredFromPreviewId
			? previewMap.get(input.restoredFromPreviewId)
			: undefined;
		if (
			input.restoredFromPreviewId &&
			(!restoredFrom || restoredFrom.graph_id !== graphId)
		) {
			throw new Error("Synthetic restore source must exist on the same Graph.");
		}
		const restoredFromPreviewHash =
			input.restoredFromPreviewHash ?? restoredFrom?.preview_hash;
		if (input.restoredFromPreviewId && (!parent || !restoredFromPreviewHash)) {
			throw new Error(
				"Synthetic restore requires exact parent and source authority.",
			);
		}
		const provenance: ResolvedGraphRevision["provenance"] = restoredFrom
			? {
					kind: "restore",
					parent_preview_id: parent!.graph_preview_id,
					parent_preview_hash: parentPreviewHash!,
					restored_from_preview_id: restoredFrom.graph_preview_id,
					restored_from_preview_hash: restoredFromPreviewHash!,
					initiated_by: requester,
				}
			: parent
				? {
						kind: "update",
						parent_preview_id: parent.graph_preview_id,
						parent_preview_hash: parentPreviewHash!,
						initiated_by: requester,
					}
				: { kind: "create", initiated_by: requester };
		const revision = {
			graph_id: graphId,
			graph_preview_id: input.graphPreviewId,
			revision_ordinal: revisionOrdinal,
			name: input.name ?? input.graphPreviewId,
			execution_profile: executionProfile,
			draft_graph: draft,
			ai_node_context_origins: origins,
			provenance,
		} satisfies Omit<ResolvedGraphRevision, "revision_hash">;
		const graphPayload = {
			contract: compiled.compiled.contract,
			nodes: compiled.compiled.nodes,
			edges: compiled.compiled.edges,
		};
		const row: TestGraphPreviewRecord = {
			graph_preview_id: input.graphPreviewId,
			graph_id: graphId,
			session_id: tx.session.session_id,
			graph_snapshot_id:
				input.confirmedGraphVersionId ?? `snapshot_${input.graphPreviewId}`,
			preview_hash: graphRevisionIdentitySha256(revision),
			revision_ordinal: revisionOrdinal,
			graph_hash: compiled.compiled.graph_hash,
			name: revision.name,
			execution_profile: structuredClone(executionProfile),
			draft_graph: structuredClone(draft),
			graph_payload: structuredClone(graphPayload),
			ai_node_context_origins: structuredClone(origins),
			provenance: structuredClone(provenance),
			requester: structuredClone(requester),
			parent_preview_id: input.parentPreviewId,
			parent_preview_hash: parentPreviewHash,
			restored_from_preview_id: input.restoredFromPreviewId,
			restored_from_preview_hash: restoredFromPreviewHash,
			diagnostics: structuredClone(input.diagnostics ?? []),
			eligible_for_confirmation: input.eligibleForConfirmation ?? true,
			created_by_actor_id: input.createdByActorId ?? "actor_captain",
			created_by_conversation_id: input.createdByConversationId,
			created_by_turn_id: input.createdByTurnId,
			created_by_model_call_id: input.createdByModelCallId,
			created_at: input.createdAt ?? "2026-05-16T00:00:00.000Z",
			confirmed_graph_version_id: input.confirmedGraphVersionId,
		};
		previewMap.set(row.graph_preview_id, row);
		return row;
	});
	await input.graphPreviewStore?.write(row);
	if (input.confirmedGraphVersionId) {
		const snapshotDocument = graphSnapshotDocument(
			graphPayloadFixture(row.graph_payload),
			{
				name: row.name,
				execution_profile: row.execution_profile,
			},
		);
		const existing = db.sqlite
			.prepare("SELECT graph_id FROM graphs WHERE graph_id=?")
			.get(row.graph_id);
		if (existing) {
			createGraphSnapshot(db, {
				graph_id: row.graph_id,
				graph_snapshot_id: row.graph_snapshot_id,
				graph_json: snapshotDocument,
				select: true,
				created_at: input.confirmedAt ?? row.created_at,
			});
		} else {
			createGraphWithSnapshot(db, {
				graph_id: row.graph_id,
				graph_snapshot_id: row.graph_snapshot_id,
				graph_json: snapshotDocument,
				created_at: input.confirmedAt ?? row.created_at,
			});
		}
	}
	return row;
}
export function buildInputDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.inputNode("input_requirements", {
			label: "Requirements input",
			prompt: "What should the downstream output say?",
			answer_label: "Answer",
		})
		.outputNode("output", { label: "Display answer" })
		.end("end")
		.edge("e_start_input", "start", "input_requirements")
		.edge("e_input_output", "input_requirements", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildTypeScriptNodeDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("format", {
			code: 'return "Typed handoff from child runner."',
		})
		.outputNode("output", { label: "Display TypeScript output" })
		.end("end")
		.edge("e_start_format", "start", "format")
		.edge("e_format_output", "format", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function withAbilityRequest<
	TDraft extends {
		nodes: Array<{
			graph_node_id: string;
			ability_request?: RequestedAbilityPolicy;
		}>;
	},
>(
	draft: TDraft,
	graphNodeId: string,
	abilityRequest: RequestedAbilityPolicy,
): TDraft {
	const node = draft.nodes.find(
		(candidate) => candidate.graph_node_id === graphNodeId,
	);
	if (!node) throw new Error(`Missing graph node ${graphNodeId}`);
	node.ability_request = abilityRequest;
	return draft;
}

export function buildVariableWriteDraftGraph() {
	return createGraphFixtureBuilder({
		contract: {
			variables: [
				{ name: "count", type: "number", initial: 1 },
				{ name: "mode", type: "string" },
			],
		},
	})
		.start("start")
		.typeScriptNode("write_variables", {
			reads_variables: ["count", "mode"],
			writes_variables: ["count", "mode"],
			code: [
				'const count = ctx.variables.get("count") ?? 0',
				'ctx.variables.set("count", count + 1)',
				'ctx.variables.set("mode", "ready")',
				'return `count=${ctx.variables.get("count")};mode=${ctx.variables.get("mode")}`',
			].join("\n"),
		})
		.outputNode("output", { label: "Display variable output" })
		.end("end")
		.edge("e_start_write", "start", "write_variables")
		.edge("e_write_output", "write_variables", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildBadVariableWriteDraftGraph() {
	return createGraphFixtureBuilder({
		contract: {
			variables: [{ name: "count", type: "number", initial: 1 }],
		},
	})
		.start("start")
		.typeScriptNode("bad_write", {
			writes_variables: ["count"],
			code: [
				'ctx.variables.set("count", 2)',
				'return "this result must not become graph-visible"',
			].join("\n"),
		})
		.end("end")
		.edge("e_start_bad", "start", "bad_write")
		.edge("e_bad_end", "bad_write", "end")
		.build();
}

export function buildTypeScriptDecisionDraftGraph() {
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

export function buildGuardedJsonTypeScriptDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("producer", {
			context_mode: "fresh",
			label: "Produce JSON",
			initial_prompt: "Return JSON.",
		})
		.typeScriptNode("consume", {
			label: "Consume JSON",
			incoming_contract: {
				kind: "json",
				schema: {
					type: "object",
					required: ["verdict"],
					properties: {
						verdict: { type: "string", enum: ["ship", "fix"] },
					},
				},
			},
			code: "return ctx.inputs.producer.json.verdict",
		})
		.outputNode("output", { label: "Display verdict" })
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_output", "consume", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildBadJsonTypeScriptProducerGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("producer", {
			label: "Produce invalid JSON",
			code: 'return "{not json"',
		})
		.typeScriptNode("consume", {
			label: "Consume JSON",
			incoming_contract: {
				kind: "json",
				schema: {
					type: "object",
					required: ["verdict"],
					properties: {
						verdict: { type: "string", enum: ["ship", "fix"] },
					},
				},
			},
			code: "return ctx.inputs.producer.json.verdict",
		})
		.outputNode("output", { label: "Display verdict" })
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_consume", "producer", "consume")
		.edge("e_consume_output", "consume", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

export function buildOutputGuardDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("candidate", {
			code: 'return "draft"',
			output_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "enum",
						input: { kind: "control_handoff" },
						values: ["ship"],
					},
				},
			},
		})
		.end("end")
		.edge("e_start_candidate", "start", "candidate")
		.edge("e_candidate_end", "candidate", "end")
		.build();
}

export function buildTypeScriptGuardDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("producer", {
			context_mode: "fresh",
			label: "Produce guarded text",
			initial_prompt: "Return allowed or blocked.",
		})
		.typeScriptNode("guarded", {
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "typescript_guard",
						code: 'return ctx.handoffText === "allowed"',
						timeout_ms: 1000,
					},
				},
			},
			code: 'return "this block must not run"',
		})
		.end("end")
		.edge("e_start_producer", "start", "producer")
		.edge("e_producer_guarded", "producer", "guarded")
		.edge("e_guarded_end", "guarded", "end")
		.build();
}

export function createEchoToolHandler(): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:test.echo",
			display_name: "Echo",
			description: "Echo test input text.",
			input_schema: {
				type: ["object", "string"],
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
			kind: "builtin",
		},
		execute(input) {
			const text =
				typeof input === "object" &&
				input !== null &&
				!Array.isArray(input) &&
				typeof (input as { text?: unknown }).text === "string"
					? (input as { text: string }).text
					: String(input);
			return {
				ok: true,
				summary: `Echoed ${text}`,
				modelText: text,
				structured: { text },
			};
		},
	};
}

export function createStrictEchoToolHandler(
	onExecute: () => void,
): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:test.strict_echo",
			display_name: "Strict Echo",
			description: "Echo test input text after schema validation.",
			input_schema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
			kind: "builtin",
		},
		execute(input) {
			onExecute();
			return {
				ok: true,
				summary: "Strict echo.",
				structured: input,
			};
		},
	};
}

export function createFailingToolHandler(): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:test.fail",
			display_name: "Fail",
			description: "Return a deterministic tool business failure.",
			input_schema: { type: "object" },
			kind: "builtin",
		},
		execute() {
			return {
				ok: false,
				summary: "Deterministic tool failure.",
				error: {
					code: "test_tool_failed",
					message: "Deterministic tool failure.",
					retryable: false,
				},
			};
		},
	};
}

export function createFakeShellToolHandler(
	onExecute?: () => void,
): ToolHandler<JsonValue> {
	const handler =
		createFakeShellToolHandlers()[0] as unknown as ToolHandler<JsonValue>;
	if (!onExecute) return handler;
	return {
		...handler,
		execute(input, context) {
			onExecute?.();
			return handler.execute(input, context);
		},
	};
}

export function createMutatingToolHandler(
	onExecute: () => void,
): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:test.mutate",
			display_name: "Mutate",
			description: "A deterministic mutating test tool.",
			input_schema: { type: "object" },
			kind: "builtin",
			mutating: true,
		},
		execute(input) {
			onExecute();
			return {
				ok: true,
				summary: "Mutated.",
				structured: input,
			};
		},
	};
}

export function nodeCommand(script: string): string {
	return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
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
		.aiNode("default_branch", {
			context_mode: "fresh",
			label: "Default",
			initial_prompt: "Handle default.",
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
		.edge("e_decide_default", "decide", "default_branch", { condition: {
			kind: "default",
		} })
		.edge("e_ship_end", "ship_branch", "end")
		.edge("e_fix_end", "fix_branch", "end")
		.edge("e_default_end", "default_branch", "end")
		.build();
}

export function buildDecisionLiteralDraftGraph(
	expression: string,
	includeDefault: boolean,
) {
	const builder = createGraphFixtureBuilder()
		.start("start")
		.decisionNode("decide", {
			label: "Choose branch",
			code: expression.trim().startsWith("return ")
				? expression
				: `return ${expression}`,
		})
		.aiNode("true_branch", {
			context_mode: "fresh",
			label: "True",
			initial_prompt: "Run true branch.",
		})
		.end("end")
		.edge("e_start_decide", "start", "decide")
		.edge("e_decide_true", "decide", "true_branch", { condition: {
			kind: "boolean",
			expected: true,
		} })
		.edge("e_true_end", "true_branch", "end");

	if (includeDefault) {
		builder
			.aiNode("default_branch", {
				context_mode: "fresh",
				label: "Default",
				initial_prompt: "Run default branch.",
			})
			.edge("e_decide_default", "decide", "default_branch", { condition: {
				kind: "default",
			} })
			.edge("e_default_end", "default_branch", "end");
	}

	return builder.build();
}
