import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

/**
 * The last real provider usage recorded for a Conversation. `total_tokens` of
 * the latest response is what that model actually held in context; later
 * requests add their new items on top of it until the next real count arrives.
 * Context-compaction calls are skipped: their request is the summarisation
 * prompt, not the working context the next request extends.
 */
export type ConversationContextLedger = {
	model_call_id: string;
	turn_id: string;
	provider_id: string;
	model_id: string;
	input_tokens?: number;
	cached_input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	estimated_input_tokens?: number;
	/** Application estimate of the project-instruction items in that request, when recorded. */
	estimated_project_context_tokens?: number;
	/**
	 * Real input tokens ÷ application estimate for one request of this conversation.
	 * Taken from the most recent call whose provider attribution counts the prompt
	 * exactly once; a call without attribution (for example one that ran hosted web
	 * search rounds, whose `input_tokens` sums every round) is used only when no
	 * attributed call exists.
	 */
	calibration?: number;
};

type LedgerRow = {
	model_call_id: string;
	turn_id: string;
	provider_id: string;
	model_id: string;
	usage_json: string | null;
};

/** Recent calls inspected for a calibration sample; the newest call still owns the totals. */
const CALIBRATION_LOOKBACK = 8;

export function readConversationContextLedger(
	db: StorageReader,
	conversationId: string,
): ConversationContextLedger | undefined {
	const rows = db.sqlite.prepare(`
		SELECT call.model_call_id, call.turn_id, call.provider_id, call.model_id, call.usage_json
		FROM model_calls call
		JOIN turns turn ON turn.turn_id=call.turn_id
		WHERE turn.conversation_id=? AND call.usage_json IS NOT NULL AND call.error_json IS NULL
		  AND call.model_call_id NOT GLOB '*_context_compaction*'
		ORDER BY turn.turn_ordinal DESC, call.call_ordinal DESC
		LIMIT ${CALIBRATION_LOOKBACK}
	`).all(conversationId) as LedgerRow[];
	return ledgerFromRows(rows);
}

export function readTurnContextLedger(
	db: StorageReader,
	turnId: string,
): ConversationContextLedger | undefined {
	const rows = db.sqlite.prepare(`
		SELECT model_call_id, turn_id, provider_id, model_id, usage_json
		FROM model_calls
		WHERE turn_id=? AND usage_json IS NOT NULL AND error_json IS NULL
		  AND model_call_id NOT GLOB '*_context_compaction*'
		ORDER BY call_ordinal DESC
		LIMIT ${CALIBRATION_LOOKBACK}
	`).all(turnId) as LedgerRow[];
	return ledgerFromRows(rows);
}

function ledgerFromRows(rows: readonly LedgerRow[]): ConversationContextLedger | undefined {
	const latest = rows[0];
	if (!latest) return undefined;
	const usage = parseUsage(latest);
	if (!usage) return undefined;
	const number = (key: string): number | undefined => usageNumber(usage, key);
	const calibration = calibrationFromRows(rows);
	return {
		model_call_id: latest.model_call_id,
		turn_id: latest.turn_id,
		provider_id: latest.provider_id,
		model_id: latest.model_id,
		input_tokens: number("input_tokens"),
		cached_input_tokens: number("cached_input_tokens"),
		output_tokens: number("output_tokens"),
		total_tokens: number("total_tokens"),
		estimated_input_tokens: number("estimated_input_tokens"),
		estimated_project_context_tokens: number("estimated_project_context_tokens"),
		...(calibration === undefined ? {} : { calibration }),
	};
}

/** The newest exactly attributed sample wins; otherwise the newest plain `input_tokens` sample. */
function calibrationFromRows(rows: readonly LedgerRow[]): number | undefined {
	let fallback: number | undefined;
	for (const row of rows) {
		const usage = parseUsage(row);
		if (!usage) continue;
		const estimated = usageNumber(usage, "estimated_input_tokens");
		if (estimated === undefined || estimated <= 0) continue;
		const attributed = attributedInputTokens(usage);
		if (attributed !== undefined && attributed > 0) return attributed / estimated;
		const input = usageNumber(usage, "input_tokens");
		if (fallback === undefined && input !== undefined && input > 0) fallback = input / estimated;
	}
	return fallback;
}

/**
 * Input tokens the provider attributed to this one prompt (request fields plus items).
 * Present on the Codex backend; absent when the provider reports no attribution.
 */
function attributedInputTokens(usage: Record<string, unknown>): number | undefined {
	const providerUsage = record(usage.provider_usage);
	const attribution = record(providerUsage?.attribution);
	if (!attribution) return undefined;
	let total = 0;
	let seen = false;
	for (const group of [record(attribution.request_fields), record(attribution.items)]) {
		if (!group) continue;
		for (const entry of Object.values(group)) {
			const tokens = usageNumber(record(entry) ?? {}, "input_tokens");
			if (tokens === undefined) continue;
			total += tokens;
			seen = true;
		}
	}
	return seen ? total : undefined;
}

function parseUsage(row: LedgerRow): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = row.usage_json ? JSON.parse(row.usage_json) : undefined;
		return record(parsed);
	} catch {
		return undefined;
	}
}

function usageNumber(usage: Record<string, unknown>, key: string): number | undefined {
	const value = usage[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Tokens the model will hold if the next request repeats the last context and adds
 * `addedTokens` of new material. Falls back to the caller's full estimate when no
 * real usage exists yet or the model changed.
 */
export function projectedContextTokens(input: {
	ledger: ConversationContextLedger | undefined;
	modelId: string;
	addedTokens: number;
	/** Whole-request estimate, used only when no real usage applies; a thunk avoids computing it otherwise. */
	fullEstimateTokens: number | (() => number);
}): { tokens: number; basis: "real_usage" | "estimate" } {
	const ledger = input.ledger;
	if (!ledger || ledger.model_id !== input.modelId || ledger.total_tokens === undefined) {
		return { tokens: typeof input.fullEstimateTokens === "function" ? input.fullEstimateTokens() : input.fullEstimateTokens, basis: "estimate" };
	}
	const scale = ledger.calibration && Number.isFinite(ledger.calibration) ? Math.min(3, Math.max(1 / 3, ledger.calibration)) : 1;
	return { tokens: ledger.total_tokens + Math.ceil(input.addedTokens * scale), basis: "real_usage" };
}

/** Budget-trimmer option for one request: the ledger's calibration when it was measured on the same model. */
export function ledgerCalibrationFor(
	ledger: ConversationContextLedger | undefined,
	model: { model_id: string },
): { calibration: number } | Record<string, never> {
	return ledger?.calibration !== undefined && ledger.model_id === model.model_id ? { calibration: ledger.calibration } : {};
}
