import { listConversationTurnsSync, readQueueActionCapabilitiesSync, type QueueActionSelection } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readQueueExecutionTargetDTO } from "./interruptPages";

/** Forward the public admission table for the exact visible selection; no owner-based grants. */
export function readQueueCapabilities(context: AppServerContext, conversationId: string, snapshot: number,
 selection: Partial<Pick<QueueActionSelection, "target_command_id" | "expected_input_item_id" | "before_command_id" | "steer_command_id">> = {}) {
 // Coordinates are selected independently of Interrupt availability: Guide may be allowed when Interrupt is refused.
 const turn = listConversationTurnsSync(context.db, { conversation_id: conversationId,
  statuses: ["running", "pausing", "waiting_tool", "waiting_agent", "waiting_input", "paused"] }).at(-1);
 const turnId = turn?.turn_id ?? null;
 // Run now copies queue.execution_target, including a null Turn in a reply-ready node room.
 // Guide keeps its independent active Turn when Interrupt is unavailable (for example a foreground Nimbling).
 const target = context.db.transaction(tx => readQueueExecutionTargetDTO(context, tx, `conversation:${conversationId}`));
 return readQueueActionCapabilitiesSync(context.db, {
  conversation_id: conversationId, expected_turn_id: target.available ? target.expected_turn_id : turnId,
  expected_node_run_id: target.available ? target.expected_node_run_id ?? null : null, expected_snapshot_event_seq: snapshot,
  target_command_id: selection.target_command_id ?? "", expected_input_item_id: selection.expected_input_item_id ?? "",
  before_command_id: selection.before_command_id ?? "", steer_command_id: selection.steer_command_id ?? "",
 }, {
  modelBackedRuntime: turnId !== null && context.supportsTurnSteer?.({ conversationId, turnId }) === true,
  runtimeAvailable: context.interruptExecutionService?.supports({ conversationId, turnId,
   ...(turn?.node_run_id ? { nodeRunId: turn.node_run_id } : {}) }) === true,
 });
}
