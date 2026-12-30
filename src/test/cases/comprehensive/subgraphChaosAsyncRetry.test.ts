import { describe, expect, it } from "vitest";
import { testTime } from "../../support/common/testTime";
import { createAINodeExecutionServices } from "../../../execution";
import { prepareFlowRunContinuationStart } from "../../../execution/flowRuns/flowContinuation";
import { parseGraphSource, type AuthoredGraphRevision } from "../../../graph";
import type {
	AdapterStreamInput,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
} from "../../../model";
import { createGraphRevisionService } from "../../../server";
import {
	ensureCaptainActorConversation,
	readFlowRunSubgraphVisits,
} from "../../../storage";
import { checkAsyncInvariants } from "../../../storage/sessions/asyncInvariantCheck";
import { createRealShellToolHandlers } from "../../../tools";
import { createDeterministicIdSource } from "../../support";
import { FakeProviderAdapter } from "../../support/fakes/modelProviderFake";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../support/storage/tempSessionDbHooks";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

const requester = {
	kind: "captain_tool" as const,
	captain_conversation_id: "conv_captain",
	captain_turn_id: "turn_chaos_1",
	tool_invocation_id: "inv_chaos_1",
};

function parseYaml(yaml: string): AuthoredGraphRevision {
	const parsed = parseGraphSource(yaml);
	if (!parsed.ok) {
		throw new Error(
			`YAML parse failed: ${parsed.diagnostics.map((d) => `${d.code}:${d.message}`).join("; ")}`,
		);
	}
	return parsed.revision;
}

function requestFullText(req: ModelRequest): string {
	return req.input.map((item) => item.text).join("\n");
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stateful async model adapter that simulates realistic multi-agent subgraph work:
 * 1. When invoked as a spawned child Nimbling (no `node_run_id`), replies asynchronously
 *    after a short real delay with a structured child finding.
 * 2. When invoked as `audit_ai_1` inside `ServiceAudit`:
 *    - Step 1: calls `tool:agent.spawn` (foreground async Nimbling!) to inspect the check result.
 *    - Step 2: after receiving the async child result, deliberately submits an INVALID JSON
 *      completion (`ticket: ""`) to trigger the `typescript_guard` OutputGuard failure + repair retry!
 *    - Step 3: after receiving the OutputGuard repair prompt, repairs the JSON with a valid
 *      `SEC-<service>-R<round>` ticket and completes cleanly.
 */
class ChaosAsyncRetryAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	readonly childPrompts: string[] = [];
	private readonly verifiedFindingByScope = new Map<string, string>();
	private readonly callCountByNodeRun = new Map<string, number>();
	private readonly nodeRunsByScope = new Map<string, string[]>();

	constructor() {
		super({ id: "subgraph-chaos-async-adapter" });
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const reqOrdinal = this.requests.length;
		const fullText = requestFullText(input.request);
		const nodeRunId = input.request.provenance.node_run_id;

		// Spawned child Nimbling (async delegated agent, no node_run_id).
		if (!nodeRunId) {
			this.childPrompts.push(fullText);
			await delay(15);
			const svcMatch = fullText.match(/service=([a-z0-9_-]+)/i);
			const svc = svcMatch?.[1] ?? "unknown";
			yield {
				kind: "completed",
				response: {
					status: "completed",
					assistant_text: `nimbling_verified:${svc}:clean`,
					stop_reason: "stop",
				},
			};
			return;
		}

		// Parent subgraph AINode (`audit_ai_1`).
		// Inspect the LATEST matches since a Teammate's durable conversation retains prior rounds' history.
		const svcMatches = [...fullText.matchAll(/"service"\s*:\s*"([a-z0-9_-]+)"/gi)];
		const roundMatches = [...fullText.matchAll(/"round"\s*:\s*(\d+)/gi)];
		const service = svcMatches.at(-1)?.[1] ?? "svc";
		const round = Number(roundMatches.at(-1)?.[1] ?? "1");
		const scopeKey = `${input.request.provenance.flow_run_id ?? ""}:${service}:${round}`;

		const scopeRuns = this.nodeRunsByScope.get(scopeKey) ?? [];
		if (!scopeRuns.includes(nodeRunId)) {
			scopeRuns.push(nodeRunId);
			this.nodeRunsByScope.set(scopeKey, scopeRuns);
		}
		const guardAttemptOrdinal = scopeRuns.indexOf(nodeRunId) + 1;
		const stepInNodeRun = (this.callCountByNodeRun.get(nodeRunId) ?? 0) + 1;
		this.callCountByNodeRun.set(nodeRunId, stepInNodeRun);

		const childMatches = [...fullText.matchAll(/nimbling_verified:[a-z0-9_-]+:clean/gi)];
		const latestChildFinding = childMatches.at(-1)?.[0];
		if (latestChildFinding) {
			this.verifiedFindingByScope.set(scopeKey, latestChildFinding);
		}

		let toolCall: ModelToolCall;
		if (guardAttemptOrdinal === 1 && stepInNodeRun === 1) {
			// Stage 1: Spawn an async Nimbling sub-agent to verify check output!
			toolCall = {
				tool_call_id: `chaos_spawn_${reqOrdinal}`,
				tool_id: "tool:agent.spawn",
				arguments_json: {
					prompt: `Inspect flaky check report for service=${service} round=${round}`,
					target: { kind: "new" },
					mode: "foreground",
				},
			};
		} else if (guardAttemptOrdinal === 1) {
			// Stage 2 (async child returned): Deliberately return INVALID JSON (empty ticket) so OutputGuard rejects & triggers retry!
			toolCall = {
				tool_call_id: `chaos_bad_complete_${reqOrdinal}`,
				tool_id: "tool:ai_node.complete",
				arguments_json: {
					text: JSON.stringify({
						approved: false,
						service,
						round,
						ticket: "",
						child_finding: latestChildFinding ?? "missing_child_finding",
					}),
				},
			};
		} else {
			// Stage 3 (OutputGuard repair retry): return valid repaired JSON with async child finding!
			const finding = this.verifiedFindingByScope.get(scopeKey) ?? latestChildFinding ?? "missing_child_finding";
			toolCall = {
				tool_call_id: `chaos_good_complete_${reqOrdinal}`,
				tool_id: "tool:ai_node.complete",
				arguments_json: {
					text: JSON.stringify({
						approved: true,
						service,
						round,
						ticket: `SEC-${service.toUpperCase()}-R${round}`,
						child_finding: finding,
					}),
				},
			};
		}

		await delay(5);
		yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: [toolCall],
				stop_reason: "tool_calls",
			},
		};
	}
}

describe("Comprehensive Chaos Test: 3-level nested GraphCall + parallel async agent.spawn + flaky Shell retry + OutputGuard repair retry + waiting_input + pause/resume + fatal error + multi-level graph.update + in-place continuation", () => {
	it(
		"survives transient shell errors, OutputGuard repair retries, parallel async Nimbling spawns, mid-run InputNode + Pause/Resume, fatal Round 2 bug, 3-level graph.update, refused incompatible continuation, and clean in-place continuation with zero async invariant violations",
		async () => {
			const db = await openTempSessionDb();
			function failedNodes(flowRunId: string) {
				return JSON.stringify(db.sqlite.prepare(`
					SELECT graph_node_id, error_json FROM node_runs
					WHERE flow_run_id = ? AND status = 'failed'
					ORDER BY ready_event_seq DESC LIMIT 5
				`).all(flowRunId));
			}
			ensureCaptainActorConversation(db);

			const feReviewer = teammateDefinition("fe_reviewer", "FE Reviewer");
			const beReviewer = teammateDefinition("be_reviewer", "BE Reviewer");
			const registry = teammateRegistryFor(feReviewer, beReviewer);
			const adapter = new ChaosAsyncRetryAdapter();

			const rev = createGraphRevisionService({
				db,
				projectRoot: process.cwd(),
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return { ok: true as const, ref };
					},
				},
			});

			const services = createAINodeExecutionServices({
				db,
				adapter,
				ids: createDeterministicIdSource("subgraph_chaos_async"),
				model: { provider_id: adapter.id, model_id: "chaos-test-model" },
				teammateRegistry: registry,
				teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
				extraHandlers: createRealShellToolHandlers({ defaultCwd: db.session.project_root }),
			});

			try {
				// ------------------------------------------------------------------
				// Level 3 (Leaf v1): FlakyCheck
				// - Real ShellNode with nonzero_exit: "result" fails on attempt 1,
				//   retries via DecisionNode loop, succeeds on attempt 2.
				// - Fatal bug when fail_mode === "fatal_bug": crashes validate_1!
				// - Ends with an internal OutputNode (must NOT leak to root flow_outputs!).
				// ------------------------------------------------------------------
				const flakyCheckV1 = await rev.create({
					revision: parseYaml(`name: FlakyCheck
execution_profile: {rerun: safe, recovery: resume, reason: Leaf health check with flaky retry.}
variables:
  service: {type: string, initial: ""}
  attempt: {type: number, initial: 0}
  fail_mode: {type: string, initial: "transient"}
nodes:
  start_1: {kind: StartNode, label: Start FlakyCheck}
  bump_1:
    kind: TypeScriptNode
    label: Increment local attempt
    loop_label: Flaky retry loop
    reads_variables: [service, attempt, fail_mode]
    writes_variables: [attempt]
    code: |
      const next = (ctx.variables.get("attempt") ?? 0) + 1;
      ctx.variables.set("attempt", next);
      return JSON.stringify({ service: ctx.variables.get("service"), attempt: next, fail_mode: ctx.variables.get("fail_mode") });
  probe_1:
    kind: ShellNode
    label: Run flaky shell probe
    reads_variables: [service, attempt]
    nonzero_exit: result
    command: |
      if [ "{{var.attempt}}" = "1" ]; then
        echo "transient_flake_{{var.service}}_attempt_1" >&2
        exit 1
      fi
      echo "probe_ok_{{var.service}}_attempt_{{var.attempt}}"
  retry_1:
    kind: DecisionNode
    label: Retry on nonzero exit
    code: |
      const attempt = Number(ctx.variables.get("attempt") ?? 0);
      const data = ctx.handoff && typeof ctx.handoff === "object" ? (ctx.handoff as { data?: { exit_code?: number } }).data : undefined;
      if (data?.exit_code !== 0 && attempt < 3) return "retry";
      return "done";
  validate_1:
    kind: TypeScriptNode
    label: Validate check output
    reads_variables: [service, attempt, fail_mode]
    code: |
      if (ctx.variables.get("fail_mode") === "fatal_bug") {
        throw new Error("FATAL_CHECK_BUG_" + String(ctx.variables.get("service")));
      }
      return JSON.stringify({
        check_ok: true,
        service: ctx.variables.get("service"),
        attempts: ctx.variables.get("attempt"),
        env: "legacy",
      });
  leaf_out_1:
    kind: OutputNode
    label: Internal check report
    title: Internal FlakyCheck output
    format: json
  end_1: {kind: EndNode, label: End FlakyCheck}
edges:
  start_1 > bump_1:
  bump_1 > probe_1:
  probe_1 > retry_1:
  retry_1 > bump_1: {case: retry, label: retry}
  retry_1 > validate_1: {case: done, label: done}
  validate_1 > leaf_out_1:
  leaf_out_1 > end_1:
`),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
					requester,
					actor,
				});

				// ------------------------------------------------------------------
				// Level 2 (Middle): ServiceAudit factory (parameterized by teammate
				// so parallel branches fe_audit_1 / be_audit_1 use distinct teammates
				// without serializing on one teammate, while both run concurrently!)
				// - Calls FlakyCheck via GraphCall (variable_scope: visit)
				// - Runs AINode that:
				//     (a) calls tool:agent.spawn (async Nimbling!)
				//     (b) fails typescript_guard OutputGuard on 1st complete, repairs on 2nd!
				// - Optionally hits InputNode (waiting_input) when require_signoff === true!
				// ------------------------------------------------------------------
				const serviceAuditYaml = (opts: {
					name: string;
					teammate: string;
					flakyPreviewId: string;
					passEnv?: boolean;
				}) => `name: ${opts.name}
execution_profile: {rerun: safe, recovery: resume, reason: Middle service audit subgraph.}
variables:
  service: {type: string, initial: ""}
  round: {type: number, initial: 1}
  require_signoff: {type: boolean, initial: false}
  fail_mode: {type: string, initial: "transient"}
  check_result: {type: json, initial: {}}
  audit_result: {type: json, initial: {}}
  signoff_note: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Start Audit}
  run_check_1:
    kind: GraphCall
    label: Run FlakyCheck
    graph_preview_id: ${opts.flakyPreviewId}
    reads_variables: [service, fail_mode]
    writes_variables: [check_result]
    prepare: |
      return {
        service: String(ctx.variables.get("service") ?? ""),
        fail_mode: String(ctx.variables.get("fail_mode") ?? "transient"),${opts.passEnv ? '\n        env: "prod",' : ""}
      };
    receive: |
      const parsed = JSON.parse(String(ctx.resultText ?? "{}"));
      ctx.variables.set("check_result", parsed);
      return JSON.stringify(parsed);
  prep_ai_1:
    kind: TypeScriptNode
    label: Package check payload for AI
    reads_variables: [service, round, check_result]
    code: |
      return JSON.stringify({
        service: ctx.variables.get("service"),
        round: ctx.variables.get("round"),
        check: ctx.variables.get("check_result"),
      });
  audit_ai_1:
    kind: AINode
    label: Async AI audit with OutputGuard
    teammate: ${opts.teammate}
    context_mode: fresh
    ability_request:
      id: audit_abilities
      profile: custom
      tools:
        toolIds:
          allow: ["tool:agent.spawn", "tool:ai_node.complete", "tool:flow.variables.get", "tool:flow.variables.list"]
    output_guard:
      max_repair_attempts: 2
      expression:
        kind: check
        checker:
          kind: typescript_guard
          code: |
            const expectedSvc = String(ctx.variables.get("service") ?? "");
            let parsed: { approved?: boolean; ticket?: string; service?: string; child_finding?: string };
            try {
              parsed = JSON.parse(String(ctx.handoffText ?? ""));
            } catch {
              return { ok: false, reason: "Audit completion must be valid JSON." };
            }
            if (!parsed.approved || !parsed.ticket || !parsed.ticket.startsWith("SEC-")) {
              return { ok: false, reason: "Missing approved=true or SEC-* ticket; repair with valid ticket." };
            }
            if (parsed.service !== expectedSvc) {
              return { ok: false, reason: "Service mismatch: expected " + expectedSvc };
            }
            if (!parsed.child_finding || !parsed.child_finding.includes("nimbling_verified:" + expectedSvc)) {
              return { ok: false, reason: "Must include verified async Nimbling child finding." };
            }
            return { ok: true };
    initial_prompt: |
      Spawn a foreground Nimbling to inspect the check report, then complete with valid JSON containing approved, service, round, ticket, and child_finding.
  save_audit_1:
    kind: TypeScriptNode
    label: Persist AI audit JSON
    writes_variables: [audit_result]
    code: |
      const parsed = JSON.parse(String(ctx.handoffText ?? "{}"));
      ctx.variables.set("audit_result", parsed);
      return JSON.stringify(parsed);
  gate_1:
    kind: DecisionNode
    label: Signoff needed
    code: |
      return ctx.variables.get("require_signoff") === true ? "ask" : "skip";
  signoff_1:
    kind: InputNode
    label: Human signoff
    prompt: Approve frontend Round 1 release audit?
    answer_label: Approver note
  save_signoff_1:
    kind: TypeScriptNode
    label: Save human signoff
    writes_variables: [signoff_note]
    code: |
      const note = String(ctx.handoffText ?? "").trim();
      ctx.variables.set("signoff_note", note);
      return note;
  pack_1:
    kind: TypeScriptNode
    label: Pack final audit result
    reads_variables: [service, round, check_result, audit_result, signoff_note]
    code: |
      const parsedCheck = (ctx.variables.get("check_result") ?? {}) as { attempts?: number; env?: string };
      const parsedAudit = (ctx.variables.get("audit_result") ?? {}) as { ticket?: string; child_finding?: string };
      const note = String(ctx.variables.get("signoff_note") ?? "");
      return JSON.stringify({
        service: ctx.variables.get("service"),
        round: ctx.variables.get("round"),
        check_attempts: parsedCheck.attempts,
        check_env: parsedCheck.env,
        ticket: parsedAudit.ticket,
        child_finding: parsedAudit.child_finding,
        signoff: note ? note : null,
      });
  end_1: {kind: EndNode, label: End Audit}
edges:
  start_1 > run_check_1:
  run_check_1 > prep_ai_1:
  prep_ai_1 > audit_ai_1:
  audit_ai_1 > save_audit_1:
  save_audit_1 > gate_1:
  gate_1 > signoff_1: {case: ask, label: ask}
  signoff_1 > save_signoff_1:
  save_signoff_1 > pack_1:
  gate_1 > pack_1: {case: skip, label: skip}
  pack_1 > end_1:
`;

				const feAuditV1 = await rev.create({
					revision: parseYaml(
						serviceAuditYaml({
							name: "FrontendAudit",
							teammate: "fe_reviewer",
							flakyPreviewId: flakyCheckV1.preview.graph_preview_id,
						}),
					),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 2 },
					requester,
					actor,
				});

				const beAuditV1 = await rev.create({
					revision: parseYaml(
						serviceAuditYaml({
							name: "BackendAudit",
							teammate: "be_reviewer",
							flakyPreviewId: flakyCheckV1.preview.graph_preview_id,
						}),
					),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 3 },
					requester,
					actor,
				});

				// ------------------------------------------------------------------
				// Level 1 (Root): ReleasePipeline
				// - Outer 2-round loop
				// - Parallel branches: fe_audit_1 & be_audit_1
				// - Round 1: FE asks human InputNode; BE runs concurrently with transient retry + async spawn + guard repair
				// - Round 2: FE runs cleanly; BE triggers fatal_bug in FlakyCheck v1!
				// - Root OutputNode publishes final report (the ONLY top-level flow_output!)
				// ------------------------------------------------------------------
				const releasePipelineYaml = (fePreviewId: string, bePreviewId: string) => `name: ReleasePipeline
execution_profile: {rerun: safe, recovery: resume, reason: Multi-service release pipeline under chaos.}
variables:
  round: {type: number, initial: 0}
  fe_reports: {type: json, initial: []}
  be_reports: {type: json, initial: []}
nodes:
  start_1: {kind: StartNode, label: Start Release}
  round_1:
    kind: TypeScriptNode
    label: Advance release round
    loop_label: Release rounds
    reads_variables: [round]
    writes_variables: [round]
    code: |
      const r = (ctx.variables.get("round") ?? 0) + 1;
      ctx.variables.set("round", r);
      return JSON.stringify({ fe_audit_1: "fe_r" + r, be_audit_1: "be_r" + r });
  fe_audit_1:
    kind: GraphCall
    label: Audit Frontend
    graph_preview_id: ${fePreviewId}
    variable_scope: visit
    reads_variables: [round, fe_reports]
    writes_variables: [fe_reports]
    prepare: |
      const r = Number(ctx.variables.get("round") ?? 1);
      return {
        service: "frontend",
        round: r,
        require_signoff: r === 1,
        fail_mode: "transient",
      };
    receive: |
      const item = JSON.parse(String(ctx.resultText ?? "{}"));
      const next = [...((ctx.variables.get("fe_reports") ?? []) as unknown[]), item];
      ctx.variables.set("fe_reports", next);
      return JSON.stringify(item);
  be_audit_1:
    kind: GraphCall
    label: Audit Backend
    graph_preview_id: ${bePreviewId}
    variable_scope: visit
    reads_variables: [round, be_reports]
    writes_variables: [be_reports]
    prepare: |
      const r = Number(ctx.variables.get("round") ?? 1);
      return {
        service: "backend",
        round: r,
        require_signoff: false,
        fail_mode: r === 2 ? "fatal_bug" : "transient",
      };
    receive: |
      const item = JSON.parse(String(ctx.resultText ?? "{}"));
      const next = [...((ctx.variables.get("be_reports") ?? []) as unknown[]), item];
      ctx.variables.set("be_reports", next);
      return JSON.stringify(item);
  join_1:
    kind: TypeScriptNode
    label: Join parallel audits
    reads_variables: [round, fe_reports, be_reports]
    code: |
      const r = Number(ctx.variables.get("round") ?? 0);
      const fe = (ctx.variables.get("fe_reports") ?? []) as unknown[];
      const be = (ctx.variables.get("be_reports") ?? []) as unknown[];
      if (fe.length < r || be.length < r) {
        throw new Error("parallel_branch_missing_for_round_" + r);
      }
      return JSON.stringify({ joined_round: r, fe_count: fe.length, be_count: be.length });
  more_1:
    kind: DecisionNode
    label: Two rounds total
    code: |
      return Number(ctx.variables.get("round") ?? 0) < 2 ? "more" : "done";
  summary_1:
    kind: TypeScriptNode
    label: Build final release summary
    reads_variables: [round, fe_reports, be_reports]
    code: |
      return JSON.stringify({
        rounds: ctx.variables.get("round"),
        fe_reports: ctx.variables.get("fe_reports"),
        be_reports: ctx.variables.get("be_reports"),
      });
  publish_1:
    kind: OutputNode
    label: Publish release manifest
    title: Release Manifest
    format: json
  end_1: {kind: EndNode, label: Release Complete}
edges:
  start_1 > round_1:
  round_1 > fe_audit_1:
  round_1 > be_audit_1:
  fe_audit_1 > join_1:
  be_audit_1 > join_1:
  join_1 > more_1:
  more_1 > round_1: {case: more, label: more}
  more_1 > summary_1: {case: done, label: done}
  summary_1 > publish_1:
  publish_1 > end_1:
`;

				const pipelineV1 = await rev.create({
					revision: parseYaml(
						releasePipelineYaml(
							feAuditV1.preview.graph_preview_id,
							beAuditV1.preview.graph_preview_id,
						),
					),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 4 },
					requester,
					actor,
				});

				// ------------------------------------------------------------------
				// RUN #1:
				// 1. Starts pipelineV1 -> runs Round 1 concurrently (FE + BE).
				// 2. Both branches hit ShellNode flake retry + Async Nimbling spawn + OutputGuard repair retry.
				// 3. FE hits InputNode (`waiting_input`), pausing the run for human signoff!
				// 4. We exercise a real Pause + Resume AND answer the InputNode!
				// 5. Round 2 starts -> BE hits fatal_bug inside deep leaf FlakyCheck v1 -> Run #1 FAILS!
				// ------------------------------------------------------------------
				const run1 = await services.flowRunService.startGraphVersionRun({
					graphVersionId: pipelineV1.preview.graph_snapshot_id,
					clientCommandId: "chaos_run_1",
					requestedBy: { actorId: "actor_captain" },
				});

				// Wait until Run #1 pauses at Round 1's FE InputNode (`waiting_input`).
				await services.drainSchedulerUntilIdle({ flowRunId: run1.flowRunId });
				await services.agentRuntime.waitForIdle();
				const waitingRow = db.sqlite
					.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
					.get(run1.flowRunId) as { status: string };
				expect(waitingRow.status, failedNodes(run1.flowRunId)).toBe("waiting_input");

				const pendingInput = db.sqlite
					.prepare(
						`SELECT req.input_request_id, tool.direct_input_json
						 FROM input_requests req
						 JOIN tool_invocations tool ON tool.tool_invocation_id = req.input_request_id
						 JOIN node_runs nr ON nr.node_run_id = tool.direct_node_run_id
						 WHERE nr.flow_run_id = ? AND req.status = 'pending'
						 LIMIT 1`,
					)
					.get(run1.flowRunId) as { input_request_id: string; direct_input_json: string | null } | undefined;
				expect(pendingInput).toBeDefined();
				expect(pendingInput?.direct_input_json ?? "").toContain("Approve frontend Round 1");

				// Exercise real Pause -> Resume right in the middle of an active FlowRun!
				const pauseResult = await services.executionControlService.pauseFlowRun({
					flowRunId: run1.flowRunId,
					clientCommandId: "chaos_pause_1",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(["completed", "already_applied"]).toContain(pauseResult.status);
				const pausedStatus = db.sqlite
					.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
					.get(run1.flowRunId) as { status: string };
				expect(pausedStatus.status).toBe("paused");

				// Answer InputNode while paused, then Resume!
				const answerResult = await services.executionControlService.answerInputRequest({
					inputRequestId: pendingInput!.input_request_id,
					answer: "APPROVED_BY_RELEASE_LEAD",
					clientCommandId: "chaos_answer_1",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(["completed", "already_applied"]).toContain(answerResult.status);

				const resumeResult = await services.executionControlService.resumeFlowRun({
					flowRunId: run1.flowRunId,
					clientCommandId: "chaos_resume_1",
					requestedBy: { actorId: "actor_captain" },
				});
				expect(["completed", "already_applied"]).toContain(resumeResult.status);

				// Drain until Round 2 crashes inside deep leaf `be_audit_1 / run_check_1 / validate_1`!
				const run1Terminal = await services.drainSchedulerUntilIdle({ flowRunId: run1.flowRunId });
				await services.agentRuntime.waitForIdle();
				expect(run1Terminal.terminalStatus).toBe("failed");

				// Check that Run #1 failed specifically at the deep backend leaf `validate_1`!
				const failedNodeRow = db.sqlite
					.prepare(
						`SELECT node_run_id, graph_node_id, error_json
						 FROM node_runs
						 WHERE flow_run_id = ? AND status = 'failed' AND graph_node_id LIKE '%validate_1'
						 ORDER BY ready_event_seq DESC LIMIT 1`,
					)
					.get(run1.flowRunId) as {
					node_run_id: string;
					graph_node_id: string;
					error_json: string | null;
				};
				expect(failedNodeRow).toBeDefined();
				expect(failedNodeRow.graph_node_id).toContain("be_audit_1");
				expect(failedNodeRow.graph_node_id).toContain("validate_1");
				expect(failedNodeRow.error_json ?? "").toContain("FATAL_CHECK_BUG_backend");

				// Verify durable SubgraphVisits captured BOTH outer & nested visits and attached nested boundary runs!
				const run1Visits = readFlowRunSubgraphVisits(db, run1.flowRunId, pipelineV1.preview.graph_payload);
				const beOuterR1 = run1Visits.find(
					(v) => v.call_site_id === "be_audit_1" && v.visit_ordinal === 1,
				);
				const beNestedR2 = run1Visits.find(
					(v) => v.call_site_id === "be_audit_1/run_check_1" && v.status === "failed",
				);
				expect(beOuterR1?.status).toBe("succeeded");
				// Audit fix check: outer visit includes its nested FlakyCheck enter/exit node runs!
				expect(beOuterR1?.node_run_ids.length).toBeGreaterThan(5);
				expect(beNestedR2).toBeDefined();

				// Verify ZERO async invariant violations even after chaos failure!
				const invariantsAfterCrash = checkAsyncInvariants(db);
				expect(invariantsAfterCrash.violations).toEqual([]);
				expect(invariantsAfterCrash.undecidable).toEqual([]);

				// ------------------------------------------------------------------
				// MULTI-LEVEL `graph.update` RECOVERY:
				// 1. Fix FlakyCheck v1 -> v2 (fixes fatal_bug AND adds new required `env` variable with NO default!)
				// 2. Update FrontendAudit v1 -> v2 & BackendAudit v1 -> v2 (pass `env: "prod"` in prepare!)
				// 3. Update ReleasePipeline v1 -> v2 (point to Audit v2s!)
				// ------------------------------------------------------------------
				const flakyCheckV2 = await rev.update({
					graph_id: flakyCheckV1.graph.graph_id,
					base_preview_id: flakyCheckV1.preview.graph_preview_id,
					base_preview_hash: flakyCheckV1.preview.preview_hash,
					revision: parseYaml(`name: FlakyCheck
execution_profile: {rerun: safe, recovery: resume, reason: Fixed fatal bug + added required env variable.}
variables:
  service: {type: string, initial: ""}
  attempt: {type: number, initial: 0}
  fail_mode: {type: string, initial: "transient"}
  env: {type: string}
nodes:
  start_1: {kind: StartNode, label: Start FlakyCheck}
  bump_1:
    kind: TypeScriptNode
    label: Increment local attempt
    loop_label: Flaky retry loop
    reads_variables: [service, attempt, fail_mode]
    writes_variables: [attempt]
    code: |
      const next = (ctx.variables.get("attempt") ?? 0) + 1;
      ctx.variables.set("attempt", next);
      return JSON.stringify({ service: ctx.variables.get("service"), attempt: next, fail_mode: ctx.variables.get("fail_mode") });
  probe_1:
    kind: ShellNode
    label: Run flaky shell probe
    reads_variables: [service, attempt]
    nonzero_exit: result
    command: |
      if [ "{{var.attempt}}" = "1" ]; then
        echo "transient_flake_{{var.service}}_attempt_1" >&2
        exit 1
      fi
      echo "probe_ok_{{var.service}}_attempt_{{var.attempt}}"
  retry_1:
    kind: DecisionNode
    label: Retry on nonzero exit
    code: |
      const attempt = Number(ctx.variables.get("attempt") ?? 0);
      const data = ctx.handoff && typeof ctx.handoff === "object" ? (ctx.handoff as { data?: { exit_code?: number } }).data : undefined;
      if (data?.exit_code !== 0 && attempt < 3) return "retry";
      return "done";
  validate_1:
    kind: TypeScriptNode
    label: Validate check output
    reads_variables: [service, attempt, env]
    code: |
      return JSON.stringify({
        check_ok: true,
        service: ctx.variables.get("service"),
        attempts: ctx.variables.get("attempt"),
        env: ctx.variables.get("env"),
      });
  leaf_out_1:
    kind: OutputNode
    label: Internal check report
    title: Internal FlakyCheck output
    format: json
  end_1: {kind: EndNode, label: End FlakyCheck}
edges:
  start_1 > bump_1:
  bump_1 > probe_1:
  probe_1 > retry_1:
  retry_1 > bump_1: {case: retry, label: retry}
  retry_1 > validate_1: {case: done, label: done}
  validate_1 > leaf_out_1:
  leaf_out_1 > end_1:
`),
					requester,
					actor,
				});

				const feAuditV2 = await rev.update({
					graph_id: feAuditV1.graph.graph_id,
					base_preview_id: feAuditV1.preview.graph_preview_id,
					base_preview_hash: feAuditV1.preview.preview_hash,
					revision: parseYaml(
						serviceAuditYaml({
							name: "FrontendAudit",
							teammate: "fe_reviewer",
							flakyPreviewId: flakyCheckV2.preview.graph_preview_id,
							passEnv: true,
						}),
					),
					requester,
					actor,
				});

				const beAuditV2 = await rev.update({
					graph_id: beAuditV1.graph.graph_id,
					base_preview_id: beAuditV1.preview.graph_preview_id,
					base_preview_hash: beAuditV1.preview.preview_hash,
					revision: parseYaml(
						serviceAuditYaml({
							name: "BackendAudit",
							teammate: "be_reviewer",
							flakyPreviewId: flakyCheckV2.preview.graph_preview_id,
							passEnv: true,
						}),
					),
					requester,
					actor,
				});

				const pipelineV2 = await rev.update({
					graph_id: pipelineV1.graph.graph_id,
					base_preview_id: pipelineV1.preview.graph_preview_id,
					base_preview_hash: pipelineV1.preview.preview_hash,
					revision: parseYaml(
						releasePipelineYaml(
							feAuditV2.preview.graph_preview_id,
							beAuditV2.preview.graph_preview_id,
						),
					),
					requester,
					actor,
				});

				// ------------------------------------------------------------------
				// COMPATIBILITY CHECK:
				// Continuing directly from the crashed leaf `validate_1` MUST be refused
				// because FlakyCheck v2 added a required `env` variable with no default,
				// AND must recommend the exact enclosing SubgraphEnter `node_run_id`!
				// ------------------------------------------------------------------
				const midSubgraphAttempt = await prepareFlowRunContinuationStart({
					db,
					continueFromNodeRunId: failedNodeRow.node_run_id,
					targetGraphId: pipelineV2.graph.graph_id,
					targetGraph: pipelineV2.preview.graph_payload,
				});
				expect(midSubgraphAttempt.ok).toBe(false);
				if (!midSubgraphAttempt.ok) {
					expect(midSubgraphAttempt.message).toContain("env");
					expect(midSubgraphAttempt.recommended_continue_from_node_run_id).toBeDefined();
				}

				// ------------------------------------------------------------------
				// RUN #2: IN-PLACE CONTINUATION FROM ROUND 2 `round_1`!
				// - ALL of Round 1 (including FE's InputNode signoff, Shell retries,
				//   Async Nimbling spawns, and OutputGuard repairs) is INHERITED, NOT re-run!
				// - Round 2 runs both FE & BE with fixed FlakyCheck v2 (`env: "prod"`).
				// ------------------------------------------------------------------
				const round2ForkRow = db.sqlite
					.prepare(
						`SELECT node_run_id FROM node_runs
						 WHERE flow_run_id = ? AND graph_node_id = 'round_1'
						 ORDER BY attempt DESC LIMIT 1`,
					)
					.get(run1.flowRunId) as { node_run_id: string };

				const inputRequestsBeforeContinue = (
					db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM input_requests").get() as { cnt: number }
				).cnt;

				const run2 = await services.flowRunService.startGraphVersionRun({
					graphVersionId: pipelineV2.preview.graph_snapshot_id,
					clientCommandId: "chaos_run_2_continue",
					requestedBy: { actorId: "actor_captain" },
					continueFromNodeRunId: round2ForkRow.node_run_id,
				});

				const run2Terminal = await services.drainSchedulerUntilIdle({ flowRunId: run2.flowRunId });
				await services.agentRuntime.waitForIdle();
				expect(run2Terminal.terminalStatus, failedNodes(run2.flowRunId)).toBe("succeeded");

				// 1. Round 1 InputNode was NEVER re-asked during Round 2 continuation!
				const inputRequestsAfterContinue = (
					db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM input_requests").get() as { cnt: number }
				).cnt;
				expect(inputRequestsAfterContinue).toBe(inputRequestsBeforeContinue);

				// 2. Final published summary preserves Round 1 + finishes Round 2 with FlakyCheck v2 (`env: "prod"`).
				const summaryRow = db.sqlite
					.prepare(
						`SELECT r.text_body
						 FROM node_results r
						 JOIN node_runs n ON n.node_run_id = r.node_run_id
						 WHERE n.flow_run_id = ? AND n.graph_node_id = 'summary_1'
						 ORDER BY n.attempt DESC LIMIT 1`,
					)
					.get(run2.flowRunId) as { text_body: string };
				const summary = JSON.parse(summaryRow.text_body) as {
					rounds: number;
					fe_reports: Array<{
						service: string;
						round: number;
						check_attempts: number;
						check_env: string;
						ticket: string;
						child_finding: string;
						signoff: string | null;
					}>;
					be_reports: Array<{
						service: string;
						round: number;
						check_attempts: number;
						check_env: string;
						ticket: string;
						child_finding: string;
						signoff: string | null;
					}>;
				};

				expect(summary.rounds).toBe(2);
				expect(summary.fe_reports).toHaveLength(2);
				expect(summary.be_reports).toHaveLength(2);

				// Round 1 (preserved from Run #1 with FlakyCheck v1 + human signoff!):
				expect(summary.fe_reports[0]).toMatchObject({
					service: "frontend",
					round: 1,
					check_attempts: 2,
					check_env: "legacy",
					ticket: "SEC-FRONTEND-R1",
					child_finding: "nimbling_verified:frontend:clean",
					signoff: "APPROVED_BY_RELEASE_LEAD",
				});
				expect(summary.be_reports[0]).toMatchObject({
					service: "backend",
					round: 1,
					check_attempts: 2,
					check_env: "legacy",
					ticket: "SEC-BACKEND-R1",
					child_finding: "nimbling_verified:backend:clean",
					signoff: null,
				});

				// Round 2 (executed on updated v2 subgraphs; variable_scope: "visit" reset attempt back to 0 -> attempts === 2!):
				expect(summary.fe_reports[1]).toMatchObject({
					service: "frontend",
					round: 2,
					check_attempts: 2,
					check_env: "prod",
					ticket: "SEC-FRONTEND-R2",
					child_finding: "nimbling_verified:frontend:clean",
					signoff: null,
				});
				expect(summary.be_reports[1]).toMatchObject({
					service: "backend",
					round: 2,
					check_attempts: 2,
					check_env: "prod",
					ticket: "SEC-BACKEND-R2",
					child_finding: "nimbling_verified:backend:clean",
					signoff: null,
				});

				// 3. OutputNode isolation: root `output_node_emissions` for Run #2 has ONLY `publish_1` (NEVER leaked leaf `leaf_out_1`!).
				const rootOutputs = db.sqlite
					.prepare(
						`SELECT n.graph_node_id
						 FROM output_node_emissions o
						 JOIN node_runs n ON n.node_run_id = o.output_node_run_id
						 WHERE n.flow_run_id = ?`,
					)
					.all(run2.flowRunId) as Array<{ graph_node_id: string }>;
				expect(rootOutputs).toHaveLength(1);
				expect(rootOutputs[0]?.graph_node_id).toBe("publish_1");

				// 4. Verify REAL async `agent_spawns` happened inside both parallel subgraphs across both runs!
				const spawnCount = (
					db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM agent_spawns").get() as { cnt: number }
				).cnt;
				// Run 1: FE R1 + BE R1 + FE R2 (BE R2 crashed before AI) = 3; Run 2: FE R2 + BE R2 = 2 -> at least 4+ real async spawns!
				expect(spawnCount).toBeGreaterThanOrEqual(4);
				expect(adapter.childPrompts.length).toBeGreaterThanOrEqual(4);

				// 5. Verify REAL OutputGuard failures + repair retries were recorded in `guard_checks`!
				const guardStats = db.sqlite
					.prepare(
						`SELECT outcome, COUNT(*) AS cnt
						 FROM guard_checks
						 WHERE guard_id = 'output_guard'
						 GROUP BY outcome`,
					)
					.all() as Array<{ outcome: string; cnt: number }>;
				const failedGuards = guardStats.find((row) => row.outcome === "failed")?.cnt ?? 0;
				const passedGuards = guardStats.find((row) => row.outcome === "passed")?.cnt ?? 0;
				expect(failedGuards).toBeGreaterThanOrEqual(4);
				expect(passedGuards).toBeGreaterThanOrEqual(4);

				// 6. Verify ZERO async invariant violations across the entire multi-run chaos session!
				const finalInvariants = checkAsyncInvariants(db);
				expect(finalInvariants.violations).toEqual([]);
				expect(finalInvariants.undecidable).toEqual([]);
			} finally {
				await services.agentRuntime.stop({ timeoutMs: testTime(5_000) });
			}
		},
		testTime(90_000),
	);
});
