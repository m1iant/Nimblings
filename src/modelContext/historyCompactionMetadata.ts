import type { ModelInputItem, ToolResultFollowupSnapshot } from "./types";

/** Projection hints, never persisted or included in provider/recording JSON. */
const required = new WeakSet<ModelInputItem>();
const toolBatches = new WeakMap<ToolResultFollowupSnapshot, string>();
const toolSettledTimes = new WeakMap<ToolResultFollowupSnapshot, number>();
const toolProjectionSources = new WeakMap<ModelInputItem, ToolResultFollowupSnapshot>();

/** Actual producing ModelCall, reconstructed from durable ownership after reload. */
export function markToolResultBatch<T extends ToolResultFollowupSnapshot>(source: T, modelCallId: string | undefined, settledAt?: string | number): T {
	if (modelCallId) toolBatches.set(source, modelCallId);
	const time = typeof settledAt === "string" ? Date.parse(settledAt) : settledAt;
	if (time !== undefined && Number.isFinite(time)) toolSettledTimes.set(source, time);
	return source;
}

export function toolResultBatch(source: ToolResultFollowupSnapshot): string | undefined { return toolBatches.get(source); }
export function toolResultSettledAt(source: ToolResultFollowupSnapshot): number | undefined { return toolSettledTimes.get(source); }

export function attachToolResultProjection(item: ModelInputItem, source: ToolResultFollowupSnapshot): ModelInputItem {
	toolProjectionSources.set(item, source);
	return item;
}

export function contextToolResultSource(item: ModelInputItem): ToolResultFollowupSnapshot | undefined {
	return toolProjectionSources.get(item) ?? item.tool_result;
}

export function contextToolResultBatch(item: ModelInputItem): string | undefined {
	const source = contextToolResultSource(item);
	return source ? toolBatches.get(source) : undefined;
}

export function markRequiredContextItem<T extends ModelInputItem>(item: T): T {
	required.add(item);
	return item;
}

export function contextItemIsRequired(item: ModelInputItem): boolean { return required.has(item); }

const keptHistory = new WeakSet<ModelInputItem>();
const resultHandoffs = new WeakSet<ModelInputItem>();
const currentVisitItems = new WeakSet<ModelInputItem>();

/**
 * History the per-call budget never drops (a checkpoint, a visit's frame, a task result): dropping it would lose
 * the Teammate's work and move the cached prefix on every call. Only a new checkpoint may replace it.
 */
export function markKeptHistoryContextItem<T extends ModelInputItem>(item: T): T {
	keptHistory.add(item);
	return item;
}
export function contextItemIsKeptHistory(item: ModelInputItem): boolean { return keptHistory.has(item); }

/** An earlier task result (NodeResult) of this Teammate; a checkpoint keeps the newest ones verbatim. */
export function markResultHandoffContextItem<T extends ModelInputItem>(item: T): T {
	resultHandoffs.add(item);
	return item;
}
export function contextItemIsResultHandoff(item: ModelInputItem): boolean { return resultHandoffs.has(item); }

/** This visit's frame or task message; a checkpoint never summarises them away. */
export function markCurrentVisitContextItem<T extends ModelInputItem>(item: T): T {
	currentVisitItems.add(item);
	return item;
}
export function contextItemIsCurrentVisit(item: ModelInputItem): boolean { return currentVisitItems.has(item); }
