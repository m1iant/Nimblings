import type {
	TeammateDefinition,
	ResolvedModelRuntimeConfig,
	ModelRuntimeSlot,
} from "../../config";
import type { ModelProviderAdapter, ModelProviderRef } from "../../model";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ModelSelectionDTO } from "./modelSelectionContracts";
import { readConversationModelOverride } from "../../config";
import { readActiveConversationModelBase } from "../../storage";
import { isGraphAINodeActorConversationInTx } from "../../storage";

export function captureRuntimeModelSelection(input: {
	scope: ModelSelectionDTO["scope"];
	model: ModelProviderRef;
	runtimeConfig?: ResolvedModelRuntimeConfig;
	/** Explicit adapters supersede the factory's configured adapter for this ID. */
	customAdapters?: readonly ModelProviderAdapter[];
}): Readonly<ModelSelectionDTO> {
	if (input.model.provider_id === "nimblings-unconfigured") {
		return Object.freeze(
			unavailableModelSelection(
				input.scope,
				"Runtime model configuration is unavailable.",
			),
		);
	}
	const customAdapter = input.customAdapters?.some(
		(adapter) => adapter.id === input.model.provider_id,
	);
	const provider =
		input.model.provider_id === "openai" ||
		input.model.provider_id === "anthropic"
			? input.runtimeConfig?.providers[input.model.provider_id]
			: undefined;
	const slot: ModelRuntimeSlot =
		input.scope === "flow"
			? "flow_runtime"
			: input.scope === "nimbling"
				? "nimbling_agent"
				: "captain_graph_generator";
	const roleEffort =
		input.model.provider_id === "openai"
			? input.runtimeConfig?.selections[slot]?.reasoningEffort
			: undefined;
	const effort =
		roleEffort ??
		(provider?.providerId === "openai" ? provider.reasoningEffort : undefined);
	return Object.freeze({
		status: "available",
		source: "current_configuration",
		scope: input.scope,
		provider_id: input.model.provider_id,
		model_id: input.model.model_id,
		reasoning_effort: effort ?? null,
		effort_source: roleEffort
			? "role_configuration"
			: effort
				? "provider_configuration"
				: provider && !customAdapter
					? "provider_default"
					: "unavailable",
		...(!provider || (customAdapter && !effort)
			? {
					unavailable_reason:
						"This adapter does not expose its default reasoning effort.",
				}
			: {}),
	});
}

function unavailableModelSelection(
	scope: ModelSelectionDTO["scope"],
	reason: string,
	teammateId?: string,
): ModelSelectionDTO {
	return {
		status: "unavailable",
		source: "current_configuration",
		scope,
		provider_id: null,
		model_id: null,
		reasoning_effort: null,
		effort_source: "unavailable",
		...(teammateId ? { teammate_id: teammateId } : {}),
		unavailable_reason: reason,
	};
}

export function currentModelSelection(
	context: Pick<AppServerContext, "runtimeModelSelections">,
	scope: ModelSelectionDTO["scope"],
): ModelSelectionDTO {
	const selection = context.runtimeModelSelections?.[scope];
	return selection
		? { ...selection }
		: unavailableModelSelection(
				scope,
				"Runtime model configuration is unavailable.",
			);
}

export function teammateModelSelection(
	context: Pick<AppServerContext, "runtimeModelSelections">,
	teammate: Pick<TeammateDefinition, "id" | "model" | "reasoningEffort">,
): ModelSelectionDTO {
	// Teammate definitions inherit Default agent in both delegated and AINode work.
	const base = currentModelSelection(context, "agent");
	if (base.status === "unavailable")
		return { ...base, teammate_id: teammate.id };
	const effort = teammate.reasoningEffort;
	// The Anthropic request serializer does not send reasoning_effort.
	const teammateEffort =
		base.provider_id !== "anthropic" && effort && effort !== "inherit";
	const result: ModelSelectionDTO = {
		...base,
		teammate_id: teammate.id,
		model_id:
			teammate.model && teammate.model !== "inherit"
				? teammate.model
				: base.model_id,
		...(teammateEffort
			? { reasoning_effort: effort, effort_source: "teammate" as const }
			: {}),
	};
	if (teammateEffort) delete result.unavailable_reason;
	return result;
}

export async function readActorModelSelection(
	context: AppServerContext,
	actor: {
		actor_id?: string;
		actor_kind?: string;
		teammate_id?: string;
		default_ai_node?: boolean;
	},
): Promise<ModelSelectionDTO> {
	const conversation = actor.actor_id
		? context.db.sqlite.prepare("SELECT conversation_id,closed_at FROM conversations WHERE owner_actor_id=?")
			.get(actor.actor_id) as { conversation_id: string; closed_at: string | null } | undefined
		: undefined;
	const ordinaryAINode = actor.actor_kind === "ordinary" && conversation
		? context.db.transaction(tx => isGraphAINodeActorConversationInTx(tx, conversation.conversation_id)) : false;
	const base = await readActorBaseModelSelection(context, { ...actor, default_ai_node: actor.default_ai_node || ordinaryAINode });
	if (!actor.actor_id) return base;
	return conversation ? withConversationModelSelection(context.db.session.db_path, context.sessionId, conversation.conversation_id, activeModelBase(context, conversation.conversation_id, base), conversation.closed_at === null) : base;
}

async function readActorBaseModelSelection(
	context: AppServerContext,
	actor: { actor_kind?: string; teammate_id?: string; default_ai_node?: boolean },
): Promise<ModelSelectionDTO> {
	if (actor.actor_kind === "captain")
		return currentModelSelection(context, "captain");
	if (!actor.teammate_id)
		return currentModelSelection(
			context,
			actor.default_ai_node
				? "flow"
				: actor.actor_kind === "nimbling"
					? "nimbling"
					: "agent",
		);
	if (!context.teammateRegistry) {
		return unavailableModelSelection(
			"agent",
			"Teammate registry is unavailable.",
			actor.teammate_id,
		);
	}
	try {
		const teammate = await context.teammateRegistry.get(
			context.projectRoot ?? context.db.session.project_root,
			actor.teammate_id,
		);
		return teammate
			? teammateModelSelection(context, teammate)
			: unavailableModelSelection(
					"agent",
					"Teammate definition is unavailable.",
					actor.teammate_id,
				);
	} catch {
		return unavailableModelSelection(
			"agent",
			"Teammate definition could not be read.",
			actor.teammate_id,
		);
	}
}

export async function readConversationModelSelection(context: AppServerContext, conversationId: string): Promise<ModelSelectionDTO | undefined> {
	const row = context.db.sqlite.prepare(`SELECT c.closed_at,a.actor_kind,a.teammate_id
		FROM conversations c LEFT JOIN actors a ON a.actor_id=c.owner_actor_id WHERE c.conversation_id=?`)
		.get(conversationId) as { closed_at: string | null; actor_kind: string | null; teammate_id: string | null } | undefined;
	if (!row) return undefined;
	const base = await readActorBaseModelSelection(context, {
		actor_kind: row.actor_kind ?? undefined, teammate_id: row.teammate_id ?? undefined,
		default_ai_node: row.actor_kind === null || (row.actor_kind === "ordinary" && context.db.transaction(tx => isGraphAINodeActorConversationInTx(tx, conversationId))),
	});
	return withConversationModelSelection(context.db.session.db_path, context.sessionId, conversationId, activeModelBase(context, conversationId, base), row.closed_at === null);
}

function activeModelBase(context: AppServerContext, conversationId: string, base: ModelSelectionDTO): ModelSelectionDTO {
	const active = readActiveConversationModelBase(context.db, conversationId);
	if (!active) return base;
	const effort = active.model.provider_id !== "anthropic" ? active.inference?.reasoning_effort ?? null : null;
	return { ...base, status: "available", provider_id: active.model.provider_id, model_id: active.model.model_id, reasoning_effort: effort,
		effort_source: effort === null ? base.effort_source === "provider_default" ? "provider_default" : "unavailable" : base.effort_source };
}

export function withConversationModelSelection(dbPath: string, sessionId: string, conversationId: string, base: ModelSelectionDTO, editable = true): ModelSelectionDTO {
	try {
		const selected = readConversationModelOverride(dbPath, conversationId);
		const available = base.status === "available" && base.provider_id !== null;
		const effort = base.provider_id !== "anthropic" ? selected.reasoning_effort : null;
		return {
			...base,
			model_id: available ? selected.model_id ?? base.model_id : base.model_id,
			reasoning_effort: available ? effort ?? base.reasoning_effort : base.reasoning_effort,
			effort_source: available && effort !== null ? "conversation" : base.effort_source,
			control: {
				session_id: sessionId, conversation_id: conversationId, ...selected,
				inherited: { provider_id: base.provider_id, model_id: base.model_id, reasoning_effort: base.reasoning_effort, effort_source: base.effort_source },
				editable: editable && available,
				...(!editable ? { unavailable_reason: "This conversation is closed." } : !available ? { unavailable_reason: "Runtime model configuration is unavailable." } : {}),
			},
		};
	} catch {
		return { ...base, status: "unavailable", unavailable_reason: "Conversation model selection could not be read." };
	}
}
