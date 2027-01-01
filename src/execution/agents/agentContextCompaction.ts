import { modelCompactionThreshold, modelInputTokenBudget, resolveModelLimits } from "../../core";
import { contextItemIsRequired, contextItemIsResultHandoff, estimateModelRequestInputTokens, fitModelRequestToBudget, estimateContextItemTokens, type ModelInputItem, type ModelRequest } from "../../modelContext";
import { callTurnModel, commitContextCheckpoint, mapTurnCompactionError, readTurnCompactionResponse, compactionWorthwhile, contextItemIds, requestFitsBudget, selectContextCompactionRequest } from "../../turnLoop";
import { createSessionImageResolver, ledgerCalibrationFor, projectedContextTokens, readConversationContextLedger, readConversationItemOrdinals, readLatestResponseIds, type SessionDbHandle, type StorageReader } from "../../storage";
import { capModelRetryAttempts, type ModelResponse, type ModelCallPersistence, type ModelProviderAdapter, type ModelRetryExecutionOptions } from "../../model";
import { readToolResultInputVisibility } from "../../storage";

/**
 * Summarise an Agent conversation into a persisted checkpoint when the context the
 * model will hold reaches the model's compact ratio (or when `force` follows a
 * provider context refusal). Returns true when a checkpoint was written.
 */
/** Tool results use successful input receipts; other history keeps the existing response-ordinal estimate. */
function estimateAgentAddedTokens(db: StorageReader, conversationId: string, history: readonly ModelInputItem[]): number {
	const { imageMissing } = createSessionImageResolver(db);
	return unseenHistoryItems(db, conversationId, history).reduce((total, item) => total + estimateContextItemTokens(item, imageMissing), 0);
}

export async function maybeCompactAgentContext(input: {
	db: SessionDbHandle;
	turn: { turn_id: string; conversation_id: string; actor_id: string };
	request: ModelRequest;
	adapter: ModelProviderAdapter;
	modelPersistence: ModelCallPersistence;
	persistProviderDebugPayloads?: boolean;
	modelRetry?: ModelRetryExecutionOptions;
	cancellation?: Parameters<typeof callTurnModel>[0]["cancellation"];
	shouldYieldForHostClose?: () => boolean;
	checkpoint: () => Promise<void>;
	now: () => string;
	/** The request does not fit or the provider refused it: compact now, without the threshold check and without the newest step. */
	force?: boolean;
	/** The Teammate's model-call limit for this Turn; a compaction call counts against it. */
	maxTurns?: number;
	/**
	 * A Teammate's or node agent's conversation: its earlier node results, oldest first. Only the latest stays
	 * beside the checkpoint, and only when it fits a tenth of the input budget.
	 */
	results?: ReadonlyArray<{ id: string; tokens: number }>;
	/** Runs once the checkpoint is stored. */
	afterCheckpoint?: () => void;
}, { modelCallCount, latestModelCallId }: {
	modelCallCount: (db: SessionDbHandle, turnId: string) => number;
	latestModelCallId: (db: SessionDbHandle, turnId: string) => string;
}): Promise<{ kind: "compacted" } | { kind: "not_due" } | { kind: "stale" } | { kind: "failed"; reason: string }> {
	// Decide and summarise against the model that will actually be called (conversation overrides apply at dispatch).
	const request = input.modelPersistence.resolveModelSelection?.(input.request) ?? input.request;
	const limits = request.limits ?? resolveModelLimits(request.model);
	const history = request.input.filter((item) => item.layer === "owning_actor_history");
	if (!input.force) {
		const projected = projectedContextTokens({
			ledger: readConversationContextLedger(input.db, input.turn.conversation_id),
			modelId: request.model.model_id,
			addedTokens: estimateAgentAddedTokens(input.db, input.turn.conversation_id, history),
			fullEstimateTokens: estimateModelRequestInputTokens(request, createSessionImageResolver(input.db).imageMissing),
		});
		const threshold = modelCompactionThreshold(limits, request.inference?.max_tokens);
		if (projected.tokens < threshold || !compactionWorthwhile(request, threshold, createSessionImageResolver(input.db).imageMissing)) return { kind: "not_due" };
	}
	const calibration = (model: ModelRequest["model"]) => ledgerCalibrationFor(readConversationContextLedger(input.db, input.turn.conversation_id), model);
	const selected = selectContextCompactionRequest({
		request,
		latestResponseIds: readLatestResponseIds(input.db, input.turn.conversation_id),
		afterContextFailure: input.force === true,
		fits: (candidate) => requestFitsBudget(candidate, calibration, createSessionImageResolver(input.db).imageMissing),
	});
	if (selected.kind === "failed") return selected;
	// The latest user message stays verbatim; a lone assignment is never summarised away. So do the
	// results the model has not read in a successful call yet, and a newest step left out of the request.
	const lastUser = history.findLast((item) => item.role_hint === "user" && !item.tool_result);
	const unseen = new Set(unseenHistoryItems(input.db, input.turn.conversation_id, history));
	// Every Guide this call applies stays verbatim too, not only the newest.
	const latestResult = input.results?.at(-1);
	const keptResultIds = new Set(latestResult && latestResult.tokens <= Math.floor(modelInputTokenBudget(limits) / 10) ? [latestResult.id] : []);
	// A published result has no ordinal and is never cut by position: covered_result_ids alone decides whether it
	// stays, so it is neither retained by id nor summarised when it is the one kept.
	const retained = history.filter((item) => !contextItemIsResultHandoff(item)
		&& (item === lastUser || contextItemIsRequired(item) || unseen.has(item) || selected.leftOut.has(item)));
	const summarised = history.filter((item) => !retained.includes(item) && !(contextItemIsResultHandoff(item) && keptResultIds.has(item.provenance?.ref ?? "")));
	if (summarised.length === 0) return { kind: "failed", reason: "there is no earlier history to summarise" };
	const remaining = input.maxTurns ? input.maxTurns - modelCallCount(input.db, input.turn.turn_id) : undefined;
	if (remaining !== undefined && remaining < 1) return { kind: "failed", reason: "the Turn has used all of its model calls" };
	await input.checkpoint();
	const compactionModelCallId = `${input.turn.turn_id}_context_compaction_${modelCallCount(input.db, input.turn.turn_id) + 1}`;
	let response: ModelResponse;
	try {
		response = await callAgentCompactionModel({
			retry: { ...input.modelRetry, checkpoint: input.checkpoint,
				...(remaining !== undefined ? { policy: { ...input.modelRetry?.policy, max_attempts: capModelRetryAttempts(input.modelRetry?.policy, remaining) } } : {}) },
			request: selected.compactionRequest,
			prepareRequest: (candidate: ModelRequest) => fitModelRequestToBudget(candidate, { ...calibration(candidate.model), imageMissing: createSessionImageResolver(input.db).imageMissing }),
			adapter: input.adapter,
			persistence: input.modelPersistence,
			persistProviderDebugPayloads: input.persistProviderDebugPayloads,
			imageResolver: createSessionImageResolver(input.db),
			execution: { session_id: input.db.session.session_id, owner_actor_id: input.turn.actor_id, model_call_id: compactionModelCallId, operation_id: compactionModelCallId },
			cancellation: input.cancellation,
			shouldYieldForHostClose: input.shouldYieldForHostClose,
			noAttemptsMessage: "Model retry controller did not execute any attempts.",
		});
	} catch (error) {
		return mapTurnCompactionError(error, true);
	}
	const checkpoint = readTurnCompactionResponse(response,
		(response) => `the compaction call ended ${response.status}`);
	if (checkpoint.kind === "failed") return checkpoint;
	const { checkpointText } = checkpoint;
	const modelCallId = latestModelCallId(input.db, input.turn.turn_id);
	if (!modelCallId) return { kind: "failed", reason: "the compaction call left no record" };
	// The new context baseline (afterCheckpoint) commits with the checkpoint that covers the earlier change messages.
	commitContextCheckpoint(input.db, () => ({
		conversation_id: input.turn.conversation_id,
		turn_id: input.turn.turn_id,
		model_call_id: modelCallId,
		checkpoint_text: checkpointText,
		source_item_ids: (() => {
			const ids = summarised.flatMap((item) => (item.provenance?.ref ? [item.provenance.ref] : []));
			return ids.length ? ids : [compactionModelCallId];
		})(),
		retained_item_ids: retained.flatMap(contextItemIds),
		source_tokens: summarised.reduce((sum, item) => sum + estimateContextItemTokens(item), 0),
		...(input.results ? { covered_result_ids: input.results.flatMap((result) => keptResultIds.has(result.id) ? [] : [result.id]) } : {}),
		created_at: input.now(),
	}), () => { input.afterCheckpoint?.(); });
	return { kind: "compacted" };
}

// Keep the two promise-adoption layers of generateDurableModelWithRetry /
// collectModelRetryResponse above the shared collector, as in ordinary Agent calls.
async function callAgentCompactionModel(input: Parameters<typeof callTurnModel>[0]): Promise<ModelResponse> {
	return collectAgentCompactionResponse(input);
}

async function collectAgentCompactionResponse(input: Parameters<typeof callTurnModel>[0]): Promise<ModelResponse> {
	return (await callTurnModel(input)).response;
}

/** Tool-result visibility is exact; the response ordinal applies only to the remaining history. */
function unseenHistoryItems(db: StorageReader, conversationId: string, history: readonly ModelInputItem[]): ModelInputItem[] {
	const visibility = readToolResultInputVisibility(db, conversationId, history);
	const results = new Set(visibility.toolResults);
	const unseen = new Set(visibility.unseen);
	const last = latestSuccessfulResponseOrdinal(db, conversationId);
	const refs = history.flatMap((item) => (item.provenance?.ref ? [item.provenance.ref] : []));
	const ordinals = readConversationItemOrdinals(db, conversationId, refs);
	return history.filter((item) => {
		if (results.has(item)) return unseen.has(item);
		if (last === undefined) return false;
		const ordinal = item.provenance?.ref ? ordinals.get(item.provenance.ref) : undefined;
		return ordinal === undefined || ordinal > last;
	});
}

function latestSuccessfulResponseOrdinal(db: StorageReader, conversationId: string): number | undefined {
	const last = db.sqlite.prepare(`
		SELECT last_item.item_ordinal AS ordinal FROM model_calls call
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
		WHERE turn_row.conversation_id=? AND operation.operation_status='finished' AND operation.outcome='success'
		  AND call.model_call_id NOT GLOB '*_context_compaction*'
		  AND NOT EXISTS (
		    SELECT 1 FROM conversation_items checkpoint
		    WHERE checkpoint.conversation_id=turn_row.conversation_id AND checkpoint.item_kind='system'
		      AND json_extract(checkpoint.json_body, '$.model_call_id')=call.model_call_id
		      AND json_extract(checkpoint.json_body, '$.checkpoint_kind') ='contextCheckpoint'
		  )
		ORDER BY last_item.item_ordinal DESC LIMIT 1
	`).get(conversationId) as { ordinal: number } | undefined;
	return last?.ordinal;
}
