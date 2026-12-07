/**
 * Builds the old single-item "Owning Actor history" shape. Production no longer
 * produces it; the replay reader still accepts it in existing recordings, so tests
 * that feed that reader need it. Byte-identical to the removed builder function.
 */
import {
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER,
	markModelInputItemForRecordingNormalization,
	type ModelInputItem,
	type OwningActorHistoryItem,
} from "../../../../modelContext";
import { ACTOR_HISTORY_PROMPT } from "../../../../prompts";

export function legacyActorHistoryItem(
	history: readonly OwningActorHistoryItem[] | undefined,
): ModelInputItem {
	const { title, text, references } = ACTOR_HISTORY_PROMPT(history ?? []);
	const result: ModelInputItem = {
		kind: "history",
		role_hint: "developer",
		layer: "owning_actor_history",
		title,
		text,
		provenance: { component: "llm-context" },
		priority: FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("owning_actor_history") + 1,
	};
	const textSpans = (references ?? [])
		.filter((reference) => reference.kind === "runtime")
		.map((reference) => ({
			rule_id: "rendered_runtime_reference" as const,
			start: reference.start,
			end: reference.end,
		}));
	return textSpans.length
		? markModelInputItemForRecordingNormalization(result, {
				source: "llm_context_builder",
				text_spans: textSpans,
			})
		: result;
}
