import { type JsonValue, wellFormedJson, wellFormedText } from "../../core";
import type { IntrospectionToolDetailView } from "./operationRouteContracts";

/** Introspection results already carry the tool's output budget. The ordinary detail
 * preview's depth and 16k string limits would silently destroy selected evidence,
 * so the saved result is shown whole, without a second preview cut or substituting
 * today's files for saved content. */
export function materializeIntrospection(
	structured: Record<string, JsonValue> | undefined,
	modelText: string | undefined,
):
	| Pick<
			IntrospectionToolDetailView,
			"result" | "model_text"
	  >
	| undefined {
	if (
		structured?.kind !== "introspection.result" ||
		!["graph", "flow", "query", "overview"].includes(
			String(structured.domain),
		) ||
		typeof structured.view !== "string" ||
		typeof structured.snapshot_event_seq !== "number" ||
		structured.data === undefined
	)
		return undefined;
	const visibleText =
		modelText === undefined ? undefined : wellFormedText(modelText);
	return {
		result: {
			domain: structured.domain as NonNullable<
				IntrospectionToolDetailView["result"]
			>["domain"],
			view: structured.view,
			snapshot_event_seq: structured.snapshot_event_seq,
			data: wellFormedJson(structured.data),
			...(structured.output !== undefined ? { output: structured.output } : {}),
			...(structured.model_projection !== undefined
				? { model_projection: structured.model_projection }
				: {}),
		},
		...(visibleText !== undefined ? { model_text: visibleText } : {}),
	};
}
