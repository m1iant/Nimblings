import type { ModelRequest } from "../../../../model";
import type { SessionDbHandle } from "../../../../storage";
import { parseStoredConversationInput, type StoredRestartReportPart } from "../../../../core";
import { reopenReportPayloadSchema, type FrozenReopenReportItem } from "../../../../storage/reopening/reopenReportSchemas";
import { resolveScenarioChannelTurn, resolveScenarioToolInvocation } from "./modelCallChannelResolver";
import { ReplayRuntimeReferenceError, type RestartReportReferenceBinding } from "./runtimeReferenceManifest";
import type { LoadedScenarioInput } from "./scenarioInput";

type Member = { ref: string; reportOrdinal: number; frozen: FrozenReopenReportItem };
const invalid = (message: string): never => { throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", message); };
function members(db: SessionDbHandle, inputId: string): Member[] {
    const input = db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id=? AND item_kind='user_input'").get(inputId) as { json_body?: string | null } | undefined;
    if (!input?.json_body) return [];
    const parts = parseStoredConversationInput(JSON.parse(input.json_body)).parts.filter((part): part is StoredRestartReportPart => part.type === "restart_report");
    if (!parts.length) return [];
    const reports = db.sqlite.prepare("SELECT event_seq,payload_json FROM events WHERE event_type='runtime_epoch.reopen_reported' ORDER BY event_seq").all() as { event_seq: number; payload_json: string }[];
    return parts.flatMap(part => part.members.map(member => {
        const reportOrdinal = reports.findIndex(row => row.event_seq === member.report_id) + 1;
        const report = reports[reportOrdinal - 1];
        if (!report || !part.report_ids.includes(member.report_id) || report.event_seq > part.snapshot_event_seq) invalid("Frozen report member has no prior native report.");
        const candidates = reopenReportPayloadSchema.parse(JSON.parse(report.payload_json)).items.filter(item => item.kind === member.kind && item.object_id === member.object_id && item.conversation_id === member.conversation_id && item.boundary_ref.epoch_id === member.boundary_ref.epoch_id && item.boundary_ref.event_seq === member.boundary_ref.event_seq);
        if (candidates.length !== 1) invalid("Frozen report member differs from its native report item.");
        return { ref: member.item, reportOrdinal, frozen: candidates[0]! };
    }));
}
function sourceIdentity(db: SessionDbHandle, scenario: LoadedScenarioInput, source: RestartReportReferenceBinding["source"]): { id: string; process?: string; child?: string } {
    if (source.kind === "turn") return { id: resolveScenarioChannelTurn(db, scenario, source.channel_id, source.turn_ordinal).turn_id };
    const tool = resolveScenarioToolInvocation(db, scenario, source);
    const process = db.sqlite.prepare("SELECT process_ref FROM shell_processes WHERE origin_tool_invocation_id=?").get(tool.tool_invocation_id) as { process_ref: string } | undefined;
    const spawn = db.sqlite.prepare("SELECT child_turn_id FROM agent_spawns WHERE agent_spawn_id=?").get(tool.tool_invocation_id) as { child_turn_id: string } | undefined;
    return { id: tool.tool_invocation_id, process: process?.process_ref, child: spawn?.child_turn_id };
}
function matches(member: Member, binding: RestartReportReferenceBinding, native: ReturnType<typeof sourceIdentity>): boolean {
    const item = member.frozen;
    if (member.reportOrdinal !== binding.report_ordinal || item.kind !== binding.member_kind) return false;
    if (binding.source.kind === "turn") return item.origin_turn_id === native.id && (binding.member_role === "origin" || binding.member_role === "object" && item.object_id === native.id);
    return item.origin_tool_invocation_id === native.id && (binding.member_role === "origin" ||
        item.object_id === (binding.member_role === "process" ? native.process : binding.member_role === "child_turn" ? native.child : native.id));
}
export function resolveRestartReportReference(db: SessionDbHandle, scenario: LoadedScenarioInput, binding: RestartReportReferenceBinding, modelCallId: string): string {
    const owner = db.sqlite.prepare("SELECT turn.input_item_id FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id WHERE call.model_call_id=?").get(modelCallId) as { input_item_id: string } | undefined;
    if (!owner) return invalid("Restart item requires the current native ModelCall and its frozen input.");
    const native = sourceIdentity(db, scenario, binding.source);
    const candidates = members(db, owner.input_item_id).filter(member => matches(member, binding, native));
    if (candidates.length !== 1) return invalid("Restart item source is absent or ambiguous in this Turn's frozen members.");
    return candidates[0]!.ref;
}
/** Author only identities visible in the actual exported request, backed by its persisted input part. */
export function captureRestartReportReferences(db: SessionDbHandle, scenario: LoadedScenarioInput, request: ModelRequest): RestartReportReferenceBinding[] {
    const visible = new Set(request.input.flatMap(item => [...(item.text ?? "").matchAll(/\br[1-9][0-9]*:i[1-9][0-9]*\b/g)].map(match => match[0])));
    if (!visible.size) return [];
    const bindings: RestartReportReferenceBinding[] = [];
    for (const inputId of new Set(request.input.flatMap(item => item.provenance?.ref ? [item.provenance.ref] : []))) {
        const current = members(db, inputId);
        for (const member of current.filter(member => visible.has(member.ref))) {
            const item = member.frozen;
            const sources: RestartReportReferenceBinding["source"][] = [];
            if (item.origin_tool_invocation_id) {
                for (const response of scenario.model_responses) for (const call of response.response.tool_calls ?? []) {
                    const source = { kind: "tool" as const, channel_id: response.channel_id, turn_ordinal: response.turn_ordinal, call_ordinal: response.call_ordinal, tool_call_id: call.tool_call_id };
                    try { if (sourceIdentity(db, scenario, source).id === item.origin_tool_invocation_id) sources.push(source); } catch { /* Other authored sources may not have executed. */ }
                }
            } else if (item.origin_turn_id) {
                const turns = new Map(scenario.conversation.map(entry => [`${entry.channel_id}/${entry.turn_ordinal}`, { kind: "turn" as const, channel_id: entry.channel_id, turn_ordinal: entry.turn_ordinal }]));
                for (const source of turns.values()) {
                    try { if (sourceIdentity(db, scenario, source).id === item.origin_turn_id) sources.push(source); } catch { /* Different channels are not aliases for this Turn. */ }
                }
            }
            if (sources.length !== 1) invalid("Visible restart report item has no unique authored source; do not guess its positional reference.");
            const source = sources[0]!, native = sourceIdentity(db, scenario, source);
            const role = item.object_id === native.id ? "object" : item.object_id === native.process ? "process" : item.object_id === native.child ? "child_turn" : "origin";
            const binding: RestartReportReferenceBinding = { kind: "restart_report_item", recorded_value: member.ref, source, report_ordinal: member.reportOrdinal, member_kind: item.kind, member_role: role };
            if (current.filter(candidate => matches(candidate, binding, native)).length !== 1) invalid("Restart source identifies more than one member; no positional fallback is allowed.");
            bindings.push(binding);
        }
    }
    return bindings;
}
