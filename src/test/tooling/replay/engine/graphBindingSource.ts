import type { ToolInvocationRow } from "../../../../storage";
import type { LoadedScenarioInput } from "./scenarioInput";
import type { RuntimeReferenceBinding } from "./runtimeReferenceManifest";
import { isScenarioToolCoordinate } from "./scenarioAsyncContracts";

type CaptainToolCoordinate = Readonly<{ captain_channel_id: "captain"; turn_ordinal: number; call_ordinal: number; tool_call_id: string }>;
export type GraphBindingSource = CaptainToolCoordinate & (
	| Readonly<{ kind: "captain_graph_create_tool_result" }>
	| Readonly<{ kind: "captain_graph_create_rejected_then_update"; rejected_create: CaptainToolCoordinate }>
);
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const exact = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const coordinateKeys = ["captain_channel_id", "turn_ordinal", "call_ordinal", "tool_call_id"];
function captainCoordinate(value: Record<string, unknown>): boolean {
	return value.captain_channel_id === "captain" && isScenarioToolCoordinate({ channel_id: value.captain_channel_id, turn_ordinal: value.turn_ordinal, call_ordinal: value.call_ordinal, tool_call_id: value.tool_call_id });
}
export function isGraphBindingSource(value: unknown): value is GraphBindingSource {
	const source = record(value);
	if (!source || !captainCoordinate(source)) return false;
	if (source.kind === "captain_graph_create_tool_result") return exact(source, [...coordinateKeys, "kind"]);
	const rejected = record(source.rejected_create);
	return source.kind === "captain_graph_create_rejected_then_update" && exact(source, [...coordinateKeys, "kind", "rejected_create"]) && !!rejected &&
		exact(rejected, coordinateKeys) && captainCoordinate(rejected) && rejected.turn_ordinal === source.turn_ordinal && Number(rejected.call_ordinal) + 1 === source.call_ordinal;
}

/** Evidence is the captured structured rejection, never an inferred UUID alias. */
export function assertGraphRepairReferences(scenario: LoadedScenarioInput, bindings: readonly RuntimeReferenceBinding[]): void {
	for (const { source } of scenario.scenario.graph_bindings) {
		if (source.kind !== "captain_graph_create_rejected_then_update") continue;
		const response = scenario.model_responses.find(call => call.channel_id === "captain" && call.turn_ordinal === source.turn_ordinal && call.call_ordinal === source.call_ordinal);
		if (!response && scenario.scenario.input_state !== "strict_ready") continue;
		const update = response?.response.tool_calls?.find(call => call.tool_call_id === source.tool_call_id);
		const base = record(update?.arguments_json)?.base;
		const create = source.rejected_create;
		const proofs = bindings.filter(binding => binding.kind === "tool_invocation_id" && binding.recorded_value === base &&
			binding.source.channel_id === "captain" && binding.source.turn_ordinal === create.turn_ordinal && binding.source.call_ordinal === create.call_ordinal && binding.source.tool_call_id === create.tool_call_id &&
			JSON.stringify(binding.result_path) === JSON.stringify(["structured", "repair", "rejected_invocation_id"]));
		if (proofs.length !== 1) throw new Error("Graph repair base needs one proven reference to its exact rejected create invocation.");
	}
}

/** The resolver supplies authenticated native invocations, not authored outcomes. */
export function graphIdFromRejectedCreateRepair(create: ToolInvocationRow, update: ToolInvocationRow): string {
	const rejected = record(create.result_json), rejection = record(rejected?.structured), repair = record(rejection?.repair);
	const result = record(update.result_json), revision = record(result?.structured);
	if (create.tool_id !== "tool:graph.create" || create.operation_status !== "finished" || !create.outcome || create.outcome === "success" || !create.result_item_id ||
		rejected?.ok !== false || rejection?.kind !== "graph.source_rejected" || repair?.rejected_invocation_id !== create.tool_invocation_id ||
		["graph_id", "graph_preview_id", "graph_snapshot_id", "graph_version_id", "revision_ordinal"].some(key => Object.hasOwn(rejection, key)) ||
		update.tool_id !== "tool:graph.update" || update.operation_status !== "finished" || update.outcome !== "success" || !update.result_item_id || result?.ok !== true ||
		record(update.input_json)?.base !== create.tool_invocation_id || revision?.revision_ordinal !== 1 || typeof revision?.graph_id !== "string" || !revision.graph_id ||
		!create.turn_id || create.turn_id !== update.turn_id || create.actor_id !== update.actor_id || create.conversation_id !== update.conversation_id) {
		throw new Error("Graph binding supports only a rejected create followed immediately by one successful repair creating revision 1. Consecutive repair chains (rejected create -> rejected update -> successful update) are not supported.");
	}
	return revision.graph_id;
}
