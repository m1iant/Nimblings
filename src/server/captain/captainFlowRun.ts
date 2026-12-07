import type { ToolCancellationToken, ToolResult } from "../../tools";
import { isJsonSafe, parseCallMode, type JsonValue } from "../../core";
import { confirmGraphPreviewCommand } from "../runtime/commandHandlers";
import type { AppServerContext, CaptainUserMessageRequestedBy } from "../bootstrap/contextTypes";
import { captainGraphInputFailure } from "./captainGraphReads";
import { kickFlowRunRuntimeAfterDurableCommand } from "../runtime/runtimeKick";
import { backgroundRunResult } from "./captainFlowRunWait";
import { waitForCaptainFlowRun } from "./captainFlowRunWait";

/** The refusals a Captain call gets at the call itself (nothing is queued, nothing will start): the code is handed to Captain as it is. */
const CAPTAIN_CALL_REFUSAL_CODES: ReadonlySet<string> = new Set(["flow_teammates_busy", "active_flow_run_exists", "session_paused", "session_kill_in_progress", "flow_queue_held", "flow_queue_pending"]);

/** Uses the same durable Run admission as the user's Run button. */
export async function executeCaptainFlowRun(input: {
  context: AppServerContext;
  rawInput: unknown;
  turnId: string;
  modelCallId?: string;
  modelToolCallId: string;
  requestedBy: CaptainUserMessageRequestedBy;
  cancellation?: ToolCancellationToken;
}): Promise<ToolResult> {
  const args = input.rawInput;
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      !("graph_id" in args) || typeof args.graph_id !== "string" || !args.graph_id ||
      Object.keys(args).some((key) => !["graph_id", "graph_version_id", "graph_preview_id", "preview_hash", "initial_variables", "continue_from_node_run_id", "mode"].includes(key)) ||
      ("continue_from_node_run_id" in args && (typeof args.continue_from_node_run_id !== "string" || !args.continue_from_node_run_id)) ||
      ("initial_variables" in args && (args.initial_variables === null || typeof args.initial_variables !== "object" ||
        Array.isArray(args.initial_variables) || !isJsonSafe(args.initial_variables))) ||
      ["graph_version_id", "graph_preview_id", "preview_hash"].some(key => key in args &&
        (typeof (args as Record<string, unknown>)[key] !== "string" || !(args as Record<string, unknown>)[key])) ||
      (("graph_preview_id" in args) !== ("preview_hash" in args)) ||
      ("graph_preview_id" in args && "graph_version_id" in args)) {
    return captainGraphInputFailure("graph_run_input_invalid", "Supply graph_id. To run a draft, include its exact graph_preview_id and preview_hash; to rerun a saved version, include graph_version_id. Do not combine both. Optional initial_variables must be a JSON object keyed by declared variable names; optional continue_from_node_run_id is the node_run_id of an attempt in an ended Run of this Graph.");
  }
  const mode = "mode" in args ? parseCallMode(args.mode) : "foreground";
  if (!mode) return captainGraphInputFailure("graph_run_input_invalid", "mode must be foreground or background; omit it for foreground.");
  const call = input.context.db.sqlite.prepare(`
    SELECT tool.tool_invocation_id FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id
    JOIN actors actor ON actor.actor_id=turn.actor_id
    JOIN tool_invocations tool ON tool.source_model_call_id=call.model_call_id
    JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
    WHERE call.model_call_id=? AND turn.turn_id=? AND actor.actor_kind='captain'
      AND json_extract(source.json_body, '$.model_tool_call_id')=? AND tool.tool_id='tool:graph.run'
  `).get(input.modelCallId ?? "", input.turnId, input.modelToolCallId) as { tool_invocation_id: string } | undefined;
  if (!call) return captainGraphInputFailure("graph_run_lineage_missing", "Run requires a real Captain tool invocation.");
  const service = input.context.flowRunService;
  const clientCommandId = `captain_run_${input.turnId}_${input.modelCallId}_${input.modelToolCallId}`;
  const requestedBy = { ...input.requestedBy, turnId: input.turnId };
  if (input.cancellation?.aborted) return captainGraphInputFailure("interrupted", "Captain stopped before FlowRun admission.");
  let snapshotId = "graph_version_id" in args ? args.graph_version_id as string : undefined;
  if ("graph_preview_id" in args) {
    const previous = input.context.db.sqlite.prepare("SELECT target_graph_snapshot_id FROM commands WHERE client_command_id=?")
      .get(clientCommandId) as { target_graph_snapshot_id: string | null } | undefined;
    if (previous?.target_graph_snapshot_id) snapshotId = previous.target_graph_snapshot_id;
    else {
      const preview = await input.context.graphPreviewStore?.readLatestByGraph(args.graph_id);
      if (!preview || preview.graph_preview_id !== args.graph_preview_id || preview.preview_hash !== (args as Record<string, unknown>).preview_hash) {
        return captainGraphInputFailure("graph_run_preview_stale", "The requested draft is missing or no longer current. Use the latest Graph result, or inspect this Graph if it is absent from context.");
      }
      const confirmed = await confirmGraphPreviewCommand(input.context, {
        clientCommandId: `${clientCommandId}_publish`, graphId: args.graph_id,
        previewId: preview.graph_preview_id, previewHash: preview.preview_hash,
        confirmed: true, source: "captain_control_command", requestedBy,
      });
      if (confirmed.status !== "completed" && confirmed.status !== "already_applied") {
        return captainGraphInputFailure("graph_run_preview_rejected", confirmed.status === "failed" ? confirmed.error?.message ?? "The draft could not be saved for execution." : "The draft could not be saved for execution.");
      }
      snapshotId = preview.graph_snapshot_id;
    }
  }
  if (input.cancellation?.aborted) return captainGraphInputFailure("interrupted", "Captain stopped before FlowRun admission.");
  const initialVariables = {
    ...("initial_variables" in args ? { initialVariables: args.initial_variables as Record<string, JsonValue> } : {}),
    ...("continue_from_node_run_id" in args ? { continueFromNodeRunId: args.continue_from_node_run_id as string } : {}),
  };
  const result = snapshotId
    ? await service.startGraphVersionRun({ graphId: args.graph_id,
        graphVersionId: snapshotId, clientCommandId, requestedBy, ...initialVariables })
    : await service.startSelectedFlowRun?.({ graphId: args.graph_id, clientCommandId, requestedBy, ...initialVariables });
  if (!result) return captainGraphInputFailure("graph_run_unavailable", "FlowRun is not configured.");
  if (result.status === "rejected") return captainGraphInputFailure(result.rejection?.code && CAPTAIN_CALL_REFUSAL_CODES.has(result.rejection.code) ? result.rejection.code : "graph_run_rejected", result.rejection?.message ?? "FlowRun was rejected.");
  if (result.status === "command_conflict") return captainGraphInputFailure("graph_run_conflict", "This Run request conflicts with an earlier request. Inspect that Run before sending a new request.");
  if (mode === "background") {
    if (result.flowRunId) {
      void kickFlowRunRuntimeAfterDurableCommand(input.context, { flowRunId: result.flowRunId, reason: "after_start" })
        .catch((error) => console.error("[nimblings] FlowRun wake failed:", error));
    }
    return backgroundRunResult(input.context, result.commandId, args.graph_id);
  }
  const waiting = waitForCaptainFlowRun({ context: input.context, commandId: result.commandId,
    graphId: args.graph_id, turnId: input.turnId, cancellation: input.cancellation, toolInvocationId: call.tool_invocation_id });
  if (result.flowRunId) {
    // The Flow drainer and interactive controls must remain independent of the
    // Captain tool waiter, including when a test/runtime kick itself awaits work.
    void kickFlowRunRuntimeAfterDurableCommand(input.context, { flowRunId: result.flowRunId, reason: "after_start" })
      .catch((error) => console.error("[nimblings] FlowRun wake failed:", error));
  }
  // After Captain Stop the call returns a detached result; the Flow's own end then reaches Captain as a notice Turn (the Turn-end scan).
  return await waiting;
}
