import {
	type AuthoredGraphRevision,
	AuthoredGraphRevisionSchema,
	type TeammateResolutionCapability,
	type SubgraphResolutionCapability,
	compileGraph,
	GRAPH_FORCE_HINT_CODES,
	deriveGraphId,
	deriveGraphPreviewId,
	type GraphIdentity,
	type GraphActorContext,
	type GraphCreateCoordinate,
	type GraphDiagnostic,
	graphRevisionIdentitySha256,
	hashGraphPayload,
	type ResolvedGraphRevision,
} from "../../graph";
import { graphPreviewIdForSnapshot, graphSnapshotIdForPreview } from "../../graph";
import { GraphHasActiveFlowRunError, readGraphActiveFlowRun, type SessionDbHandle, type StorageReader } from "../../storage";
import type { GraphPreviewRecord, GraphPreviewStore } from "../bootstrap/contextTypes";
import { createDurableGraphPreviewStore } from "./graphPreviewStore";
import { type AINodeEdit, type AINodeEditField, AINodeEditRejectedError, buildAINodeEdit } from "./graphAINodeEdit";

export type GraphRevisionService = ReturnType<
	typeof createGraphRevisionService
>;

/** Preserve the compiler's actionable coordinates across the tool boundary. */
export class GraphRevisionCompilationError extends Error {
	constructor(readonly diagnostics: readonly GraphDiagnostic[]) {
		super(`Graph revision failed compilation: ${diagnostics.map((item) => item.message).join("; ")}`);
		this.name = "GraphRevisionCompilationError";
	}
}

export { GraphHasActiveFlowRunError };

/** The fast, up-front refusal; the revision's own write transaction repeats it (publishGraphAuthoringSnapshot). */
function requireNoActiveFlowRun(db: StorageReader, graphId: string): void {
	const active = readGraphActiveFlowRun(db, graphId);
	if (active) throw new GraphHasActiveFlowRunError(graphId, active.flow_run_id, active.status);
}

/**
 * Valid authoring commits one immutable Snapshot before reporting success.
 * Confirmation selects it for Run; Preview is the same revision's projection.
 */
export function createGraphRevisionService(input: {
	db: SessionDbHandle;
	projectRoot: string;
	graphPreviewStore?: GraphPreviewStore;
	teammateResolver?: TeammateResolutionCapability;
	now?: () => string;
}) {
	const now = input.now ?? (() => new Date().toISOString());
	const graphPreviewStore =
		input.graphPreviewStore ?? createDurableGraphPreviewStore(input.db);
	const subgraphResolver: SubgraphResolutionCapability = {
		async resolveSubgraphPreview(graphPreviewId: string) {
			const target = await graphPreviewStore.read(graphPreviewId);
			if (!target || target.session_id !== input.db.session.session_id) {
				return {
					ok: false,
					message: `Referenced subgraph preview ${graphPreviewId} was not found in this Session.`,
				};
			}
			return {
				ok: true,
				target: {
					graph_id: target.graph_id,
					graph_preview_id: target.graph_preview_id,
					graph_snapshot_id: target.graph_snapshot_id,
					name: target.name,
					graph: target.graph_payload,
					graph_hash: target.graph_hash,
				},
			};
		},
	};
	return {
		async create(command: {
			revision: AuthoredGraphRevision;
			/** The Graph source text the revision was parsed from, kept with the saved revision. */
			source_text?: string;
			template_snapshots?: GraphPreviewRecord["template_snapshots"];
			coordinate: GraphCreateCoordinate;
			requester: CaptainRequester;
			actor: GraphActorContext;
			created_by_model_call_id?: string;
			force?: boolean;
		}) {
			const origins: GraphPreviewRecord["ai_node_context_origins"] = {};
			const identityHash = graphRevisionIdentitySha256({
				...command.revision,
				ai_node_context_origins: origins,
			});
			const graphId = deriveGraphId(command.coordinate, identityHash);
			const previewId = deriveGraphPreviewId({
				graph_id: graphId,
				revision_ordinal: 1,
				revision_identity_sha256: identityHash,
			});
			const existing = await graphPreviewStore.read(previewId);
			if (existing) {
				assertExistingIdentity(existing, graphId, 1, identityHash);
				return {
					graph: graphRecord(input.db, graphId, previewId),
					preview: existing,
				};
			}
			const compiled = await requireCompiled(
				command.revision,
				command.actor,
				{ ...input, subgraphResolver },
				command.force,
			);
			const preview = resolvedPreview({
				sessionId: input.db.session.session_id,
				graphId,
				previewId,
				revisionOrdinal: 1,
				revision: command.revision,
				origins,
				compiled,
				provenance: { kind: "create", initiated_by: command.requester },
				requester: command.requester,
				sourceText: command.source_text,
				templateSnapshots: command.template_snapshots,
				actor: command.actor,
				createdByModelCallId: command.created_by_model_call_id,
				createdAt: now(),
			});
			await graphPreviewStore.write(preview);
			return {
				graph: graphRecord(input.db, graphId, previewId),
				preview: await requireSavedPreview(graphPreviewStore, previewId),
			};
		},

		async update(command: {
			graph_id: string;
			base_preview_id: string;
			base_preview_hash: string;
			revision: AuthoredGraphRevision;
			source_text?: string;
			template_snapshots?: GraphPreviewRecord["template_snapshots"];
			requester: CaptainRequester | WebRequester;
			actor: GraphActorContext;
			created_by_model_call_id?: string;
			force?: boolean;
		}) {
			requireNoActiveFlowRun(input.db, command.graph_id);
			const base = await requireCurrentBase(graphPreviewStore, command);
			const compiled = await requireCompiled(
				command.revision,
				command.actor,
				{ ...input, subgraphResolver, rootGraphId: command.graph_id },
				command.force,
			);
			const origins: GraphPreviewRecord["ai_node_context_origins"] = {};
			const identityHash = graphRevisionIdentitySha256({
				...command.revision,
				ai_node_context_origins: origins,
			});
			const ordinal = base.revision_ordinal + 1;
			const previewId = deriveGraphPreviewId({
				graph_id: command.graph_id,
				revision_ordinal: ordinal,
				revision_identity_sha256: identityHash,
			});
			const preview = resolvedPreview({
				sessionId: input.db.session.session_id,
				graphId: command.graph_id,
				previewId,
				revisionOrdinal: ordinal,
				revision: command.revision,
				origins,
				compiled,
				provenance: {
					kind: "update",
					parent_preview_id: base.graph_preview_id,
					parent_preview_hash: base.preview_hash,
					initiated_by: command.requester,
				},
				requester: command.requester,
				sourceText: command.source_text,
				templateSnapshots: command.template_snapshots,
				actor: command.actor,
				createdByModelCallId: command.created_by_model_call_id,
				createdAt: now(),
			});
			await graphPreviewStore.write(preview);
			return {
				graph: graphRecord(input.db, command.graph_id, previewId),
				preview: await requireSavedPreview(graphPreviewStore, previewId),
			};
		},

		async updateAINodeWebCommand(command: {
			client_command_id: string;
			graph_id: string;
			base_snapshot_id: string;
			graph_node_id: string;
			edit: AINodeEdit;
			requested_by: { actor_id: string };
		}) {
			// The same command sent again (a retry after a lost response) answers with the revision it saved.
			const replayed = input.db.sqlite.prepare(`
				SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?
				  AND json_extract(graph_json, '$.authoring.requester.kind')='web_command'
				  AND json_extract(graph_json, '$.authoring.requester.command_id')=?
			`).get(command.graph_id, command.client_command_id) as { graph_snapshot_id: string } | null | undefined;
			if (replayed) {
				const preview = await requireSavedPreview(graphPreviewStore, graphPreviewIdForSnapshot(replayed.graph_snapshot_id));
				return { graph: graphRecord(input.db, command.graph_id, preview.graph_preview_id), preview, changed: [] as AINodeEditField[] };
			}
			requireNoActiveFlowRun(input.db, command.graph_id);
			const base = await graphPreviewStore.readLatestByGraph(command.graph_id);
			if (
				!base ||
				base.session_id !== input.db.session.session_id ||
				base.graph_snapshot_id !== command.base_snapshot_id
			) {
				throw new AINodeEditRejectedError("The Graph changed while you were editing. Refresh and try again.");
			}
			const built = buildAINodeEdit(base, command.graph_node_id, command.edit);
			const saved = await createGraphRevisionService({
				...input,
				graphPreviewStore,
			}).update({
				graph_id: command.graph_id,
				base_preview_id: base.graph_preview_id,
				base_preview_hash: base.preview_hash,
				revision: built.revision,
				...(built.source_text !== undefined ? { source_text: built.source_text } : {}),
				...(base.template_snapshots ? { template_snapshots: base.template_snapshots } : {}),
				requester: {
					kind: "web_command",
					requester_actor_id: command.requested_by.actor_id,
					command_id: command.client_command_id,
				},
				actor: {
					actor_id: command.requested_by.actor_id,
					actor_kind: "user",
				},
				// Only one node's task or Teammate changes: the structure was already accepted, so its authoring hints
				// (an unnamed loop) do not block the edit. Compile errors, such as two parallel branches sharing a
				// Teammate, still do.
				force: true,
			});
			return { ...saved, changed: built.changed };
		},

		async restore(command: RestoreCommand) {
			return restoreRevision({ ...input, graphPreviewStore }, command, now());
		},

		async restoreWebCommand(command: {
			client_command_id: string;
			graph_id: string;
			base_preview_id: string;
			base_preview_hash: string;
			source_preview_id: string;
			source_preview_hash: string;
			requested_by: {
				actor_id: string;
				conversation_id?: string;
				turn_id?: string;
			};
		}) {
			const commandId = command.client_command_id;
			try {
				const restored = await restoreRevision(
					{ ...input, graphPreviewStore },
					{
						...command,
						requester: {
							kind: "web_command",
							requester_actor_id: command.requested_by.actor_id,
							command_id: commandId,
						},
						actor: {
							actor_id: command.requested_by.actor_id,
							actor_kind: "user",
						},
					},
					now(),
				);
				return { ...restored, status: "completed" as const, commandId };
			} catch (error) {
				return {
					status: "failed" as const,
					commandId,
					code: error instanceof GraphHasActiveFlowRunError ? error.code : "graph_preview_restore_rejected",
					message: error instanceof Error ? error.message : String(error),
				};
			}
		},
	};
}

type CaptainRequester = {
	kind: "captain_tool";
	captain_conversation_id: string;
	captain_turn_id: string;
	tool_invocation_id: string;
};

type WebRequester = {
	kind: "web_command";
	requester_actor_id: string;
	command_id: string;
};

type RestoreCommand = {
	graph_id: string;
	base_preview_id: string;
	base_preview_hash: string;
	source_preview_id: string;
	source_preview_hash: string;
	requester: CaptainRequester | WebRequester;
	actor: GraphActorContext;
};

async function restoreRevision(
	input: Parameters<typeof createGraphRevisionService>[0] & {
		graphPreviewStore: GraphPreviewStore;
	},
	command: RestoreCommand,
	createdAt: string,
) {
	requireNoActiveFlowRun(input.db, command.graph_id);
	const [base, source] = await Promise.all([
		requireCurrentBase(input.graphPreviewStore, command),
		input.graphPreviewStore.read(command.source_preview_id),
	]);
	if (
		!source ||
		source.graph_id !== command.graph_id ||
		source.preview_hash !== command.source_preview_hash
	) {
		throw new Error(`Graph restore rejected a missing or cross-Graph source: ${source ? `preview ${source.graph_preview_id} belongs to Graph ${source.graph_id} with hash ${source.preview_hash}` : "the source preview does not exist"}; expected Graph ${command.graph_id} with hash ${command.source_preview_hash}. Inspect the Graph's previews again and retry with a current source.`);
	}
	const revision = {
		name: source.name,
		execution_profile: source.execution_profile,
		draft_graph: source.draft_graph,
	};
	// Validate the saved source without filling schema defaults into the copied
	// authored shape: restore must preserve that source's exact public hash.
	AuthoredGraphRevisionSchema.parse(revision);
	if (hashGraphPayload(source.graph_payload) !== source.graph_hash) {
		throw new Error("Graph restore source compiled payload hash is invalid.");
	}
	const identityHash = graphRevisionIdentitySha256({
		...revision,
		ai_node_context_origins: source.ai_node_context_origins,
	});
	const ordinal = base.revision_ordinal + 1;
	const previewId = deriveGraphPreviewId({
		graph_id: command.graph_id,
		revision_ordinal: ordinal,
		revision_identity_sha256: identityHash,
	});
	const preview = resolvedPreview({
		sessionId: input.db.session.session_id,
		graphId: command.graph_id,
		previewId,
		revisionOrdinal: ordinal,
		revision,
		origins: source.ai_node_context_origins,
		compiled: {
			...source.graph_payload,
			graph_hash: source.graph_hash,
		},
		provenance: {
			kind: "restore",
			parent_preview_id: base.graph_preview_id,
			parent_preview_hash: base.preview_hash,
			restored_from_preview_id: source.graph_preview_id,
			restored_from_preview_hash: source.preview_hash,
			initiated_by: command.requester,
		},
		requester: command.requester,
		actor: command.actor,
		createdAt,
		// A restore copies the source text saved with the revision it restores.
		sourceText: source.source_text,
		templateSnapshots: source.template_snapshots,
	});
	await input.graphPreviewStore.write(preview);
	return {
		graph: graphRecord(input.db, command.graph_id, previewId),
		preview: await requireSavedPreview(input.graphPreviewStore, previewId),
	};
}

async function requireSavedPreview(
	store: GraphPreviewStore,
	previewId: string,
): Promise<GraphPreviewRecord> {
	const saved = await store.read(previewId);
	if (!saved)
		throw new Error("The accepted Graph revision could not be read after saving.");
	return saved;
}

async function requireCompiled(
	revision: AuthoredGraphRevision,
	actor: GraphActorContext,
	input: {
		projectRoot: string;
		teammateResolver?: TeammateResolutionCapability;
		subgraphResolver?: SubgraphResolutionCapability;
		rootGraphId?: string;
	},
	force = false,
) {
	const result = await compileGraph(
		{
			draft: revision.draft_graph,
			actor,
			projectRoot: input.projectRoot,
			...(input.rootGraphId ? { rootGraphId: input.rootGraphId } : {}),
		},
		{
			teammateResolver: input.teammateResolver,
			subgraphResolver: input.subgraphResolver,
		},
	);
	if (!result.ok) {
		throw new GraphRevisionCompilationError(result.diagnostics);
	}
	// Hints stop authoring until fixed or forced; a restore re-saves a revision already accepted.
	const hints = result.diagnostics.filter((diagnostic) => GRAPH_FORCE_HINT_CODES.has(diagnostic.code));
	if (hints.length > 0 && !force) throw new GraphRevisionCompilationError(hints);
	return result.compiled;
}

function resolvedPreview(input: {
	sessionId: string;
	graphId: string;
	previewId: string;
	revisionOrdinal: number;
	revision: AuthoredGraphRevision;
	origins: GraphPreviewRecord["ai_node_context_origins"];
	compiled: {
		contract: GraphPreviewRecord["graph_payload"]["contract"];
		nodes: GraphPreviewRecord["graph_payload"]["nodes"];
		edges: GraphPreviewRecord["graph_payload"]["edges"];
		subgraph_calls?: GraphPreviewRecord["graph_payload"]["subgraph_calls"];
		graph_hash: string;
	};
	provenance: ResolvedGraphRevision["provenance"];
	requester: CaptainRequester | WebRequester;
	actor: GraphActorContext;
	createdByModelCallId?: string;
	createdAt: string;
	sourceText?: string;
	templateSnapshots?: GraphPreviewRecord["template_snapshots"];
}): GraphPreviewRecord {
	const graphPayload = {
		contract: input.compiled.contract,
		nodes: input.compiled.nodes,
		edges: input.compiled.edges,
		...(input.compiled.subgraph_calls?.length
			? { subgraph_calls: input.compiled.subgraph_calls }
			: {}),
	};
	const withoutHash: Omit<ResolvedGraphRevision, "revision_hash"> = {
		graph_id: input.graphId,
		graph_preview_id: input.previewId,
		revision_ordinal: input.revisionOrdinal,
		name: input.revision.name,
		execution_profile: input.revision.execution_profile,
		draft_graph: input.revision.draft_graph,
		ai_node_context_origins: input.origins,
		provenance: input.provenance,
	};
	return {
		session_id: input.sessionId,
		graph_id: input.graphId,
		graph_preview_id: input.previewId,
		graph_snapshot_id: graphSnapshotIdForPreview(input.previewId),
		preview_hash: graphRevisionIdentitySha256(withoutHash),
		revision_ordinal: input.revisionOrdinal,
		graph_hash: input.compiled.graph_hash,
		name: input.revision.name,
		execution_profile: input.revision.execution_profile,
		draft_graph: input.revision.draft_graph,
		graph_payload: graphPayload,
		ai_node_context_origins: input.origins,
		provenance: input.provenance,
		requester: input.requester,
		...(input.provenance.kind === "update" ||
		input.provenance.kind === "restore"
			? {
					parent_preview_id: input.provenance.parent_preview_id,
					parent_preview_hash: input.provenance.parent_preview_hash,
				}
			: {}),
		...(input.provenance.kind === "restore"
			? {
					restored_from_preview_id: input.provenance.restored_from_preview_id,
					restored_from_preview_hash:
						input.provenance.restored_from_preview_hash,
				}
			: {}),
		diagnostics: [],
		eligible_for_confirmation: true,
		created_by_actor_id: input.actor.actor_id,
		created_by_conversation_id:
			input.requester.kind === "captain_tool"
				? input.requester.captain_conversation_id
				: undefined,
		created_by_turn_id:
			input.requester.kind === "captain_tool"
				? input.requester.captain_turn_id
				: undefined,
		created_by_model_call_id: input.createdByModelCallId,
		created_at: input.createdAt,
		...(input.sourceText !== undefined ? { source_text: input.sourceText } : {}),
		...(input.templateSnapshots ? { template_snapshots: input.templateSnapshots } : {}),
	};
}

async function requireCurrentBase(
	store: GraphPreviewStore,
	input: {
		graph_id: string;
		base_preview_id: string;
		base_preview_hash: string;
	},
): Promise<GraphPreviewRecord> {
	const [latest, base] = await Promise.all([
		store.readLatestByGraph(input.graph_id),
		store.read(input.base_preview_id),
	]);
	if (
		!latest ||
		!base ||
		latest.graph_preview_id !== input.base_preview_id ||
		base.graph_id !== input.graph_id ||
		base.preview_hash !== input.base_preview_hash
	) {
		throw new Error(`Graph mutation rejected a stale or cross-Graph base: base_preview_id ${input.base_preview_id} (hash ${input.base_preview_hash}) is not the latest preview of Graph ${input.graph_id}${latest ? ` (latest ${latest.graph_preview_id}, hash ${latest.preview_hash})` : ""}. Inspect the Graph again and retry against the latest preview.`);
	}
	return base;
}

function graphRecord(
	db: SessionDbHandle,
	graphId: string,
	latestPreviewId: string,
): GraphIdentity {
	return {
		graph_id: graphId,
		session_id: db.session.session_id,
		latest_preview_id: latestPreviewId,
	};
}

function assertExistingIdentity(
	existing: GraphPreviewRecord,
	graphId: string,
	ordinal: number,
	identityHash: string,
): void {
	if (
		existing.graph_id !== graphId ||
		existing.revision_ordinal !== ordinal ||
		graphRevisionIdentitySha256({
			name: existing.name,
			execution_profile: existing.execution_profile,
			draft_graph: existing.draft_graph,
			ai_node_context_origins: existing.ai_node_context_origins,
		}) !== identityHash
	) {
		throw new Error(`Deterministic Graph id collision for ${graphId}.`);
	}
}
