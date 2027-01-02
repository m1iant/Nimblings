import type { CaptainGraphAction } from "../../turnLoop";
import type { JsonValue } from "../../core";
import { GraphRestoreArgsSchema } from "../../graph";
import type { ToolCancellationToken, ToolInvocationExecution, ToolResult } from "../../tools";
import type { AppServerContext, CaptainUserMessageServiceInput, CaptainUserMessageServiceResult } from "../bootstrap/contextTypes";
import { GraphHasActiveFlowRunError } from "../graphs/graphRevisionService";
import { executeCaptainGraphInspect, executeCaptainGraphList, captainGraphInputFailure } from "./captainGraphReads";
import { executeCaptainFlowRun } from "./captainFlowRun";
import { executeGraphSourceMutation } from "./captainGraphSource";
import { createGraphTemplateCatalog, graphTemplateFragment } from "../../graphTemplates";
import { getGraphPreviewStore } from "../readModel/sharedReadHelpers";


export async function executeCaptainGraphTool(input: {
	context: AppServerContext;
	messageInput: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
	modelCallId?: string;
	modelToolCallId: string;
	rawInput: unknown;
	action: CaptainGraphAction;
	cancellation?: ToolCancellationToken;
}): Promise<ToolResult> {
	if (input.action === "template.list" || input.action === "template.get" || input.action === "template.save" || input.action === "template.update" || input.action === "template.delete")
		return executeCaptainGraphTemplate(input.context, input.action, input.rawInput);
	if (input.action === "list") return executeCaptainGraphList(input.context);
	if (input.action === "inspect") {
		return executeCaptainGraphInspect(input.context, input.rawInput);
	}
	if (input.action === "run") {
		return executeCaptainFlowRun({ context: input.context, rawInput: input.rawInput,
			turnId: input.persisted.turnId!, modelCallId: input.modelCallId,
			modelToolCallId: input.modelToolCallId,
			requestedBy: input.messageInput.requestedBy, cancellation: input.cancellation });
	}
	const service = input.context.graphRevisionService;
	if (!service) {
		return captainGraphInputFailure(
			"captain_graph_runtime_unavailable",
			"Graph revision service is unavailable.",
		);
	}
	const lineage = captainGraphToolLineage(input);
	if (!lineage) {
		return captainGraphInputFailure(
			"captain_graph_lineage_missing",
			"Graph mutation requires durable Captain Turn, ModelCall, and ToolInvocation lineage.",
		);
	}
	const actor = {
		actor_id: input.messageInput.requestedBy.actorId,
		actor_kind: "captain" as const,
		captain_capability: true,
	};
	// The source protocol: the Graph as source text, changed by replacements and parsed before the same compile and save.
	if (input.action === "create" || input.action === "update") {
		return executeGraphSourceMutation({ context: input.context, action: input.action, rawInput: input.rawInput,
			service, lineage, actor, modelCallId: input.modelCallId });
	}
	try {
		const parsed = GraphRestoreArgsSchema.safeParse(input.rawInput);
		if (!parsed.success) return captainGraphSchemaFailure(parsed.error.issues);
		const result = await service.restore({
			...parsed.data,
			requester: lineage.requester,
			actor,
		});
		return graphRevisionToolSuccess("restored", result.graph, result.preview);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return captainGraphInputFailure(
			error instanceof GraphHasActiveFlowRunError ? error.code : "graph_revision_rejected",
			message,
		);
	}
}

function captainGraphToolLineage(input: {
	context: AppServerContext;
	persisted: CaptainUserMessageServiceResult;
	modelCallId?: string;
	modelToolCallId: string;
}) {
	if (
		!input.persisted.conversationId ||
		!input.persisted.turnId ||
		!input.modelCallId
	) {
		return undefined;
	}
	const conversationId = input.persisted.conversationId;
	const turnId = input.persisted.turnId;
	const modelCallId = input.modelCallId;
	return input.context.db.transaction((tx) => {
		const turn = tx.sqlite
			.prepare(
				"SELECT turn_ordinal FROM turns WHERE turn_id = ? AND conversation_id = ?",
			)
			.get(turnId, conversationId) as { turn_ordinal: number } | undefined;
		const modelCall = tx.sqlite
			.prepare(
				"SELECT call_ordinal FROM model_calls WHERE model_call_id = ? AND turn_id = ?",
			)
			.get(modelCallId, turnId) as { call_ordinal: number } | undefined;
		const invocation = tx.sqlite
			.prepare(`
				SELECT tool.tool_invocation_id, source.item_ordinal
				FROM tool_invocations tool
				JOIN conversation_items source
				  ON source.item_id=tool.source_tool_call_item_id
				WHERE tool.source_model_call_id=?
				  AND json_extract(source.json_body, '$.model_tool_call_id')=?
			`)
			.get(modelCallId, input.modelToolCallId) as
			| { tool_invocation_id: string; item_ordinal: number }
			| undefined;
		if (!turn || !modelCall || !invocation) return undefined;
		const modelToolCallOrdinal = (
			tx.sqlite
				.prepare(`
					SELECT COUNT(*) AS count
					FROM tool_invocations tool
					JOIN conversation_items source
					  ON source.item_id=tool.source_tool_call_item_id
					WHERE tool.source_model_call_id=? AND source.item_ordinal<=?
				`)
				.get(modelCallId, invocation.item_ordinal) as { count: number }
		).count;
		return {
			coordinate: {
				captain_turn_ordinal: turn.turn_ordinal,
				captain_model_call_ordinal: modelCall.call_ordinal,
				model_tool_call_ordinal: modelToolCallOrdinal,
			},
			requester: {
				kind: "captain_tool" as const,
				captain_conversation_id: conversationId,
				captain_turn_id: turnId,
				tool_invocation_id: invocation.tool_invocation_id,
			},
		};
	});
}

function graphRevisionToolSuccess(
	verb: string,
	graph: { graph_id: string },
	preview: {
		graph_preview_id: string;
		graph_snapshot_id?: string;
		preview_hash: string;
		revision_ordinal: number;
		name: string;
		execution_profile: unknown;
	},
): ToolResult {
	const structured = asJsonValue({
		graph_id: graph.graph_id,
		graph_preview_id: preview.graph_preview_id,
		...(preview.graph_snapshot_id ? { graph_snapshot_id: preview.graph_snapshot_id } : {}),
		preview_hash: preview.preview_hash,
		revision_ordinal: preview.revision_ordinal,
		name: preview.name,
		execution_profile: preview.execution_profile,
	});
	return {
		ok: true,
		summary: `Graph revision ${verb}.`,
		modelText: JSON.stringify(structured),
		structured,
	};
}

function captainGraphSchemaFailure(
	issues: readonly { path: PropertyKey[]; message: string }[],
): ToolResult {
	const message = issues
		.map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
		.join("; ");
	return captainGraphInputFailure("captain_graph_input_invalid", message);
}

function asJsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function graphPreviewCoordinateFromToolExecution(
	execution: ToolInvocationExecution,
	toolId: string,
): { graphId: string; graphPreviewId: string } {
	return graphPreviewCoordinateFromResult(execution.result.structured, toolId);
}

export function graphPreviewCoordinateFromResult(
	structured: JsonValue | undefined,
	toolId: string,
): { graphId: string; graphPreviewId: string } {
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured) ||
		typeof structured.graph_id !== "string" ||
		typeof structured.graph_preview_id !== "string"
	) {
		throw new Error(`${toolId} did not return a Graph-qualified preview.`);
	}
	return {
		graphId: structured.graph_id,
		graphPreviewId: structured.graph_preview_id,
	};
}

export function captainGraphToolFailureIsRepairable(result: ToolResult): boolean {
	return new Set([
		"captain_graph_draft_invalid",
		"captain_graph_input_invalid",
		"captain_graph_message_invalid",
		"graph_revision_rejected",
		"tool_input_schema_invalid",
		"tool_input_invalid",
		"provider_tool_arguments_malformed",
		"tool_input_history_placeholder",
	]).has(result.error?.code ?? "");
}

export function captainGraphToolFailureMessage(result: ToolResult): string {
	return result.error?.message ?? result.summary;
}

export function captainGraphToolFailureStructured(result: ToolResult): JsonValue {
	return {
		kind: "graph.tool_failed",
		diagnostics: [
			{
				code: result.error?.code ?? "captain_graph_tool_failed",
				path: "$",
				message: result.error?.message ?? result.summary,
			},
		],
	};
}

/** Captain-only execution; catalog writes are project-local and do not mutate or run the current Graph. */
export async function executeCaptainGraphTemplate(context: AppServerContext, action: Extract<CaptainGraphAction, `template.${string}`>, raw: unknown): Promise<ToolResult> {
	try {
		if (!context.projectRoot) throw new Error("Template tools require this Session's projectRoot.");
		const catalog = createGraphTemplateCatalog(context.projectRoot);
		const args = raw as Record<string, unknown>;
		let structured: unknown;
		if (action === "template.list") {
			structured = await catalog.list(args.query as string | undefined, args.limit as number | undefined);
		} else if (action === "template.get") {
			const entry = await catalog.get(String(args.id));
			const { nodes: _, edges: __, variables: ___, ...metadata } = entry.template;
			structured = { ...metadata, source: entry.source, version: entry.snapshot.version,
				reference: `${entry.template.id}@${entry.snapshot.version}`,
				...(args.include_source ? { fragment: graphTemplateFragment(entry.template) } : {}) };
		} else if (action === "template.delete") {
			if (typeof args.id !== "string") throw new Error("Template id is required.");
			structured = await catalog.delete(args.id);
		} else {
			const origin = args.origin as { graph_preview_id: string; node_ids: string[] } | undefined;
			if (origin) {
				const preview = await getGraphPreviewStore(context).read(origin.graph_preview_id);
				if (!preview || origin.node_ids.some(id => !preview.draft_graph.nodes.some(n => n.graph_node_id === id)))
					throw new Error("origin must name a Preview of this Session and nodes that belong to it. Supply the parameterized fragment explicitly; origin is provenance, not extraction.");
			}
			structured = action === "template.update" ? await catalog.update(raw) : await catalog.save(raw);
		}
		return { ok: true, summary: `Graph ${action} completed.`, structured: structured as JsonValue, modelText: JSON.stringify(structured) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, summary: message, error: { code: "graph_template_invalid", message, retryable: true } };
	}
}
