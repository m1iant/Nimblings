import { assertGraphRepairReferences } from "./graphBindingSource";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ModelResponse, ModelToolCall } from "../../../../model";
import type { LoadedScenarioInput } from "./scenarioInput";
// Only native identity parameters are projected. Prose, scripts, business names and payload data are not.
const TOOL_REFERENCE_KINDS = ["process_ref", "agent_spawn_id", "reminder_id", "flow_run_id", "node_run_id", "input_request_id", "actor_id", "conversation_id", "turn_id", "tool_invocation_id", "model_call_id", "operation_id", "graph_id", "graph_preview_id", "graph_version_id", "node_result_id", "guard_check_id", "policy_decision_id", "typescript_execution_id", "output_emission_id", "message_id", "artifact_id"] as const;
export const RUNTIME_REFERENCE_KINDS = [...TOOL_REFERENCE_KINDS, "restart_report_item"] as const;
const coordinate = z.object({ channel_id: z.string().min(1), turn_ordinal: z.number().int().positive(), call_ordinal: z.number().int().positive(), tool_call_id: z.string().min(1) }).strict();
const resultPathSchema = z.array(z.union([z.string().min(1), z.number().int().nonnegative()])).max(32);
export const RUNTIME_REFERENCE_ANCHOR_KEYS = ["graph_node_id", "attempt", "attempt_index", "attempt_no", "attempt_ordinal", "ordinal", "item_ordinal", "tool_call_id", "call_ordinal", "key", "name"] as const;
const bindingSchema = z.object({
    kind: z.enum(TOOL_REFERENCE_KINDS), recorded_value: z.string().min(1), source: coordinate,
    result_path: resultPathSchema.min(2),
    array_anchors: z.array(z.object({ path: resultPathSchema, match: z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()])) }).strict()).max(16).optional(),
}).strict();
export const restartReportReferenceSchema = z.object({
    kind: z.literal("restart_report_item"), recorded_value: z.string().regex(/^r[1-9][0-9]*:i[1-9][0-9]*$/),
    source: z.union([coordinate.extend({ kind: z.literal("tool") }), z.object({ kind: z.literal("turn"), channel_id: z.string().min(1), turn_ordinal: z.number().int().positive() }).strict()]),
    report_ordinal: z.number().int().positive(), member_kind: z.string().min(1),
    member_role: z.enum(["object", "process", "child_turn", "origin"]),
}).strict();
const schema = z.object({ schema_version: z.literal(1), scenario_id: z.string().min(1), bindings: z.array(z.union([bindingSchema, restartReportReferenceSchema])).max(10000) }).strict();
export type ToolRuntimeReferenceBinding = z.infer<typeof bindingSchema>;
export type RestartReportReferenceBinding = z.infer<typeof restartReportReferenceSchema>;
export type RuntimeReferenceBinding = ToolRuntimeReferenceBinding | RestartReportReferenceBinding;
export type RuntimeReferenceManifest = z.infer<typeof schema>;
const manifests = new WeakMap<LoadedScenarioInput, RuntimeReferenceManifest>();
export class ReplayRuntimeReferenceError extends Error {
    constructor(readonly code: "RUNTIME_REFERENCE_UNKNOWN" | "RUNTIME_REFERENCE_CONFLICT" | "RUNTIME_REFERENCE_SOURCE_INVALID", message: string) { super(message); this.name = "ReplayRuntimeReferenceError"; }
}
const fail = (message: string): never => { throw new ReplayRuntimeReferenceError("RUNTIME_REFERENCE_SOURCE_INVALID", message); };
export const runtimeReferenceManifestPath = (directory: string) => `${realpathSync(directory)}.runtime-references.json`;
export const runtimeReferenceRequestHash = (request: unknown) => createHash("sha256").update(JSON.stringify(request)).digest("hex");
export function admitRuntimeReferences(scenario: LoadedScenarioInput, value: unknown): RuntimeReferenceManifest {
    const manifest = schema.parse(value);
    if (manifest.scenario_id !== scenario.scenario.scenario_id)
        fail("Runtime reference manifest belongs to another Scenario.");
    for (const row of manifest.bindings) {
        if (row.kind === "restart_report_item") {
            const source = row.source;
            if (!scenario.scenario.channels.some(channel => channel.channel_id === source.channel_id) ||
                !scenario.conversation.some(entry => entry.channel_id === source.channel_id && entry.turn_ordinal === source.turn_ordinal) ||
                source.kind === "tool" && !scenario.model_responses.some(response => response.channel_id === source.channel_id && response.turn_ordinal === source.turn_ordinal && response.call_ordinal === source.call_ordinal && response.response.tool_calls?.filter(call => call.tool_call_id === source.tool_call_id).length === 1))
                fail("Restart member source must name an authored native tool or channel Turn.");
            continue;
        }
        const response = scenario.model_responses.find(call => call.channel_id === row.source.channel_id && call.turn_ordinal === row.source.turn_ordinal && call.call_ordinal === row.source.call_ordinal);
        const sourceCall = response?.response.tool_calls?.find(call => call.tool_call_id === row.source.tool_call_id);
        if (response?.response.tool_calls?.filter(call => call.tool_call_id === row.source.tool_call_id).length !== 1 || row.result_path[0] !== "structured" ||
            row.result_path.some(key => ["__proto__", "constructor", "prototype"].includes(String(key))) || referenceKind(String(row.result_path.at(-1)), sourceCall, row.result_path) !== row.kind)
            fail("Reference source must name an authored tool and its exact structured identity field.");
        for (const [index, key] of row.result_path.entries())
            if (typeof key === "number") {
                const anchors = row.array_anchors?.filter(anchor => JSON.stringify(anchor.path) === JSON.stringify(row.result_path.slice(0, index))) ?? [];
                if (anchors.length !== 1 || !Object.keys(anchors[0]!.match).length || Object.keys(anchors[0]!.match).some(key => !(RUNTIME_REFERENCE_ANCHOR_KEYS as readonly string[]).includes(key)))
                    fail("Array identities need one stable business-coordinate anchor, never a positional guess.");
            }
    }
    try { assertGraphRepairReferences(scenario, manifest.bindings); } catch (error) { fail(error instanceof Error ? error.message : "Invalid Graph repair reference."); }
    if (scenario.scenario.input_state === "strict_ready" &&
        usedRuntimeReferenceBindings(scenario.model_responses.map(call => call.response), manifest.bindings).length !== manifest.bindings.length)
        fail("Strict-ready runtime reference manifest contains unused bindings.");
    for (const row of manifest.bindings) {
        Object.freeze(row.source);
        if (row.kind === "restart_report_item") { Object.freeze(row); continue; }
        Object.freeze(row.result_path);
        for (const anchor of row.array_anchors ?? []) {
            Object.freeze(anchor.path);
            Object.freeze(anchor.match);
            Object.freeze(anchor);
        }
        if (row.array_anchors)
            Object.freeze(row.array_anchors);
        Object.freeze(row);
    }
    Object.freeze(manifest.bindings);
    Object.freeze(manifest);
    manifests.set(scenario, manifest);
    return manifest;
}
export function runtimeReferences(scenario: LoadedScenarioInput): RuntimeReferenceManifest {
    return manifests.get(scenario) ?? { schema_version: 1, scenario_id: scenario.scenario.scenario_id, bindings: [] };
}
export function loadRuntimeReferences(scenario: LoadedScenarioInput, directory: string): void {
    const path = runtimeReferenceManifestPath(directory);
    if (!existsSync(path)) {
        try { assertGraphRepairReferences(scenario, []); } catch (error) { fail(error instanceof Error ? error.message : "Missing Graph repair reference."); }
        return;
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
        fail("Runtime reference manifest must be a bounded regular file.");
    admitRuntimeReferences(scenario, JSON.parse(readFileSync(path, "utf8")));
}
export function referenceKind(key: string, source?: ModelToolCall, path?: readonly (string | number)[]): ToolRuntimeReferenceBinding["kind"] | undefined {
    if (key === "item_id" && source?.tool_id === "tool:introspection.query" && path?.[0] === "structured" && path[1] === "data" &&
        (path.length === 3 || path.length === 5 && path[2] === "items" && typeof path[3] === "number")) {
        const args = typeof source.arguments_json === "string" ? JSON.parse(source.arguments_json) : source.arguments_json;
        if (args && typeof args === "object" && !Array.isArray(args) && args.view === "messages") return "message_id";
    }
    const alias: Record<string, ToolRuntimeReferenceBinding["kind"]> = { spawn_id: "agent_spawn_id", spawn_input_message_id: "agent_spawn_id", invocation_id: "tool_invocation_id", request_id: "input_request_id", result_id: "node_result_id", check_id: "guard_check_id", decision_id: "policy_decision_id", execution_id: "typescript_execution_id", output_id: "output_emission_id", parent_actor_id: "actor_id", child_actor_id: "actor_id", child_conversation_id: "conversation_id", owner_actor_id: "actor_id", base_preview_id: "graph_preview_id", source_preview_id: "graph_preview_id", continue_from_node_run_id: "node_run_id", rejected_invocation_id: "tool_invocation_id", graph_snapshot_id: "graph_version_id", confirmed_graph_version_id: "graph_version_id" };
    return (TOOL_REFERENCE_KINDS as readonly string[]).includes(key) ? key as ToolRuntimeReferenceBinding["kind"] : alias[key];
}
/** Pure projection, also applied to captured output_parts. The frozen recording is never mutated. */
export function projectRuntimeReferences(response: Readonly<ModelResponse>, resolve: (kind: RuntimeReferenceBinding["kind"] | readonly RuntimeReferenceBinding["kind"][], recorded: string) => string): ModelResponse {
    const copy = JSON.parse(JSON.stringify(response)) as ModelResponse;
    const mapCall = (call: NonNullable<ModelResponse["tool_calls"]>[number]) => {
        const stopKey = ({ "tool:shell.stop": "process_ref", "tool:agent.stop": "agent_spawn_id", "tool:captain.reminder_cancel": "reminder_id" } as Record<string, string>)[call.tool_id];
        const behavioral = /^tool:introspection\.(?:graph|flow|query|overview)$/.test(call.tool_id) || /^tool:graph\.(?:inspect|run|restore|update|template\.save)$/.test(call.tool_id);
        const reuse = call.tool_id === "tool:agent.spawn";
        const image = call.tool_id === "tool:image.generate";
        const restart = call.tool_id === "tool:restart.resolve";
        if (!stopKey && !behavioral && !reuse && !image && !restart)
            return;
        const wasText = typeof call.arguments_json === "string";
        const args = wasText ? JSON.parse(call.arguments_json as string) : call.arguments_json;
        function visit(value: unknown, depth = 0): void {
            if (!value || typeof value !== "object" || depth > 2 || Array.isArray(value))
                return;
            for (const [key, child] of Object.entries(value)) {
                const kind = referenceKind(key);
                if (kind && typeof child === "string" && (behavioral || key === stopKey) && !["actor_captain", "conversation_captain"].includes(child))
                    (value as Record<string, unknown>)[key] = resolve(kind, child);
                else if (behavioral && (key === "filter" || (call.tool_id === "tool:graph.template.save" || call.tool_id === "tool:graph.template.update") && key === "origin"))
                    visit(child, depth + 1);
            }
        }
        visit(args);
        if (restart && args && typeof args === "object" && !Array.isArray(args) && Array.isArray((args as Record<string, unknown>).items)) {
            for (const item of (args as { items: unknown[] }).items)
                if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).item === "string")
                    (item as Record<string, unknown>).item = resolve("restart_report_item", (item as { item: string }).item);
        }
        if (image && args && typeof args === "object" && !Array.isArray(args)) {
            const refs = (args as Record<string, unknown>).referenced_artifact_ids;
            if (Array.isArray(refs)) (args as Record<string, unknown>).referenced_artifact_ids = refs.map(value => typeof value === "string" ? resolve("artifact_id", value) : value);
        }
        if (call.tool_id === "tool:graph.update" && args && typeof args === "object" && !Array.isArray(args) && typeof (args as Record<string, unknown>).base === "string")
            (args as Record<string, unknown>).base = resolve(["graph_preview_id", "tool_invocation_id"], (args as Record<string, unknown>).base as string);
        if (reuse && args && typeof args === "object" && !Array.isArray(args)) {
            const target = (args as Record<string, unknown>).target as Record<string, unknown> | undefined;
            if (target?.kind === "agent" && typeof target.actor_id === "string")
                target.actor_id = resolve("actor_id", target.actor_id);
        }
        call.arguments_json = wasText ? JSON.stringify(args) : args;
    };
    for (const call of copy.tool_calls ?? [])
        mapCall(call);
    for (const part of copy.output_parts ?? [])
        if (part.kind === "tool_call")
            mapCall(part.tool_call);
    return copy;
}
/** Match the replay projector's identity slots, never arbitrary text occurrences. */
export function usedRuntimeReferenceBindings(responses: readonly Readonly<ModelResponse>[], bindings: readonly RuntimeReferenceBinding[]): RuntimeReferenceBinding[] {
    const used = new Set<string>();
    for (const response of responses) projectRuntimeReferences(response, (kind, recorded) => {
        for (const candidate of typeof kind === "string" ? [kind] : kind) used.add(JSON.stringify([candidate, recorded]));
        return recorded;
    });
    return bindings.filter(binding => used.has(JSON.stringify([binding.kind, binding.recorded_value])));
}
/** Bind only the catalog emitted with this actual request; no manually inferred UUID aliases. */
export function mergeAuthoringRuntimeReferences(directory: string, handoffPath: string, scenario: LoadedScenarioInput, handoff: {
    actual_request: unknown;
    coordinate: unknown;
}): void {
    const exported = join(dirname(handoffPath), "runtime-reference-sources.json");
    if (!existsSync(exported))
        return; // Old exports with no runtime references remain valid.
    const source = JSON.parse(readFileSync(exported, "utf8"));
    if (source.request_sha256 !== runtimeReferenceRequestHash(handoff.actual_request) || JSON.stringify(source.coordinate) !== JSON.stringify(handoff.coordinate))
        fail("Runtime reference sources differ from the exported request.");
    const prior = runtimeReferences(scenario), incoming = schema.parse(source.manifest);
    if (incoming.scenario_id !== prior.scenario_id)
        fail("Runtime reference sources belong to another Scenario.");
    const unique = new Map([...prior.bindings, ...incoming.bindings].map(binding => [JSON.stringify(binding), binding]));
    const manifest = admitRuntimeReferences(scenario, { ...prior, bindings: [...unique.values()] });
    const path = runtimeReferenceManifestPath(directory), temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
}
