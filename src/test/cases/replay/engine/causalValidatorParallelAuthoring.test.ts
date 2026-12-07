import { describe, expect, it } from "vitest";
import { isInFlightBranchFollowup, isInFlightInputContinuation } from "../../../tooling/replay/engine/causalValidator";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerInputRequest, createAINodeExecutionServices } from "../../../../execution";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../support";
import { noHostProcesses } from "../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../support/storage/tempSessionDbHooks";
import { prepareSessionRuntimeStartup } from "../../../../storage";
import { questionnaireArgs } from "../../../support/fixtures/questionnaire.support";
import { baseScenario, captainMessage, captainResponse } from "../../../support/replay/engine/scenarioInputHarness.support";
import { graphSourceText, persistCaptainGraphCreateVersionFixture } from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import { identityToolHandler } from "../../../support/replay/engine/causalValidatorHarness.support";
import { initializeReplayLedger } from "../../../tooling/replay/engine/replayLedger";
import { ReplayAuthoringWaitingError, createReplayModelProviderAdapter, createReplayPersistenceDecorator } from "../../../tooling/replay/engine/replayModelProvider";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { authoringWaitingIsSoleIncompleteness, validateReplayCausality } from "../../../tooling/replay/engine/causalValidator";

const base = {
	authoring_missing_response: true,
	missing_conversation_id: "conversation_branch_a",
	missing_flow_run_id: "flow_1",
	current_conversation_id: "conversation_branch_b",
	current_flow_run_id: "flow_1",
	current_turn_status: "running",
	next_request_exists: false,
} as const;

describe("authoring stops while a parallel Flow branch is between a finished tool and its next request", () => {
	it("defers the follow-up of a still-running sibling branch of the same FlowRun", () => {
		expect(isInFlightBranchFollowup(base)).toBe(true);
	});

	it("never defers in strict mode or without a missing response", () => {
		expect(isInFlightBranchFollowup({ ...base, authoring_missing_response: false })).toBe(false);
	});

	it("never defers the missing response's own Conversation", () => {
		expect(isInFlightBranchFollowup({ ...base, current_conversation_id: base.missing_conversation_id })).toBe(false);
	});

	it("never defers across FlowRuns or when the FlowRun is unknown", () => {
		expect(isInFlightBranchFollowup({ ...base, current_flow_run_id: "flow_2" })).toBe(false);
		expect(isInFlightBranchFollowup({ ...base, missing_flow_run_id: null, current_flow_run_id: null })).toBe(false);
	});

	it("never defers a Turn that already ended or a request that already exists", () => {
		for (const status of ["completed", "failed", "cancelled", "interrupted"]) expect(isInFlightBranchFollowup({ ...base, current_turn_status: status })).toBe(false);
		expect(isInFlightBranchFollowup({ ...base, current_turn_status: null })).toBe(false);
		expect(isInFlightBranchFollowup({ ...base, next_request_exists: true })).toBe(false);
	});
});

import { isDeferredSiblingBranchResponse } from "../../../tooling/replay/engine/causalValidator";

describe("a response authored for another parallel branch that was not asked for before authoring stopped", () => {
	const facts = {
		authoring_missing_response: true,
		missing_channel_kind: "graph_ai_node",
		missing_channel_id: "graph-branch-a",
		response_channel_kind: "graph_ai_node",
		response_channel_id: "graph-branch-b",
		response_has_route: false,
	} as const;
	it("is deferred only between two Graph branch channels with no route", () => {
		expect(isDeferredSiblingBranchResponse(facts)).toBe(true);
		expect(isDeferredSiblingBranchResponse({ ...facts, response_has_route: true })).toBe(false);
		expect(isDeferredSiblingBranchResponse({ ...facts, authoring_missing_response: false })).toBe(false);
		expect(isDeferredSiblingBranchResponse({ ...facts, response_channel_id: "graph-branch-a" })).toBe(false);
		expect(isDeferredSiblingBranchResponse({ ...facts, response_channel_kind: "captain" })).toBe(false);
		expect(isDeferredSiblingBranchResponse({ ...facts, missing_channel_kind: "spawned_agent" })).toBe(false);
	});
});

describe("a routed response whose Turn is still running when authoring stops on another branch", () => {
	it("defers its tool and follow-up links (a question may still wait for the user)", () => {
		const facts = { authoring_missing_response: true, missing_channel_kind: "graph_ai_node", missing_channel_id: "graph-branch-a", response_channel_kind: "graph_ai_node", response_channel_id: "graph-branch-b", response_has_route: true } as const;
		expect(isDeferredSiblingBranchResponse({ ...facts, response_turn_in_flight: true })).toBe(true);
		expect(isDeferredSiblingBranchResponse({ ...facts, response_turn_in_flight: false })).toBe(false);
		expect(isDeferredSiblingBranchResponse(facts)).toBe(false);
	});
});

describe("answered input at a parallel authoring cut", () => {
	it("defers only the ready sibling without a ModelCall; strict and an unrouted ModelCall still fail", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-parallel-input-cut-"));
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_parallel_input_cut";
		const message = "Run inventory and sampling in parallel; ask each scope.";
		const graph = createGraphFixtureBuilder().start("start_1")
			.typeScriptNode("fork_1", { code: 'return JSON.stringify({ inventory_1: "go", sampling_1: "go" });' })
			.aiNode("inventory_1", { context_mode: "fresh", initial_prompt: "Check inventory scope." })
			.aiNode("sampling_1", { context_mode: "fresh", initial_prompt: "Check sampling scope." })
			.typeScriptNode("join_1", { code: 'return "joined";' }).end("end_1")
			.edge("start_fork", "start_1", "fork_1")
			.edge("fork_inventory", "fork_1", "inventory_1").edge("fork_sampling", "fork_1", "sampling_1")
			.edge("inventory_join", "inventory_1", "join_1").edge("sampling_join", "sampling_1", "join_1")
			.edge("join_end", "join_1", "end_1").build();
		const captainGraph = await persistCaptainGraphCreateVersionFixture(db, {
			graphVersionId, messageText: message,
			captainGraphToolCall: { tool_call_id: "create-parallel-input-graph", tool_id: "tool:graph.create", arguments_json: { source: graphSourceText({
				name: "Parallel input cut", execution_profile: { rerun: "safe", recovery: "resume", reason: "Test native parallel input continuation." }, draft_graph: graph,
			}) } },
		});
		const nodes = ["inventory_1", "sampling_1"];
		const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({
			input_state: "authoring", title: "Parallel input cut",
			graph_bindings: [{ binding_id: "parallel-input", source: { kind: "captain_graph_create_tool_result", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: captainGraph.captainGraphToolCall.tool_call_id } }],
			channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, ...nodes.map(node => ({ channel_id: node, kind: "graph_ai_node", actor_key: "captain", graph_binding_id: "parallel-input", graph_node_id: node }))],
			acceptance: { required_story: ["native answered input at parallel cut"], required_causal_links: ["response_to_model_call", "input_wait_to_resume"] },
		})), [captainMessage({ content: message }), captainResponse({ tool_calls: [captainGraph.captainGraphToolCall] }), ...nodes.flatMap(node => [1, 2].map(call => ({
			kind: "model_response", role: "assistant", entry_id: `${node}-${call}`, channel_id: node,
			turn_ordinal: 1, call_ordinal: call, content: null, tool_calls: [{ tool_call_id: `${node}-tool-${call}`,
				tool_id: call === 1 ? "tool:test.identity" : "tool:user.input_request",
				arguments_json: call === 1 ? { value: node } : questionnaireArgs(`Confirm ${node} scope?`, "Scope"),
			}],
		})))].map(entry => JSON.stringify(entry)).join("\n"));
		const ledger = initializeReplayLedger({ artifact_path: join(root, "replay-ledger.sqlite"), run_id: "parallel-input-cut", scenario_input: scenario });
		const clock = createDeterministicClock({ now: "2026-11-21T01:20:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		let samplingInputId = "", inspectUnrouted = false;
		let unroutedReport: ReturnType<typeof validateReplayCausality> | undefined;
		const adapter = createReplayModelProviderAdapter({
			mode: "authoring", ledger, scenario_input: scenario, product_db: () => db,
			async before_authoring_wait_record() {
				// Inventory has reached its missing third reply. Commit the sibling's real answer
				// before recording that cut, without asking the scheduler to admit its continuation.
				await answerInputRequest({ db, now }, { inputRequestId: samplingInputId, answer: "France / Germany", clientCommandId: "answer-sampling-at-cut", requestedBy: { actorId: "actor_captain" } });
			},
			on_model_request({ request }) {
				if (inspectUnrouted && request.provenance.graph_node_id === "sampling_1") {
					// Native persistence already created this ModelCall; the provider has not claimed a route.
					unroutedReport = validate("authoring");
					throw new ReplayAuthoringWaitingError(adapter.authoring_waits.first()!);
				}
			},
		});
		const validate = (mode: "authoring" | "strict", authentic: boolean | "forged" = true) => validateReplayCausality({
			mode, scenario_input: scenario, ledger, product_db: db,
			...(authentic && adapter.authoring_waits.firstAuthenticatedRecord() ? {
				authoring_waiting_response: adapter.authoring_waits.firstAuthenticatedRecord()!.waiting,
				authoring_waiting_record: authentic === "forged" ? { ...adapter.authoring_waits.firstAuthenticatedRecord()! } : adapter.authoring_waits.firstAuthenticatedRecord()!,
			} : {}),
		});
		prepareSessionRuntimeStartup(db, now());
		const services = createAINodeExecutionServices({
			db, ids: createDeterministicIdSource("parallel-input-cut"), now, teammateIdleRuntime: noHostProcesses,
			model: { provider_id: adapter.id, model_id: "normalized-authoring-fixture" }, adapter,
			modelCallPersistenceDecorator: createReplayPersistenceDecorator({ ledger, product_db: () => db, authoring_waits: adapter.authoring_waits }),
			extraHandlers: [identityToolHandler()],
		});
		try {
			await ledger.claimResponse({ scenario_input: scenario, request: captainGraph.captainCall.request, call_context: captainGraph.captainCall.callContext, product_db: db });
			ledger.finalizeModelCall({ model_call_id: captainGraph.captainCall.callContext.model_call_id, operation_id: captainGraph.captainCall.callContext.operation_id, product_db: db });
			const run = await services.flowRunService.startGraphVersionRun({ graphVersionId, clientCommandId: "run-parallel-input-cut", requestedBy: { actorId: "actor_captain" } });
			await services.drainSchedulerUntilIdle({ flowRunId: run.flowRunId });
			const requests = db.sqlite.prepare(`SELECT request.input_request_id, node.graph_node_id, turn.turn_id
				FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns turn ON turn.turn_id=call.turn_id JOIN node_runs node ON node.node_run_id=turn.node_run_id
				WHERE node.flow_run_id=?`).all(run.flowRunId) as Array<{ input_request_id: string; graph_node_id: string; turn_id: string }>;
			expect(requests).toHaveLength(2);
			const sampling = requests.find(request => request.graph_node_id === "sampling_1")!;
			samplingInputId = sampling.input_request_id;
			await services.executionControlService.answerInputRequest({ inputRequestId: requests.find(request => request.graph_node_id === "inventory_1")!.input_request_id, answer: "All inventory", clientCommandId: "answer-inventory", requestedBy: { actorId: "actor_captain" } });
			await expect(services.drainSchedulerUntilIdle({ flowRunId: run.flowRunId })).rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
			expect(adapter.authoring_waits.first()!.coordinate).toEqual({ channel_id: "inventory_1", turn_ordinal: 1, call_ordinal: 3 });
			expect(db.sqlite.prepare(`SELECT turn.status AS turn_status, node.status AS node_status,
				(SELECT COUNT(*) FROM model_calls call WHERE call.turn_id=turn.turn_id) AS calls
				FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id WHERE turn.turn_id=?`).get(sampling.turn_id)).toEqual({ turn_status: "queued", node_status: "ready", calls: 2 });
			const inputLink = (report: ReturnType<typeof validate>) => report.links.find(link => link.link_id === `input:${samplingInputId}`)!;
			expect(inputLink(validate("strict"))).toMatchObject({ status: "failed", failure_code: "input_normalized_lifecycle_mismatch" });
			expect(inputLink(validate("authoring", false))).toMatchObject({ status: "failed", failure_code: "input_normalized_lifecycle_mismatch" });
			expect(inputLink(validate("authoring", "forged"))).toMatchObject({ status: "failed", failure_code: "input_normalized_lifecycle_mismatch" });
			const report = validate("authoring");
			expect(inputLink(report), JSON.stringify(report)).toMatchObject({ status: "inapplicable", applicability: "inapplicable", failure_code: null });
			expect(report.failures).toEqual(["response_missing"]);
			expect(authoringWaitingIsSoleIncompleteness({ report, waiting: adapter.authoring_waits.first()!, require_final_cleanup: false })).toBe(true);
			inspectUnrouted = true;
			await expect(services.drainSchedulerUntilIdle({ flowRunId: run.flowRunId })).rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
			expect(unroutedReport).toBeDefined();
			expect(inputLink(unroutedReport!)).toMatchObject({ status: "failed", failure_code: "input_normalized_lifecycle_mismatch" });
			expect(unroutedReport!.failures).toContain("causal_link_failed");
		} finally {
			await services.agentRuntime.stop();
			ledger.close(); rmSync(root, { recursive: true, force: true });
		}
	});
});

// Exercise the topology check itself: two Conversations alone do not prove parallelism.
describe("ready input continuation gate", () => {
	const graph = createGraphFixtureBuilder().start("start_1")
		.typeScriptNode("fork_1").aiNode("branch_a", { initial_prompt: "A", context_mode: "fresh" }).aiNode("branch_b", { initial_prompt: "B", context_mode: "fresh" })
		.typeScriptNode("join_1").end("end_1")
		.edge("start_fork", "start_1", "fork_1")
		.edge("fork_a", "fork_1", "branch_a").edge("fork_b", "fork_1", "branch_b")
		.edge("a_join", "branch_a", "join_1").edge("b_join", "branch_b", "join_1")
		.edge("join_end", "join_1", "end_1").build();
	const facts = {
		...base, current_turn_status: "queued", current_node_status: "ready",
		answer_event_seq: 10, turn_ready_event_seq: 11, node_ready_event_seq: 12,
		current_graph_node_id: "branch_b", missing_graph_node_id: "branch_a", graph,
	};
	it("accepts the precise ready window in distinct branches of a parallel section", () => {
		expect(isInFlightInputContinuation(facts)).toBe(true);
	});
	it.each([
		["strict / no authenticated authoring cut", { authoring_missing_response: false }],
		["already persisted ModelCall", { next_request_exists: true }],
		["another FlowRun", { current_flow_run_id: "flow_2" }],
		["unknown FlowRun", { missing_flow_run_id: null }],
		["same Conversation", { current_conversation_id: base.missing_conversation_id }],
		["running Turn", { current_turn_status: "running" }],
		["waiting Turn", { current_turn_status: "waiting_input" }],
		["terminal Turn", { current_turn_status: "completed" }],
		["unknown Turn", { current_turn_status: null }],
		["NodeRun not ready", { current_node_status: "waiting_input" }],
		["ready event before answer", { turn_ready_event_seq: 9 }],
		["missing ready event", { turn_ready_event_seq: null }],
		["stale NodeRun ready event", { node_ready_event_seq: 9 }],
		["same parallel branch", { current_graph_node_id: "branch_a" }],
		["node outside parallel section", { current_graph_node_id: "join_1" }],
		["nonparallel Graph", { graph: createGraphFixtureBuilder().start("start_1").aiNode("branch_a", { initial_prompt: "A", context_mode: "fresh" }).aiNode("branch_b", { initial_prompt: "B", context_mode: "fresh" }).end("end_1")
			.edge("start_a", "start_1", "branch_a").edge("a_b", "branch_a", "branch_b").edge("b_end", "branch_b", "end_1").build() }],
	] as const)("rejects %s", (ignoredLabel, changed) => {
		expect(isInFlightInputContinuation({ ...facts, ...changed })).toBe(false);
	});
});

import { backgroundAgentAdmissionWaitMatches, backgroundAgentAdmissionMatches, backgroundAgentDeliveryMatches, backgroundChildIsAuthoringCut, type BackgroundAgentAdmission, type BackgroundAgentDelivery } from "../../../tooling/replay/engine/backgroundAgentCausality";

describe("background Agent admission and later delivery are separate causal facts", () => {
	const admission: BackgroundAgentAdmission = {
		native_mode: "background", requested_mode: "background", spawn_id: "spawn-1", child_actor_id: "child", child_conversation_id: "child-conversation", child_turn_id: "child-turn",
		published_event_seq: 20, terminal_event_seq: 21,
		invocation: { tool_invocation_id: "spawn-1", operation_id: "spawn-1", tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success", terminal_at: "2026-11-21T00:00:00Z", created_at: "2026-11-21T00:00:00Z", updated_at: "2026-11-21T00:00:00Z", created_event_seq: 10, last_event_seq: 21,
			result_json: { ok: true, structured: { kind: "agent.spawned", mode: "background", spawn_input_message_id: "spawn-1", child_actor_id: "child", child_conversation_id: "child-conversation", child_turn: { kind: "started", turn_id: "child-turn" } } },
		},
	};
	it("accepts the exact successful native admission independently of the later child outcome", () => expect(backgroundAgentAdmissionMatches(admission)).toBe(true));
	it.each([
		["spawn identity", { spawn_id: "other-spawn" }], ["child Actor identity", { child_actor_id: "other-child" }],
		["child Conversation identity", { child_conversation_id: "other-conversation" }], ["child Turn identity", { child_turn_id: "other-turn" }],
		["foreground pretending to be background", { native_mode: "foreground" }], ["background treated as foreground", { requested_mode: "foreground" }],
		["missing publication", { published_event_seq: null }], ["publication after terminal", { published_event_seq: 22 }],
	] as const)("rejects %s", (ignoredLabel, changed) => expect(backgroundAgentAdmissionMatches({ ...admission, ...changed })).toBe(false));
	it.each(["failure", "invalid", undefined])("rejects an admission whose outcome is %s", outcome => {
		expect(backgroundAgentAdmissionMatches({ ...admission, invocation: { ...admission.invocation, outcome } })).toBe(false);
	});
	it("rejects a running invocation and a failed receipt even if all identity slots agree", () => {
		expect(backgroundAgentAdmissionMatches({ ...admission, invocation: { ...admission.invocation, operation_status: "running" } })).toBe(false);
		expect(backgroundAgentAdmissionMatches({ ...admission, invocation: { ...admission.invocation, result_json: { ...admission.invocation.result_json as object, ok: false } } })).toBe(false);
	});
	it("binds a success admission wait only to a finished native background Agent call", () => {
		const wait = { kind: "tool.result", ok: true };
		expect(backgroundAgentAdmissionWaitMatches(wait, admission.invocation, "background")).toBe(true);
		expect(backgroundAgentAdmissionWaitMatches(wait, admission.invocation, "foreground")).toBe(false);
		expect(backgroundAgentAdmissionWaitMatches({ ...wait, ok: false }, admission.invocation, "background")).toBe(false);
		expect(backgroundAgentAdmissionWaitMatches({ kind: "tool.status" }, admission.invocation, "background")).toBe(false);
		for (const changed of [{ tool_id: "tool:shell.exec" }, { operation_status: "running" }, { outcome: "failure" }, { result_json: { ok: false } }]) {
			expect(backgroundAgentAdmissionWaitMatches(wait, { ...admission.invocation, ...changed }, "background")).toBe(false);
		}
	});
	const expected = { spawn_id: "spawn-1", child_turn_id: "child-turn", actor_id: "parent", conversation_id: "parent-conversation", turn_id: "parent-turn" };
	const delivery: BackgroundAgentDelivery = { agent_spawn_id: "spawn-1", mode: "background", child_turn_id: "child-turn", child_status: "completed", actor_id: "parent", conversation_id: "parent-conversation", item_id: "notice", model_call_id: "parent-call", terminal_event_seq: 30, event_seq: 31, request_event_seq: 32 };
	it("accepts only a terminal child result carried into the caller's actual request", () => expect(backgroundAgentDeliveryMatches(delivery, expected)).toBe(true));
	it.each([
		["wrong spawn notice", { agent_spawn_id: "other-spawn" }], ["wrong child round", { child_turn_id: "other-child-turn" }],
		["wrong receiver Actor", { actor_id: "other-parent" }], ["wrong receiver Conversation", { conversation_id: "other-conversation" }],
		["foreground handoff as notice", { mode: "foreground" }], ["child still running", { child_status: "running" }],
		["notice before child end", { terminal_event_seq: 32 }], ["request before notice publication", { request_event_seq: 30 }],
	] as const)("rejects %s", (ignoredLabel, changed) => expect(backgroundAgentDeliveryMatches({ ...delivery, ...changed }, expected)).toBe(false));
	it("only defers the exact running background child at an authenticated authoring cut", () => {
		const child = { mode: "background", actor_id: "child", conversation_id: "child-conversation", turn_id: "child-turn", status: "running" };
		expect(backgroundChildIsAuthoringCut(child, child)).toBe(true);
		expect(backgroundChildIsAuthoringCut(child, undefined)).toBe(false);
		expect(backgroundChildIsAuthoringCut({ ...child, mode: "foreground" }, child)).toBe(false);
		expect(backgroundChildIsAuthoringCut(child, { ...child, turn_id: "other-turn" })).toBe(false);
		expect(backgroundChildIsAuthoringCut({ ...child, status: "completed" }, child)).toBe(false);
	});
});

import { hostRestartToolFactsMatch, readHostRestartToolProof } from "../../../tooling/replay/engine/hostRestartAuthority";

describe("declared host loss tool boundary", () => {
    const facts = { operation_status: "crashed", outcome: "unknown", started_event_seq: 10, cut_event_seq: 20, terminal_event_seq: 30, turn_terminal_event_seq: 40, reopened_event_seq: 50, later_model_call: false };
    it("accepts only unknown/interrupted work fenced by recovery", () => {
        expect(hostRestartToolFactsMatch(facts)).toBe(true);
        expect(hostRestartToolFactsMatch({ ...facts, operation_status: "finished", outcome: "interrupted" })).toBe(true);
        expect(hostRestartToolFactsMatch({ ...facts, outcome: "success" })).toBe(false);
    });
    it("rejects completion before loss, work started later, a later request, and terminal outside reopening", () => {
        for (const patch of [{ terminal_event_seq: 19 }, { started_event_seq: 21 }, { later_model_call: true }, { turn_terminal_event_seq: 51 }, { terminal_event_seq: 41 }])
            expect(hostRestartToolFactsMatch({ ...facts, ...patch })).toBe(false);
    });
    it("never reads unknown tools without authenticated declared SIGKILL boundaries", () => {
        expect(readHostRestartToolProof({ sqlite: { prepare() { throw new Error("must not read"); } } } as never, "unknown", [])).toBeUndefined();
    });
});

import { backgroundRestartItemMatches, readBackgroundRestartReport } from "../../../tooling/replay/engine/backgroundAgentCausality";

describe("background host-loss report authority", () => {
    const expected = { spawn_id: "spawn", child_turn_id: "child", child_conversation_id: "worker", parent_turn_id: "parent", epoch_id: "lost", terminal_event_seq: 40 };
    const item = { kind: "interrupted_background_turn", object_id: "child", ids: { turn_id: "child", agent_spawn_id: "spawn" }, conversation_id: "worker", origin_turn_id: "parent", origin_tool_invocation_id: "spawn", boundary_ref: { epoch_id: "lost", event_seq: 40 }, snapshot: { boundary_kind: "shell", runtime_fact: "interrupted", external_outcome: "unknown" } } as const;
    it("requires the exact native spawn, child, conversation, epoch, interruption event and unknown result", () => {
        expect(backgroundRestartItemMatches(item, expected)).toBe(true);
        for (const patch of [{ spawn_id: "other" }, { child_turn_id: "other" }, { child_conversation_id: "other" }, { parent_turn_id: "other" }, { epoch_id: "other" }, { terminal_event_seq: 41 }]) expect(backgroundRestartItemMatches(item, { ...expected, ...patch })).toBe(false);
        expect(backgroundRestartItemMatches({ ...item, kind: "unknown_operation" }, expected)).toBe(false);
        expect(backgroundRestartItemMatches({ ...item, snapshot: { ...item.snapshot, external_outcome: "confirmed" } }, expected)).toBe(false);
    });
    it("cannot substitute a report without declared loss, native reopening, or when any ordinary delivery exists", () => {
        const unread = { sqlite: { prepare() { throw new Error("no authority"); } } } as never;
        expect(readBackgroundRestartReport(unread, "spawn", "child", [])).toBeUndefined();
        const noReopen = { sqlite: { prepare: () => ({ get: () => undefined, all: () => [] }) } } as never;
        const bounds = [{ control_id: "declared", event_seq: 20, reopened_event_seq: 50 }];
        expect(readBackgroundRestartReport(noReopen, "spawn", "child", bounds)).toBeUndefined();
        const ordinary = { sqlite: { prepare: () => ({ get: () => ({ ordinary: true }) }) } } as never;
        expect(readBackgroundRestartReport(ordinary, "spawn", "child", bounds)).toBeUndefined();
    });
});
