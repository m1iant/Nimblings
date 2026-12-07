import { graphRepairBindingFixture } from "../../../support/replay/engine/graphRepairBinding.support";
import { finalizeScenarioRecording } from "../../../tooling/replay/engine/scenarioFinalization";
import * as referenceManifest from "../../../tooling/replay/engine/runtimeReferenceManifest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testTime } from "../../../support/common/testTime";
import { normalizeIntrospectionRequest, type IntrospectionDomain } from "../../../../introspection";
import { buildIntrospectionResult } from "../../../../introspection/result";
import { buildIntrospectionList } from "../../../../storage/repositoryReaders/introspectionSummary";
import type { ModelRequest, ModelResponse, ModelToolCall } from "../../../../model";
import type { SessionDbHandle } from "../../../../storage";
import { baseScenario, captainMessage } from "../../../support/replay/engine/scenarioInputHarness.support";
import { loadScenarioInput, parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { admitRuntimeReferences, runtimeReferences, projectRuntimeReferences, RUNTIME_REFERENCE_KINDS, type RuntimeReferenceBinding, type ToolRuntimeReferenceBinding } from "../../../tooling/replay/engine/runtimeReferenceManifest";
import { captureRuntimeReferenceSources, materializeRuntimeReferences, runtimeReferenceResponseMatches } from "../../../tooling/replay/engine/runtimeReferenceMap";
// These are unit-level native-source/sequence observations. The host suite proves their real provenance.
const native = vi.hoisted(() => ({ results: new Map<string, unknown>(), resolves: 0, terminal: 10, otherTerminal: null as number | null, toolId: "tool:shell.exec" }));
vi.mock("../../../tooling/replay/engine/modelCallChannelResolver", () => ({
    ModelCallChannelResolverError: class extends Error {
    },
    resolveScenarioToolInvocation: (ignoredDb: unknown, ignoredScenario: unknown, source: {
        tool_call_id: string;
    }) => { native.resolves++; return { tool_invocation_id: source.tool_call_id, result_item_id: "real-result", result_json: native.results.get(source.tool_call_id) }; },
}));
vi.mock("../../../../storage", async importOriginal => ({
    ...await importOriginal<typeof import("../../../../storage")>(),
    readToolInvocationSync: (ignoredDb: unknown, id: string) => ({ result_item_id: "real-result", source_model_call_id: "source-call", tool_id: native.toolId, result_json: native.results.get(id) }),
}));
const source = (toolCallId = "origin") => ({ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: toolCallId });
function fixture(bindings: RuntimeReferenceBinding[], toolId = "tool:shell.exec", argumentsJson: ModelToolCall["arguments_json"] = { command: "echo unit" }) {
    const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({ input_state: "authoring" })), [captainMessage(), {
            entry_id: "origin-response", channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant", content: null,
            tool_calls: ["origin", "other"].map(toolCallId => ({ tool_call_id: toolCallId, tool_id: toolId, arguments_json: argumentsJson })),
        }].map(entry => JSON.stringify(entry)).join("\n"));
    admitRuntimeReferences(scenario, { schema_version: 1, scenario_id: scenario.scenario.scenario_id, bindings });
    const db = { sqlite: { prepare: () => ({
        get: (toolId: string) => ({ source_seq: toolId === "other" ? native.otherTerminal ?? native.terminal : native.terminal, call_seq: 20 }),
        all: () => [...native.results.keys()].filter(id => (id === "other" ? native.otherTerminal ?? native.terminal : native.terminal) < 20).map(id => ({ tool_invocation_id: id, tool_call_id: id })),
    }) } } as unknown as SessionDbHandle;
    const project = (response: ModelResponse) => materializeRuntimeReferences({ scenario, db, model_call_id: "current", response });
    return { scenario, project, db };
}
const stop: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "stop", tool_id: "tool:shell.stop", arguments_json: { process_ref: "old" } }] };
const row = (kind: Exclude<RuntimeReferenceBinding["kind"], "restart_report_item">, toolCallId = "origin"): ToolRuntimeReferenceBinding => ({ kind, recorded_value: "old", source: source(toolCallId), result_path: ["structured", kind] });

describe("restart.resolve item references", () => {
    function reportFixture(order = ["origin", "other"], reportId = 10) {
        const { scenario } = fixture([]);
        const frozen = order.map(id => ({ kind: "unknown_operation", object_id: id, conversation_id: `conversation-${id}`, origin_turn_id: `turn-${id}`, origin_tool_invocation_id: id, ids: { operation_id: id }, boundary_ref: { epoch_id: "old-epoch", event_seq: 5 }, snapshot: { boundary_kind: "shell", runtime_fact: "detached_untracked", external_outcome: "unknown" } }));
        const part = { type: "restart_report", report_ids: [reportId], analysis_only: false, snapshot_event_seq: 1000, execution_epoch_id: "new-epoch", omitted_count: 0,
            text: order.map((ignoredId, index) => `r${reportId}:i${index + 1}`).join(" "), members: frozen.map((item, index) => ({ item: `r${reportId}:i${index + 1}`, report_id: reportId, kind: item.kind, object_id: item.object_id, conversation_id: item.conversation_id, boundary_ref: item.boundary_ref })) };
        const db = { sqlite: { prepare: (sql: string) => ({
            get: () => sql.includes("SELECT json_body") ? { json_body: JSON.stringify({ parts: [part] }) } : sql.includes("turn.input_item_id") ? { input_item_id: "report-input" } : undefined,
            all: () => sql.includes("runtime_epoch.reopen_reported") ? [{ event_seq: reportId, payload_json: JSON.stringify({ opened_epoch_id: "new-epoch", cut_event_seq: 5, sampled_at: "2026-11-21T00:00:00Z", settled_through_event_seq: 8, items: frozen }) }] : [],
        }) } } as unknown as SessionDbHandle;
        const request = { input: [{ text: part.text, provenance: { ref: "report-input" } }] } as unknown as ModelRequest;
        return { scenario, db, request, part, frozen };
    }
    it("projects each member identity in calls and output parts without rewriting notes", () => {
        const call: ModelToolCall = { tool_call_id: "resolve", tool_id: "tool:restart.resolve", arguments_json: { items: [{ item: "r10:i1", action: "leave", note: "r10:i1 is a quoted observation" }, { item: "r10:i2", action: "hand_back" }] } };
        const response: ModelResponse = { status: "completed", tool_calls: [call], output_parts: [{ kind: "tool_call", tool_call: call }] };
        const projected = projectRuntimeReferences(response, (ignoredKind, recorded) => ({ "r10:i1": "r93:i2", "r10:i2": "r93:i1" })[recorded]!);
        expect(projected.tool_calls![0]!.arguments_json).toEqual({ items: [{ item: "r93:i2", action: "leave", note: "r10:i1 is a quoted observation" }, { item: "r93:i1", action: "hand_back" }] });
        expect(projected.output_parts![0]).toEqual({ kind: "tool_call", tool_call: projected.tool_calls![0] });
        expect(response.tool_calls![0]!.arguments_json).toEqual(call.arguments_json);
    });
    it("does not accept an unproven equal literal that may now identify another report member", () => {
        const { scenario, db } = fixture([]);
        const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "resolve", tool_id: "tool:restart.resolve", arguments_json: { items: [{ item: "r10:i1", action: "leave" }] } }] };
        // Literal equality is precisely the dangerous case: this successful call could leave a different item.
        expect(runtimeReferenceResponseMatches({ scenario, db, model_call_id: "current", response }, actual => JSON.stringify(actual) === JSON.stringify(response))).toBe(false);
    });
    it("captures, reloads and maps reordered members by native source even when both old literals still exist", () => {
        const recorded = reportFixture();
        const bindings = captureRuntimeReferenceSources(recorded.db, recorded.scenario, recorded.request);
        expect(bindings).toHaveLength(2);
        expect(bindings[0]).toMatchObject({ kind: "restart_report_item", recorded_value: "r10:i1", source: { kind: "tool", tool_call_id: "origin" } });
        const current = reportFixture(["other", "origin"]);
        const root = mkdtempSync(join(tmpdir(), "nimblings-restart-reference-"));
        try {
            const directory = join(root, "input"); mkdirSync(directory);
            writeFileSync(join(directory, "scenario.json"), JSON.stringify(current.scenario.scenario));
            writeFileSync(join(directory, "conversation.jsonl"), current.scenario.conversation.map(entry => JSON.stringify(entry)).join("\n"));
            writeFileSync(`${directory}.runtime-references.json`, JSON.stringify({ schema_version: 1, scenario_id: current.scenario.scenario.scenario_id, bindings }));
            const scenario = loadScenarioInput(directory);
            const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "resolve", tool_id: "tool:restart.resolve", arguments_json: { items: [{ item: "r10:i1", action: "leave" }, { item: "r10:i2", action: "hand_back" }] } }] };
            const input = { scenario, db: current.db, model_call_id: "current", response };
            expect(materializeRuntimeReferences(input).tool_calls![0]!.arguments_json).toEqual({ items: [{ item: "r10:i2", action: "leave" }, { item: "r10:i1", action: "hand_back" }] });
            expect(runtimeReferenceResponseMatches(input, actual => JSON.stringify(actual) === JSON.stringify(response))).toBe(false);
            const projected = materializeRuntimeReferences(input);
            expect(runtimeReferenceResponseMatches(input, actual => JSON.stringify(actual) === JSON.stringify(projected))).toBe(true);
            current.frozen[1]!.origin_tool_invocation_id = "not-the-source";
            expect(() => materializeRuntimeReferences(input)).toThrow(/absent or ambiguous/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it("changes report ordinals by reopening occurrence rather than event sequence or member position", () => {
        const recorded = reportFixture();
        const current = reportFixture(["other", "origin"], 903);
        const bindings = captureRuntimeReferenceSources(recorded.db, recorded.scenario, recorded.request);
        admitRuntimeReferences(current.scenario, { schema_version: 1, scenario_id: current.scenario.scenario.scenario_id, bindings });
        const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "resolve", tool_id: "tool:restart.resolve", arguments_json: { items: [{ item: "r10:i1", action: "leave" }] } }] };
        expect(materializeRuntimeReferences({ scenario: current.scenario, db: current.db, model_call_id: "current", response }).tool_calls![0]!.arguments_json).toEqual({ items: [{ item: "r903:i2", action: "leave" }] });
        current.part.members.push({ ...current.part.members[1]!, item: "r903:i3" });
        expect(() => materializeRuntimeReferences({ scenario: current.scenario, db: current.db, model_call_id: "current", response })).toThrow(/absent or ambiguous/);
    });
});
beforeEach(() => { native.results.clear(); native.resolves = 0; native.terminal = 10; native.otherTerminal = null; native.toolId = "tool:shell.exec"; });

it("keeps native-source resolution linear across a long recording with repeated unlisted equal references", () => {
    const count = 178;
    const replies = Array.from({ length: count }, (_, index) => ({ entry_id: `reply-${index}`, channel_id: "captain", turn_ordinal: 1, call_ordinal: index + 1, kind: "model_response", role: "assistant", content: null,
        tool_calls: [{ tool_call_id: `native-${index}`, tool_id: "tool:shell.exec", arguments_json: { command: "echo native" } }],
    }));
    const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({ input_state: "authoring" })), [captainMessage(), ...replies].map(entry => JSON.stringify(entry)).join("\n"));
    const db = fixture([]).db;
    const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.graph", arguments_json: { view: "summary", graph_id: "native-graph" } }] };
    const started = performance.now();
    for (let index = 0; index < count; index++) {
        // Model one additional native completion between requests, not precomputed authored results.
        native.results.set(`native-${index}`, { structured: { graph_id: "native-graph" } });
        expect(materializeRuntimeReferences({ scenario, db, model_call_id: `request-${index}`, response })).toEqual(response);
    }
    console.info(JSON.stringify({ benchmark: "long-reference-map", replies: count, resolves: native.resolves, elapsed_ms: performance.now() - started }));
    // Each newly completed source is authenticated once. Rechecking each matching proof per request
    // would still be quadratic, so the common identical-value lookup must reuse its prior proof.
    expect(native.resolves).toBeLessThanOrEqual(count * 6);
    expect(performance.now() - started).toBeLessThan(testTime(10_000));
});
it.each([
    ["tool:introspection.graph", { view: "structure", graph_id: "native-graph" }, { graph_id: "native-graph" }],
    ["tool:graph.update", { base: "native-preview", source: "unchanged" }, { graph_preview_id: "native-preview" }],
] as const)("accepts proven identical %s references without an imported manifest", (toolId, argumentsJson, structured) => {
    native.results.set("origin", { structured });
    const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: toolId, arguments_json: argumentsJson }] };
    expect(fixture([]).project(response)).toEqual(response);
    native.terminal = 21;
    expect(() => fixture([]).project(response)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
    native.terminal = 10;
    native.results.set("origin", { structured: { text: Object.values(structured)[0] } });
    expect(() => fixture([]).project(response)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
});
it("sees newly completed sources after an earlier miss and rechecks cached proofs against the target request", () => {
    const { project } = fixture([]);
    const read = (id: string): ModelResponse => ({ status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.graph", arguments_json: { view: "summary", graph_id: id } }] });
    native.results.set("origin", { structured: { graph_id: "first" } });
    expect(project(read("first"))).toEqual(read("first"));
    expect(() => project(read("appended"))).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
    native.results.set("other", { structured: { graph_id: "appended" } });
    native.otherTerminal = 21;
    expect(() => project(read("appended"))).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
    native.otherTerminal = 11;
    expect(project(read("appended"))).toEqual(read("appended"));
    native.terminal = 21;
    expect(() => project(read("first"))).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
});
it("rebuilds unlisted native proofs on a new database connection, including the same Scenario object", () => {
    const { scenario, db } = fixture([]);
    const read = (id: string): ModelResponse => ({ status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.graph", arguments_json: { view: "summary", graph_id: id } }] });
    native.results.set("origin", { structured: { graph_id: "before-reopen" } });
    expect(materializeRuntimeReferences({ scenario, db, model_call_id: "current", response: read("before-reopen") })).toEqual(read("before-reopen"));
    const reopenedDb = fixture([]).db;
    native.results.set("origin", { structured: { graph_id: "after-reopen" } });
    expect(() => materializeRuntimeReferences({ scenario, db: reopenedDb, model_call_id: "current", response: read("before-reopen") })).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
    expect(materializeRuntimeReferences({ scenario, db: reopenedDb, model_call_id: "current", response: read("after-reopen") })).toEqual(read("after-reopen"));
});
describe("runtime reference evidence and projection", () => {
    const slots: [ToolRuntimeReferenceBinding["kind"], string, ModelToolCall["arguments_json"]][] = [
        ["process_ref", "tool:shell.stop", { process_ref: "old" }],
        ["agent_spawn_id", "tool:agent.stop", { agent_spawn_id: "old" }],
        ["reminder_id", "tool:captain.reminder_cancel", { reminder_id: "old" }],
        ["flow_run_id", "tool:introspection.flow", { view: "summary", flow_run_id: "old" }],
        ["node_run_id", "tool:introspection.flow", { view: "nodes", flow_run_id: "flow", filter: { node_run_id: "old" } }],
        ["input_request_id", "tool:introspection.flow", { view: "inputs", flow_run_id: "flow", request_id: "old" }],
        ["actor_id", "tool:introspection.query", { view: "agents", actor_id: "old" }],
        ["conversation_id", "tool:introspection.query", { view: "conversations", conversation_id: "old" }],
        ["turn_id", "tool:introspection.query", { view: "turns", turn_id: "old" }],
        ["tool_invocation_id", "tool:introspection.query", { view: "tools", invocation_id: "old" }],
        ["model_call_id", "tool:introspection.query", { view: "models", model_call_id: "old" }],
        ["operation_id", "tool:introspection.query", { view: "operations", operation_id: "old" }],
        ["graph_id", "tool:introspection.graph", { view: "summary", graph_id: "old" }],
        ["graph_preview_id", "tool:introspection.graph", { view: "structure", graph_id: "graph", graph_preview_id: "old" }],
        ["graph_version_id", "tool:introspection.graph", { view: "structure", graph_id: "graph", graph_version_id: "old" }],
        ["node_result_id", "tool:introspection.flow", { view: "results", flow_run_id: "flow", result_id: "old" }],
        ["guard_check_id", "tool:introspection.flow", { view: "guards", flow_run_id: "flow", check_id: "old" }],
        ["policy_decision_id", "tool:introspection.flow", { view: "policies", flow_run_id: "flow", decision_id: "old" }],
        ["typescript_execution_id", "tool:introspection.flow", { view: "typescript", flow_run_id: "flow", execution_id: "old" }],
        ["output_emission_id", "tool:introspection.flow", { view: "outputs", flow_run_id: "flow", output_id: "old" }],
        ["message_id", "tool:introspection.query", { view: "messages", message_id: "old" }],
        ["artifact_id", "tool:image.generate", { prompt: "preserved", referenced_artifact_ids: ["old"] }],
    ];
    it("keeps the schema inventory complete", () => expect([...slots.map(([kind]) => kind), "restart_report_item"].sort()).toEqual([...RUNTIME_REFERENCE_KINDS].sort()));
    it.each(slots)("maps %s through its real product parameter", (kind, toolId, argumentsJson) => {
        if (toolId.startsWith("tool:introspection.")) normalizeIntrospectionRequest(toolId.slice("tool:introspection.".length) as IntrospectionDomain, argumentsJson);
        native.results.set("origin", { structured: { graph_id: "graph", flow_run_id: "flow", [kind]: "actual" } });
        const { project } = fixture([row(kind)]);
        const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: toolId, arguments_json: argumentsJson }] };
        const original = JSON.stringify(response);
        expect(project(response).tool_calls![0]!.arguments_json).toEqual(JSON.parse(JSON.stringify(argumentsJson).replace('"old"', '"actual"')));
        expect(JSON.stringify(response)).toBe(original);
    });
    it.each([["tool:agent.stop", "agent_spawn_id"], ["tool:captain.reminder_cancel", "reminder_id"]] as const)("maps the native %s parameter", (toolId, kind) => {
        native.results.set("origin", { structured: { [kind]: "actual" } });
        expect(fixture([row(kind)]).project({ status: "completed", tool_calls: [{ tool_call_id: "stop", tool_id: toolId, arguments_json: { [kind]: "old" } }] }).tool_calls![0]!.arguments_json).toEqual({ [kind]: "actual" });
    });
    it("rejects an unknown reference before a response can be delivered", () => {
        expect(() => fixture([]).project(stop)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
    });
    it("rejects one recording value resolving to two current native values", () => {
        native.results.set("origin", { structured: { process_ref: "first" } });
        native.results.set("other", { structured: { process_ref: "second" } });
        expect(() => fixture([row("process_ref"), row("process_ref", "other")]).project(stop)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_CONFLICT" }));
    });
    it("allows repeated evidence only when it resolves to the same native value", () => {
        native.results.set("origin", { structured: { process_ref: "same" } });
        native.results.set("other", { structured: { process_ref: "same" } });
        expect(fixture([row("process_ref"), row("process_ref", "other")]).project(stop).tool_calls![0]!.arguments_json).toEqual({ process_ref: "same" });
    });
    it.each([20, 21])("rejects a result at/following the target request (%s)", terminal => {
        native.terminal = terminal;
        native.results.set("origin", { structured: { process_ref: "actual" } });
        expect(() => fixture([row("process_ref")]).project(stop)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
    });
    it("does not guess a value when the exact result field disappeared", () => {
        native.results.set("origin", { structured: { other: "actual" } });
        expect(() => fixture([row("process_ref")]).project(stop)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
    });
    it("rejects a declaration without an authored source tool", () => {
        expect(() => fixture([{ ...row("process_ref"), source: source("undeclared") }])).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
    });
    it("preserves reasoning/metadata/prose while projecting both tool-call representations", () => {
        const tool = stop.tool_calls![0]!;
        const response: ModelResponse = { ...stop, assistant_text: "old remains in prose", output_parts: [{ kind: "reasoning", summary: ["old"], encrypted_content: "old" }, { kind: "tool_call", tool_call: tool }] };
        const actual = projectRuntimeReferences(response, () => "actual");
        expect(actual.assistant_text).toBe(response.assistant_text);
        expect(actual.output_parts![0]).toEqual(response.output_parts![0]);
        expect(actual.tool_calls![0]!.arguments_json).toEqual({ process_ref: "actual" });
        expect(actual.output_parts![1]).toMatchObject({ tool_call: { arguments_json: { process_ref: "actual" } } });
        expect(response.tool_calls![0]!.arguments_json).toEqual({ process_ref: "old" });
    });
    it("does not rewrite business payload, shell source or a partial string match", () => {
        const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "write", tool_id: "tool:file.write", arguments_json: { path: "old", content: '{"process_ref":"old"}' } }, { tool_call_id: "exec", tool_id: "tool:shell.exec", arguments_json: { command: "echo old" } }] };
        expect(projectRuntimeReferences(response, () => { throw Error("not an identity slot"); })).toEqual(response);
    });
    it("maps nested query filters and aliased attempt/input/spawn identity fields", () => {
        const actual = projectRuntimeReferences({ status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.flow", arguments_json: { view: "inputs", request_id: "old-request", filter: { node_run_id: "old-attempt" } } }] }, (kind, old) => `${kind}:${old}`);
        expect(actual.tool_calls![0]!.arguments_json).toEqual({ view: "inputs", request_id: "input_request_id:old-request", filter: { node_run_id: "node_run_id:old-attempt" } });
    });
    it("reconstructs mappings from persisted sources after reopening, without cached live values", () => {
        const { project } = fixture([row("process_ref")]);
        native.results.set("origin", { structured: { process_ref: "first-process" } });
        expect(project(stop).tool_calls![0]!.arguments_json).toEqual({ process_ref: "first-process" });
        native.results.set("origin", { structured: { process_ref: "reopened-process" } });
        expect(project(stop).tool_calls![0]!.arguments_json).toEqual({ process_ref: "reopened-process" });
    });
});
it("maps only an existing Agent target Actor, leaving Teammate names and its prompt intact", () => {
    const call = { tool_call_id: "reuse", tool_id: "tool:agent.spawn", arguments_json: { target: { kind: "agent", actor_id: "old-actor" }, prompt: "Do not rewrite old-actor in text." } };
    const actual = projectRuntimeReferences({ status: "completed", tool_calls: [call] }, (kind, old) => `${kind}:${old}`);
    expect(actual.tool_calls![0]!.arguments_json).toEqual({ target: { kind: "agent", actor_id: "actor_id:old-actor" }, prompt: call.arguments_json.prompt });
    expect(projectRuntimeReferences({ status: "completed", tool_calls: [{ ...call, arguments_json: { target: { kind: "teammate", teammate_id: "stable-name" }, prompt: "unchanged" } }] }, () => { throw Error("stable name"); }).tool_calls![0]!.arguments_json).toEqual({ target: { kind: "teammate", teammate_id: "stable-name" }, prompt: "unchanged" });
});
it.each(["graph_preview_id", "tool_invocation_id"] as const)("maps graph.update base from a prior %s, including a rejected candidate", kind => {
    native.results.set("origin", { structured: { [kind]: "new-base" } });
    expect(fixture([row(kind)]).project({ status: "completed", tool_calls: [{ tool_call_id: "edit", tool_id: "tool:graph.update", arguments_json: { base: "old", source: "Do not rewrite old in source" } }] }).tool_calls![0]!.arguments_json).toEqual({ base: "new-base", source: "Do not rewrite old in source" });
});
it("rejects an ambiguous graph base across preview and rejected invocation identities", () => {
    native.results.set("origin", { structured: { graph_preview_id: "preview", tool_invocation_id: "rejection" } });
    expect(() => fixture([row("graph_preview_id"), row("tool_invocation_id")]).project({ status: "completed", tool_calls: [{ tool_call_id: "edit", tool_id: "tool:graph.update", arguments_json: { base: "old", source: "unchanged" } }] })).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_CONFLICT" }));
});
it("projects graph.run attempt provenance but preserves initial business variables", () => {
    const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { graph_id: "g", continue_from_node_run_id: "n", initial_variables: { actor_id: "business-data" } } }] };
    expect(projectRuntimeReferences(response, (kind, old) => `${kind}:${old}`).tool_calls![0]!.arguments_json).toEqual({ graph_id: "graph_id:g", continue_from_node_run_id: "node_run_id:n", initial_variables: { actor_id: "business-data" } });
});
it("resolves reordered Node attempts by their stable business coordinates", () => {
    native.results.set("origin", { structured: { nodes: [{ graph_node_id: "other_1", attempt_index: 1, node_run_id: "wrong" }, { graph_node_id: "work_1", attempt_index: 2, node_run_id: "right" }] } });
    const binding = { ...row("node_run_id"), result_path: ["structured", "nodes", 0, "node_run_id"], array_anchors: [{ path: ["structured", "nodes"], match: { graph_node_id: "work_1", attempt_index: 2 } }] };
    const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.flow", arguments_json: { node_run_id: "old" } }] };
    expect(fixture([binding]).project(response).tool_calls![0]!.arguments_json).toEqual({ node_run_id: "right" });
    native.results.set("origin", { structured: { nodes: [{ graph_node_id: "work_1", attempt_index: 2, node_run_id: "one" }, { graph_node_id: "work_1", attempt_index: 2, node_run_id: "two" }] } });
    expect(() => fixture([binding]).project(response)).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
});
it("rejects an array reference with no stable member coordinate", () => {
    expect(() => fixture([{ ...row("node_run_id"), result_path: ["structured", "nodes", 0, "node_run_id"] }])).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
});
it("maps agent.stop from the native admitted spawn_input_message_id result", () => {
    native.results.set("origin", { structured: { kind: "agent.spawned", spawn_input_message_id: "new-spawn", child_actor_id: "new-child" } });
    const binding = { ...row("agent_spawn_id"), result_path: ["structured", "spawn_input_message_id"] };
    expect(fixture([binding]).project({ status: "completed", tool_calls: [{ tool_call_id: "stop", tool_id: "tool:agent.stop", arguments_json: { agent_spawn_id: "old" } }] }).tool_calls![0]!.arguments_json).toEqual({ agent_spawn_id: "new-spawn" });
});
it("requires evidence for any comparison difference, preserving exact native equality", () => {
    const { scenario, db } = fixture([]);
    const input = { scenario, db, model_call_id: "call", response: stop };
    expect(runtimeReferenceResponseMatches(input, response => JSON.stringify(response) === JSON.stringify(stop))).toBe(true);
    expect(runtimeReferenceResponseMatches(input, () => false)).toBe(false);
});
it("ignores a future alias when an already completed source proves the value", () => {
    native.results.set("origin", { structured: { process_ref: "prior" } });
    native.results.set("other", { structured: { process_ref: "future" } });
    native.otherTerminal = 21;
    expect(fixture([row("process_ref"), row("process_ref", "other")]).project(stop).tool_calls![0]!.arguments_json).toEqual({ process_ref: "prior" });
});

/** Native storage observations are mocked here; the envelope/list builders are production schema owners. */
function withCapturedResult(result: ReturnType<typeof buildIntrospectionResult>, toolId: string, verify: (bindings: ToolRuntimeReferenceBinding[], project: (response: ModelResponse) => ModelResponse) => void, argumentsJson: ModelToolCall["arguments_json"] = { view: "nodes", flow_run_id: "flow" }): void {
    native.toolId = toolId;
    native.results.set("origin", result);
    const { scenario, db } = fixture([], toolId, argumentsJson);
    const request = { input: [{ tool_result: { toolId, toolCallId: "origin", toolInvocationId: "origin", resultItemId: "real-result", structured: result.structured } }] } as unknown as ModelRequest;
    const bindings = captureRuntimeReferenceSources(db, scenario, request);
    const root = mkdtempSync(join(tmpdir(), "nimblings-reference-capture-"));
    try {
        const directory = join(root, "input"); mkdirSync(directory);
        writeFileSync(join(directory, "scenario.json"), JSON.stringify(scenario.scenario));
        writeFileSync(join(directory, "conversation.jsonl"), scenario.conversation.map(entry => JSON.stringify(entry)).join("\n"));
        writeFileSync(`${directory}.runtime-references.json`, JSON.stringify({ schema_version: 1, scenario_id: scenario.scenario.scenario_id, bindings }));
        const loaded = loadScenarioInput(directory);
        expect(runtimeReferences(loaded).bindings).toEqual(bindings);
        verify(bindings.filter((binding): binding is ToolRuntimeReferenceBinding => binding.kind !== "restart_report_item"), response => materializeRuntimeReferences({ scenario: loaded, db, model_call_id: "current", response }));
    } finally { rmSync(root, { recursive: true, force: true }); }
}
it("captures, saves and reloads real flow.nodes attempt identities, surviving reordered attempts and refusing duplicate coordinates", () => {
    const result = (ids: string[], attempts = [1, 2]) => buildIntrospectionResult("flow", "nodes", {
        flow_run_id: "flow", graph_id: "graph", graph_version_id: "version", name: "Run", revision: 1, run_number: 1,
        ...buildIntrospectionList(ids.map((nodeRunId, index) => ({ node_run_id: nodeRunId, graph_node_id: "work_1", attempt: attempts[index]!, name: "Work", node_type: "ai_node", status: "succeeded" })), { view: "nodes" }) as object,
    }, 10);
    withCapturedResult(result(["recorded-one", "recorded-two"]), "tool:introspection.flow", (bindings, project) => {
        expect(bindings.filter(row => row.kind === "node_run_id")).toHaveLength(2);
        expect(bindings.find(row => row.recorded_value === "recorded-two")?.array_anchors).toEqual([{ path: ["structured", "data", "items"], match: { graph_node_id: "work_1", attempt: 2, name: "Work" } }]);
        native.results.set("origin", result(["live-two", "live-one"], [2, 1]));
        const read = (id: string): ModelResponse => ({ status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.flow", arguments_json: { view: "results", flow_run_id: "flow", filter: { node_run_id: id } } }] });
        for (const [old, current] of [["recorded-one", "live-one"], ["recorded-two", "live-two"]])
            expect(project(read(old!)).tool_calls![0]!.arguments_json).toMatchObject({ filter: { node_run_id: current } });
        native.results.set("origin", result(["duplicate-a", "duplicate-b"], [2, 2]));
        expect(() => project(read("recorded-two"))).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
    });
    withCapturedResult(result(["duplicate-a", "duplicate-b"], [2, 2]), "tool:introspection.flow", bindings => {
        expect(bindings.filter(row => row.kind === "node_run_id")).toEqual([]);
    });
});

it("maps captured image Artifact references in both response representations without touching the edit prompt", () => {
    const result = { ok: true, summary: "Generated an image.", structured: { kind: "image.generation", mode: "generate", model: "test", artifact_id: "recorded-image", mime: "image/png", size_bytes: 4, reference_count: 0, prompt_chars: 1 }, contentRefs: ["recorded-image"] };
    withCapturedResult(result, "tool:image.generate", (bindings, project) => {
        expect(bindings.find(row => row.kind === "artifact_id")?.result_path).toEqual(["structured", "artifact_id"]);
        native.results.set("origin", { ...result, structured: { ...result.structured, artifact_id: "live-image" } });
        const call = { tool_call_id: "edit", tool_id: "tool:image.generate", arguments_json: { prompt: "Keep recorded-image literally in the caption.", referenced_artifact_ids: ["recorded-image", "recorded-image"] } };
        const response: ModelResponse = { status: "completed", tool_calls: [call], output_parts: [{ kind: "tool_call", tool_call: call }] };
        const actual = project(response);
        const expected = { prompt: call.arguments_json.prompt, referenced_artifact_ids: ["live-image", "live-image"] };
        expect(actual.tool_calls![0]!.arguments_json).toEqual(expected);
        expect(actual.output_parts![0]).toMatchObject({ tool_call: { arguments_json: expected } });
        expect(call.arguments_json.referenced_artifact_ids).toEqual(["recorded-image", "recorded-image"]);
    }, { prompt: "x" });
});
it("rejects unknown image Artifact references rather than silently delivering a stale array", () => {
    expect(() => fixture([]).project({ status: "completed", tool_calls: [{ tool_call_id: "edit", tool_id: "tool:image.generate", arguments_json: { prompt: "unchanged", referenced_artifact_ids: ["unknown-artifact"] } }] })).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_UNKNOWN" }));
});
it("captures query.messages item_id, saves and reloads it, then maps message_id after list reordering", () => {
    const messages = (ids: string[], ordinals = [11, 12]) => buildIntrospectionResult("query", "messages", buildIntrospectionList(ids.map((itemId, index) => ({ item_id: itemId, conversation_id: "conversation", turn_id: "turn", item_kind: "assistant_output", item_ordinal: ordinals[index]!, role: "assistant", preview: { item_id: "business-message" } })), { view: "messages" }), 10);
    withCapturedResult(messages(["recorded-one", "recorded-two"]), "tool:introspection.query", (bindings, project) => {
        expect(bindings.filter(row => row.kind === "message_id")).toHaveLength(2);
        expect(bindings.some(row => row.recorded_value === "business-message")).toBe(false);
        native.results.set("origin", messages(["live-two", "live-one"], [12, 11]));
        for (const [old, current] of [["recorded-one", "live-one"], ["recorded-two", "live-two"]]) {
            const response: ModelResponse = { status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.query", arguments_json: { view: "messages", message_id: old! } }] };
            expect(project(response).tool_calls![0]!.arguments_json).toEqual({ view: "messages", message_id: current });
        }
    }, { view: "messages", conversation_id: "conversation" });
});
it("does not admit arbitrary item_id values as message identities", () => {
    for (const [toolId, args] of [["tool:introspection.query", { view: "tools" }], ["tool:introspection.flow", { view: "nodes", flow_run_id: "flow" }]] as const)
        withCapturedResult(buildIntrospectionResult("query", "messages", { item_id: "business-id" }, 10), toolId, bindings => {
            expect(bindings.filter(row => row.kind === "message_id")).toEqual([]);
        }, args);
    expect(() => fixture([{ ...row("message_id"), result_path: ["structured", "data", "item_id"] }])).toThrowError(expect.objectContaining({ code: "RUNTIME_REFERENCE_SOURCE_INVALID" }));
});
it("captures the real admitted Agent result's child_conversation_id for a later conversation read", () => {
    const result = { ok: true, summary: "Agent started.", structured: { kind: "agent.spawned", spawn_input_message_id: "spawn", child_actor_id: "actor", child_conversation_id: "recorded-conversation", child_turn: { kind: "started", turn_id: "turn" } } };
    withCapturedResult(result, "tool:agent.spawn", (bindings, project) => {
        expect(bindings.find(row => row.recorded_value === "recorded-conversation")).toMatchObject({ kind: "conversation_id", result_path: ["structured", "child_conversation_id"] });
        native.results.set("origin", { ...result, structured: { ...result.structured, child_conversation_id: "live-conversation" } });
        expect(project({ status: "completed", tool_calls: [{ tool_call_id: "read", tool_id: "tool:introspection.query", arguments_json: { view: "conversations", conversation_id: "recorded-conversation" } }] }).tool_calls![0]!.arguments_json).toEqual({ view: "conversations", conversation_id: "live-conversation" });
    }, { prompt: "Start a worker", mode: "background" });
});


describe("runtime reference finalization", () => {
    const strict = () => {
        const { scenario } = fixture([]);
        return parseScenarioInputDocuments(JSON.stringify({ ...scenario.scenario, input_state: "strict_ready" }), scenario.conversation.map(entry => JSON.stringify(entry)).join("\n"));
    };
    it("allows catalog evidence while authoring but rejects unused bindings when strict-ready", () => {
        expect(runtimeReferences(fixture([row("process_ref")]).scenario).bindings).toHaveLength(1);
        expect(() => admitRuntimeReferences(strict(), { schema_version: 1, scenario_id: "example-3-parallel-audit", bindings: [row("process_ref")] })).toThrow(/unused/i);
    });
    it("finds references using the same typed identity slots as replay, including output parts and string arguments", () => {
        const bindings = [row("process_ref"), row("actor_id"), row("artifact_id"), row("graph_preview_id"), row("tool_invocation_id"), row("reminder_id")];
        const responses: ModelResponse[] = [{ status: "completed", assistant_text: "old is just prose", tool_calls: [
            { tool_call_id: "reuse", tool_id: "tool:agent.spawn", arguments_json: { target: { kind: "agent", actor_id: "old" }, prompt: "unchanged" } },
            { tool_call_id: "image", tool_id: "tool:image.generate", arguments_json: { prompt: "unchanged", referenced_artifact_ids: ["old"] } },
            { tool_call_id: "base", tool_id: "tool:graph.update", arguments_json: { base: "old", source: "unchanged" } },
        ], output_parts: [{ kind: "tool_call", tool_call: { tool_call_id: "stop", tool_id: "tool:shell.stop", arguments_json: '{"process_ref":"old"}' } }] }];
        expect(referenceManifest.usedRuntimeReferenceBindings(responses, bindings)).toEqual(bindings.slice(0, 5));
        expect(referenceManifest.usedRuntimeReferenceBindings([{ status: "completed", assistant_text: "old", tool_calls: [
            { tool_call_id: "write", tool_id: "tool:file.write", arguments_json: { path: "old", content: '{"process_ref":"old"}' } },
            { tool_call_id: "shell", tool_id: "tool:shell.exec", arguments_json: { command: "echo old" } },
            { tool_call_id: "query", tool_id: "tool:introspection.query", arguments_json: { actor_id: "actor_captain", filter: { reminder_id: "other" } } },
        ] }], bindings)).toEqual([]);
    });
    it("accepts a used binding and rejects the same spelling under an unused kind", () => {
        const { scenario } = fixture([], "tool:shell.stop", { process_ref: "old" });
        const input = parseScenarioInputDocuments(JSON.stringify({ ...scenario.scenario, input_state: "strict_ready" }), scenario.conversation.map(entry => JSON.stringify(entry)).join("\n"));
        expect(admitRuntimeReferences(input, { schema_version: 1, scenario_id: input.scenario.scenario_id, bindings: [row("process_ref")] }).bindings).toHaveLength(1);
        expect(() => admitRuntimeReferences(input, { schema_version: 1, scenario_id: input.scenario.scenario_id, bindings: [row("process_ref"), row("reminder_id")] })).toThrow(/unused/i);
    });
});


it("finalizes authoring or existing strict recordings by pruning only unused bindings, preserving captured bytes", () => {
    for (const inputState of ["authoring", "strict_ready"]) {
        const root = mkdtempSync(join(tmpdir(), "nimblings-reference-finalize-"));
        try {
            const directory = join(root, "input"); mkdirSync(directory);
            const { scenario } = fixture([], "tool:shell.stop", { process_ref: "old" });
            const conversation = scenario.conversation.map(entry => JSON.stringify(entry)).join("\n") + "\n";
            writeFileSync(join(directory, "scenario.json"), JSON.stringify({ ...scenario.scenario, input_state: inputState }));
            writeFileSync(join(directory, "conversation.jsonl"), conversation);
            const manifest = { schema_version: 1, scenario_id: scenario.scenario.scenario_id, bindings: [row("process_ref"), row("reminder_id")] };
            const sidecar = `${directory}.runtime-references.json`;
            writeFileSync(sidecar, JSON.stringify(manifest));
            if (inputState === "strict_ready") expect(() => loadScenarioInput(directory)).toThrow(/unused/i);
            expect(finalizeScenarioRecording(directory)).toEqual({ input_state: "strict_ready", retained: 1, removed: 1 });
            expect(loadScenarioInput(directory).scenario.input_state).toBe("strict_ready");
            expect(JSON.parse(readFileSync(sidecar, "utf8")).bindings).toEqual([row("process_ref")]);
            expect(readFileSync(join(directory, "conversation.jsonl"), "utf8")).toBe(conversation);
            // Invalid unused evidence must be rejected, never concealed by pruning.
            const invalid = { ...manifest, bindings: [row("process_ref"), { ...row("reminder_id"), source: source("not-authored") }] };
            writeFileSync(sidecar, JSON.stringify(invalid));
            const before = readFileSync(join(directory, "scenario.json"), "utf8");
            expect(() => finalizeScenarioRecording(directory)).toThrow(/source/i);
            expect(readFileSync(sidecar, "utf8")).toBe(JSON.stringify(invalid));
            expect(readFileSync(join(directory, "scenario.json"), "utf8")).toBe(before);
        } finally { rmSync(root, { recursive: true, force: true }); }
    }
});


it.each(["authoring","strict_ready"])("requires the exact captured rejected-invocation mapping for Graph repair in %s", state=>{
 const f=graphRepairBindingFixture();f.definition.input_state=state;
 const input=()=>parseScenarioInputDocuments(JSON.stringify(f.definition),f.entries.map(e=>JSON.stringify(e)).join("\n"));
 expect(()=>admitRuntimeReferences(input(),f.manifest)).not.toThrow();
 for(const fault of ["missing","wrong base","wrong source","wrong path"]){
  const manifest=JSON.parse(JSON.stringify(f.manifest));
  if(fault==='missing')manifest.bindings=[];
  if(fault==='wrong base')manifest.bindings[0].recorded_value='another-rejection';
  if(fault==='wrong source')manifest.bindings[0].source.call_ordinal=2;
  if(fault==='wrong path')manifest.bindings[0].result_path=['structured','tool_invocation_id'];
  expect(()=>admitRuntimeReferences(input(),manifest),fault).toThrow();
 }
});
it("finalizes a captured Graph repair pair without changing its replies and refuses missing proof",()=>{
 const root=mkdtempSync(join(tmpdir(),'nimblings-finalize-graph-repair-'));const directory=join(root,'input');mkdirSync(directory);
 try{
  const f=graphRepairBindingFixture();const conversation=f.entries.map(e=>JSON.stringify(e)).join('\n')+'\n';
  writeFileSync(join(directory,'scenario.json'),JSON.stringify(f.definition));writeFileSync(join(directory,'conversation.jsonl'),conversation);
  expect(()=>finalizeScenarioRecording(directory)).toThrow();
  writeFileSync(`${directory}.runtime-references.json`,JSON.stringify(f.manifest));
  expect(finalizeScenarioRecording(directory)).toMatchObject({input_state:'strict_ready',retained:1,removed:0});
  expect(readFileSync(join(directory,'conversation.jsonl'),'utf8')).toBe(conversation);
  expect(loadScenarioInput(directory).scenario.input_state).toBe('strict_ready');
 }finally{rmSync(root,{recursive:true,force:true});}
});
