import { parseGraphSource } from "../../../../graph/source";
import type { DraftGraph } from "../../../../graph";

/** A standalone response needs complete current source. Library references and replacement-only updates
 * require their actual resolved context; this response-only helper never guesses that context. */
export function graphFromToolCall(call: { arguments_json: unknown } | undefined): DraftGraph | undefined {
	const args = call?.arguments_json;
	if (!args || typeof args !== "object" || !("source" in args) || typeof args.source !== "string") return undefined;
	const parsed = parseGraphSource(args.source);
	return parsed.ok ? parsed.revision.draft_graph : undefined;
}
