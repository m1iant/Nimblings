import { createGraphTemplateCatalog, resolveGraphTemplateReferences } from "../../graphTemplates";
import type { JsonValue } from "../../core";
import type { AuthoredGraphRevision, GraphDiagnostic, GraphTemplateSnapshot } from "../../graph";
import {
	applyGraphSourceReplacements,
	GRAPH_SOURCE_FORMAT,
	type GraphSourceDiagnostic,
	type GraphSourceMap,
	GraphSourceCreateArgsSchema,
	GraphSourceUpdateArgsSchema,
	isGraphSourceArgs,
	parseGraphSource,
} from "../../graph";
import {
	graphSnapshotIdForPreview,
} from "../../graph";
import { readGraphCandidateCallSync, type StorageReader } from "../../storage";
import type { ToolResult } from "../../tools";
import type {
	AppServerContext,
} from "../bootstrap/contextTypes";
import { GraphHasActiveFlowRunError, GraphRevisionCompilationError } from "../graphs/graphRevisionService";
import {
	type ResolvedSource,
	SOURCE_CANDIDATE_DEPTH,
	GraphSourceReferenceError,
	resolveBase,
	sourceSha256,
} from "../graphs/graphSourceCandidate";

export interface CaptainGraphMutationTarget { action: "create" | "update"; graphId?: string }

type GraphRevisionService = NonNullable<AppServerContext["graphRevisionService"]>;
type Lineage = {
	coordinate: Parameters<GraphRevisionService["create"]>[0]["coordinate"];
	requester: Parameters<GraphRevisionService["create"]>[0]["requester"] & { tool_invocation_id: string };
};

/**
 * Run graph.create {source} or graph.update {base, replacements | source}: put the text together in memory, parse it,
 * compile it and save it as a Preview with its source. A text that does not parse or compile is a rejected candidate:
 * the call's own ID is the base that fixes it.
 */
export async function executeGraphSourceMutation(input: {
	context: AppServerContext;
	action: "create" | "update";
	rawInput: unknown;
	service: GraphRevisionService;
	lineage: Lineage;
	actor: Parameters<GraphRevisionService["create"]>[0]["actor"];
	modelCallId?: string;
}): Promise<ToolResult> {
	const invocationId = input.lineage.requester.tool_invocation_id;
	let resolved: ResolvedSource;
	let force: boolean | undefined;
	try {
		if (input.action === "create") {
			const args = GraphSourceCreateArgsSchema.safeParse(input.rawInput);
			if (!args.success) return sourceFailure("captain_graph_input_invalid", issuesText(args.error.issues));
			resolved = { text: args.data.source, target: { action: "create" }, retainedNodeIds: new Set() };
			force = args.data.force;
		} else {
			const args = GraphSourceUpdateArgsSchema.safeParse(input.rawInput);
			if (!args.success) return sourceFailure("captain_graph_input_invalid", issuesText(args.error.issues));
			const base = await resolveBase(input.context, args.data.base, 0);
			let text = args.data.source ?? base.text;
			if (args.data.replacements) {
				const edited = applyGraphSourceReplacements(base.text, args.data.replacements);
				if (!edited.ok) return sourceFailure(edited.code, `${edited.message} Base: ${args.data.base}.`);
				text = edited.text;
			}
			resolved = { ...base, text };
			// A fix of a candidate keeps the force it was submitted with unless this call says otherwise.
			force = args.data.force ?? base.force;
		}
	} catch (error) {
		if (error instanceof GraphSourceReferenceError) return sourceFailure("captain_graph_candidate_invalid", error.message);
		throw error;
	}

	const candidateHash = sourceSha256(resolved.text);
	const library = await resolveGraphTemplateReferences(resolved.text, createGraphTemplateCatalog(input.context.projectRoot ?? input.context.db.session.project_root), resolved.snapshots);
	if (library.diagnostics.length) return rejectedSource(invocationId, candidateHash, library.diagnostics, library.snapshots);
	const parsed = parseGraphSource(library.text, { retainedNodeIds: resolved.retainedNodeIds, templates: library.templates });
	if (!parsed.ok) return rejectedSource(invocationId, candidateHash, parsed.diagnostics, library.snapshots);
	const hash = sourceSha256(library.text);
	try {
		const saved = resolved.target.action === "create"
			? await input.service.create({
				revision: parsed.revision,
				force,
				coordinate: input.lineage.coordinate,
				requester: input.lineage.requester,
				actor: input.actor,
				created_by_model_call_id: input.modelCallId,
				source_text: library.text,
				template_snapshots: library.snapshots,
			})
			: await input.service.update({
				graph_id: resolved.target.graph_id,
				base_preview_id: resolved.target.base_preview_id,
				base_preview_hash: resolved.target.base_preview_hash,
				revision: parsed.revision,
				force,
				requester: input.lineage.requester,
				actor: input.actor,
				created_by_model_call_id: input.modelCallId,
				source_text: library.text,
				template_snapshots: library.snapshots,
			});
		return sourceSuccess(resolved.target.action === "create" ? "created" : "updated", saved.graph, saved.preview, parsed.revision, hash);
	} catch (error) {
		if (error instanceof GraphRevisionCompilationError)
			return rejectedSource(invocationId, candidateHash, error.diagnostics.map((diagnostic) => locate(diagnostic, parsed.sourceMap)), library.snapshots);
		if (error instanceof GraphHasActiveFlowRunError) return sourceFailure(error.code, error.message);
		const message = error instanceof Error ? error.message : String(error);
		return sourceFailure("graph_revision_rejected", message);
	}
}

/**
 * For pending-repair tracking: what a source call is meant to do, followed through the candidates it fixes; undefined
 * when its base names nothing, so the handler can say why.
 */
export function graphSourceMutationTarget(db: StorageReader, toolId: string, args: unknown): CaptainGraphMutationTarget | undefined {
	if (toolId !== "tool:graph.create" && toolId !== "tool:graph.update") return undefined;
	let currentTool = toolId;
	let current = args && typeof args === "object" ? args as Record<string, unknown> : {};
	for (let depth = 0; depth <= SOURCE_CANDIDATE_DEPTH; depth += 1) {
		if (currentTool === "tool:graph.create") return { action: "create" };
		const base = typeof current.base === "string" ? current.base : undefined;
		if (!base) return { action: "update" };
		const call = readGraphCandidateCallSync(db.sqlite, base);
		if (call && (call.toolId === "tool:graph.create" || call.toolId === "tool:graph.update") && isGraphSourceArgs(call.toolId, call.args)) {
			currentTool = call.toolId;
			current = call.args;
			continue;
		}
		const snapshot = db.sqlite.prepare("SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id=?").get(graphSnapshotIdForPreview(base)) as { graph_id: string } | null | undefined;
		return snapshot ? { action: "update", graphId: snapshot.graph_id } : undefined;
	}
	return { action: "update" };
}

function locate(diagnostic: GraphDiagnostic, map: GraphSourceMap): GraphSourceDiagnostic {
	const where = (diagnostic.ref?.edge_id && map.edges.get(diagnostic.ref.edge_id)) ||
		(diagnostic.ref?.graph_node_id && map.nodes.get(diagnostic.ref.graph_node_id)) ||
		(diagnostic.ref?.variable_name && map.variables.get(diagnostic.ref.variable_name)) || undefined;
	return { code: diagnostic.code, message: diagnostic.message, ...(where ?? {}) };
}

function rejectedSource(invocationId: string, hash: string, diagnostics: readonly GraphSourceDiagnostic[], snapshots: Record<string, GraphTemplateSnapshot> = {}): ToolResult {
	const structured = {
		kind: "graph.source_rejected",
		diagnostics: diagnostics.map((item) => ({
			...(item.line !== undefined ? { line: item.line, column: item.column } : {}),
			...(item.template ? { template: item.template, use: item.instance } : {}),
			code: item.code,
			message: item.message,
		})),
		repair: {
			rejected_invocation_id: invocationId,
			source_sha256: hash,
			how: `Fix it with graph.update {base: "${invocationId}", replacements} on this candidate's source (lines as reported), or resend the whole source.`,
		},
	} satisfies JsonValue;
	const message = `The Graph source was rejected: ${diagnostics.slice(0, 3).map((item) => `${item.line !== undefined ? `line ${item.line}: ` : ""}${item.message}`).join("; ")}`;
	return {
		ok: false,
		summary: message,
		modelText: JSON.stringify(structured),
		structured,
		error: { code: "graph_revision_rejected", message, retryable: true, detail_json: { ...structured, ...(Object.keys(snapshots).length ? { template_snapshots: snapshots } : {}) } },
	};
}

function sourceFailure(code: string, message: string): ToolResult {
	const structured = { kind: "graph.input_failed", diagnostics: [{ code, message }] } satisfies JsonValue;
	return { ok: false, summary: message, modelText: JSON.stringify(structured), structured, error: { code, message, retryable: true, detail_json: structured } };
}

function sourceSuccess(
	verb: string,
	graph: { graph_id: string },
	preview: { graph_preview_id: string; graph_snapshot_id?: string; preview_hash: string; revision_ordinal: number; name: string; template_snapshots?: Record<string, GraphTemplateSnapshot> },
	revision: AuthoredGraphRevision,
	hash: string,
): ToolResult {
	const structured = {
		graph_id: graph.graph_id,
		graph_preview_id: preview.graph_preview_id,
		...(preview.graph_snapshot_id ? { graph_snapshot_id: preview.graph_snapshot_id } : {}),
		preview_hash: preview.preview_hash,
		revision_ordinal: preview.revision_ordinal,
		name: preview.name,
		source_format: GRAPH_SOURCE_FORMAT,
		source_sha256: hash,
		...(preview.template_snapshots && Object.keys(preview.template_snapshots).length ? { template_versions: Object.keys(preview.template_snapshots) } : {}),
		nodes: revision.draft_graph.nodes.length,
		edges: revision.draft_graph.edges.length,
	} satisfies JsonValue;
	return { ok: true, summary: `Graph revision ${verb}.`, modelText: JSON.stringify(structured), structured };
}

function issuesText(issues: readonly { path: PropertyKey[]; message: string }[]): string {
	return issues.map((issue) => `${issue.path.map(String).join(".") || "$"}: ${issue.message}`).join("; ");
}
