import { captureRestartReportReferences, resolveRestartReportReference } from "./restartReportReference";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRequest, ModelResponse, ModelToolCall } from "../../../../model";
import { readToolInvocationSync, type SessionDbHandle } from "../../../../storage";
import { ModelCallChannelResolverError, resolveScenarioToolInvocation } from "./modelCallChannelResolver";
import type { LoadedScenarioInput, AuthoringWaitingResponse } from "./scenarioInput";
import { authoringModelRequest } from "./scenarioInput";
import { projectRuntimeReferences, RUNTIME_REFERENCE_ANCHOR_KEYS, referenceKind, ReplayRuntimeReferenceError, runtimeReferences, runtimeReferenceRequestHash, type RuntimeReferenceBinding, type ToolRuntimeReferenceBinding } from "./runtimeReferenceManifest";
function field(value: unknown, path: readonly (string | number)[], anchors: ToolRuntimeReferenceBinding["array_anchors"] = []): unknown {
    for (const [index, key] of path.entries()) {
        if (!value || typeof value !== "object")
            return undefined;
        if (typeof key === "number" && anchors.length) {
            const anchor = anchors.find(anchor => JSON.stringify(anchor.path) === JSON.stringify(path.slice(0, index)));
            if (!anchor || !Array.isArray(value))
                return undefined;
            const matches = value.filter(item => item && typeof item === "object" && Object.entries(anchor.match).every(([key, expected]) => Object.hasOwn(item, key) && item[key] === expected));
            if (matches.length !== 1)
                return undefined;
            value = matches[0];
        }
        else {
            if (!Object.hasOwn(value, key))
                return undefined;
            value = (value as Record<string, unknown>)[key];
        }
    }
    return value;
}
function sourceValue(db: SessionDbHandle, scenario: LoadedScenarioInput, binding: RuntimeReferenceBinding, modelCallId: string): string | undefined {
    if (binding.kind === "restart_report_item") return resolveRestartReportReference(db, scenario, binding, modelCallId);
    let tool: ReturnType<typeof resolveScenarioToolInvocation>;
    try {
        tool = resolveScenarioToolInvocation(db, scenario, binding.source);
    }
    catch (error) {
        if (error instanceof ModelCallChannelResolverError && ["LINEAGE_MISSING", "PARENT_RESPONSE_COORDINATE_MISMATCH", "MODEL_CALL_NOT_FOUND"].includes(error.code))
            return undefined;
        throw error;
    }
    const seq = db.sqlite.prepare(`SELECT
  (SELECT MAX(event_seq) FROM events WHERE operation_id=? AND event_type='operation.terminal') AS source_seq,
  (SELECT MIN(event_seq) FROM events WHERE operation_id=?) AS call_seq`).get(tool.tool_invocation_id, modelCallId) as {
        source_seq: number | null;
        call_seq: number | null;
    };
    if (!seq?.source_seq || !seq.call_seq || seq.source_seq >= seq.call_seq)
        return undefined;
    const value = field(tool.result_json, binding.result_path, binding.array_anchors);
    if (typeof value !== "string" || !value || !tool.result_item_id)
        throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", "Runtime reference requires a completed native tool result before this ModelCall.");
    return value;
}
function collectStructuredReferences(result: unknown, visible: unknown, source: ToolRuntimeReferenceBinding["source"], call: ModelToolCall): RuntimeReferenceBinding[] {
    const bindings: RuntimeReferenceBinding[] = [];
    const visit = (value: unknown, path: (string | number)[], anchors: NonNullable<ToolRuntimeReferenceBinding["array_anchors"]> = []) => {
        if (!value || typeof value !== "object" || path.length >= 32)
            return;
        if (Array.isArray(value)) {
            for (const [index, child] of value.entries())
                if (child && typeof child === "object" && !Array.isArray(child)) {
                    const match = Object.fromEntries(Object.entries(child).filter(([key, val]) => (RUNTIME_REFERENCE_ANCHOR_KEYS as readonly string[]).includes(key) && ["string", "number", "boolean"].includes(typeof val))) as Record<string, string | number | boolean>;
                    if (Object.keys(match).length && value.filter(item => item && typeof item === "object" && Object.entries(match).every(([key, val]) => item[key] === val)).length === 1)
                        visit(child, [...path, index], [...anchors, { path, match }]);
                }
            return;
        }
        for (const [key, child] of Object.entries(value)) {
            const at = [...path, key], kind = referenceKind(key, call, at);
            if (kind && typeof child === "string" && child && field(result, at) === child)
                bindings.push({ kind, recorded_value: child, source, result_path: at, ...(anchors.length ? { array_anchors: anchors } : {}) });
            else if (child && typeof child === "object")
                visit(child, at, anchors);
        }
    };
    visit(visible, ["structured"]);
    return bindings;
}
type AuthoredSource = { source: ToolRuntimeReferenceBinding["source"]; call: ModelToolCall };
const authoredSources = new WeakMap<LoadedScenarioInput, Map<string, AuthoredSource[]>>();
// A reopened database has a new connection. Never retain an attempt's proofs by database path.
const nativeSources = new WeakMap<SessionDbHandle["sqlite"], WeakMap<LoadedScenarioInput, Map<string, RuntimeReferenceBinding[]>>>();
function priorNativeSources(input: Parameters<typeof materializeRuntimeReferences>[0]): RuntimeReferenceBinding[] {
    let authored = authoredSources.get(input.scenario);
    if (!authored) {
        authored = new Map();
        for (const response of input.scenario.model_responses) for (const call of response.response.tool_calls ?? []) {
            const source = { channel_id: response.channel_id, turn_ordinal: response.turn_ordinal, call_ordinal: response.call_ordinal, tool_call_id: call.tool_call_id };
            authored.set(call.tool_call_id, [...(authored.get(call.tool_call_id) ?? []), { source, call }]);
        }
        authoredSources.set(input.scenario, authored);
    }
    let byScenario = nativeSources.get(input.db.sqlite);
    if (!byScenario) nativeSources.set(input.db.sqlite, byScenario = new WeakMap());
    let proven = byScenario.get(input.scenario);
    if (!proven) byScenario.set(input.scenario, proven = new Map());
    // Read the live prefix on every request: a prior miss must not hide newly completed results.
    // The SQL is only a shortlist. The existing coordinate resolver remains the authority.
    const rows = input.db.sqlite.prepare(`SELECT tool.tool_invocation_id,
      json_extract(item.json_body,'$.model_tool_call_id') AS tool_call_id
      FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
      WHERE item.item_kind='tool_call' AND tool.result_item_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM events source WHERE source.operation_id=tool.tool_invocation_id
        AND source.event_type='operation.terminal' AND source.event_seq <
          (SELECT MIN(event_seq) FROM events WHERE operation_id=?))`).all(input.model_call_id) as { tool_invocation_id: string; tool_call_id: string }[];
    const bindings: RuntimeReferenceBinding[] = [];
    for (const row of rows) {
        let prior = proven.get(row.tool_invocation_id);
        if (!prior) {
            for (const { source, call } of authored.get(row.tool_call_id) ?? []) {
                try {
                    const tool = resolveScenarioToolInvocation(input.db, input.scenario, source);
                    if (tool.tool_invocation_id !== row.tool_invocation_id) continue;
                    prior = collectStructuredReferences(tool.result_json, (tool.result_json as { structured?: unknown } | undefined)?.structured, source, call);
                    proven.set(row.tool_invocation_id, prior);
                    break;
                } catch { /* An unproven coordinate is retried, never negatively cached. */ }
            }
        }
        if (prior) bindings.push(...prior);
    }
    return bindings;
}
export function materializeRuntimeReferences(input: {
    scenario: LoadedScenarioInput;
    db: SessionDbHandle;
    model_call_id: string;
    response: Readonly<ModelResponse>;
}): ModelResponse {
    const manifest = runtimeReferences(input.scenario), mapped = new Map<string, string>();
    let nativeBindings: RuntimeReferenceBinding[] | undefined;
    const identicalNativeSources = () => nativeBindings ??= priorNativeSources(input);
    return projectRuntimeReferences(input.response, (kind, recorded) => {
        const matches = (binding: RuntimeReferenceBinding) => (typeof kind === "string" ? binding.kind === kind : kind.includes(binding.kind)) && binding.recorded_value === recorded;
        const imported = manifest.bindings.filter(matches);
        // An old recording needs no alias when this attempt has already returned that exact identity.
        // One earlier authenticated result proves exact native equality. Resolving every repeated
        // occurrence of that same literal would reintroduce quadratic authority/digest work.
        const identical = imported.length ? undefined : identicalNativeSources().find(binding => matches(binding) && sourceValue(input.db, input.scenario, binding, input.model_call_id) === recorded);
        const candidates = imported.length ? imported : identical ? [identical] : [];
        if (!candidates.length)
            throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_UNKNOWN", `No recorded prior tool result proves ${kind} ${recorded}. Re-import its actual capture evidence; do not guess a source.`);
        const values = new Set(candidates.map(binding => sourceValue(input.db, input.scenario, binding, input.model_call_id)).filter((value): value is string => value !== undefined));
        if (!values.size)
            throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", "No source tool result predates this ModelCall.");
        if (values.size !== 1 || mapped.has(recorded) && mapped.get(recorded) !== [...values][0])
            throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_CONFLICT", `Recorded reference ${recorded} resolves to multiple native values.`);
        const actual = [...values][0]!;
        mapped.set(recorded, actual);
        return actual;
    });
}
/** Capture only identity fields actually visible in prior native tool results of this request. */
export function captureRuntimeReferenceSources(db: SessionDbHandle, scenario: LoadedScenarioInput, request: ModelRequest): RuntimeReferenceBinding[] {
    const bindings: RuntimeReferenceBinding[] = [];
    for (const item of request.input) {
        const snapshot = item.tool_result;
        if (!snapshot)
            continue;
        const resultItemId = snapshot.resultItemId ?? item.provenance?.ref;
        const row = resultItemId ? db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE result_item_id=?").get(resultItemId) as {
            tool_invocation_id: string;
        } | null : null;
        const invocationId = snapshot.toolInvocationId ?? row?.tool_invocation_id;
        if (!invocationId)
            continue;
        const native = readToolInvocationSync(db, invocationId);
        if (!native?.result_item_id || !native.source_model_call_id)
            continue;
        if (native.result_item_id !== resultItemId || native.tool_id !== snapshot.toolId)
            throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", "Visible tool result differs from its persisted invocation.");
        const candidates: ToolRuntimeReferenceBinding["source"][] = [];
        for (const response of scenario.model_responses)
            for (const call of response.response.tool_calls ?? []) {
                if (call.tool_call_id !== snapshot.toolCallId || call.tool_id !== snapshot.toolId)
                    continue;
                const source = { channel_id: response.channel_id, turn_ordinal: response.turn_ordinal, call_ordinal: response.call_ordinal, tool_call_id: call.tool_call_id };
                try {
                    if (resolveScenarioToolInvocation(db, scenario, source).tool_invocation_id === invocationId)
                        candidates.push(source);
                }
                catch { /* Other repeated tool-call IDs may not have executed. */ }
            }
        if (candidates.length !== 1)
            throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", "Visible tool result has no unique authored source coordinate.");
        const source = candidates[0]!;
        const call = scenario.model_responses.find(row => row.channel_id === source.channel_id && row.turn_ordinal === source.turn_ordinal && row.call_ordinal === source.call_ordinal)!.response.tool_calls!.find(call => call.tool_call_id === source.tool_call_id)!;
        bindings.push(...collectStructuredReferences(native.result_json, snapshot.structured, source, call));
    }
    bindings.push(...captureRestartReportReferences(db, scenario, request));
    return bindings;
}
export function writeRuntimeReferenceSources(directory: string, db: SessionDbHandle, scenario: LoadedScenarioInput, waiting: AuthoringWaitingResponse): void {
    const bindings = captureRuntimeReferenceSources(db, scenario, authoringModelRequest(waiting));
    writeFileSync(join(directory, "runtime-reference-sources.json"), JSON.stringify({ request_sha256: runtimeReferenceRequestHash(waiting.actual_request), coordinate: waiting.coordinate, manifest: { schema_version: 1, scenario_id: scenario.scenario.scenario_id, bindings } }, null, 2), { mode: 0o600 });
}
/** Exact native equality needs no rewrite. Differences require the same evidence-bound projection as delivery. */
export function runtimeReferenceResponseMatches(input: Parameters<typeof materializeRuntimeReferences>[0], compare: (response: ModelResponse) => boolean): boolean {
    let hasRestartItem = false;
    projectRuntimeReferences(input.response, (kind, recorded) => { if (kind === "restart_report_item") hasRestartItem = true; return recorded; });
    if (!hasRestartItem && compare(input.response)) return true;
    try {
        return compare(materializeRuntimeReferences(input));
    }
    catch (error) {
        if (error instanceof ReplayRuntimeReferenceError)
            return false;
        throw error;
    }
}
